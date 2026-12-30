import { randomUUID } from 'node:crypto';
import {
  applyQqSetCookieHeaders,
  buildQqCookieString,
  extractQqCookieFields,
  formatCookieJar,
  readSetCookieHeaders,
  type QqCredentials
} from './credentials.js';

export const DEFAULT_QQ_QR_BASE_URL = 'https://ssl.ptlogin2.qq.com';
export const DEFAULT_QQ_QR_MIN_POLL_INTERVAL_MS = 2_000;
export const DEFAULT_QQ_QR_TTL_MS = 2 * 60_000;
export const DEFAULT_QQ_QR_TIMEOUT_MS = 10_000;
const QQ_QR_DESKTOP_USER_AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/135.0.0.0 Safari/537.36';
const QQ_QR_ACCEPT_LANGUAGE = 'zh-CN,zh;q=0.9';

export interface QqQrLoginSession {
  sessionId: string;
  qrsig: string;
  qrImageDataUrl: string | null;
  qrUrl: string | null;
  jar: Map<string, string>;
  createdAt: number;
  expiresAt: number;
  lastPolledAt: number;
}

export type QqQrPollResult =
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
      credentials: QqCredentials;
    }
  | {
      status: 'expired';
      message: string;
    }
  | {
      status: 'failed';
      message: string;
    };

export interface QqQrLoginOptions {
  fetchImpl?: typeof fetch;
  baseUrl?: string;
  minPollIntervalMs?: number;
  timeoutMs?: number;
  now?: () => number;
}

interface QqQrPollJsonPayload {
  code?: unknown;
  status?: unknown;
  nickname?: unknown;
  uin?: unknown;
  qmKeyst?: unknown;
  qqmusic_key?: unknown;
  cookie?: unknown;
}

/**
 * 标准 ptlogin hash33 算法，仅用于从 qrsig 计算 ptqrtoken 参数。
 */
function computePtQrToken(qrsig: string): string {
  let e = 0;
  for (let i = 0; i < qrsig.length; i += 1) {
    e += (e << 5) + qrsig.charCodeAt(i);
  }
  return String(e & 2147483647);
}

function isAbortError(error: unknown): boolean {
  if (!(error instanceof Error)) {
    return false;
  }
  return error.name === 'AbortError' || error.name === 'TimeoutError';
}

/**
 * QQ 音乐 Web 扫码只读登录客户端（支持注入 mock baseUrl / fetchImpl / timeoutMs）。
 * 纪律：
 * - 并发轮询同一会话返回 waiting（cooling: true），绝不重复落盘；
 * - 全程使用统一 AbortController 超时（覆盖请求与响应体读取）；
 * - 任何返回消息与异常绝不包含 qrsig、qm_keyst、uin 或 Cookie 原文。
 */
export class QqQrLoginClient {
  private readonly fetchImpl: typeof fetch;
  private readonly baseUrl: string;
  private readonly baseHost: string;
  private readonly minPollIntervalMs: number;
  private readonly timeoutMs: number;
  private readonly now: () => number;
  private readonly inFlightPolls = new Map<string, Promise<QqQrPollResult>>();

  constructor(options: QqQrLoginOptions = {}) {
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.baseUrl = (options.baseUrl ?? DEFAULT_QQ_QR_BASE_URL).replace(/\/+$/, '');
    this.baseHost = new URL(this.baseUrl).hostname;
    this.minPollIntervalMs = Math.max(0, options.minPollIntervalMs ?? DEFAULT_QQ_QR_MIN_POLL_INTERVAL_MS);
    this.timeoutMs = Math.max(1, options.timeoutMs ?? DEFAULT_QQ_QR_TIMEOUT_MS);
    this.now = options.now ?? (() => Date.now());
  }

