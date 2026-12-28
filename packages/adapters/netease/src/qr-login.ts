import { randomUUID } from 'node:crypto';
import {
  DEFAULT_NETEASE_BRIDGE_URL,
  DEFAULT_RATE_LIMIT_COOLDOWN_MS,
  DEFAULT_REQUEST_TIMEOUT_MS,
  extractCookieFromSetCookieHeaders,
  fetchWithBodyTimeout,
  freshTimestamp,
  hasMusicUCookie,
  isNeteaseUnikey,
  normalizeBridgeBaseUrl,
  readSetCookieHeaders
} from './credentials.js';

export const DEFAULT_NETEASE_QR_TTL_MS = 3 * 60_000;

export interface NeteaseQrLoginSession {
  sessionId: string;
  unikey: string;
  bridgeBaseUrl: string;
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
      bridgeBaseUrl: string;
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
  fetchImpl?: typeof fetch;
  defaultBridgeBaseUrl?: string;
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

function parseJsonObject<T>(bodyText: string, errorMessage: string): T {
  let raw: unknown;
  try {
    raw = JSON.parse(bodyText);
  } catch {
    throw new Error(errorMessage);
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(errorMessage);
  }
  return raw as T;
}

/**
 * 网易云音乐扫码登录客户端（面向本地 api-enhanced 桥，纯只读登录态获取）。
 * 核心纪律：
 * - 兼容标准 UUID unikey；
 * - 并发慢确认防重入，避免重复消费同一会话；
 * - 全程带防缓存 timestamp 与完整响应体超时控制（AbortController）；
 * - 任何返回消息与错误绝不包含 cookie 原文。
 */
export class NeteaseQrLoginClient {
  private readonly fetchImpl: typeof fetch;
  private readonly defaultBridgeBaseUrl: string;
  private readonly requestTimeoutMs: number;
  private readonly rateLimitCooldownMs: number;
  private readonly qrTtlMs: number;
  private readonly now: () => number;
  private readonly inFlightPolls = new Map<string, Promise<NeteaseQrPollResult>>();

  constructor(options: NeteaseQrLoginOptions = {}) {
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.defaultBridgeBaseUrl = normalizeBridgeBaseUrl(
      options.defaultBridgeBaseUrl ?? DEFAULT_NETEASE_BRIDGE_URL
    );
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.rateLimitCooldownMs = options.rateLimitCooldownMs ?? DEFAULT_RATE_LIMIT_COOLDOWN_MS;
    this.qrTtlMs = options.qrTtlMs ?? DEFAULT_NETEASE_QR_TTL_MS;
    this.now = options.now ?? (() => Date.now());
  }

  async startQrLogin(bridgeBaseUrl?: string): Promise<NeteaseQrLoginSession> {
    const resolvedBaseUrl = normalizeBridgeBaseUrl(bridgeBaseUrl ?? this.defaultBridgeBaseUrl);

    const keyUrl = new URL('/login/qr/key', resolvedBaseUrl);
    keyUrl.searchParams.set('timestamp', String(freshTimestamp(this.now)));

    const keyRes = await fetchWithBodyTimeout(
      this.fetchImpl,
      keyUrl.toString(),
      {
        method: 'GET',
        headers: {
          Accept: 'application/json',
          Referer: 'https://music.163.com/',
          'x-apicache-force-fetch': 'true'
        }
      },
      this.requestTimeoutMs,
      '网易云二维码 key 请求超时'
    );

    if (!keyRes.response.ok) {
      throw new Error(`网易云二维码 key 申请失败（HTTP ${String(keyRes.response.status)}）`);
    }

    const keyPayload = parseJsonObject<QrKeyPayload>(
      keyRes.bodyText,
      '网易云二维码 key 响应格式异常'
    );
    const unikey = keyPayload.data?.unikey;
    if (!isNeteaseUnikey(unikey)) {
      throw new Error('网易云未返回有效的 unikey');
    }

    const createUrl = new URL('/login/qr/create', resolvedBaseUrl);
    createUrl.searchParams.set('key', unikey.trim());
    createUrl.searchParams.set('qrimg', 'true');
    createUrl.searchParams.set('timestamp', String(freshTimestamp(this.now)));

    const createRes = await fetchWithBodyTimeout(
      this.fetchImpl,
      createUrl.toString(),
      {
        method: 'GET',
        headers: {
          Accept: 'application/json',
          Referer: 'https://music.163.com/',
          'x-apicache-force-fetch': 'true'
        }
      },
      this.requestTimeoutMs,
      '网易云二维码生成请求超时'
    );

    if (!createRes.response.ok) {
      throw new Error(`网易云二维码生成失败（HTTP ${String(createRes.response.status)}）`);
    }

    const createPayload = parseJsonObject<QrCreatePayload>(
      createRes.bodyText,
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
    const checkUrl = new URL('/login/qr/check', session.bridgeBaseUrl);
    checkUrl.searchParams.set('key', session.unikey);
    checkUrl.searchParams.set('timestamp', String(freshTimestamp(this.now)));

    let res: { response: Response; bodyText: string };
    try {
      res = await fetchWithBodyTimeout(
        this.fetchImpl,
        checkUrl.toString(),
        {
          method: 'GET',
          headers: {
            Accept: 'application/json',
            Referer: 'https://music.163.com/',
            'x-apicache-force-fetch': 'true'
          }
        },
        this.requestTimeoutMs,
        '网易云扫码状态查询超时'
      );
    } catch {
      return {
        status: 'failed',
        message: '网易云扫码状态查询失败或超时'
      };
    }

    if (res.response.status === 429) {
      session.cooldownUntil = currentTime + this.rateLimitCooldownMs;
      return {
        status: 'waiting',
        message: '网易云扫码请求触发 HTTP 429，已进入冷却期',
        retryAfterMs: this.rateLimitCooldownMs,
        cooling: true
      };
    }

    if (!res.response.ok) {
      return {
        status: 'failed',
        message: `网易云扫码轮询失败（HTTP ${String(res.response.status)}）`
      };
    }

    let payload: QrCheckPayload;
    try {
      payload = parseJsonObject<QrCheckPayload>(res.bodyText, '网易云扫码状态响应格式异常');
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
      : extractCookieFromSetCookieHeaders(readSetCookieHeaders(res.response.headers));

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
