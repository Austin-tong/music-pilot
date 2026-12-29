import { randomUUID } from 'node:crypto';
import {
  DEFAULT_RATE_LIMIT_COOLDOWN_MS,
  DEFAULT_REQUEST_TIMEOUT_MS,
  extractCookieFromSetCookieHeaders,
  hasMusicUCookie,
  isNeteaseUnikey,
  normalizeBridgeBaseUrl,
  parseRetryAfterMs
} from './credentials.js';
import {
  createNeteaseTransport,
  type NeteaseEmbeddedApi,
  type NeteaseEmbeddedRequestFn,
  type NeteaseTransport
} from './transport.js';

export const DEFAULT_NETEASE_QR_TTL_MS = 3 * 60_000;

export interface NeteaseQrLoginSession {
  sessionId: string;
  unikey: string;
  /** 显式配置的自定义外部桥地址；null 表示进程内内置直连 */
  bridgeBaseUrl: string | null;
  qrUrl: string | null;
  qrImageDataUrl: string | null;
  createdAt: number;
  expiresAt: number;
  cooldownUntil: number;
}

export type NeteaseQrPollResult =
  | {
      status: 'waiting';
      message: string;
      retryAfterMs?: number;
      cooling?: boolean;
    }
  | {
      status: 'scanned';
      message: string;
    }
  | {
      status: 'confirmed';
      message: string;
      cookie: string;
      bridgeBaseUrl: string | null;
    }
  | {
      status: 'expired';
      message: string;
    }
  | {
      status: 'failed';
      message: string;
    };

export interface NeteaseQrLoginOptions {
  /** 测试注入 fetch：一旦注入即强制走 HTTP 桥 */
  fetchImpl?: typeof fetch;
  /** 显式配置的自定义外部桥地址；缺省 / null 表示进程内内置直连（默认） */
  defaultBridgeBaseUrl?: string | null;
  /** 测试注入内置 api 模块（生产环境不传） */
  embeddedApi?: NeteaseEmbeddedApi;
  embeddedRequestFn?: NeteaseEmbeddedRequestFn;
  requestTimeoutMs?: number;
  rateLimitCooldownMs?: number;
  qrTtlMs?: number;
  now?: () => number;
}

interface QrKeyPayload {
  code?: unknown;
  data?: {
    unikey?: unknown;
  };
}

interface QrCreatePayload {
  code?: unknown;
  data?: {
    qrurl?: unknown;
    qrimg?: unknown;
  };
}

interface QrCheckPayload {
  code?: unknown;
  cookie?: unknown;
}

function parseJsonObject<T>(body: unknown, errorMessage: string): T {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new Error(errorMessage);
  }
  return body as T;
}

/**
 * 网易云音乐扫码登录客户端（纯只读登录态获取）。
 * 核心纪律：
 * - 默认走进程内内置传输层直连官方接口，普通用户无需自建 / 另启任何 3000 端口连接桥；
 *   仅当显式配置了自定义 bridgeBaseUrl（或测试注入 fetchImpl）时才走外部 HTTP 桥；
 * - 兼容标准 UUID unikey；
 * - 并发慢确认防重入，避免重复消费同一会话；
 * - HTTP 桥路径保留防缓存 timestamp 与完整响应体超时控制（AbortController）；
 * - 任何返回消息与错误绝不包含 cookie 原文。
 */
export class NeteaseQrLoginClient {
  private readonly fetchImpl: typeof fetch;
  private readonly hasInjectedFetch: boolean;
  private readonly defaultBridgeBaseUrl: string | null;
  private readonly embeddedApi: NeteaseEmbeddedApi | undefined;
  private readonly embeddedRequestFn: NeteaseEmbeddedRequestFn | undefined;
  private readonly requestTimeoutMs: number;
  private readonly rateLimitCooldownMs: number;
  private readonly qrTtlMs: number;
  private readonly now: () => number;
  private readonly inFlightPolls = new Map<string, Promise<NeteaseQrPollResult>>();

