import { AsyncLocalStorage } from 'node:async_hooks';
import { existsSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DomainError } from '../../../core/src/index.js';
import {
  DEFAULT_NETEASE_BRIDGE_URL,
  DEFAULT_REQUEST_TIMEOUT_MS,
  fetchWithBodyTimeout,
  freshTimestamp,
  normalizeBridgeBaseUrl,
  readSetCookieHeaders
} from './credentials.js';

/**
 * Seam：网易云音乐传输层。
 *
 * - 默认使用进程内 {@link EmbeddedNeteaseTransport} 直接调用官方接口（内置 @neteasecloudmusicapienhanced/api），
 *   普通用户无需自建或另启任何 3000 端口连接桥；
 * - 仅当显式配置了自定义 bridgeBaseUrl（或测试注入了 fetchImpl）时，才走 {@link HttpBridgeNeteaseTransport}。
 *
 * 安全边界：任何上游异常、401/301 过期、429/-460 限流与网络错误都必须脱敏映射为
 * DomainError / AuthExpiredError / RateLimitedError，绝不在日志或错误消息中泄露 MUSIC_U / Cookie。
 */

export type NeteaseTransportKind = 'embedded' | 'http-bridge';

export interface NeteaseTransportRequest {
  /** 与 api-enhanced HTTP 路由一致的路径，如 `/login/status` */
  path: string;
  query?: Record<string, string>;
  cookie?: string | null;
  /** 超时场景下的脱敏提示文案 */
  timeoutMessage?: string;
}

export interface NeteaseTransportResult {
  status: number;
  /** 已解析的 JSON 负载；解析失败或非对象时为 null */
  json: unknown;
  /** 响应 Set-Cookie 头（HTTP 桥）或上游返回的 cookie 数组（内置传输） */
  setCookie: string[];
  retryAfter: string | null;
}

export interface NeteaseTransport {
  readonly kind: NeteaseTransportKind;
  send(request: NeteaseTransportRequest): Promise<NeteaseTransportResult>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/* ------------------------------------------------------------------ *
 * 敏感信息脱敏（内置库会在异常路径 console.log 整个 answer，可能携带 Cookie）
 * ------------------------------------------------------------------ */

const REDACTED = '[REDACTED]';
const SENSITIVE_COOKIE_NAMES = [
  'MUSIC_U',
  'MUSIC_A',
  'MUSIC_R_T',
  '__csrf',
  '__remember_me',
  'NMTID',
  'NMCID',
  '__nmc'
];
const SENSITIVE_COOKIE_PATTERN = new RegExp(
  `((?:${SENSITIVE_COOKIE_NAMES.join('|')})=)[^;\\s"'\\]}]+`,
  'gi'
);

function collectSecrets(cookie: string | null | undefined): string[] {
  if (!cookie) {
    return [];
  }
  const secrets = new Set<string>();
  const trimmed = cookie.trim();
  if (trimmed.length >= 4) {
    secrets.add(trimmed);
  }
  for (const rawPart of trimmed.split(';')) {
    const part = rawPart.trim();
    const eqIndex = part.indexOf('=');
    if (eqIndex <= 0) {
      continue;
    }
    const value = part.slice(eqIndex + 1).trim();
    if (value.length >= 4) {
      secrets.add(value);
    }
  }
  return [...secrets];
}

function redactText(text: string, secrets: readonly string[]): string {
  let output = text;
  for (const secret of secrets) {
    output = output.split(secret).join(REDACTED);
  }
  return output.replace(SENSITIVE_COOKIE_PATTERN, `$1${REDACTED}`);
}

function redactLogArg(value: unknown, secrets: readonly string[]): string {
  if (typeof value === 'string') {
    return redactText(value, secrets);
  }
  let text: string;
  try {
    text = JSON.stringify(value) ?? String(value);
  } catch {
    text = '[无法序列化的日志对象]';
  }
  return redactText(text, secrets);
}

const GUARDED_CONSOLE_METHODS = ['log', 'info', 'warn', 'error', 'debug'] as const;
type GuardedConsoleMethod = (typeof GUARDED_CONSOLE_METHODS)[number];

let guardDepth = 0;
let guardOriginals: Map<GuardedConsoleMethod, unknown> | null = null;
const activeSecrets = new Set<string>();

function installConsoleGuard(): void {
  const originals = new Map<GuardedConsoleMethod, unknown>();
  const consoleRecord = console as unknown as Record<string, unknown>;
  for (const method of GUARDED_CONSOLE_METHODS) {
    const original = consoleRecord[method];
    originals.set(method, original);
    const patched = (...args: unknown[]): void => {
      const target = originals.get(method);
      if (typeof target !== 'function') {
        return;
      }
      const secrets = [...activeSecrets];
      const safeArgs = args.map((arg) => redactLogArg(arg, secrets));
      (target as (...values: unknown[]) => void)(...safeArgs);
    };
    consoleRecord[method] = patched;
  }
  guardOriginals = originals;
}

function restoreConsoleGuard(): void {
  if (!guardOriginals) {
    return;
  }
  const consoleRecord = console as unknown as Record<string, unknown>;
  for (const [method, original] of guardOriginals) {
    consoleRecord[method] = original;
  }
  guardOriginals = null;
}

/**
 * 在内置库调用期间临时接管 console 输出并做 Cookie 脱敏，结束后完整还原。
 * 并发安全：使用深度计数，仅最外层安装 / 还原，且脱敏密钥集合随调用叠加。
 */
async function withRedactedConsole<T>(secrets: readonly string[], run: () => Promise<T>): Promise<T> {
  for (const secret of secrets) {
    activeSecrets.add(secret);
  }
  guardDepth += 1;
  if (guardDepth === 1) {
    installConsoleGuard();
  }
  try {
    return await run();
  } finally {
    for (const secret of secrets) {
      activeSecrets.delete(secret);
    }
    guardDepth -= 1;
    if (guardDepth <= 0) {
      guardDepth = 0;
      restoreConsoleGuard();
    }
  }
}

/* ------------------------------------------------------------------ *
 * HTTP 桥传输（仅在用户显式配置自定义 bridgeBaseUrl 或测试注入 fetchImpl 时使用）
 * ------------------------------------------------------------------ */

export interface HttpBridgeNeteaseTransportOptions {
  bridgeBaseUrl: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  now?: () => number;
}

export const NETEASE_DESKTOP_USER_AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/135.0.0.0 Safari/537.36';
export const NETEASE_ACCEPT_LANGUAGE = 'zh-CN,zh;q=0.9';

export class HttpBridgeNeteaseTransport implements NeteaseTransport {
  readonly kind = 'http-bridge' as const;

