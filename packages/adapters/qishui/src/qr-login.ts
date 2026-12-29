import { createHash, randomUUID } from 'node:crypto';
import { DomainError } from '../../../core/src/index.js';
import {
  applySetCookieHeaders,
  extractSessionIdFromCookie,
  formatCookieJar,
  generateDeviceIdentity,
  loadOrCreateQishuiDeviceIdentity,
  readSetCookieHeaders,
  type QishuiCredentials,
  type QishuiDeviceIdentity
} from './credentials.js';

export const DEFAULT_QISHUI_BASE_URL = 'https://api.qishui.com';
export const DEFAULT_MIN_POLL_INTERVAL_MS = 4_000;
export const DEFAULT_RATE_LIMIT_COOLDOWN_MS = 60_000;
export const DEFAULT_QR_TTL_MS = 3 * 60_000;
export const QISHUI_CLIENT_VERSION_CODE = '3.5.2';
export const QISHUI_DEVICE_PLATFORM = 'PC';
export const QISHUI_PASSPORT_JSSDK_VERSION = '2.4.13';
export const QISHUI_PASSPORT_USER_AGENT = 'LunaPC/3.0.0(290101097)';
const QISHUI_P_ZT = '3.3.5';
const QISHUI_P_VER = '1.0.29';
const QISHUI_P_BD = '1.0.0.41';
const QISHUI_REQUEST_HOST = 'app://resources';
const QISHUI_ACCOUNT_SDK_SOURCE_INFO = '00';

const ALLOWED_REDIRECT_HOSTS = new Set([
  'api.qishui.com',
  'bff-pc.qishui.com',
  'auth.zijieapi.com'
]);

const MAX_REDIRECT_HOPS = 6;
const CANCELLED_STATUSES = new Set(['cancelled', 'canceled', 'rejected', 'refused', 'cancel']);

export interface QrLoginSession {
  sessionId: string;
  token: string;
  qrUrl: string | null;
  qrImageDataUrl: string | null;
  isFrontier: boolean;
  device: QishuiDeviceIdentity;
  jar: Map<string, string>;
  createdAt: number;
  expiresAt: number;
  lastPolledAt: number;
  cooldownUntil: number;
}

export type QrPollResult =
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
      credentials: QishuiCredentials;
    }
  | {
      status: 'cancelled';
      message: string;
    }
  | {
      status: 'expired';
      message: string;
    }
  | {
      status: 'failed';
      message: string;
    };

export interface QishuiQrLoginOptions {
  fetchImpl?: typeof fetch;
  baseUrl?: string;
  /** 测试/本地回环时允许的额外跳转主机名 */
  allowedRedirectHosts?: string[];
  /** 外部注入的设备身份，用于持久化复用 */
  deviceIdentity?: QishuiDeviceIdentity;
  /** 可选本机持久化目录（自动读写 `<dataDir>/qishui-device.json`，权限 0600） */
  dataDir?: string;
  minPollIntervalMs?: number;
  rateLimitCooldownMs?: number;
  now?: () => number;
}

interface QrStartPayload {
  message?: unknown;
  data?: {
    token?: unknown;
    error_code?: unknown;
    description?: unknown;
    expire_time?: unknown;
    is_frontier?: unknown;
    qrcode_index_url?: unknown;
    qrcode?: unknown;
  };
}

interface QrCheckPayload {
  message?: unknown;
  data?: {
    status?: unknown;
    error_code?: unknown;
    redirect_url?: unknown;
  };
}