  constructor(options: NeteaseQrLoginOptions = {}) {
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.hasInjectedFetch = options.fetchImpl !== undefined;
    const rawDefaultBridge = options.defaultBridgeBaseUrl?.trim();
    this.defaultBridgeBaseUrl =
      rawDefaultBridge && rawDefaultBridge.length > 0
        ? normalizeBridgeBaseUrl(rawDefaultBridge)
        : null;
    this.embeddedApi = options.embeddedApi;
    this.embeddedRequestFn = options.embeddedRequestFn;
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.rateLimitCooldownMs = options.rateLimitCooldownMs ?? DEFAULT_RATE_LIMIT_COOLDOWN_MS;
    this.qrTtlMs = options.qrTtlMs ?? DEFAULT_NETEASE_QR_TTL_MS;
    this.now = options.now ?? (() => Date.now());
  }

  private resolveBridgeBaseUrl(explicit?: string | null): string | null {
    const trimmed = explicit?.trim();
    if (trimmed && trimmed.length > 0) {
      return normalizeBridgeBaseUrl(trimmed);
    }
    return this.defaultBridgeBaseUrl;
  }

  private transportFor(bridgeBaseUrl: string | null): NeteaseTransport {
    return createNeteaseTransport({
      bridgeBaseUrl,
      fetchImpl: this.hasInjectedFetch ? this.fetchImpl : undefined,
      timeoutMs: this.requestTimeoutMs,
      now: this.now,
      embeddedApi: this.embeddedApi,
      embeddedRequestFn: this.embeddedRequestFn
    });
  }

  async startQrLogin(bridgeBaseUrl?: string | null): Promise<NeteaseQrLoginSession> {
    const resolvedBaseUrl = this.resolveBridgeBaseUrl(bridgeBaseUrl);
    const transport = this.transportFor(resolvedBaseUrl);

    const keyResult = await transport.send({
      path: '/login/qr/key',
      timeoutMessage: '网易云二维码 key 请求超时'
    });

    if (keyResult.status < 200 || keyResult.status >= 300) {
      throw new Error(`网易云二维码 key 申请失败（HTTP ${String(keyResult.status)}）`);
    }

    const keyPayload = parseJsonObject<QrKeyPayload>(
      keyResult.json,
      '网易云二维码 key 响应格式异常'
    );
    const unikey = keyPayload.data?.unikey;
    if (!isNeteaseUnikey(unikey)) {
      throw new Error('网易云未返回有效的 unikey');
    }

    const createResult = await transport.send({
      path: '/login/qr/create',
      query: { key: unikey.trim(), qrimg: 'true' },
      timeoutMessage: '网易云二维码生成请求超时'
    });

    if (createResult.status < 200 || createResult.status >= 300) {
      throw new Error(`网易云二维码生成失败（HTTP ${String(createResult.status)}）`);
    }

    const createPayload = parseJsonObject<QrCreatePayload>(
      createResult.json,
      '网易云二维码生成响应格式异常'
    );
    const rawQrUrl =
      typeof createPayload.data?.qrurl === 'string' ? createPayload.data.qrurl.trim() : '';
    const rawQrImg =
      typeof createPayload.data?.qrimg === 'string' ? createPayload.data.qrimg.trim() : '';

    if (rawQrUrl.length === 0 && rawQrImg.length === 0) {
      throw new Error('网易云未返回二维码地址或图片');
    }

    const createdAt = this.now();
    return {
      sessionId: randomUUID(),
      unikey: unikey.trim(),
      bridgeBaseUrl: resolvedBaseUrl,
      qrUrl: rawQrUrl.length > 0 ? rawQrUrl : null,
      qrImageDataUrl:
        rawQrImg.length > 0
          ? rawQrImg.startsWith('data:image/')
            ? rawQrImg
            : `data:image/png;base64,${rawQrImg}`
          : null,
      createdAt,
      expiresAt: createdAt + this.qrTtlMs,
      cooldownUntil: 0
    };
  }