  async startQrLogin(): Promise<QqQrLoginSession> {
    const jar = new Map<string, string>();
    const url = new URL('/ptqrshow', this.baseUrl);
    url.searchParams.set('appid', '716027609');
    url.searchParams.set('e', '2');
    url.searchParams.set('l', 'M');
    url.searchParams.set('s', '3');
    url.searchParams.set('d', '72');
    url.searchParams.set('v', '4');
    url.searchParams.set('daid', '383');
    url.searchParams.set('pt_3rd_aid', '100497308');

    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort();
    }, this.timeoutMs);

    try {
      const response = await this.fetchImpl(url.toString(), {
        method: 'GET',
        headers: {
          Referer: 'https://y.qq.com/',
          'User-Agent': QQ_QR_DESKTOP_USER_AGENT,
          'Accept-Language': QQ_QR_ACCEPT_LANGUAGE
        },
        signal: controller.signal
      });
      applyQqSetCookieHeaders(jar, readSetCookieHeaders(response.headers), url, this.baseHost);

      if (!response.ok) {
        throw new Error(`QQ 音乐二维码获取失败（HTTP ${String(response.status)}）`);
      }

      const contentType = (response.headers.get('content-type') ?? '').toLowerCase();
      let qrImageDataUrl: string | null = null;
      let qrUrl: string | null = null;

      if (contentType.includes('application/json')) {
        const raw = (await response.json()) as {
          qrsig?: unknown;
          qrUrl?: unknown;
          qrImageDataUrl?: unknown;
        };
        if (typeof raw.qrsig === 'string' && raw.qrsig.trim().length > 0 && !jar.has('qrsig')) {
          jar.set('qrsig', raw.qrsig.trim());
        }
        if (typeof raw.qrUrl === 'string' && raw.qrUrl.trim().length > 0) {
          qrUrl = raw.qrUrl.trim();
        }
        if (typeof raw.qrImageDataUrl === 'string' && raw.qrImageDataUrl.trim().length > 0) {
          qrImageDataUrl = raw.qrImageDataUrl.trim();
        }
      } else {
        const bytes = new Uint8Array(await response.arrayBuffer());
        if (bytes.byteLength > 0) {
          const base64 = Buffer.from(bytes).toString('base64');
          qrImageDataUrl = `data:image/png;base64,${base64}`;
        }
      }

      const qrsig = jar.get('qrsig') ?? '';
      if (!qrsig) {
        throw new Error('QQ 音乐二维码响应缺少有效会话标识');
      }

      const createdAt = this.now();
      return {
        sessionId: randomUUID(),
        qrsig,
        qrImageDataUrl,
        qrUrl,
        jar,
        createdAt,
        expiresAt: createdAt + DEFAULT_QQ_QR_TTL_MS,
        lastPolledAt: 0
      };
    } catch (error) {
      if (isAbortError(error)) {
        throw new Error('QQ 音乐二维码请求超时');
      }
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  async pollQrLogin(session: QqQrLoginSession): Promise<QqQrPollResult> {
    if (this.inFlightPolls.has(session.sessionId)) {
      return {
        status: 'waiting',
        message: '扫码状态确认中，请勿重复轮询',
        retryAfterMs: Math.max(1_000, this.minPollIntervalMs),
        cooling: true
      };
    }

    const currentTime = this.now();
    if (currentTime >= session.expiresAt) {
      return { status: 'expired', message: '二维码已过期，请重新生成' };
    }

    if (session.lastPolledAt > 0 && currentTime - session.lastPolledAt < this.minPollIntervalMs) {
      return {
        status: 'waiting',
        message: '距离上次轮询间隔不足，请稍后再试',
        retryAfterMs: this.minPollIntervalMs - (currentTime - session.lastPolledAt),
        cooling: true
      };
    }

    session.lastPolledAt = currentTime;
    const pollPromise = this.executePoll(session).finally(() => {
      this.inFlightPolls.delete(session.sessionId);
    });
    this.inFlightPolls.set(session.sessionId, pollPromise);
    return pollPromise;
  }

  private async executePoll(session: QqQrLoginSession): Promise<QqQrPollResult> {
    const url = new URL('/ptqrlogin', this.baseUrl);
    url.searchParams.set('u1', 'https://y.qq.com/');
    url.searchParams.set('ptqrtoken', computePtQrToken(session.qrsig));
    url.searchParams.set('ptredirect', '0');
    url.searchParams.set('h', '1');
    url.searchParams.set('t', '1');
    url.searchParams.set('g', '1');
    url.searchParams.set('from_ui', '1');
    url.searchParams.set('ptlang', '2052');
    url.searchParams.set('action', `0-0-${String(this.now())}`);
    url.searchParams.set('js_ver', '21091716');
    url.searchParams.set('js_type', '1');
    url.searchParams.set('pt_uistyle', '40');
    url.searchParams.set('aid', '716027609');
    url.searchParams.set('daid', '383');
    url.searchParams.set('pt_3rd_aid', '100497308');

    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort();
    }, this.timeoutMs);

    try {
      const response = await this.fetchImpl(url.toString(), {
        method: 'GET',
        headers: {
          Accept: 'application/json, text/plain',
          Cookie: formatCookieJar(session.jar),
          Referer: 'https://y.qq.com/',
          'User-Agent': QQ_QR_DESKTOP_USER_AGENT,
          'Accept-Language': QQ_QR_ACCEPT_LANGUAGE
        },
        signal: controller.signal
      });
      applyQqSetCookieHeaders(session.jar, readSetCookieHeaders(response.headers), url, this.baseHost);

      if (response.status === 429) {
        return {
          status: 'waiting',
          message: 'QQ 音乐扫码触发限流，请稍后重试',
          retryAfterMs: 5_000,
          cooling: true
        };
      }

      if (!response.ok) {
        return {
          status: 'failed',
          message: `QQ 音乐扫码轮询失败（HTTP ${String(response.status)}）`
        };
      }

      const contentType = (response.headers.get('content-type') ?? '').toLowerCase();
      if (contentType.includes('application/json')) {
        const rawText = await response.text();
        let payload: QqQrPollJsonPayload;
        try {
          payload = JSON.parse(rawText) as QqQrPollJsonPayload;
        } catch {
          return { status: 'failed', message: 'QQ 音乐扫码轮询响应格式异常' };
        }
        return this.interpretJsonPayload(payload, session.jar);
      }

      const rawText = await response.text();
      return this.interpretPtuiCallback(rawText, session.jar);
    } catch (error) {
      if (isAbortError(error)) {
        return { status: 'failed', message: 'QQ 音乐扫码轮询超时' };
      }
      return { status: 'failed', message: 'QQ 音乐扫码轮询失败' };
    } finally {
      clearTimeout(timer);
    }
  }

  private interpretJsonPayload(
    payload: QqQrPollJsonPayload,
    jar: Map<string, string>
  ): QqQrPollResult {
    const status = typeof payload.status === 'string' ? payload.status.trim().toLowerCase() : '';
    if (status === 'waiting' || payload.code === 66) {
      return { status: 'waiting', message: '等待扫码中' };
    }
    if (status === 'scanned' || payload.code === 67) {
      return { status: 'scanned', message: '已扫码，请在 QQ 音乐 App 确认登录' };
    }
    if (status === 'expired' || payload.code === 65) {
      return { status: 'expired', message: '二维码已过期，请重新生成' };
    }
    if (status === 'confirmed' || payload.code === 0) {
      const cookieFromBody = typeof payload.cookie === 'string' ? payload.cookie.trim() : '';
      const combinedCookie = cookieFromBody || formatCookieJar(jar);
      const extracted = extractQqCookieFields(combinedCookie);
      const uin =
        (typeof payload.uin === 'string' && payload.uin.trim().length > 0
          ? payload.uin.trim()
          : null) ?? extracted.uin;
      const qmKeyst =
        (typeof payload.qmKeyst === 'string' && payload.qmKeyst.trim().length > 0
          ? payload.qmKeyst.trim()
          : null) ??
        (typeof payload.qqmusic_key === 'string' && payload.qqmusic_key.trim().length > 0
          ? payload.qqmusic_key.trim()
          : null) ??
        extracted.qmKeyst;
      if (!uin || !qmKeyst) {
        return { status: 'failed', message: 'QQ 音乐扫码确认成功但缺少有效凭据' };
      }
      const nickname =
        typeof payload.nickname === 'string' && payload.nickname.trim().length > 0
          ? payload.nickname.trim()
          : undefined;
      return {
        status: 'confirmed',
        message: '登录成功',
        credentials: {
          uin,
          qmKeyst,
          cookie: buildQqCookieString({ uin, qmKeyst, cookie: combinedCookie }),
          platformUserId: uin,
          nickname,
          expiresAt: null
        }
      };
    }
    return { status: 'failed', message: 'QQ 音乐扫码状态异常' };
  }

  private interpretPtuiCallback(text: string, jar: Map<string, string>): QqQrPollResult {
    const match = /ptuiCB\((.*)\)/.exec(text);
    if (!match || !match[1]) {
      return { status: 'failed', message: 'QQ 音乐扫码轮询响应格式异常' };
    }
    const parts = Array.from(match[1].matchAll(/'([^']*)'/g)).map((m) => m[1] ?? '');
    const code = parts[0] ?? '';
    if (code === '66') {
      return { status: 'waiting', message: '等待扫码中' };
    }
    if (code === '67') {
      return { status: 'scanned', message: '已扫码，请在 QQ 音乐 App 确认登录' };
    }
    if (code === '65') {
      return { status: 'expired', message: '二维码已过期，请重新生成' };
    }
    if (code === '0') {
      const cookie = formatCookieJar(jar);
      const extracted = extractQqCookieFields(cookie);
      if (!extracted.uin || !extracted.qmKeyst) {
        return { status: 'failed', message: 'QQ 音乐扫码确认成功但未捕获完整凭据' };
      }
      const nickname = parts[5] && parts[5].trim().length > 0 ? parts[5].trim() : undefined;
      return {
        status: 'confirmed',
        message: '登录成功',
        credentials: {
          uin: extracted.uin,
          qmKeyst: extracted.qmKeyst,
          cookie: buildQqCookieString({
            uin: extracted.uin,
            qmKeyst: extracted.qmKeyst,
            cookie
          }),
          platformUserId: extracted.uin,
          nickname,
          expiresAt: null
        }
      };
    }
    return { status: 'failed', message: 'QQ 音乐扫码登录失败' };
  }
}