function applyPassportQueryParams(
  url: URL,
  device: QishuiDeviceIdentity,
  bizTraceId: string
): void {
  url.searchParams.set('passport_jssdk_version', QISHUI_PASSPORT_JSSDK_VERSION);
  url.searchParams.set('passport_jssdk_type', 'normal');
  url.searchParams.set('is_from_ttaccountsdk', '1');
  url.searchParams.set('aid', device.aid);
  url.searchParams.set('language', 'zh');
  url.searchParams.set('account_sdk_source', 'web');
  url.searchParams.set('p_js_v', QISHUI_PASSPORT_JSSDK_VERSION);
  url.searchParams.set('p_js_t', 'pro');
  url.searchParams.set('p_zt', QISHUI_P_ZT);
  url.searchParams.set('p_ver', QISHUI_P_VER);
  url.searchParams.set('request_host', QISHUI_REQUEST_HOST);
  url.searchParams.set('p_bd', QISHUI_P_BD);
  url.searchParams.set('biz_trace_id', bizTraceId);
  url.searchParams.set('is_new_login', '1');
  url.searchParams.set('is_from_iesaccountsaas', '1');
  url.searchParams.set('device_id', device.deviceId);
  url.searchParams.set('install_id', device.installId);
  url.searchParams.set('did', device.deviceId);
  url.searchParams.set('iid', device.installId);
  url.searchParams.set('device_platform', QISHUI_DEVICE_PLATFORM);
  url.searchParams.set('version_code', QISHUI_CLIENT_VERSION_CODE);
  url.searchParams.set('account_sdk_source_info', QISHUI_ACCOUNT_SDK_SOURCE_INFO);
  if (device.msToken) {
    url.searchParams.set('msToken', device.msToken);
  }
}

function buildPassportHeaders(
  device: QishuiDeviceIdentity,
  bizTraceId: string,
  extra: Record<string, string> = {}
): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: 'application/json, text/javascript',
    'User-Agent': QISHUI_PASSPORT_USER_AGENT,
    'x-tt-passport-trace-id': bizTraceId,
    ...extra
  };
  if (device.verifyPortraitId) {
    headers['x-tt-passport-verify-portrait'] = device.verifyPortraitId;
  }
  return headers;
}

function computeSsStub(body: string): string {
  return createHash('md5').update(body, 'utf8').digest('hex').toUpperCase();
}

/**
 * 脱敏汽水扫码错误摘要：仅保留合法整数错误码与固定枚举原因，
 * 严禁透传上游原始文本、Cookie、Token 或 SessionId。
 */
function formatQrStartErrorMessage(rawErrorCode: unknown, rawDescription: unknown): string {
  const numericCode =
    typeof rawErrorCode === 'number' || typeof rawErrorCode === 'string'
      ? Number(rawErrorCode)
      : Number.NaN;
  const safeCode =
    Number.isSafeInteger(numericCode) && numericCode !== 0 ? numericCode : null;
  const desc = typeof rawDescription === 'string' ? rawDescription.slice(0, 160) : '';

  let summary = '上游拒绝二维码创建请求';
  if (safeCode === 4031 || /版本过低/.test(desc)) {
    summary = '客户端版本过低，请更新汽水客户端参数';
  } else if (safeCode === 7 || /频繁/.test(desc)) {
    summary = '请求过于频繁，请稍后重试';
  } else if (/参数错误|参数无效/.test(desc)) {
    summary = '请求参数无效';
  } else if (/系统繁忙|服务繁忙/.test(desc)) {
    summary = '服务繁忙，请稍后重试';
  }

  return safeCode !== null
    ? `汽水二维码创建被拒绝（error_code=${String(safeCode)}）：${summary}`
    : `汽水二维码创建被拒绝：${summary}`;
}

function isAllowedHost(hostname: string, allowed: Set<string>, baseHost: string): boolean {
  return hostname === baseHost || allowed.has(hostname);
}

/**
 * 汽水音乐扫码登录客户端（纯只读登录态获取，支持注入 fetch 离线测试）。
 * 核心纪律：
 * - 遵守 6 秒最小轮询间隔与 error_code=7 冷却窗口；
 * - 同一会话防并发重入，避免重复确认；
 * - 手动跟随跳转链并采集每跳 Set-Cookie，即使终点返回 404 也不丢失 sessionid；
 * - 识别 cancelled / canceled / rejected 终态；
 * - 任何返回消息与错误绝不包含 sessionid 或 Cookie。
 */
export class QishuiQrLoginClient {
  private readonly fetchImpl: typeof fetch;
  private readonly baseUrl: string;
  private readonly baseHost: string;
  private readonly allowedHosts: Set<string>;
  private readonly deviceIdentity: QishuiDeviceIdentity | undefined;
  private readonly dataDir: string | undefined;
  private cachedDevice: QishuiDeviceIdentity | undefined;
  private readonly minPollIntervalMs: number;
  private readonly rateLimitCooldownMs: number;
  private readonly now: () => number;
  private readonly inFlightPolls = new Map<string, Promise<QrPollResult>>();