  async pollQrLogin(session: NeteaseQrLoginSession): Promise<NeteaseQrPollResult> {
    if (this.inFlightPolls.has(session.sessionId)) {
      return {
        status: 'waiting',
        message: '扫码状态确认中，请勿重复轮询',
        retryAfterMs: 1_000,
        cooling: true
      };
    }

    const currentTime = this.now();
    if (currentTime >= session.expiresAt) {
      return { status: 'expired', message: '二维码已过期，请重新生成' };
    }

    if (session.cooldownUntil > currentTime) {
      return {
        status: 'waiting',
        message: '网易云扫码触发限流冷却中，请稍后重试',
        retryAfterMs: session.cooldownUntil - currentTime,
        cooling: true
      };
    }

    const work = this.executePoll(session, currentTime).finally(() => {
      this.inFlightPolls.delete(session.sessionId);
    });
    this.inFlightPolls.set(session.sessionId, work);
    return work;
  }

  private async executePoll(
    session: NeteaseQrLoginSession,
    currentTime: number
  ): Promise<NeteaseQrPollResult> {
    const transport = this.transportFor(session.bridgeBaseUrl);

    let result: Awaited<ReturnType<NeteaseTransport['send']>>;
    try {
      result = await transport.send({
        path: '/login/qr/check',
        query: { key: session.unikey },
        timeoutMessage: '网易云扫码状态查询超时'
      });
    } catch {
      return {
        status: 'failed',
        message: '网易云扫码状态查询失败或超时'
      };
    }

    const payloadCode =
      result.json && typeof result.json === 'object' && !Array.isArray(result.json)
        ? (result.json as { code?: unknown }).code
        : undefined;
    if (result.status === 429 || payloadCode === 429 || payloadCode === -460) {
      const retryAfterMs = parseRetryAfterMs(result.retryAfter, this.rateLimitCooldownMs);
      session.cooldownUntil = currentTime + retryAfterMs;
      return {
        status: 'waiting',
        message: '网易云扫码请求触发限流，已进入冷却期',
        retryAfterMs,
        cooling: true
      };
    }

    if (result.status < 200 || result.status >= 300) {
      return {
        status: 'failed',
        message: `网易云扫码轮询失败（HTTP ${String(result.status)}）`
      };
    }

    let payload: QrCheckPayload;
    try {
      payload = parseJsonObject<QrCheckPayload>(result.json, '网易云扫码状态响应格式异常');
    } catch {
      return {
        status: 'failed',
        message: '网易云扫码状态响应格式异常'
      };
    }

    const code = typeof payload.code === 'number' ? payload.code : Number.NaN;
    if (code === 800) {
      return { status: 'expired', message: '二维码已过期，请重新生成' };
    }
    if (code === 801) {
      return { status: 'waiting', message: '等待扫码中' };
    }
    if (code === 802) {
      return { status: 'scanned', message: '已扫码，请在网易云音乐 App 中确认登录' };
    }
    if (code !== 803) {
      return {
        status: 'failed',
        message: Number.isFinite(code)
          ? `网易云扫码登录失败（code=${String(code)}）`
          : '网易云扫码响应缺少有效状态码'
      };
    }

    const bodyCookie = typeof payload.cookie === 'string' ? payload.cookie.trim() : '';
    const cookie = hasMusicUCookie(bodyCookie)
      ? bodyCookie
      : extractCookieFromSetCookieHeaders(result.setCookie);

    if (!hasMusicUCookie(cookie)) {
      return {
        status: 'failed',
        message: '网易云扫码已确认，但未收到有效 MUSIC_U 会话凭据'
      };
    }

    return {
      status: 'confirmed',
      message: '登录成功',
      cookie,
      bridgeBaseUrl: session.bridgeBaseUrl
    };
  }
}