  private readonly bridgeBaseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly now: () => number;

  constructor(options: HttpBridgeNeteaseTransportOptions) {
    this.bridgeBaseUrl = normalizeBridgeBaseUrl(options.bridgeBaseUrl);
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.now = options.now ?? (() => Date.now());
  }

  async send(request: NeteaseTransportRequest): Promise<NeteaseTransportResult> {
    const url = new URL(request.path, this.bridgeBaseUrl);
    for (const [key, value] of Object.entries(request.query ?? {})) {
      url.searchParams.set(key, value);
    }
    url.searchParams.set('timestamp', String(freshTimestamp(this.now)));

    const headers: Record<string, string> = {
      Accept: 'application/json',
      Referer: 'https://music.163.com/',
      'User-Agent': NETEASE_DESKTOP_USER_AGENT,
      'Accept-Language': NETEASE_ACCEPT_LANGUAGE,
      'x-apicache-force-fetch': 'true'
    };
    if (request.cookie && request.cookie.trim().length > 0) {
      headers['Cookie'] = request.cookie;
    }

    const { response, bodyText } = await fetchWithBodyTimeout(
      this.fetchImpl,
      url.toString(),
      {
        method: 'GET',
        headers
      },
      this.timeoutMs,
      request.timeoutMessage ?? '网易云桥请求超时'
    );

    let json: unknown = null;
    try {
      json = JSON.parse(bodyText);
    } catch {
      json = null;
    }

    return {
      status: response.status,
      json,
      setCookie: readSetCookieHeaders(response.headers),
      retryAfter: response.headers.get('retry-after')
    };
  }
}

/* ------------------------------------------------------------------ *
 * 进程内内置传输（默认路径，直接调用官方接口）
 * ------------------------------------------------------------------ */

export type NeteaseEmbeddedRequestFn = (
  uri: string,
  data: unknown,
  options: unknown
) => Promise<unknown>;

export type NeteaseEmbeddedApiModule = (
  query: Record<string, unknown>,
  request: NeteaseEmbeddedRequestFn
) => unknown;

export interface NeteaseEmbeddedApi {
  login_status: NeteaseEmbeddedApiModule;
  likelist: NeteaseEmbeddedApiModule;
  user_playlist: NeteaseEmbeddedApiModule;
  playlist_track_all: NeteaseEmbeddedApiModule;
  song_detail: NeteaseEmbeddedApiModule;
  login_qr_key: NeteaseEmbeddedApiModule;
  login_qr_create: NeteaseEmbeddedApiModule;
  login_qr_check: NeteaseEmbeddedApiModule;
}

export type NeteaseEmbeddedApiModuleName = keyof NeteaseEmbeddedApi;

/** 桥路径 → 内置包模块名映射（保持与 HTTP 桥路由一一对应） */
const EMBEDDED_ROUTE_MODULES: Record<string, NeteaseEmbeddedApiModuleName> = {
  '/login/status': 'login_status',
  '/likelist': 'likelist',
  '/user/playlist': 'user_playlist',
  '/playlist/track/all': 'playlist_track_all',
  '/song/detail': 'song_detail',
  '/login/qr/key': 'login_qr_key',
  '/login/qr/create': 'login_qr_create',
  '/login/qr/check': 'login_qr_check'
};

const EMBEDDED_PACKAGE_ROOT = '@neteasecloudmusicapienhanced/api';
const EMBEDDED_MODULE_NAMES: NeteaseEmbeddedApiModuleName[] = [
  'login_status',
  'likelist',
  'user_playlist',
  'playlist_track_all',
  'song_detail',
  'login_qr_key',
  'login_qr_create',
  'login_qr_check'
];

let cachedDefaultApi: NeteaseEmbeddedApi | null = null;
let cachedRequestFn: NeteaseEmbeddedRequestFn | null = null;
let cachedCreateOptionFn: ((query: Record<string, unknown>) => unknown) | null = null;
let axiosInterceptorInstalled = false;

interface UpstreamMetaCapture {
  status: number | null;
  retryAfter: string | null;
  timedOut: boolean;
}

const upstreamMetaStore = new AsyncLocalStorage<UpstreamMetaCapture>();

interface AxiosResponseLike {
  status?: unknown;
  headers?: Record<string, unknown>;
}

interface AxiosInstanceLike {
  interceptors?: {
    response?: {
      use: (
        onFulfilled: (response: AxiosResponseLike) => AxiosResponseLike,
        onRejected: (error: unknown) => Promise<never>
      ) => number;
    };
  };
}

function readHeaderString(headers: Record<string, unknown> | undefined, name: string): string | null {
  if (!headers) {
    return null;
  }
  const direct = headers[name] ?? headers[name.toLowerCase()];
  if (typeof direct === 'string' && direct.trim().length > 0) {
    return direct.trim();
  }
  if (typeof direct === 'number' && Number.isFinite(direct)) {
    return String(direct);
  }
  return null;
}

/**
 * 安装一次 Axios 响应拦截器，在 util/request.js 吞掉真实 HTTP 状态码与 Retry-After 前将其保存到
 * 当前异步上下文（AsyncLocalStorage，并发安全）。
 */
function ensureAxiosMetaInterceptor(): void {
  if (axiosInterceptorInstalled) {
    return;
  }
  const nodeRequire = createRequire(import.meta.url);
  const pkgRequire = createRequire(nodeRequire.resolve(`${EMBEDDED_PACKAGE_ROOT}/util/request.js`));
  const axiosModule = pkgRequire('axios') as { default?: AxiosInstanceLike } & AxiosInstanceLike;
  const axiosInstance = axiosModule.default ?? axiosModule;
  const responseInterceptors = axiosInstance.interceptors?.response;
  if (!responseInterceptors || typeof responseInterceptors.use !== 'function') {
    return;
  }
  responseInterceptors.use(
    (response) => {
      const capture = upstreamMetaStore.getStore();
      if (capture) {
        const ra = readHeaderString(response.headers, 'retry-after');
        if (ra) {
          capture.retryAfter = ra;
        }
      }
      return response;
    },
    (error: unknown) => {
      const capture = upstreamMetaStore.getStore();
      if (capture && error && typeof error === 'object') {
        const resp = (error as { response?: AxiosResponseLike }).response;
        if (resp && typeof resp.status === 'number' && Number.isFinite(resp.status)) {
          capture.status = resp.status;
          const ra = readHeaderString(resp.headers, 'retry-after');
          if (ra) {
            capture.retryAfter = ra;
          }
        } else {
          const code = (error as { code?: unknown }).code;
          const message = (error as { message?: unknown }).message;
          if (
            code === 'ECONNABORTED' ||
            code === 'ETIMEDOUT' ||
            code === 'ERR_CANCELED' ||
            (typeof message === 'string' && /timeout|timed out|aborted/i.test(message))
          ) {
            capture.timedOut = true;
          }
        }
      }
      return Promise.reject(error instanceof Error ? error : new Error('Upstream request failed'));
    }
  );
  axiosInterceptorInstalled = true;
}

/**
 * 内置库在加载 util/request.js 时会同步读取 os.tmpdir()/anonymous_token，
 * 缺失将直接抛错；此处按 main.js 的同样逻辑预先补齐空文件。
 */
function ensureAnonymousTokenFile(): void {
  const tokenPath = join(tmpdir(), 'anonymous_token');
  if (!existsSync(tokenPath)) {
    writeFileSync(tokenPath, '', 'utf-8');
  }
}

function loadDefaultCreateOption(): (query: Record<string, unknown>) => unknown {
  if (cachedCreateOptionFn) {
    return cachedCreateOptionFn;
  }
  const nodeRequire = createRequire(import.meta.url);
  const loaded = nodeRequire(`${EMBEDDED_PACKAGE_ROOT}/util/option.js`) as unknown;
  if (typeof loaded !== 'function') {
    throw new DomainError('UPSTREAM_ERROR', '网易云内置传输层加载失败');
  }
  cachedCreateOptionFn = loaded as (query: Record<string, unknown>) => unknown;
  return cachedCreateOptionFn;
}

function loadDefaultEmbeddedRequest(): NeteaseEmbeddedRequestFn {
  if (cachedRequestFn) {
    return cachedRequestFn;
  }
  ensureAnonymousTokenFile();
  ensureAxiosMetaInterceptor();
  const nodeRequire = createRequire(import.meta.url);
  const loaded = nodeRequire(`${EMBEDDED_PACKAGE_ROOT}/util/request.js`) as unknown;
  if (typeof loaded !== 'function') {
    throw new DomainError('UPSTREAM_ERROR', '网易云内置传输层加载失败');
  }
  cachedRequestFn = loaded as NeteaseEmbeddedRequestFn;
  return cachedRequestFn;
}

/**
 * 绕开 @neteasecloudmusicapienhanced/api/module/login_qr_check.js 中 catch 块引用未定义 result
 * 导致 429/网络异常被吞成 ReferenceError 的上游缺陷，直接调用同一 request 通道。
 */
const safeLoginQrCheckModule: NeteaseEmbeddedApiModule = async (query, request) => {
  const createOption = loadDefaultCreateOption();
  const raw = await request(
    '/api/login/qrcode/client/login',
    { key: query['key'], type: 3 },
    createOption(query)
  );
  const record = isRecord(raw) ? raw : {};
  const body = isRecord(record['body']) ? record['body'] : {};
  const cookies = Array.isArray(record['cookie'])
    ? record['cookie'].filter((item): item is string => typeof item === 'string')
    : [];
  return {
    status: 200,
    body: {
      ...body,
      cookie: cookies.join(';')
    },
    cookie: cookies
  };
};

function loadDefaultEmbeddedApi(): NeteaseEmbeddedApi {
  if (cachedDefaultApi) {
    return cachedDefaultApi;
  }
  const nodeRequire = createRequire(import.meta.url);
  const api: Partial<NeteaseEmbeddedApi> = {};
  for (const name of EMBEDDED_MODULE_NAMES) {
    if (name === 'login_qr_check') {
      api[name] = safeLoginQrCheckModule;
      continue;
    }
    const loaded = nodeRequire(`${EMBEDDED_PACKAGE_ROOT}/module/${name}.js`) as unknown;
    if (typeof loaded !== 'function') {
      throw new DomainError('UPSTREAM_ERROR', '网易云内置传输层加载失败');
    }
    api[name] = loaded as NeteaseEmbeddedApiModule;
  }
  cachedDefaultApi = api as NeteaseEmbeddedApi;
  return cachedDefaultApi;
}

function isUpstreamAnswer(value: unknown): value is { status: number; body?: unknown; cookie?: unknown } {
  return isRecord(value) && typeof value['status'] === 'number' && 'body' in value;
}

function isAbortLikeError(value: unknown): boolean {
  if (!(value instanceof Error)) {
    return false;
  }
  const code = (value as Error & { code?: unknown }).code;
  return value.name === 'AbortError' || value.name === 'TimeoutError' || code === 'ECONNABORTED';
}

const EMBEDDED_RATE_LIMIT_CODES = new Set([429, -460]);
const EMBEDDED_AUTH_EXPIRED_CODES = new Set([301, 302, 401, 403]);

function isEmbeddedTimeoutAnswer(status: number, body: unknown): boolean {
  if (status === 504 || status === 408) {
    return true;
  }
  if (!isRecord(body)) {
    return false;
  }
  const code = body['code'];
  if (code === 'ECONNABORTED' || code === 'ETIMEDOUT' || code === 'ERR_CANCELED') {
    return true;
  }
  const msg = typeof body['msg'] === 'string' ? body['msg'] : typeof body['message'] === 'string' ? body['message'] : '';
  return status === 502 && /timeout|timed out|aborted/i.test(msg);
}

function parseHttpStatusFromWrappedMsg(body: unknown): number | null {
  if (!isRecord(body)) {
    return null;
  }
  const msg =
    typeof body['msg'] === 'string'
      ? body['msg']
      : typeof body['message'] === 'string'
        ? body['message']
        : '';
  const match = /status code\s+(301|302|401|403|429)\b/i.exec(msg);
  if (!match?.[1]) {
    return null;
  }
  return Number(match[1]);
}

function normalizeEmbeddedResult(
  raw: unknown,
  timeoutMessage?: string,
  capture?: UpstreamMetaCapture
): NeteaseTransportResult {
  const record = isRecord(raw) ? raw : {};
  const hasBody = 'body' in record;
  const body = hasBody ? record['body'] : raw;
  const rawStatus = record['status'];
  let status =
    typeof rawStatus === 'number' && Number.isFinite(rawStatus) ? rawStatus : 200;

  if (capture?.timedOut || isEmbeddedTimeoutAnswer(status, body)) {
    throw new DomainError('UPSTREAM_TIMEOUT', timeoutMessage ?? '网易云内置直连请求超时');
  }

  // @neteasecloudmusicapienhanced/api 的 util/request.js 会将 -460 包装为 status=400，
  // 将 Axios 拒绝的 401/403/429 改写为 status=502 / body.code=502；
  // 优先从拦截器捕获的真实 HTTP 状态码还原，其次从 body.code 与 body.msg 兜底还原。
  if (status === 502 && capture?.status && capture.status >= 100 && capture.status < 600) {
    status = capture.status;
  } else if (isRecord(body) && typeof body['code'] === 'number' && Number.isFinite(body['code'])) {
    const bodyCode = body['code'];
    if (EMBEDDED_RATE_LIMIT_CODES.has(bodyCode)) {
      status = 429;
    } else if (EMBEDDED_AUTH_EXPIRED_CODES.has(bodyCode)) {
      status = bodyCode;
    }
  }
  if (status === 502) {
    const msgStatus = parseHttpStatusFromWrappedMsg(body);
    if (msgStatus !== null) {
      status = msgStatus;
    }
  }

  const cookieField = record['cookie'];
  let setCookie: string[] = [];
  if (Array.isArray(cookieField)) {
    setCookie = cookieField.filter((item): item is string => typeof item === 'string');
  } else if (typeof cookieField === 'string' && cookieField.length > 0) {
    setCookie = [cookieField];
  }
  return {
    status,
    json: body,
    setCookie,
    retryAfter: capture?.retryAfter ?? null
  };
}

export interface EmbeddedNeteaseTransportOptions {
  /** 测试注入：替换内置包模块函数（生产环境不传） */
  api?: NeteaseEmbeddedApi;
  /** 测试注入：替换底层 request 实现（生产环境不传） */
  requestFn?: NeteaseEmbeddedRequestFn;
  timeoutMs?: number;
}

export class EmbeddedNeteaseTransport implements NeteaseTransport {
  readonly kind = 'embedded' as const;