  constructor(options: QishuiQrLoginOptions = {}) {
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.baseUrl = (options.baseUrl ?? DEFAULT_QISHUI_BASE_URL).replace(/\/+$/, '');
    this.baseHost = new URL(this.baseUrl).hostname;
    this.allowedHosts = new Set([
      ...ALLOWED_REDIRECT_HOSTS,
      this.baseHost,
      ...(options.allowedRedirectHosts ?? [])
    ]);
    this.deviceIdentity = options.deviceIdentity;
    this.dataDir = options.dataDir;
    this.minPollIntervalMs = options.minPollIntervalMs ?? DEFAULT_MIN_POLL_INTERVAL_MS;
    this.rateLimitCooldownMs = options.rateLimitCooldownMs ?? DEFAULT_RATE_LIMIT_COOLDOWN_MS;
    this.now = options.now ?? (() => Date.now());
  }

  async startQrLogin(existingDevice?: QishuiDeviceIdentity): Promise<QrLoginSession> {
    const device =
      existingDevice ??
      this.deviceIdentity ??
      (this.dataDir
        ? (this.cachedDevice ??= loadOrCreateQishuiDeviceIdentity(this.dataDir))
        : generateDeviceIdentity());
    const bizTraceId = randomUUID();
    const jar = new Map<string, string>();
    const url = new URL('/passport/web/get_qrcode/', this.baseUrl);
    applyPassportQueryParams(url, device, bizTraceId);
    url.searchParams.set('next', this.baseUrl);
    url.searchParams.set('need_logo', 'false');
    url.searchParams.set('need_short_url', 'false');

    const response = await this.fetchImpl(url.toString(), {
      method: 'GET',
      headers: buildPassportHeaders(device, bizTraceId)
    });
    applySetCookieHeaders(jar, readSetCookieHeaders(response.headers), url, this.baseHost);

    if (!response.ok) {
      throw new DomainError(
        'UPSTREAM_ERROR',
        `汽水二维码创建失败（HTTP ${String(response.status)}）`
      );
    }

    let payload: QrStartPayload;
    try {
      payload = (await response.json()) as QrStartPayload;
    } catch {
      throw new DomainError('UPSTREAM_ERROR', '汽水二维码创建响应格式异常');
    }

    const data = payload.data ?? {};
    const token = typeof data.token === 'string' ? data.token.trim() : '';
    const errorCode = Number(data.error_code ?? 0);
    if (payload.message !== 'success' || errorCode !== 0 || token.length === 0) {
      throw new DomainError(
        'UPSTREAM_ERROR',
        formatQrStartErrorMessage(data.error_code, data.description)
      );
    }

    const createdAt = this.now();
    const rawExpire = Number(data.expire_time ?? 0);
    const expiresAt =
      Number.isFinite(rawExpire) && rawExpire > 1e12
        ? rawExpire
        : Number.isFinite(rawExpire) && rawExpire > 1e9
          ? rawExpire * 1000
          : createdAt + DEFAULT_QR_TTL_MS;

    const rawQrUrl = typeof data.qrcode_index_url === 'string' ? data.qrcode_index_url.trim() : '';
    const qrUrl = rawQrUrl.length > 0 ? rawQrUrl : null;
    let qrImageDataUrl: string | null = null;
    if (typeof data.qrcode === 'string' && data.qrcode.trim().length > 0) {
      const val = data.qrcode.trim();
      qrImageDataUrl = val.startsWith('data:image/') ? val : `data:image/png;base64,${val}`;
    }

    return {
      sessionId: randomUUID(),
      token,
      qrUrl,
      qrImageDataUrl,
      isFrontier: data.is_frontier !== false,
      device,
      jar,
      createdAt,
      expiresAt,
      lastPolledAt: 0,
      cooldownUntil: 0
    };
  }