  private readonly api: NeteaseEmbeddedApi | null;
  private readonly requestFn: NeteaseEmbeddedRequestFn | null;
  private readonly timeoutMs: number;

  constructor(options: EmbeddedNeteaseTransportOptions = {}) {
    this.api = options.api ?? null;
    this.requestFn = options.requestFn ?? null;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  }

  async send(request: NeteaseTransportRequest): Promise<NeteaseTransportResult> {
    const moduleName = EMBEDDED_ROUTE_MODULES[request.path];
    if (!moduleName) {
      throw new DomainError('UPSTREAM_ERROR', '网易云内置直连不支持该接口路径');
    }

    const api = this.api ?? loadDefaultEmbeddedApi();
    const moduleFn = api[moduleName];
    const requestFn = this.requestFn ?? loadDefaultEmbeddedRequest();

    const query: Record<string, unknown> = { ...(request.query ?? {}) };
    if (request.cookie && request.cookie.trim().length > 0) {
      query['cookie'] = request.cookie;
    }
    if (this.timeoutMs > 0) {
      query['timeout'] = this.timeoutMs;
    }

    const secrets = collectSecrets(request.cookie);

    const capture: UpstreamMetaCapture = { status: null, retryAfter: null, timedOut: false };

    let raw: unknown;
    try {
      raw = await upstreamMetaStore.run(capture, () =>
        withRedactedConsole(secrets, async () =>
          Promise.resolve(moduleFn(query, requestFn))
        )
      );
    } catch (error) {
      // 上游 request 对非 200 状态以 answer 对象 reject：按普通响应交给上层统一映射
      if (isUpstreamAnswer(error)) {
        raw = error;
      } else if (error instanceof DomainError) {
        throw error;
      } else if (capture.timedOut || isAbortLikeError(error)) {
        throw new DomainError(
          'UPSTREAM_TIMEOUT',
          request.timeoutMessage ?? '网易云内置直连请求超时'
        );
      } else {
        throw new DomainError('UPSTREAM_ERROR', '网易云内置直连请求失败');
      }
    }

    return normalizeEmbeddedResult(raw, request.timeoutMessage, capture);
  }
}

/* ------------------------------------------------------------------ *
 * 传输层选择
 * ------------------------------------------------------------------ */

export interface CreateNeteaseTransportOptions {
  /** 显式配置的自定义外部桥地址；为空 / null 表示使用内置直连 */
  bridgeBaseUrl?: string | null;
  /** 测试注入 fetch：一旦注入即强制走 HTTP 桥（保持既有单测与回环测试行为） */
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  now?: () => number;
  /** 测试注入内置 api 模块 */
  embeddedApi?: NeteaseEmbeddedApi;
  embeddedRequestFn?: NeteaseEmbeddedRequestFn;
}

/** 判定应使用哪种传输层（纯函数，便于单测） */
export function resolveNeteaseTransportKind(options: {
  bridgeBaseUrl?: string | null;
  fetchImpl?: typeof fetch;
}): NeteaseTransportKind {
  if (options.fetchImpl) {
    return 'http-bridge';
  }
  const bridgeBaseUrl = options.bridgeBaseUrl?.trim();
  return bridgeBaseUrl && bridgeBaseUrl.length > 0 ? 'http-bridge' : 'embedded';
}

export function createNeteaseTransport(options: CreateNeteaseTransportOptions): NeteaseTransport {
  const kind = resolveNeteaseTransportKind(options);
  if (kind === 'http-bridge') {
    const bridgeBaseUrl =
      options.bridgeBaseUrl?.trim() && options.bridgeBaseUrl.trim().length > 0
        ? options.bridgeBaseUrl.trim()
        : DEFAULT_NETEASE_BRIDGE_URL;
    return new HttpBridgeNeteaseTransport({
      bridgeBaseUrl,
      fetchImpl: options.fetchImpl,
      timeoutMs: options.timeoutMs,
      now: options.now
    });
  }
  return new EmbeddedNeteaseTransport({
    api: options.embeddedApi,
    requestFn: options.embeddedRequestFn,
    timeoutMs: options.timeoutMs
  });
}