  async pollQrLogin(session: QrLoginSession): Promise<QrPollResult> {
    if (this.inFlightPolls.has(session.sessionId)) {
      return {
        status: 'waiting',
        message: '扫码状态确认中，请勿重复轮询',
        retryAfterMs: Math.max(1_000, this.minPollIntervalMs),
        cooling: false
      };
    }

    const currentTime = this.now();

    if (currentTime >= session.expiresAt) {
      return { status: 'expired', message: '二维码已过期，请重新生成' };
    }

    if (session.cooldownUntil > currentTime) {
      const retryAfterMs = session.cooldownUntil - currentTime;
      return {
        status: 'waiting',
        message: '汽水扫码触发限流冷却中，暂缓轮询上游',
        retryAfterMs,
        cooling: true
      };
    }

    if (session.lastPolledAt > 0 && currentTime - session.lastPolledAt < this.minPollIntervalMs) {
      const retryAfterMs = this.minPollIntervalMs - (currentTime - session.lastPolledAt);
      return {
        status: 'waiting',
        message: '等待扫码中',
        retryAfterMs,
        cooling: false
      };
    }

    session.lastPolledAt = currentTime;
    const pollPromise = this.executePoll(session, currentTime).finally(() => {
      this.inFlightPolls.delete(session.sessionId);
    });
    this.inFlightPolls.set(session.sessionId, pollPromise);
    return pollPromise;
  }

  private async executePoll(session: QrLoginSession, currentTime: number): Promise<QrPollResult> {
    const bizTraceId = randomUUID();
    const url = new URL('/passport/web/check_qrconnect/', this.baseUrl);
    applyPassportQueryParams(url, session.device, bizTraceId);

    const form = new URLSearchParams({
      need_logo: 'false',
      need_short_url: 'false',
      is_frontier: session.isFrontier ? 'true' : 'false',
      token: session.token,
      is_new_login: '1',
      next: this.baseUrl
    });
    const bodyString = form.toString();

    const headers = buildPassportHeaders(session.device, bizTraceId, {
      'Content-Type': 'application/x-www-form-urlencoded',
      'x-ss-stub': computeSsStub(bodyString)
    });
    const existingCookie = formatCookieJar(session.jar);
    if (existingCookie.length > 0) {
      headers['Cookie'] = existingCookie;
    }

    const response = await this.fetchImpl(url.toString(), {
      method: 'POST',
      headers,
      body: bodyString
    });
    applySetCookieHeaders(session.jar, readSetCookieHeaders(response.headers), url, this.baseHost);

    if (response.status === 429) {
      session.cooldownUntil = currentTime + this.rateLimitCooldownMs;
      return {
        status: 'waiting',
        message: '汽水扫码请求触发 HTTP 429，已进入冷却期',
        retryAfterMs: this.rateLimitCooldownMs,
        cooling: true
      };
    }

    if (!response.ok) {
      return {
        status: 'failed',
        message: `汽水扫码轮询失败（HTTP ${String(response.status)}）`
      };
    }

    let payload: QrCheckPayload;
    try {
      payload = (await response.json()) as QrCheckPayload;
    } catch {
      return {
        status: 'failed',
        message: '汽水扫码轮询响应格式异常'
      };
    }

    const data = payload.data ?? {};
    const errorCode = Number(data.error_code ?? 0);
    const rawStatus =
      typeof data.status === 'string' || typeof data.status === 'number'
        ? String(data.status).trim().toLowerCase()
        : '';

    if (errorCode === 2 || rawStatus === 'expired' || rawStatus === 'expire' || rawStatus === 'timeout') {
      return { status: 'expired', message: '二维码已过期，请重新生成' };
    }

    if (CANCELLED_STATUSES.has(rawStatus)) {
      return { status: 'cancelled', message: '已在汽水音乐 App 取消或拒绝本次登录' };
    }

    if (errorCode === 7) {
      session.cooldownUntil = currentTime + this.rateLimitCooldownMs;
      return {
        status: 'waiting',
        message: '汽水扫码触发风控限流（error_code=7），已进入冷却期',
        retryAfterMs: this.rateLimitCooldownMs,
        cooling: true
      };
    }

    if (errorCode === 2046) {
      return {
        status: 'failed',
        message: '汽水触发了风控二次验证（2046），已固定本机设备指纹，请等待约 1 分钟后点击重新生成二维码再试'
      };
    }

    const redirectUrl = typeof data.redirect_url === 'string' ? data.redirect_url.trim() : '';

    if (rawStatus === 'confirmed' || rawStatus === '3') {
      if (errorCode !== 0 || payload.message !== 'success') {
        return { status: 'failed', message: '汽水扫码确认响应异常' };
      }

      if (redirectUrl.length > 0) {
        const redirectOutcome = await this.followRedirectAndCaptureCookie(redirectUrl, session.jar);
        if (!redirectOutcome.cookie) {
          return {
            status: 'failed',
            message: redirectOutcome.reason ?? '汽水扫码跳转未捕获有效会话凭据'
          };
        }
        const sessionId = extractSessionIdFromCookie(redirectOutcome.cookie);
        if (!sessionId) {
          return { status: 'failed', message: '汽水扫码跳转未捕获有效 sessionid' };
        }
        return {
          status: 'confirmed',
          message: '登录成功',
          credentials: {
            sessionId,
            cookie: redirectOutcome.cookie,
            device: session.device,
            expiresAt: null
          }
        };
      }

      const cookie = formatCookieJar(session.jar);
      const sessionId = extractSessionIdFromCookie(cookie);
      if (!sessionId) {
        return { status: 'failed', message: '汽水扫码已确认，但未收到有效 sessionid' };
      }
      return {
        status: 'confirmed',
        message: '登录成功',
        credentials: {
          sessionId,
          cookie,
          device: session.device,
          expiresAt: null
        }
      };
    }

    if (rawStatus === 'scanned' || rawStatus === '2') {
      return { status: 'scanned', message: '已扫码，请在汽水音乐 App 中确认登录' };
    }

    return { status: 'waiting', message: '等待扫码中' };
  }

  private async followRedirectAndCaptureCookie(
    initialUrl: string,
    jar: Map<string, string>
  ): Promise<{ cookie: string | null; reason?: string }> {
    let currentUrl: URL;
    try {
      currentUrl = new URL(initialUrl, this.baseUrl);
    } catch {
      return { cookie: null, reason: '汽水扫码跳转地址格式无效' };
    }
    const nowMs = this.now();
    for (let hop = 0; hop < MAX_REDIRECT_HOPS; hop += 1) {
      if (!isAllowedHost(currentUrl.hostname, this.allowedHosts, this.baseHost)) {
        return {
          cookie: null,
          reason: `汽水扫码跳转到未授权域名（${currentUrl.hostname}）`
        };
      }

      const isSameOrigin = currentUrl.hostname === this.baseHost;
      const isQishuiSubdomain = currentUrl.hostname.endsWith('.qishui.com');
      const headers: Record<string, string> = {
        'User-Agent': QISHUI_PASSPORT_USER_AGENT
      };
      const cookieHeader = formatCookieJar(jar);
      if ((isSameOrigin || isQishuiSubdomain) && cookieHeader.length > 0) {
        headers['Cookie'] = cookieHeader;
      }

      const response = await this.fetchImpl(currentUrl.toString(), {
        method: 'GET',
        headers,
        redirect: 'manual'
      });

      // 无论状态码是 3xx、2xx 还是 404，都先收集该跳下发的 Set-Cookie
      applySetCookieHeaders(jar, readSetCookieHeaders(response.headers), currentUrl, this.baseHost, nowMs);

      const location = response.headers.get('location');
      if (
        response.status >= 300 &&
        response.status < 400 &&
        location &&
        location.trim().length > 0
      ) {
        try {
          currentUrl = new URL(location.trim(), currentUrl);
        } catch {
          return { cookie: null, reason: '汽水扫码重定向 Location 无效' };
        }
        continue;
      }

      // 即使终点返回 404（如 api.qishui.com 根路径无网页），只要罐子里已捕获有效会话 Cookie 即算成功
      const captured = formatCookieJar(jar);
      if (extractSessionIdFromCookie(captured)) {
        return { cookie: captured };
      }
      const keyNames = Array.from(jar.keys()).slice(0, 12).join(',');
      return {
        cookie: null,
        reason: `汽水扫码跳转终点未捕获有效会话（HTTP ${String(response.status)}，已收键：${keyNames || '无'}）`
      };
    }

    const captured = formatCookieJar(jar);
    if (extractSessionIdFromCookie(captured)) {
      return { cookie: captured };
    }
    return { cookie: null, reason: '汽水扫码重定向次数超限，未捕获有效会话' };
  }
}
