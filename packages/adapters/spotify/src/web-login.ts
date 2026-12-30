import { spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  accessSync,
  constants as fsConstants,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync
} from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  AuthExpiredError,
  DomainError,
  RateLimitedError,
  clampRetryAfterMs
} from '../../../core/src/index.js';
import {
  DEFAULT_SPOTIFY_API_BASE_URL,
  SPOTIFY_AUTH_MODE_WEB_SESSION,
  type SpotifyWebSessionCredentials
} from './credentials.js';
import {
  DEFAULT_SPOTIFY_TIMEOUT_MS,
  SPOTIFY_ACCEPT_LANGUAGE,
  SPOTIFY_DESKTOP_USER_AGENT,
  parseRetryAfterMs,
  type SpotifyFetch
} from './oauth.js';
import {
  SPOTIFY_PERSISTED_QUERY_NOT_FOUND_MESSAGE,
  parsePathfinderAccountMarket,
  parsePathfinderProfileResponse,
  querySpotifyPathfinderProfile,
  type SpotifyPathfinderProfile,
  type SpotifyPathfinderQueryMeta
} from './protocol.js';

export const DEFAULT_SPOTIFY_WEB_LOGIN_URL = 'https://open.spotify.com';
export const DEFAULT_SPOTIFY_WEB_LOGIN_TIMEOUT_MS = 3 * 60_000;
export const DEFAULT_SPOTIFY_DATA_DIR = join(homedir(), '.music-pilot');
/** Spotify 专用持久化浏览器目录名（与 Apple Music / QQ 完全隔离）。 */
export const SPOTIFY_BROWSER_PROFILE_DIR_NAME = 'browser-profile-spotify';
/** 无头续期严格超时：放宽至 30 秒，避免冷启动慢网下误判掉线。 */
export const DEFAULT_SPOTIFY_HEADLESS_REFRESH_TIMEOUT_MS = 30_000;
/** 无头续期失败冷却：冷却期内直接复抛上次错误，绝不连续拉起浏览器触发风控。 */
export const DEFAULT_SPOTIFY_HEADLESS_REFRESH_COOLDOWN_MS = 60_000;
/** 无头续期温和跳转唤醒延迟：避免 4 秒过早跳转打断冷启动 /api/token 请求。 */
export const DEFAULT_SPOTIFY_HEADLESS_REFRESH_NUDGE_DELAY_MS = 10_000;

export const SPOTIFY_WEB_SESSION_EXPIRED_MESSAGE =
  'Spotify 网页登录态已过期，请点击重新登录';

const WEB_LOGIN_TIMEOUT_MESSAGE =
  '未完成 Spotify 网页登录，随时可重新打开尝试';
const WAITING_MESSAGE = '请在弹出的 Spotify 网页完成登录';
const VERIFYING_MESSAGE = '正在验证账号与曲库状态...';
const RATE_LIMITED_WAITING_MESSAGE = 'Spotify 接口限流中，正在等待重试...';
const COOKIE_POLL_URLS = [
  'https://open.spotify.com',
  'https://api.spotify.com',
  'https://api-partner.spotify.com'
];
const COOKIE_POLL_INTERVAL_MS = 1_500;
const MAX_TRACKED_REQUEST_IDS = 512;
const ATTACHABLE_NETWORK_TARGET_TYPES = new Set([
  'page',
  'iframe',
  'worker',
  'service_worker'
]);
const DEVTOOLS_WS_RE = /DevTools listening on (ws:\/\/[^\s]+)/i;
const DEVTOOLS_PORT_MTIME_TOLERANCE_MS = 10;
const WS_RETRY_WINDOW_MS = 3_000;
const WS_RETRY_DELAY_MS = 200;
const MAX_WS_CONNECT_RETRIES = 5;
const MARKET_CODE_RE = /^[A-Za-z]{2}$/;
/** Spotify 官方 token 端点（Web Player JS 产出 Bearer 的位置）。 */
const TOKEN_ENDPOINT_PATH_RE = /\/api\/token(?:\b|\/|$)/i;
const TOKEN_ENDPOINT_NAME_RE = /get_access_token/i;
/** Spotify Web Player Pathfinder GraphQL 端点（2026 年官方网页主要数据通道）。 */
const PATHFINDER_QUERY_PATH_RE = /\/pathfinder\/v2\/query(?:\b|\/|$)/i;

export type SpotifyWebLoginSessionStatus =
  | 'waiting'
  | 'confirmed'
  | 'expired'
  | 'failed';

export interface SpotifyWebLoginPublicState {
  sessionId: string;
  status: SpotifyWebLoginSessionStatus;
  message: string;
  /** 来自 GET /v1/me 的市场代码（大写两位），未确认时为 null。 */
  market: string | null;
  accountLabel: string | null;
  /** 会话绝对截止时间（毫秒）。 */
  expiresAt: number;
  /** 已确认会话的 accessToken 到期时间（毫秒），未确认时为 null。 */
  tokenExpiresAt: number | null;
}

export interface SpawnedBrowserHandle {
  pid: number | null;
  wsEndpoint: string;
  isAlive?: () => boolean;
  close(): Promise<void>;
}

export interface CdpWebSocketLike {
  readyState: number;
  send(data: string): void;
  close(): void;
  addEventListener(type: 'open', listener: () => void): void;
  addEventListener(type: 'message', listener: (event: { data: unknown }) => void): void;
  addEventListener(type: 'error', listener: (event: unknown) => void): void;
  addEventListener(type: 'close', listener: () => void): void;
}

export interface LaunchBrowserInput {
  executablePath: string;
  userDataDir: string;
  targetUrl: string;
  signal: AbortSignal;
}

export type BrowserDetector = () => string | null;
export type BrowserLauncher = (
  input: LaunchBrowserInput
) => Promise<SpawnedBrowserHandle>;
export type CdpWebSocketFactory = (url: string) => CdpWebSocketLike;

export interface AccountVersionSnapshot {
  id: string;
  updatedAt: number;
  credentials?: string;
}

/**
 * 网页登录态校验结果。
 *
 * `platformUserId` 必须为真实用户 id：open.spotify.com 未登录时也会签发匿名 guest Bearer，
 * 因此只有 sp_dc 存在且 GET /v1/me 返回真实用户 id 才允许判定为「已登录」。
 */
export interface SpotifyWebLoginCheckResult {
  valid: boolean;
  accountLabel: string | null;
  platformUserId: string | null;
  market: string | null;
}

export interface SpotifyWebLoginCheckInput {
  accessToken: string;
  clientToken?: string;
  apiBaseUrl: string;
  /** 从 CDP 捕获的 Pathfinder profileAttributes 结果（零硬编码哈希兜底）。 */
  pathfinderProfile?: SpotifyPathfinderProfile;
  /** 从 CDP 捕获的 Pathfinder accountAttributes 市场代码。 */
  pathfinderMarket?: string;
  /** 从 Web Player 请求头捕获的 app-platform 元数据。 */
  appPlatform?: string;
  /** 从 Web Player 请求头捕获的 spotify-app-version 元数据。 */
  spotifyAppVersion?: string;
  /** 从 Web Player 请求体捕获的 profileAttributes persistedQuery 元数据。 */
  profileQuery?: SpotifyPathfinderQueryMeta;
  /** 从 Web Player 请求体捕获的 accountAttributes persistedQuery 元数据。 */
  accountQuery?: SpotifyPathfinderQueryMeta;
  /** 可选外部中止信号（无头续期总超时/清理时立即中止在途校验）。 */
  signal?: AbortSignal;
}

export type SpotifyWebLoginAuthChecker = (
  input: SpotifyWebLoginCheckInput
) => Promise<SpotifyWebLoginCheckResult>;

export interface SpotifyWebLoginManagerOptions {
  dataDir?: string;
  targetUrl?: string;
  apiBaseUrl?: string;
  timeoutMs?: number;
  fetchImpl?: SpotifyFetch;
  detectBrowser?: BrowserDetector;
  launchBrowser?: BrowserLauncher;
  createWebSocket?: CdpWebSocketFactory;
  checkAuth?: SpotifyWebLoginAuthChecker;
  getAccountSnapshot?: (userId: string) => AccountVersionSnapshot | null;
  onConfirmed?: (
    userId: string,
    credentials: SpotifyWebSessionCredentials,
    checkResult: SpotifyWebLoginCheckResult,
    context: {
      initialSnapshot: AccountVersionSnapshot | null;
      isStillActive: () => boolean;
    }
  ) => Promise<boolean | void> | boolean | void;
  now?: () => number;
  /** 若页面已登录但迟迟未产出 token 请求，延迟触发一次温和导航以唤醒（毫秒）。 */
  nudgeDelayMs?: number;
}

// ───────────────────────────── 浏览器探测与启动 ─────────────────────────────

function isExecutableFile(filePath: string): boolean {
  try {
    accessSync(filePath, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function findPlaywrightChromiumPaths(home: string): string[] {
  const results: string[] = [];
  const cacheRoots = [
    join(home, 'Library', 'Caches', 'ms-playwright'),
    join(home, '.cache', 'ms-playwright')
  ];

  for (const root of cacheRoots) {
    if (!existsSync(root)) {
      continue;
    }
    let entries: string[];
    try {
      entries = readdirSync(root)
        .filter((name) => name.startsWith('chromium-'))
        .sort()
        .reverse();
    } catch {
      continue;
    }
    for (const entry of entries) {
      const base = join(root, entry);
      results.push(
        join(
          base,
          'chrome-mac-arm64',
          'Google Chrome for Testing.app',
          'Contents',
          'MacOS',
          'Google Chrome for Testing'
        ),
        join(
          base,
          'chrome-mac',
          'Google Chrome for Testing.app',
          'Contents',
          'MacOS',
          'Google Chrome for Testing'
        ),
        join(base, 'chrome-mac', 'Chromium.app', 'Contents', 'MacOS', 'Chromium'),
        join(base, 'chrome-linux', 'chrome')
      );
    }
  }
  return results;
}

/**
 * 自动探测本机可用的 Chromium 系浏览器可执行文件。
 */
export function detectChromiumExecutable(
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir()
): string | null {
  const candidates: string[] = [];
  const envPath = env['MUSICPILOT_BROWSER_PATH']?.trim();
  if (envPath) {
    candidates.push(envPath);
  }

  candidates.push(
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
    ...findPlaywrightChromiumPaths(home),
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/snap/bin/chromium'
  );

  for (const candidate of candidates) {
    if (isExecutableFile(candidate)) {
      return candidate;
    }
  }
  return null;
}

function removeDevToolsActivePort(userDataDir: string): void {
  try {
    rmSync(join(userDataDir, 'DevToolsActivePort'), { force: true });
  } catch {
    // 忽略删除异常，严禁清理 userDataDir 中其他登录态文件
  }
}

function readDevToolsActivePort(
  userDataDir: string,
  minMtimeMs?: number
): string | null {
  const portFile = join(userDataDir, 'DevToolsActivePort');
  try {
    if (!existsSync(portFile)) {
      return null;
    }
    if (
      minMtimeMs !== undefined &&
      statSync(portFile).mtimeMs < minMtimeMs - DEVTOOLS_PORT_MTIME_TOLERANCE_MS
    ) {
      return null;
    }
    const content = readFileSync(portFile, 'utf8');
    const lines = content
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    const port = lines[0];
    const wsPath = lines[1] ?? '/devtools/browser';
    if (!port || !/^\d+$/.test(port)) {
      return null;
    }
    return `ws://127.0.0.1:${port}${wsPath.startsWith('/') ? wsPath : `/${wsPath}`}`;
  } catch {
    return null;
  }
}

async function closeChildProcess(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return;
  }
  await new Promise<void>((resolveClose) => {
    let settled = false;
    let finalTimer: ReturnType<typeof setTimeout> | null = null;
    const finish = () => {
      if (!settled) {
        settled = true;
        if (finalTimer !== null) {
          clearTimeout(finalTimer);
        }
        resolveClose();
      }
    };
    const killTimer = setTimeout(() => {
      try {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill('SIGKILL');
        }
      } catch {
        finish();
        return;
      }
      // 等进程在 SIGKILL 后真正触发 exit 再返回，避免遗留孤儿无头进程
      finalTimer = setTimeout(finish, 3_000);
      finalTimer.unref?.();
    }, 2_000);
    killTimer.unref?.();

    child.once('exit', () => {
      clearTimeout(killTimer);
      finish();
    });

    try {
      child.kill('SIGTERM');
    } catch {
      clearTimeout(killTimer);
      finish();
    }
  });
}

async function launchChromium(
  input: LaunchBrowserInput,
  extraArgs: string[]
): Promise<SpawnedBrowserHandle> {
  mkdirSync(input.userDataDir, { recursive: true });
  removeDevToolsActivePort(input.userDataDir);
  const launchStartedAtMs = Date.now();
  const args = [
    `--user-data-dir=${input.userDataDir}`,
    '--remote-debugging-port=0',
    '--no-first-run',
    '--no-default-browser-check',
    ...extraArgs,
    input.targetUrl
  ];

  const child = spawn(input.executablePath, args, {
    stdio: ['ignore', 'ignore', 'pipe'],
    detached: false
  });

  const wsEndpoint = await new Promise<string>((resolveEndpoint, rejectEndpoint) => {
    let settled = false;
    let stderrBuf = '';

    const cleanup = () => {
      clearTimeout(timeoutId);
      clearInterval(pollId);
      input.signal.removeEventListener('abort', onAbort);
    };

    const fail = (err: Error) => {
      if (!settled) {
        settled = true;
        cleanup();
        rejectEndpoint(err);
      }
    };

    const succeed = (wsUrl: string) => {
      if (!settled) {
        settled = true;
        cleanup();
        resolveEndpoint(wsUrl);
      }
    };

    const onAbort = () => {
      void closeChildProcess(child);
      fail(new DomainError('UPSTREAM_TIMEOUT', '浏览器启动已取消'));
    };
    input.signal.addEventListener('abort', onAbort, { once: true });

    child.once('error', () => {
      fail(new DomainError('BROWSER_UNAVAILABLE', '未能启动本地浏览器进程'));
    });

    child.once('exit', () => {
      fail(new DomainError('UPSTREAM_ERROR', '浏览器窗口在建立连接前已关闭'));
    });

    child.stderr?.on('data', (chunk: Buffer) => {
      stderrBuf += chunk.toString('utf8');
      if (stderrBuf.length > 16_384) {
        stderrBuf = stderrBuf.slice(-8_192);
      }
      const match = DEVTOOLS_WS_RE.exec(stderrBuf);
      if (match?.[1]) {
        succeed(match[1]);
      }
    });

    const pollId = setInterval(() => {
      const fromFile = readDevToolsActivePort(input.userDataDir, launchStartedAtMs);
      if (fromFile) {
        succeed(fromFile);
      }
    }, 150);
    pollId.unref?.();

    const timeoutId = setTimeout(() => {
      void closeChildProcess(child);
      fail(new DomainError('UPSTREAM_TIMEOUT', '等待浏览器调试端口超时'));
    }, 15_000);
    timeoutId.unref?.();
  });

  return {
    pid: child.pid ?? null,
    wsEndpoint,
    isAlive: () => child.exitCode === null && child.signalCode === null,
    close: async () => {
      try {
        await closeChildProcess(child);
      } finally {
        removeDevToolsActivePort(input.userDataDir);
      }
    }
  };
}

/** 交互式登录：弹出真实可见窗口。 */
export async function defaultLaunchBrowser(
  input: LaunchBrowserInput
): Promise<SpawnedBrowserHandle> {
  return launchChromium(input, [
    '--disable-blink-features=AutomationControlled',
    '--new-window'
  ]);
}

/** 构造无头续期浏览器启动参数（真实桌面 Chrome UA、去 AutomationControlled 特征）。 */
export function buildSpotifyHeadlessLaunchArgs(): string[] {
  return [
    '--headless=new',
    '--disable-gpu',
    '--hide-scrollbars',
    '--window-size=1280,900',
    '--disable-blink-features=AutomationControlled',
    '--lang=en-US',
    `--user-agent=${SPOTIFY_DESKTOP_USER_AGENT}`
  ];
}

/** 无头续期：复用持久化 profile，让 Spotify 官方网页 JS 自行产出新令牌。 */
export async function defaultLaunchHeadlessBrowser(
  input: LaunchBrowserInput
): Promise<SpawnedBrowserHandle> {
  return launchChromium(input, buildSpotifyHeadlessLaunchArgs());
}

function defaultCreateWebSocket(url: string): CdpWebSocketLike {
  return new WebSocket(url);
}

// ───────────────────────────── 头部 / Cookie / JSON 解析工具 ─────────────────────────────

function readHeaderCaseInsensitive(
  headers: Record<string, unknown>,
  targetName: string
): string | null {
  const lowerTarget = targetName.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === lowerTarget && typeof value === 'string') {
      const trimmed = value.trim();
      if (trimmed.length > 0) {
        return trimmed;
      }
    }
  }
  return null;
}

function safeDecodeUriComponent(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function extractCookieValue(
  cookieHeader: string | null,
  targetName: string
): string | null {
  if (!cookieHeader) {
    return null;
  }
  const lowerTarget = targetName.toLowerCase();
  for (const pair of cookieHeader.split(';')) {
    const eqIndex = pair.indexOf('=');
    if (eqIndex <= 0) {
      continue;
    }
    const key = pair.slice(0, eqIndex).trim().toLowerCase();
    if (key !== lowerTarget) {
      continue;
    }
    const rawValue = pair.slice(eqIndex + 1).trim();
    if (!rawValue) {
      continue;
    }
    const unquoted =
      rawValue.length >= 2 && rawValue.startsWith('"') && rawValue.endsWith('"')
        ? rawValue.slice(1, -1)
        : rawValue;
    const decoded = safeDecodeUriComponent(unquoted).trim();
    if (decoded.length > 0) {
      return decoded;
    }
  }
  return null;
}

function extractBearerToken(authHeader: string | null): string | null {
  if (!authHeader) {
    return null;
  }
  const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
  const token = match?.[1]?.trim() ?? '';
  return token.length > 0 ? token : null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asNonEmptyString(value: unknown): string | null {
  if (typeof value !== 'string') {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * 严格域名白名单：仅允许 spotify.com 及其子域。
 * 任何其他主机（含 api.github.com 之类第三方）一律丢弃，杜绝跨域凭据误捕获。
 */
export function isAllowedSpotifyHost(rawHost: string): boolean {
  const trimmed = rawHost.trim().toLowerCase();
  if (!trimmed) {
    return false;
  }
  const hostname = trimmed.startsWith('[')
    ? trimmed.slice(0, trimmed.indexOf(']') + 1)
    : (trimmed.split(':')[0] ?? '');
  if (!hostname) {
    return false;
  }
  return hostname === 'spotify.com' || hostname.endsWith('.spotify.com');
}

export function isAllowedSpotifyUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return false;
    }
    return isAllowedSpotifyHost(parsed.hostname);
  } catch {
    return false;
  }
}

function isTokenEndpointUrl(rawUrl: string): boolean {
  if (!isAllowedSpotifyUrl(rawUrl)) {
    return false;
  }
  try {
    const parsed = new URL(rawUrl);
    return (
      TOKEN_ENDPOINT_PATH_RE.test(parsed.pathname) ||
      TOKEN_ENDPOINT_NAME_RE.test(parsed.pathname) ||
      TOKEN_ENDPOINT_NAME_RE.test(parsed.search)
    );
  } catch {
    return false;
  }
}

/** 失败/已上报指纹：仅保存不可逆摘要，绝不保存 token 原文。 */
function fingerprintOf(accessToken: string, spDc: string): string {
  return createHash('sha256')
    .update(`${accessToken}\u0000${spDc}`)
    .digest('hex')
    .slice(0, 32);
}

function snapshotsMatch(
  a: AccountVersionSnapshot | null,
  b: AccountVersionSnapshot | null
): boolean {
  if (a === null || b === null) {
    return a === b;
  }
  return (
    a.id === b.id && a.updatedAt === b.updatedAt && a.credentials === b.credentials
  );
}

function decodeResponseBody(
  body: string,
  base64Encoded: boolean
): string | null {
  try {
    return base64Encoded
      ? Buffer.from(body, 'base64').toString('utf8')
      : body;
  } catch {
    return null;
  }
}

function isPathfinderQueryUrl(rawUrl: string): boolean {
  if (!isAllowedSpotifyUrl(rawUrl)) {
    return false;
  }
  try {
    const parsed = new URL(rawUrl);
    return PATHFINDER_QUERY_PATH_RE.test(parsed.pathname);
  } catch {
    return false;
  }
}

interface PathfinderOperationInfo {
  operationName: string;
  queryMeta: SpotifyPathfinderQueryMeta | null;
}

function parsePathfinderRequestPostData(
  rawPostData: string
): PathfinderOperationInfo | null {
  let decoded: unknown;
  try {
    decoded = JSON.parse(rawPostData);
  } catch {
    return null;
  }
  if (!isRecord(decoded)) {
    return null;
  }
  const operationName = asNonEmptyString(decoded['operationName']);
  if (!operationName) {
    return null;
  }
  let queryMeta: SpotifyPathfinderQueryMeta | null = null;
  const extensions = isRecord(decoded['extensions']) ? decoded['extensions'] : null;
  const persistedQuery =
    extensions && isRecord(extensions['persistedQuery'])
      ? extensions['persistedQuery']
      : null;
  const sha256Hash = persistedQuery
    ? asNonEmptyString(persistedQuery['sha256Hash'])
    : null;
  if (sha256Hash) {
    const rawVersion = persistedQuery?.['version'];
    queryMeta =
      typeof rawVersion === 'number' && Number.isInteger(rawVersion) && rawVersion > 0
        ? { sha256Hash, version: rawVersion }
        : { sha256Hash };
  }
  return { operationName, queryMeta };
}

interface TokenEndpointPayload {
  accessToken: string | null;
  expiresAt: number | null;
  clientToken: string | null;
  isAnonymous: boolean | null;
}

function parseTokenEndpointPayload(rawText: string): TokenEndpointPayload | null {
  let decoded: unknown;
  try {
    decoded = JSON.parse(rawText);
  } catch {
    return null;
  }
  if (!isRecord(decoded)) {
    return null;
  }

  const accessToken =
    asNonEmptyString(decoded['accessToken']) ??
    asNonEmptyString(decoded['access_token']);
  const clientToken =
    asNonEmptyString(decoded['clientToken']) ??
    asNonEmptyString(decoded['client_token']);
  const expirationRaw =
    decoded['accessTokenExpirationTimestampMs'] ??
    decoded['access_token_expiration_timestamp_ms'] ??
    decoded['expiresAt'];
  let expiresAt: number | null = null;
  if (typeof expirationRaw === 'number' && Number.isFinite(expirationRaw) && expirationRaw > 0) {
    expiresAt = Math.trunc(expirationRaw);
  }
  const isAnonymous =
    typeof decoded['isAnonymous'] === 'boolean' ? decoded['isAnonymous'] : null;
  return { accessToken, expiresAt, clientToken, isAnonymous };
}

// ───────────────────────────── CDP 会话采集器 ─────────────────────────────

export interface SpotifyCapturedCandidate {
  accessToken: string;
  /** 令牌到期时间（毫秒）；未知时为 null。 */
  expiresAt: number | null;
  clientToken: string | null;
  /** 已登录 Cookie：缺失即视为未登录（匿名 guest token 不得通过）。 */
  spDc: string;
  fingerprint: string;
  pathfinderProfile?: SpotifyPathfinderProfile;
  pathfinderMarket?: string;
  appPlatform?: string;
  spotifyAppVersion?: string;
  profileQuery?: SpotifyPathfinderQueryMeta;
  accountQuery?: SpotifyPathfinderQueryMeta;
}

interface SpotifyCdpCollectorOptions {
  wsEndpoint: string;
  createWebSocket: CdpWebSocketFactory;
  nudgeUrl: string;
  nudgeDelayMs: number;
  isActive: () => boolean;
  now: () => number;
  onCandidate: (candidate: SpotifyCapturedCandidate) => void;
  onFailure: (reason: 'ws-error' | 'ws-closed') => void;
}

const TRANSIENT_FINGERPRINT_COOLDOWN_MS = 3_000;

interface SpotifyCdpCollector {
  start(): void;
  markFailed(fingerprint: string): void;
  markTransientFailure(
    fingerprint: string,
    cooldownMs?: number,
    checkedWithProfile?: boolean
  ): void;
  dispose(): void;
}

/**
 * 被动监听真实浏览器中 Spotify 官方 Web Player 产出的会话：
 * - 请求头 `Authorization: Bearer <token>` / `client-token`
 * - `open.spotify.com/api/token`（或 get_access_token）响应体 accessToken + 到期时间
 * - 已登录 Cookie `sp_dc`
 *
 * 严格域名白名单；任何 token 原文都只驻留内存，绝不进入日志/异常/返回值文本。
 */
function createSpotifyCdpCollector(
  options: SpotifyCdpCollectorOptions
): SpotifyCdpCollector {
  let ws: CdpWebSocketLike | null = null;
  let disposed = false;
  let cookiePollTimer: ReturnType<typeof setInterval> | null = null;
  let nudgeTimer: ReturnType<typeof setTimeout> | null = null;
  let wsRetryTimer: ReturnType<typeof setTimeout> | null = null;

  let capturedAccessToken: string | null = null;
  let capturedExpiresAt: number | null = null;
  let capturedClientToken: string | null = null;
  let capturedSpDc: string | null = null;
  let capturedIsAnonymous: boolean | null = null;
  let capturedAppPlatform: string | null = null;
  let capturedSpotifyAppVersion: string | null = null;
  let capturedProfileQuery: SpotifyPathfinderQueryMeta | null = null;
  let capturedAccountQuery: SpotifyPathfinderQueryMeta | null = null;
  let capturedPathfinderProfile: SpotifyPathfinderProfile | null = null;
  let capturedPathfinderMarket: string | null = null;

  const reportedFingerprints = new Set<string>();
  const reportedEnrichment = new Map<string, string>();
  const failedFingerprints = new Set<string>();
  const transientFailedFingerprints = new Map<string, number>();
  const attachedPageSessionIds = new Set<string>();
  const attachedTargetIds = new Set<string>();
  const trackedRequestIds = new Set<string>();
  const tokenRequestIds = new Map<string, string | undefined>();
  const pathfinderRequestIds = new Map<
    string,
    { sessionId: string | undefined; operationName: 'profileAttributes' | 'accountAttributes' }
  >();
  const connectStartedAt = options.now();

  const clearTimers = (): void => {
    if (cookiePollTimer !== null) {
      clearInterval(cookiePollTimer);
      cookiePollTimer = null;
    }
    if (nudgeTimer !== null) {
      clearTimeout(nudgeTimer);
      nudgeTimer = null;
    }
    if (wsRetryTimer !== null) {
      clearTimeout(wsRetryTimer);
      wsRetryTimer = null;
    }
  };

  const maybeReportCandidate = (): void => {
    if (disposed || !options.isActive()) {
      return;
    }
    if (!capturedAccessToken || !capturedSpDc) {
      return;
    }
    if (capturedIsAnonymous === true) {
      return;
    }
    const fingerprint = fingerprintOf(capturedAccessToken, capturedSpDc);
    if (failedFingerprints.has(fingerprint)) {
      return;
    }
    const enrichmentKey = `${capturedClientToken ? '1' : '0'}:${capturedPathfinderProfile ? '1' : '0'}`;
    if (
      reportedFingerprints.has(fingerprint) &&
      reportedEnrichment.get(fingerprint) === enrichmentKey
    ) {
      return;
    }
    const cooldownUntil = transientFailedFingerprints.get(fingerprint);
    if (cooldownUntil !== undefined) {
      if (options.now() < cooldownUntil) {
        return;
      }
      transientFailedFingerprints.delete(fingerprint);
    }
    reportedFingerprints.add(fingerprint);
    reportedEnrichment.set(fingerprint, enrichmentKey);
    const candidate: SpotifyCapturedCandidate = {
      accessToken: capturedAccessToken,
      expiresAt: capturedExpiresAt,
      clientToken: capturedClientToken,
      spDc: capturedSpDc,
      fingerprint
    };
    if (capturedPathfinderProfile) {
      candidate.pathfinderProfile = capturedPathfinderProfile;
    }
    if (capturedPathfinderMarket) {
      candidate.pathfinderMarket = capturedPathfinderMarket;
    }
    if (capturedAppPlatform) {
      candidate.appPlatform = capturedAppPlatform;
    }
    if (capturedSpotifyAppVersion) {
      candidate.spotifyAppVersion = capturedSpotifyAppVersion;
    }
    if (capturedProfileQuery) {
      candidate.profileQuery = capturedProfileQuery;
    }
    if (capturedAccountQuery) {
      candidate.accountQuery = capturedAccountQuery;
    }
    options.onCandidate(candidate);
  };

  const connectWs = (attempt: number): void => {
    if (disposed || !options.isActive()) {
      return;
    }

    const socket = options.createWebSocket(options.wsEndpoint);
    ws = socket;
    let opened = false;
    let retrying = false;
    let nextCmdId = 1;
    const pendingCommands = new Map<number, string>();

    const sendCdp = (
      method: string,
      params: Record<string, unknown> = {},
      cdpSessionId?: string,
      trackAs?: string
    ): void => {
      if (disposed || ws !== socket) {
        return;
      }
      try {
        const id = nextCmdId++;
        if (trackAs) {
          pendingCommands.set(id, trackAs);
        }
        const payload: Record<string, unknown> = { id, method, params };
        if (cdpSessionId) {
          payload['sessionId'] = cdpSessionId;
        }
        socket.send(JSON.stringify(payload));
      } catch {
        // 连接已关闭时忽略
      }
    };

    const requestCookies = (cdpSessionId?: string): void => {
      if (disposed || capturedSpDc) {
        return;
      }
      sendCdp('Network.getCookies', { urls: COOKIE_POLL_URLS }, cdpSessionId, 'getCookies');
    };

    const enableOnTarget = (cdpSessionId: string, targetType: string): void => {
      sendCdp('Network.enable', {}, cdpSessionId);
      if (targetType === '' || targetType === 'page') {
        attachedPageSessionIds.add(cdpSessionId);
        sendCdp('Page.enable', {}, cdpSessionId);
        requestCookies(cdpSessionId);
      }
    };

    socket.addEventListener('open', () => {
      if (disposed || ws !== socket) {
        return;
      }
      opened = true;
      sendCdp('Target.setAutoAttach', {
        autoAttach: true,
        waitForDebuggerOnStart: false,
        flatten: true
      });
      sendCdp('Target.getTargets', {}, undefined, 'getTargets');
      sendCdp('Network.enable', {});
      requestCookies();

      cookiePollTimer = setInterval(() => {
        if (disposed || !options.isActive()) {
          return;
        }
        if (capturedSpDc) {
          return;
        }
        if (attachedPageSessionIds.size > 0) {
          for (const pageSessionId of attachedPageSessionIds) {
            requestCookies(pageSessionId);
          }
        } else {
          requestCookies();
        }
      }, COOKIE_POLL_INTERVAL_MS);
      cookiePollTimer.unref?.();

      if (options.nudgeDelayMs > 0) {
        nudgeTimer = setTimeout(() => {
          nudgeTimer = null;
          if (disposed || !options.isActive()) {
            return;
          }
          if (capturedAccessToken && capturedSpDc) {
            return;
          }
          for (const pageSessionId of attachedPageSessionIds) {
            sendCdp('Page.navigate', { url: options.nudgeUrl }, pageSessionId);
          }
        }, options.nudgeDelayMs);
        nudgeTimer.unref?.();
      }
    });

    socket.addEventListener('message', (event) => {
      if (disposed || ws !== socket) {
        return;
      }
      const raw = typeof event.data === 'string' ? event.data : '';
      if (!raw) {
        return;
      }
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(raw) as Record<string, unknown>;
      } catch {
        return;
      }

      if (typeof msg['id'] === 'number') {
        const commandKind = pendingCommands.get(msg['id']);
        pendingCommands.delete(msg['id']);
        const result = isRecord(msg['result']) ? msg['result'] : null;
        if (!commandKind || !result) {
          return;
        }
        if (commandKind === 'getTargets') {
          const targetInfos = Array.isArray(result['targetInfos'])
            ? result['targetInfos']
            : [];
          for (const entry of targetInfos) {
            if (!isRecord(entry)) {
              continue;
            }
            const targetId = asNonEmptyString(entry['targetId']) ?? '';
            const targetType = asNonEmptyString(entry['type']) ?? '';
            if (
              targetType === 'page' &&
              targetId &&
              !attachedTargetIds.has(targetId)
            ) {
              attachedTargetIds.add(targetId);
              sendCdp('Target.attachToTarget', { targetId, flatten: true });
            }
          }
          return;
        }
        if (commandKind === 'getCookies') {
          const cookies = Array.isArray(result['cookies']) ? result['cookies'] : [];
          for (const entry of cookies) {
            if (!isRecord(entry)) {
              continue;
            }
            const name = asNonEmptyString(entry['name'])?.toLowerCase() ?? '';
            const value = asNonEmptyString(entry['value']);
            if (name === 'sp_dc' && value) {
              capturedSpDc = safeDecodeUriComponent(value).trim() || value;
              maybeReportCandidate();
              break;
            }
          }
          return;
        }
        if (commandKind === 'getTokenBody') {
          const body = asNonEmptyString(result['body']);
          if (!body) {
            return;
          }
          const text = decodeResponseBody(
            body,
            result['base64Encoded'] === true
          );
          if (!text) {
            return;
          }
          const payload = parseTokenEndpointPayload(text);
          if (!payload) {
            return;
          }
          if (payload.accessToken) {
            if (payload.accessToken !== capturedAccessToken) {
              capturedIsAnonymous = payload.isAnonymous;
              // 新 accessToken 到来时清零旧 expiresAt，绝不把上一个 token 的过期时间污染给新 token
              capturedExpiresAt = null;
            } else if (payload.isAnonymous !== null) {
              capturedIsAnonymous = payload.isAnonymous;
            }
            capturedAccessToken = payload.accessToken;
          } else if (payload.isAnonymous !== null) {
            capturedIsAnonymous = payload.isAnonymous;
          }
          if (payload.expiresAt !== null) {
            capturedExpiresAt = payload.expiresAt;
          }
          if (payload.clientToken && !capturedClientToken) {
            capturedClientToken = payload.clientToken;
          }
          maybeReportCandidate();
          return;
        }
        if (commandKind === 'getPathfinderProfileBody' || commandKind === 'getPathfinderAccountBody') {
          const body = asNonEmptyString(result['body']);
          if (!body) {
            return;
          }
          const text = decodeResponseBody(
            body,
            result['base64Encoded'] === true
          );
          if (!text) {
            return;
          }
          let parsedJson: unknown;
          try {
            parsedJson = JSON.parse(text);
          } catch {
            return;
          }
          if (commandKind === 'getPathfinderProfileBody') {
            const profile = parsePathfinderProfileResponse(parsedJson);
            if (profile) {
              const hadProfile = capturedPathfinderProfile !== null;
              capturedPathfinderProfile = capturedPathfinderMarket
                ? { ...profile, market: capturedPathfinderMarket }
                : profile;
              // 若此前因 /v1/me 限流处于短暂冷却期，拿到真实 Pathfinder profile 后立即允许重校
              if (!hadProfile && capturedAccessToken && capturedSpDc) {
                const fp = fingerprintOf(capturedAccessToken, capturedSpDc);
                transientFailedFingerprints.delete(fp);
                reportedFingerprints.delete(fp);
              }
              maybeReportCandidate();
            }
          } else {
            const market = parsePathfinderAccountMarket(parsedJson);
            if (market) {
              capturedPathfinderMarket = market;
              if (capturedPathfinderProfile) {
                capturedPathfinderProfile = {
                  ...capturedPathfinderProfile,
                  market
                };
              }
            }
          }
          return;
        }
        return;
      }

      const method = asNonEmptyString(msg['method']) ?? '';
      const params = isRecord(msg['params']) ? msg['params'] : null;
      if (!method || !params) {
        return;
      }
      const cdpSessionId = asNonEmptyString(msg['sessionId']) ?? undefined;

      if (method === 'Target.attachedToTarget') {
        const attachedSessionId = asNonEmptyString(params['sessionId']) ?? '';
        const targetInfo = isRecord(params['targetInfo'])
          ? params['targetInfo']
          : null;
        const targetId = asNonEmptyString(targetInfo?.['targetId']) ?? '';
        const targetType = asNonEmptyString(targetInfo?.['type']) ?? '';
        if (targetId) {
          attachedTargetIds.add(targetId);
        }
        if (
          attachedSessionId &&
          (targetType === '' || ATTACHABLE_NETWORK_TARGET_TYPES.has(targetType))
        ) {
          enableOnTarget(attachedSessionId, targetType);
        }
        return;
      }

      if (method === 'Network.requestWillBeSent') {
        const requestId = asNonEmptyString(params['requestId']) ?? '';
        const req = isRecord(params['request']) ? params['request'] : null;
        const reqUrl = asNonEmptyString(req?.['url']) ?? '';
        if (!reqUrl || !isAllowedSpotifyUrl(reqUrl)) {
          return;
        }
        if (requestId) {
          trackedRequestIds.add(requestId);
          while (trackedRequestIds.size > MAX_TRACKED_REQUEST_IDS) {
            const oldest = trackedRequestIds.values().next().value;
            if (oldest === undefined) {
              break;
            }
            trackedRequestIds.delete(oldest);
          }
          if (isTokenEndpointUrl(reqUrl)) {
            tokenRequestIds.set(requestId, cdpSessionId);
          }
          if (isPathfinderQueryUrl(reqUrl)) {
            const postData = asNonEmptyString(req?.['postData']);
            if (postData) {
              const opInfo = parsePathfinderRequestPostData(postData);
              if (opInfo?.operationName === 'profileAttributes') {
                if (opInfo.queryMeta) {
                  capturedProfileQuery = opInfo.queryMeta;
                }
                pathfinderRequestIds.set(requestId, {
                  sessionId: cdpSessionId,
                  operationName: 'profileAttributes'
                });
              } else if (opInfo?.operationName === 'accountAttributes') {
                if (opInfo.queryMeta) {
                  capturedAccountQuery = opInfo.queryMeta;
                }
                pathfinderRequestIds.set(requestId, {
                  sessionId: cdpSessionId,
                  operationName: 'accountAttributes'
                });
              }
            }
          }
        }
        const headers = isRecord(req?.['headers']) ? req['headers'] : null;
        if (headers) {
          captureHeaders(headers);
        }
        return;
      }

      if (method === 'Network.requestWillBeSentExtraInfo') {
        const requestId = asNonEmptyString(params['requestId']) ?? '';
        const headers = isRecord(params['headers']) ? params['headers'] : null;
        if (!headers) {
          return;
        }
        const authority =
          readHeaderCaseInsensitive(headers, ':authority') ??
          readHeaderCaseInsensitive(headers, 'host');
        const allowedByRequestId =
          requestId.length > 0 && trackedRequestIds.has(requestId);
        const allowedByHost =
          authority !== null && isAllowedSpotifyHost(authority);
        if (allowedByRequestId || allowedByHost) {
          captureHeaders(headers);
        }
        return;
      }

      if (method === 'Network.loadingFinished') {
        const requestId = asNonEmptyString(params['requestId']) ?? '';
        if (!requestId) {
          return;
        }
        if (tokenRequestIds.has(requestId)) {
          const ownerSession = tokenRequestIds.get(requestId);
          tokenRequestIds.delete(requestId);
          sendCdp(
            'Network.getResponseBody',
            { requestId },
            ownerSession,
            'getTokenBody'
          );
          return;
        }
        const pfInfo = pathfinderRequestIds.get(requestId);
        if (pfInfo) {
          pathfinderRequestIds.delete(requestId);
          sendCdp(
            'Network.getResponseBody',
            { requestId },
            pfInfo.sessionId,
            pfInfo.operationName === 'profileAttributes'
              ? 'getPathfinderProfileBody'
              : 'getPathfinderAccountBody'
          );
          return;
        }
        return;
      }
    });

    const captureHeaders = (headers: Record<string, unknown>): void => {
      const bearer = extractBearerToken(
        readHeaderCaseInsensitive(headers, 'authorization')
      );
      if (bearer) {
        if (bearer !== capturedAccessToken) {
          // 新的 Bearer 到来时重置匿名标记与旧过期时间，等对应 /api/token 响应体或校验接口判定
          capturedIsAnonymous = null;
          capturedExpiresAt = null;
        }
        capturedAccessToken = bearer;
      }
      const clientToken = readHeaderCaseInsensitive(headers, 'client-token');
      if (clientToken) {
        capturedClientToken = clientToken;
      }
      const appPlatform = readHeaderCaseInsensitive(headers, 'app-platform');
      if (appPlatform) {
        capturedAppPlatform = appPlatform;
      }
      const spotifyAppVersion = readHeaderCaseInsensitive(
        headers,
        'spotify-app-version'
      );
      if (spotifyAppVersion) {
        capturedSpotifyAppVersion = spotifyAppVersion;
      }
      const spDc = extractCookieValue(
        readHeaderCaseInsensitive(headers, 'cookie'),
        'sp_dc'
      );
      if (spDc) {
        capturedSpDc = spDc;
      }
      maybeReportCandidate();
    };

    socket.addEventListener('error', () => {
      if (disposed || ws !== socket || retrying || opened) {
        return;
      }
      const elapsedMs = options.now() - connectStartedAt;
      if (attempt < MAX_WS_CONNECT_RETRIES && elapsedMs < WS_RETRY_WINDOW_MS) {
        retrying = true;
        try {
          socket.close();
        } catch {
          // 忽略关闭异常
        }
        if (ws === socket) {
          ws = null;
        }
        wsRetryTimer = setTimeout(() => {
          wsRetryTimer = null;
          if (disposed || !options.isActive()) {
            return;
          }
          connectWs(attempt + 1);
        }, WS_RETRY_DELAY_MS);
        wsRetryTimer.unref?.();
        return;
      }
      options.onFailure('ws-error');
    });

    socket.addEventListener('close', () => {
      if (disposed || retrying || ws !== socket) {
        return;
      }
      options.onFailure('ws-closed');
    });
  };

  return {
    start(): void {
      connectWs(0);
    },
    markFailed(fingerprint: string): void {
      transientFailedFingerprints.delete(fingerprint);
      failedFingerprints.add(fingerprint);
    },
    markTransientFailure(
      fingerprint: string,
      cooldownMs = TRANSIENT_FINGERPRINT_COOLDOWN_MS,
      checkedWithProfile = false
    ): void {
      reportedFingerprints.delete(fingerprint);
      reportedEnrichment.delete(fingerprint);
      if (capturedPathfinderProfile && !checkedWithProfile) {
        // 校验进行期间刚捕获到 Pathfinder profileAttributes：立即重校，不再白等 Retry-After 冷却
        transientFailedFingerprints.delete(fingerprint);
        maybeReportCandidate();
        return;
      }
      transientFailedFingerprints.set(fingerprint, options.now() + cooldownMs);
    },
    dispose(): void {
      disposed = true;
      clearTimers();
      reportedFingerprints.clear();
      reportedEnrichment.clear();
      failedFingerprints.clear();
      transientFailedFingerprints.clear();
      trackedRequestIds.clear();
      tokenRequestIds.clear();
      pathfinderRequestIds.clear();
      attachedPageSessionIds.clear();
      attachedTargetIds.clear();
      const socket = ws;
      ws = null;
      if (socket) {
        try {
          socket.close();
        } catch {
          // 忽略关闭异常
        }
      }
    }
  };
}

// ───────────────────────────── 默认登录态校验器 ─────────────────────────────

export interface VerifySpotifyWebSessionOptions {
  fetchImpl?: SpotifyFetch;
  timeoutMs?: number;
  /** 可选 Pathfinder 端点覆盖（便于离线回环单测）。 */
  pathfinderUrl?: string;
}

/**
 * 严格登录态校验：优先调用 GET /v1/me；当遭遇 HTTP 429（2026 年 Spotify Web Player token
 * 在 api.spotify.com/v1/* 上的全局限流）时，无缝回退到官方 Web Player 的 Pathfinder
 * `profileAttributes`（优先复用 CDP 捕获的已验证响应，否则直连 Pathfinder）。
 *
 * - 401/403 → 未登录（open.spotify.com 未登录时签发的匿名 guest Bearer 在此被拒绝）。
 * - 200 但缺少真实用户 `id` → 视为未登录。
 * - 成功时返回真实 `platformUserId` 与市场代码（country）。
 *
 * 异常文案固定脱敏，绝不包含 token 原文或上游响应体。
 */
export async function verifySpotifyWebSession(
  input: SpotifyWebLoginCheckInput,
  options: VerifySpotifyWebSessionOptions = {}
): Promise<SpotifyWebLoginCheckResult> {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const timeoutMs = Math.max(
    1,
    Math.trunc(options.timeoutMs ?? DEFAULT_SPOTIFY_TIMEOUT_MS)
  );
  const controller = new AbortController();
  const onExternalAbort = (): void => {
    controller.abort(input.signal?.reason);
  };
  if (input.signal) {
    if (input.signal.aborted) {
      onExternalAbort();
    } else {
      input.signal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();

  const invalid: SpotifyWebLoginCheckResult = {
    valid: false,
    accountLabel: null,
    platformUserId: null,
    market: null
  };

  // 若调用方已从 CDP 捕获到有效的 Pathfinder profile，直接采信跳过冗余 /v1/me 请求，避免白撞 429
  if (input.pathfinderProfile && input.pathfinderProfile.platformUserId) {
    clearTimeout(timer);
    return {
      valid: true,
      accountLabel: input.pathfinderProfile.accountLabel,
      platformUserId: input.pathfinderProfile.platformUserId,
      market: input.pathfinderMarket ?? input.pathfinderProfile.market ?? null
    };
  }

  try {
    const normalizedApiBaseUrl = input.apiBaseUrl.replace(/\/+$/, '');

    // 默认真实 Spotify API 下只要已有 clientToken，直接优先走 Pathfinder 彻底绕过必然 429 的 /v1/me
    if (
      input.clientToken &&
      normalizedApiBaseUrl === DEFAULT_SPOTIFY_API_BASE_URL &&
      options.pathfinderUrl === undefined
    ) {
      const pf = await querySpotifyPathfinderProfile({
        accessToken: input.accessToken,
        clientToken: input.clientToken,
        appPlatform: input.appPlatform,
        spotifyAppVersion: input.spotifyAppVersion,
        profileQuery: input.profileQuery,
        accountQuery: input.accountQuery,
        fetchImpl,
        timeoutMs,
        signal: controller.signal
      });
      if (pf.status === 'ok') {
        return {
          valid: true,
          accountLabel: pf.profile.accountLabel,
          platformUserId: pf.profile.platformUserId,
          market: input.pathfinderMarket ?? pf.profile.market ?? null
        };
      }
      if (pf.status === 'unauthorized') {
        return invalid;
      }
      if (pf.status === 'rate_limited') {
        throw new RateLimitedError(
          pf.retryAfterMs,
          'Spotify 账号校验触发限流，请稍后重试'
        );
      }
      if (pf.status === 'hash_mismatch') {
        throw new DomainError(
          'UPSTREAM_ERROR',
          SPOTIFY_PERSISTED_QUERY_NOT_FOUND_MESSAGE
        );
      }
      throw new DomainError(
        'UPSTREAM_UNAVAILABLE',
        'Spotify 账号校验暂时不可用，请稍后重试'
      );
    }

    const headers: Record<string, string> = {
      Authorization: `Bearer ${input.accessToken}`,
      Accept: 'application/json',
      'User-Agent': SPOTIFY_DESKTOP_USER_AGENT,
      'Accept-Language': SPOTIFY_ACCEPT_LANGUAGE,
      Origin: 'https://open.spotify.com',
      Referer: 'https://open.spotify.com/'
    };
    if (input.clientToken) {
      headers['client-token'] = input.clientToken;
    }

    const response = await fetchImpl(
      `${normalizedApiBaseUrl}/v1/me`,
      { method: 'GET', headers, signal: controller.signal }
    );

    if (response.status === 401 || response.status === 403) {
      return invalid;
    }
    if (response.status === 429) {
      // 优先使用 CDP 在已登录浏览器会话中捕获到的真实 profileAttributes 响应（零硬编码哈希）
      if (input.pathfinderProfile) {
        return {
          valid: true,
          accountLabel: input.pathfinderProfile.accountLabel,
          platformUserId: input.pathfinderProfile.platformUserId,
          market: input.pathfinderMarket ?? input.pathfinderProfile.market ?? null
        };
      }
      // 否则在有 clientToken 时尝试直连官方 Web Player Pathfinder 端点
      const canUsePathfinder =
        options.pathfinderUrl !== undefined ||
        normalizedApiBaseUrl === DEFAULT_SPOTIFY_API_BASE_URL;
      if (input.clientToken && canUsePathfinder) {
        const pf = await querySpotifyPathfinderProfile({
          accessToken: input.accessToken,
          clientToken: input.clientToken,
          appPlatform: input.appPlatform,
          spotifyAppVersion: input.spotifyAppVersion,
          profileQuery: input.profileQuery,
          accountQuery: input.accountQuery,
          pathfinderUrl: options.pathfinderUrl,
          fetchImpl,
          timeoutMs
        });
        if (pf.status === 'ok') {
          return {
            valid: true,
            accountLabel: pf.profile.accountLabel,
            platformUserId: pf.profile.platformUserId,
            market: input.pathfinderMarket ?? pf.profile.market ?? null
          };
        }
        if (pf.status === 'unauthorized') {
          return invalid;
        }
        if (pf.status === 'rate_limited') {
          throw new RateLimitedError(
            pf.retryAfterMs,
            'Spotify 账号校验触发限流，请稍后重试'
          );
        }
        if (pf.status === 'hash_mismatch') {
          throw new DomainError(
            'UPSTREAM_ERROR',
            SPOTIFY_PERSISTED_QUERY_NOT_FOUND_MESSAGE
          );
        }
      }
      throw new RateLimitedError(
        parseRetryAfterMs(response.headers.get('retry-after')),
        'Spotify 账号校验触发限流，请稍后重试'
      );
    }
    if (!response.ok) {
      throw new DomainError(
        'UPSTREAM_ERROR',
        `Spotify 账号校验失败 (HTTP ${response.status})`
      );
    }

    const rawText = await response.text();
    let decoded: unknown;
    try {
      decoded = JSON.parse(rawText);
    } catch {
      throw new DomainError('UPSTREAM_ERROR', 'Spotify 账号校验响应格式无效');
    }
    if (!isRecord(decoded)) {
      throw new DomainError('UPSTREAM_ERROR', 'Spotify 账号校验响应格式无效');
    }

    const userId = asNonEmptyString(decoded['id']);
    if (!userId) {
      // 没有真实用户 id：判定为未登录（匿名会话）
      return invalid;
    }
    const displayName = asNonEmptyString(decoded['display_name']);
    const rawCountry = asNonEmptyString(decoded['country']);
    const market =
      rawCountry && MARKET_CODE_RE.test(rawCountry)
        ? rawCountry.toUpperCase()
        : null;

    return {
      valid: true,
      accountLabel: displayName ?? userId,
      platformUserId: userId,
      market
    };
  } catch (error) {
    if (error instanceof DomainError) {
      throw error;
    }
    throw new DomainError(
      'UPSTREAM_ERROR',
      'Spotify 账号校验网络请求失败，请稍后重试'
    );
  } finally {
    clearTimeout(timer);
    if (input.signal) {
      input.signal.removeEventListener('abort', onExternalAbort);
    }
  }
}

// ───────────────────────────── 交互式一键网页登录管理器 ─────────────────────────────

interface InternalWebLoginSession {
  sessionId: string;
  userId: string;
  status: SpotifyWebLoginSessionStatus;
  message: string;
  market: string | null;
  accountLabel: string | null;
  tokenExpiresAt: number | null;
  createdAt: number;
  expiresAt: number;
  initialSnapshot: AccountVersionSnapshot | null;
  abortController: AbortController;
  browserHandle: SpawnedBrowserHandle | null;
  collector: SpotifyCdpCollector | null;
  timer: ReturnType<typeof setTimeout> | null;
  cleanupStarted: boolean;
  cleanupPromise: Promise<void> | null;
  finalizing: boolean;
  pendingFailureReason: 'ws-error' | 'ws-closed' | null;
}

/**
 * Spotify 本机「一键打开网页登录」管理器。
 *
 * 复用独立持久化 Chrome profile（`~/.music-pilot/browser-profile-spotify`）+ 原生 WebSocket CDP，
 * 被动监听官方 Web Player 产出的 Bearer / client-token / sp_dc，
 * 并在确认「sp_dc 存在 + GET /v1/me 返回真实用户 id」后才落库。
 *
 * 任何日志、返回值与异常文案均严禁包含 token / cookie 原文。
 */
function buildCheckInputFromCandidate(
  candidate: SpotifyCapturedCandidate,
  apiBaseUrl: string
): SpotifyWebLoginCheckInput {
  const checkInput: SpotifyWebLoginCheckInput = {
    accessToken: candidate.accessToken,
    apiBaseUrl
  };
  if (candidate.clientToken) {
    checkInput.clientToken = candidate.clientToken;
  }
  if (candidate.pathfinderProfile) {
    checkInput.pathfinderProfile = candidate.pathfinderProfile;
  }
  if (candidate.pathfinderMarket) {
    checkInput.pathfinderMarket = candidate.pathfinderMarket;
  }
  if (candidate.appPlatform) {
    checkInput.appPlatform = candidate.appPlatform;
  }
  if (candidate.spotifyAppVersion) {
    checkInput.spotifyAppVersion = candidate.spotifyAppVersion;
  }
  if (candidate.profileQuery) {
    checkInput.profileQuery = candidate.profileQuery;
  }
  if (candidate.accountQuery) {
    checkInput.accountQuery = candidate.accountQuery;
  }
  return checkInput;
}

export class SpotifyWebLoginManager {
  private readonly dataDir: string;
  private readonly targetUrl: string;
  private readonly apiBaseUrl: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: SpotifyFetch;
  private readonly detectBrowser: BrowserDetector;
  private readonly launchBrowser: BrowserLauncher;
  private readonly createWebSocket: CdpWebSocketFactory;
  private readonly checkAuthFn: SpotifyWebLoginAuthChecker;
  private readonly getAccountSnapshotFn: SpotifyWebLoginManagerOptions['getAccountSnapshot'];
  private readonly onConfirmedFn: SpotifyWebLoginManagerOptions['onConfirmed'];
  private readonly now: () => number;
  private readonly nudgeDelayMs: number;
  private readonly sessions = new Map<string, InternalWebLoginSession>();

  constructor(options: SpotifyWebLoginManagerOptions = {}) {
    this.dataDir = options.dataDir ?? DEFAULT_SPOTIFY_DATA_DIR;
    this.targetUrl = options.targetUrl ?? DEFAULT_SPOTIFY_WEB_LOGIN_URL;
    this.apiBaseUrl = (
      options.apiBaseUrl ?? DEFAULT_SPOTIFY_API_BASE_URL
    ).replace(/\/+$/, '');
    this.timeoutMs =
      options.timeoutMs ?? DEFAULT_SPOTIFY_WEB_LOGIN_TIMEOUT_MS;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.detectBrowser = options.detectBrowser ?? (() => detectChromiumExecutable());
    this.launchBrowser = options.launchBrowser ?? defaultLaunchBrowser;
    this.createWebSocket = options.createWebSocket ?? defaultCreateWebSocket;
    this.checkAuthFn =
      options.checkAuth ??
      ((input) =>
        verifySpotifyWebSession(input, { fetchImpl: this.fetchImpl }));
    this.getAccountSnapshotFn = options.getAccountSnapshot;
    this.onConfirmedFn = options.onConfirmed;
    this.now = options.now ?? (() => Date.now());
    this.nudgeDelayMs = options.nudgeDelayMs ?? 12_000;
  }

  /** Spotify 专用持久化浏览器 profile 目录。 */
  getProfileDir(): string {
    return join(this.dataDir, SPOTIFY_BROWSER_PROFILE_DIR_NAME);
  }

  async startSession(userId: string): Promise<SpotifyWebLoginPublicState> {
    const executablePath = this.detectBrowser();
    if (!executablePath) {
      throw new DomainError(
        'BROWSER_UNAVAILABLE',
        '当前环境未检测到可用的图形浏览器，请在有桌面的电脑上打开本页完成登录，或展开「高级：使用自有 Spotify 开发者应用」'
      );
    }

    const sessionId = randomUUID();
    const createdAt = this.now();
    const expiresAt = createdAt + this.timeoutMs;
    const abortController = new AbortController();

    const session: InternalWebLoginSession = {
      sessionId,
      userId,
      status: 'waiting',
      message: WAITING_MESSAGE,
      market: null,
      accountLabel: null,
      tokenExpiresAt: null,
      createdAt,
      expiresAt,
      initialSnapshot: this.getAccountSnapshotFn
        ? this.getAccountSnapshotFn(userId)
        : null,
      abortController,
      browserHandle: null,
      collector: null,
      timer: null,
      cleanupStarted: false,
      cleanupPromise: null,
      finalizing: false,
      pendingFailureReason: null
    };

    this.sessions.set(sessionId, session);

    let browserHandle: SpawnedBrowserHandle;
    try {
      browserHandle = await this.launchBrowser({
        executablePath,
        userDataDir: this.getProfileDir(),
        targetUrl: this.targetUrl,
        signal: abortController.signal
      });
    } catch (error) {
      if (session.cleanupStarted || session.status !== 'waiting') {
        // 启动途中已被取消（DELETE 断开）：严禁复活，直接返回取消态
        await this.cleanupSessionResources(session);
        return this.toPublicState(session);
      }
      session.status = 'failed';
      session.message =
        error instanceof DomainError
          ? error.message
          : '未能启动浏览器登录窗口，请重试';
      await this.cleanupSessionResources(session);
      throw error instanceof DomainError
        ? error
        : new DomainError('BROWSER_UNAVAILABLE', session.message);
    }

    session.browserHandle = browserHandle;
    if (session.cleanupStarted || session.status !== 'waiting') {
      try {
        await browserHandle.close();
      } catch {
        // 忽略关闭异常
      }
      await this.cleanupSessionResources(session);
      return this.toPublicState(session);
    }

    const remainingMs = Math.max(0, session.expiresAt - this.now());
    if (remainingMs === 0) {
      session.status = 'expired';
      session.message = WEB_LOGIN_TIMEOUT_MESSAGE;
      await this.cleanupSessionResources(session);
      return this.toPublicState(session);
    }

    session.timer = setTimeout(() => {
      if (session.status === 'waiting') {
        session.status = 'expired';
        session.message = WEB_LOGIN_TIMEOUT_MESSAGE;
        void this.cleanupSessionResources(session);
      }
    }, remainingMs);
    session.timer.unref?.();

    session.collector = createSpotifyCdpCollector({
      wsEndpoint: browserHandle.wsEndpoint,
      createWebSocket: this.createWebSocket,
      nudgeUrl: `${this.targetUrl.replace(/\/+$/, '')}/collection`,
      nudgeDelayMs: this.nudgeDelayMs,
      isActive: () => this.isSessionActive(session),
      now: this.now,
      onCandidate: (candidate) => {
        void this.verifyCandidate(session, candidate);
      },
      onFailure: (reason) => {
        if (session.status !== 'waiting') {
          return;
        }
        if (session.finalizing) {
          session.pendingFailureReason = reason;
          return;
        }
        session.status = reason === 'ws-closed' ? 'expired' : 'failed';
        session.message =
          reason === 'ws-closed'
            ? '浏览器窗口已关闭，登录尚未完成'
            : '浏览器调试连接异常中断，请重试';
        void this.cleanupSessionResources(session);
      }
    });
    session.collector.start();

    return this.toPublicState(session);
  }

  getSession(
    userId: string,
    sessionId: string
  ): SpotifyWebLoginPublicState | null {
    const session = this.sessions.get(sessionId);
    if (!session || session.userId !== userId) {
      return null;
    }
    this.expireIfPastDeadline(session);
    return this.toPublicState(session);
  }

  async cancelSession(
    userId: string,
    sessionId: string
  ): Promise<SpotifyWebLoginPublicState | null> {
    const session = this.sessions.get(sessionId);
    if (!session || session.userId !== userId) {
      return null;
    }
    if (session.status === 'waiting') {
      session.status = 'expired';
      session.message = '已取消网页登录';
    }
    await this.cleanupSessionResources(session);
    return this.toPublicState(session);
  }

  async closeAll(): Promise<void> {
    const all = Array.from(this.sessions.values());
    await Promise.all(all.map((session) => this.cleanupSessionResources(session)));
  }

  /**
   * 取消该用户全部网页登录会话（含仍在启动中的会话），用于 DELETE 断开连接。
   */
  async cancelUserSessions(userId: string): Promise<void> {
    const targets = Array.from(this.sessions.values()).filter(
      (session) => session.userId === userId
    );
    for (const session of targets) {
      if (session.status === 'waiting') {
        session.status = 'expired';
        session.message = '已断开连接，本次网页登录已取消';
      }
      await this.cleanupSessionResources(session);
    }
  }

  private toPublicState(
    session: InternalWebLoginSession
  ): SpotifyWebLoginPublicState {
    return {
      sessionId: session.sessionId,
      status: session.status,
      message: session.message,
      market: session.market,
      accountLabel: session.accountLabel,
      expiresAt: session.expiresAt,
      tokenExpiresAt: session.tokenExpiresAt
    };
  }

  private isSessionActive(session: InternalWebLoginSession): boolean {
    return (
      session.status === 'waiting' &&
      !session.cleanupStarted &&
      this.now() < session.expiresAt
    );
  }

  private expireIfPastDeadline(session: InternalWebLoginSession): boolean {
    if (session.status === 'waiting' && this.now() >= session.expiresAt) {
      session.status = 'expired';
      session.message = WEB_LOGIN_TIMEOUT_MESSAGE;
      void this.cleanupSessionResources(session);
      return true;
    }
    return false;
  }

  /**
   * 校验捕获到的候选会话。
   *
   * 防早退设计：匿名 guest token / 旧失效 token 校验失败时，只记录失败指纹并继续等待，
   * 绝不关闭浏览器窗口、绝不把会话翻成 failed——用户仍可在已弹出的窗口中完成登录。
   */
  private async convergePendingFailure(
    session: InternalWebLoginSession
  ): Promise<boolean> {
    if (!session.pendingFailureReason) {
      return false;
    }
    const reason = session.pendingFailureReason;
    session.pendingFailureReason = null;
    if (session.status === 'waiting') {
      session.status = reason === 'ws-closed' ? 'expired' : 'failed';
      session.message =
        reason === 'ws-closed'
          ? '浏览器窗口已关闭，登录尚未完成'
          : '浏览器调试连接异常中断，请重试';
    }
    await this.cleanupSessionResources(session);
    return true;
  }

  private async verifyCandidate(
    session: InternalWebLoginSession,
    candidate: SpotifyCapturedCandidate
  ): Promise<void> {
    if (session.finalizing || !this.isSessionActive(session)) {
      return;
    }
    session.finalizing = true;
    // 同步给前端轮询的阶段提示（前端据此切到「正在验证账号与曲库状态」阶段）
    session.message = VERIFYING_MESSAGE;
    let checkResult: SpotifyWebLoginCheckResult;
    try {
      const checkInput = buildCheckInputFromCandidate(candidate, this.apiBaseUrl);
      checkResult = await this.checkAuthFn(checkInput);
    } catch (error) {
      // 限流时遵守 Retry-After 并给出明确提示，避免无意义高频重试或误导回「请完成登录」
      const cooldownMs =
        error instanceof RateLimitedError
          ? Math.max(
              TRANSIENT_FINGERPRINT_COOLDOWN_MS,
              Math.min(error.retryAfterMs, 60_000)
            )
          : TRANSIENT_FINGERPRINT_COOLDOWN_MS;
      session.finalizing = false;
      if (await this.convergePendingFailure(session)) {
        return;
      }
      if (session.status === 'waiting') {
        session.message =
          error instanceof RateLimitedError
            ? RATE_LIMITED_WAITING_MESSAGE
            : WAITING_MESSAGE;
      }
      // 先解除 finalizing 再触发 markTransientFailure，确保期间到达的 Pathfinder profile 能立即重校
      session.collector?.markTransientFailure(
        candidate.fingerprint,
        cooldownMs,
        candidate.pathfinderProfile !== undefined
      );
      return;
    }

    if (!this.isSessionActive(session)) {
      this.expireIfPastDeadline(session);
      await this.cleanupSessionResources(session);
      return;
    }

    if (!checkResult.valid || !checkResult.platformUserId) {
      // 匿名 guest token 或已失效旧 token：记录失败指纹，继续等待用户真正登录
      session.collector?.markFailed(candidate.fingerprint);
      session.finalizing = false;
      if (await this.convergePendingFailure(session)) {
        return;
      }
      if (session.status === 'waiting') {
        session.message = WAITING_MESSAGE;
      }
      return;
    }

    // 写库前核对账号版本快照，防止迟到捕获覆盖用户并发手动保存的新凭据
    if (this.getAccountSnapshotFn) {
      const latestSnapshot = this.getAccountSnapshotFn(session.userId);
      if (!snapshotsMatch(session.initialSnapshot, latestSnapshot)) {
        session.status = 'failed';
        session.message = '检测到 Spotify 凭据已更新，已保留最新连接';
        await this.cleanupSessionResources(session);
        return;
      }
    }

    const credentials: SpotifyWebSessionCredentials = {
      authMode: SPOTIFY_AUTH_MODE_WEB_SESSION,
      accessToken: candidate.accessToken,
      expiresAt: candidate.expiresAt ?? this.now() + 3_600_000
    };
    if (candidate.clientToken) {
      credentials.clientToken = candidate.clientToken;
    }
    if (candidate.spDc) {
      credentials.spDc = candidate.spDc;
    }
    if (checkResult.market) {
      credentials.market = checkResult.market;
    }
    if (candidate.appPlatform) {
      credentials.appPlatform = candidate.appPlatform;
    }
    if (candidate.spotifyAppVersion) {
      credentials.spotifyAppVersion = candidate.spotifyAppVersion;
    }
    const collectedHashes: Record<string, string> = {};
    if (candidate.profileQuery?.sha256Hash) {
      collectedHashes['profileAttributes'] = candidate.profileQuery.sha256Hash;
    }
    if (candidate.accountQuery?.sha256Hash) {
      collectedHashes['accountAttributes'] = candidate.accountQuery.sha256Hash;
    }
    if (Object.keys(collectedHashes).length > 0) {
      credentials.pathfinderHashes = collectedHashes;
    }
    credentials.apiBaseUrl = this.apiBaseUrl;

    if (this.onConfirmedFn) {
      let accepted: boolean | void;
      try {
        accepted = await this.onConfirmedFn(
          session.userId,
          credentials,
          checkResult,
          {
            initialSnapshot: session.initialSnapshot,
            isStillActive: () => this.isSessionActive(session)
          }
        );
      } catch (error) {
        if (session.status === 'waiting') {
          session.status = 'failed';
          session.message =
            error instanceof DomainError
              ? error.message
              : '保存 Spotify 登录状态失败，请重试';
        }
        await this.cleanupSessionResources(session);
        return;
      }
      if (accepted === false) {
        if (session.status === 'waiting') {
          session.status = 'failed';
          session.message = '检测到 Spotify 凭据已更新，已保留最新连接';
        }
        await this.cleanupSessionResources(session);
        return;
      }
    }

    if (!this.isSessionActive(session)) {
      this.expireIfPastDeadline(session);
      await this.cleanupSessionResources(session);
      return;
    }

    session.market = checkResult.market;
    session.accountLabel = checkResult.accountLabel;
    session.tokenExpiresAt = credentials.expiresAt;
    session.status = 'confirmed';
    session.message = '已连接 Spotify';
    await this.cleanupSessionResources(session);
  }

  private cleanupSessionResources(session: InternalWebLoginSession): Promise<void> {
    if (session.cleanupPromise) {
      return session.cleanupPromise;
    }
    session.cleanupStarted = true;
    session.cleanupPromise = (async () => {
      session.abortController.abort();
      if (session.timer !== null) {
        clearTimeout(session.timer);
        session.timer = null;
      }
      if (session.collector) {
        session.collector.dispose();
        session.collector = null;
      }
      const handle = session.browserHandle;
      session.browserHandle = null;
      if (handle) {
        try {
          await handle.close();
        } catch {
          // 忽略进程清理异常
        }
      }
    })();
    return session.cleanupPromise;
  }
}

// ───────────────────────────── 无头持久化浏览器自动续期 ─────────────────────────────

export interface SpotifyWebSessionRefreshInput {
  userId: string;
  /** 现有凭据中的 sp_dc（仅作提示，续期完全依赖持久化 profile）。 */
  spDc?: string;
  /** 现有旧 accessToken（用于过滤浏览器缓存中尚未轮换的陈旧候选）。 */
  previousAccessToken?: string;
  market?: string;
}

export interface SpotifyWebSessionRefreshResult {
  accessToken: string;
  expiresAt: number;
  clientToken?: string;
  spDc?: string;
  market?: string;
  appPlatform?: string;
  spotifyAppVersion?: string;
  pathfinderHashes?: Record<string, string>;
  apiBaseUrl: string;
  accountLabel: string | null;
  platformUserId: string | null;
}

export type SpotifyWebSessionRefresher = (
  input: SpotifyWebSessionRefreshInput
) => Promise<SpotifyWebSessionRefreshResult>;

export interface SpotifyWebSessionRefresherOptions {
  dataDir?: string;
  targetUrl?: string;
  apiBaseUrl?: string;
  /** 无头续期严格超时（毫秒），默认 30 秒。 */
  timeoutMs?: number;
  /** 失败冷却（毫秒）：冷却期内直接复抛上次错误，绝不重复拉起浏览器。 */
  cooldownMs?: number;
  fetchImpl?: SpotifyFetch;
  detectBrowser?: BrowserDetector;
  launchBrowser?: BrowserLauncher;
  createWebSocket?: CdpWebSocketFactory;
  checkAuth?: SpotifyWebLoginAuthChecker;
  now?: () => number;
  nudgeDelayMs?: number;
}

interface RefreshCooldownEntry {
  retryUntilMs: number;
  error: DomainError;
}

function cloneDomainError(error: DomainError, overrideRetryAfterMs?: number): DomainError {
  if (error instanceof AuthExpiredError) {
    return new AuthExpiredError('spotify', error.message);
  }
  if (error instanceof RateLimitedError) {
    return new RateLimitedError(
      clampRetryAfterMs(overrideRetryAfterMs ?? error.retryAfterMs),
      error.message
    );
  }
  return new DomainError(error.code, error.message);
}

/**
 * 创建「无头持久化浏览器续期」函数。
 *
 * 背景：Spotify 2025-2026 在 open.spotify.com/api/token 启用了高频轮换的 TOTP 签名，
 * 手写静态 TOTP 密钥几周就会失效；而持久化 profile 里保留了 sp_dc 登录态，
 * 用无头 Chromium 打开 open.spotify.com 几秒，让 Spotify 自己的最新网页 JS 产出新 Bearer，
 * 即可天然免疫 TOTP 轮换。
 *
 * 风控保障：
 * - 单飞互斥：同用户并发续期共享同一个 Promise，绝不同时拉起多个无头浏览器。
 * - 失败冷却退避：上次失败后冷却期内直接复抛同一错误，绝不连续拉起浏览器。
 * - 严格超时 + 必定 kill 干净无头进程（防止孤儿进程）。
 * - 未登录（sp_dc 失效 / 仅拿到匿名 token / 超时无登录态）统一抛
 *   `AuthExpiredError('spotify', 'Spotify 网页登录态已过期，请点击重新登录')`，
 *   触发既有游标冻结与掉线提醒机制。
 */
export function createSpotifyWebSessionRefresher(
  options: SpotifyWebSessionRefresherOptions = {}
): SpotifyWebSessionRefresher {
  const dataDir = options.dataDir ?? DEFAULT_SPOTIFY_DATA_DIR;
  const targetUrl = options.targetUrl ?? DEFAULT_SPOTIFY_WEB_LOGIN_URL;
  const apiBaseUrl = (
    options.apiBaseUrl ?? DEFAULT_SPOTIFY_API_BASE_URL
  ).replace(/\/+$/, '');
  const timeoutMs = Math.max(
    1,
    Math.trunc(
      options.timeoutMs ?? DEFAULT_SPOTIFY_HEADLESS_REFRESH_TIMEOUT_MS
    )
  );
  const cooldownMs = Math.max(
    0,
    Math.trunc(
      options.cooldownMs ?? DEFAULT_SPOTIFY_HEADLESS_REFRESH_COOLDOWN_MS
    )
  );
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const detectBrowser = options.detectBrowser ?? (() => detectChromiumExecutable());
  const launchBrowser = options.launchBrowser ?? defaultLaunchHeadlessBrowser;
  const createWebSocket = options.createWebSocket ?? defaultCreateWebSocket;
  const hasCustomCheckAuth = options.checkAuth !== undefined;
  const checkAuthFn: SpotifyWebLoginAuthChecker =
    options.checkAuth ??
    ((input) => verifySpotifyWebSession(input, { fetchImpl }));
  const now = options.now ?? (() => Date.now());
  const nudgeDelayMs =
    options.nudgeDelayMs ?? DEFAULT_SPOTIFY_HEADLESS_REFRESH_NUDGE_DELAY_MS;

  const inFlight = new Map<string, Promise<SpotifyWebSessionRefreshResult>>();
  const cooldowns = new Map<string, RefreshCooldownEntry>();

  const expired = (): AuthExpiredError =>
    new AuthExpiredError('spotify', SPOTIFY_WEB_SESSION_EXPIRED_MESSAGE);

  const normalizeTransientError = (error: unknown): DomainError => {
    if (error instanceof DomainError) {
      return error;
    }
    return new DomainError('UPSTREAM_ERROR', 'Spotify 无头续期暂时失败，请稍后重试');
  };

  return async (input) => {
    const existing = inFlight.get(input.userId);
    if (existing) {
      return existing;
    }

    const cooldown = cooldowns.get(input.userId);
    if (cooldown && now() < cooldown.retryUntilMs) {
      // 冷却期内不拉起浏览器，直接复抛上次错误（保留剩余限流时间与瞬态语义，避免击穿 429 冷却或误标 expired）
      throw cloneDomainError(cooldown.error, cooldown.retryUntilMs - now());
    }

    const task = (async (): Promise<SpotifyWebSessionRefreshResult> => {
      try {
        const refreshed = await runHeadlessRefresh(input);
        cooldowns.delete(input.userId);
        return refreshed;
      } catch (error) {
        const domainError = normalizeTransientError(error);
        const effectiveCooldownMs =
          domainError instanceof RateLimitedError
            ? Math.max(cooldownMs, clampRetryAfterMs(domainError.retryAfterMs))
            : cooldownMs;
        cooldowns.set(input.userId, {
          retryUntilMs: now() + effectiveCooldownMs,
          error:
            domainError instanceof RateLimitedError
              ? new RateLimitedError(clampRetryAfterMs(domainError.retryAfterMs), domainError.message)
              : domainError
        });
        throw domainError;
      } finally {
        inFlight.delete(input.userId);
      }
    })();

    inFlight.set(input.userId, task);
    return task;
  };

  async function runHeadlessRefresh(
    input: SpotifyWebSessionRefreshInput
  ): Promise<SpotifyWebSessionRefreshResult> {
    const executablePath = detectBrowser();
    if (!executablePath) {
      throw new DomainError(
        'BROWSER_UNAVAILABLE',
        '当前环境未检测到可用的图形浏览器，无法执行无头续期'
      );
    }

    const abortController = new AbortController();
    const checkAbortController = new AbortController();
    let browserHandle: SpawnedBrowserHandle | null = null;
    let collector: SpotifyCdpCollector | null = null;
    let settled = false;
    let verifying = false;
    let pendingCandidate: SpotifyCapturedCandidate | null = null;
    let sawExplicitUnauthorized = false;
    let sawValidNonAnonCandidate = false;
    let lastTransientError: DomainError | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const cleanup = async (): Promise<void> => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      abortController.abort();
      checkAbortController.abort();
      if (collector) {
        collector.dispose();
        collector = null;
      }
      const handle = browserHandle;
      browserHandle = null;
      if (handle) {
        try {
          // 必须 kill 干净无头进程，杜绝孤儿进程
          await handle.close();
        } catch {
          // 忽略进程清理异常
        }
      }
    };

    try {
      try {
        browserHandle = await launchBrowser({
          executablePath,
          userDataDir: join(dataDir, SPOTIFY_BROWSER_PROFILE_DIR_NAME),
          targetUrl,
          signal: abortController.signal
        });
      } catch (error) {
        if (error instanceof DomainError && !(error instanceof AuthExpiredError)) {
          throw error;
        }
        throw new DomainError('UPSTREAM_ERROR', 'Spotify 无头浏览器启动失败，请稍后重试');
      }

      const wsEndpoint = browserHandle.wsEndpoint;

      const outcome = await new Promise<SpotifyWebSessionRefreshResult>(
        (resolveResult, rejectResult) => {
          const resolveFailureError = (reason?: 'ws-error' | 'ws-closed'): DomainError => {
            // 若新非匿名候选正在校验中（即使此前旧候选曾被拒绝），外层总超时必须归类为瞬态超时，绝不误标 expired
            if (verifying) {
              return new DomainError('UPSTREAM_TIMEOUT', 'Spotify 无头续期校验超时，请稍后重试');
            }
            if (sawExplicitUnauthorized) {
              return expired();
            }
            if (lastTransientError) {
              return cloneDomainError(lastTransientError);
            }
            if (sawValidNonAnonCandidate) {
              return new DomainError('UPSTREAM_TIMEOUT', 'Spotify 无头续期校验超时，请稍后重试');
            }
            if (reason === 'ws-error' || reason === 'ws-closed') {
              return new DomainError('UPSTREAM_UNAVAILABLE', '无头浏览器调试连接中断，请稍后重试');
            }
            return expired();
          };

          const fail = (reason?: 'ws-error' | 'ws-closed'): void => {
            if (settled) {
              return;
            }
            settled = true;
            checkAbortController.abort();
            rejectResult(resolveFailureError(reason));
          };

          const processCandidate = async (
            candidate: SpotifyCapturedCandidate
          ): Promise<void> => {
            if (settled) {
              return;
            }
            // 过滤与旧令牌相同或已经过期的陈旧候选，继续等待浏览器产出新令牌
            if (
              input.previousAccessToken &&
              candidate.accessToken === input.previousAccessToken
            ) {
              collector?.markFailed(candidate.fingerprint);
              return;
            }
            if (candidate.expiresAt !== null && candidate.expiresAt <= now()) {
              collector?.markFailed(candidate.fingerprint);
              return;
            }
            // 默认真实 Spotify 无头启动阶段：若 /api/token 先到但 client-token 与 pathfinderProfile 均未就绪，
            // 先静默等待它们到达再校验，避免提前拿半成品白撞 /v1/me 触发 429 中止续期。
            if (
              apiBaseUrl === DEFAULT_SPOTIFY_API_BASE_URL &&
              !hasCustomCheckAuth &&
              !candidate.clientToken &&
              !candidate.pathfinderProfile?.platformUserId
            ) {
              return;
            }

            sawValidNonAnonCandidate = true;
            // 一旦新非匿名候选进入校验，清除先前旧/坏候选的 rejected 标记
            sawExplicitUnauthorized = false;
            const checkInput = buildCheckInputFromCandidate(candidate, apiBaseUrl);
            checkInput.signal = checkAbortController.signal;
            try {
              const check = await checkAuthFn(checkInput);
              if (settled) {
                return;
              }
              if (!check.valid || !check.platformUserId) {
                sawExplicitUnauthorized = true;
                collector?.markFailed(candidate.fingerprint);
                return;
              }
              const refreshed: SpotifyWebSessionRefreshResult = {
                accessToken: candidate.accessToken,
                expiresAt: candidate.expiresAt ?? now() + 3_600_000,
                apiBaseUrl,
                accountLabel: check.accountLabel,
                platformUserId: check.platformUserId
              };
              if (candidate.clientToken) {
                refreshed.clientToken = candidate.clientToken;
              }
              if (candidate.spDc) {
                refreshed.spDc = candidate.spDc;
              }
              if (candidate.appPlatform) {
                refreshed.appPlatform = candidate.appPlatform;
              }
              if (candidate.spotifyAppVersion) {
                refreshed.spotifyAppVersion = candidate.spotifyAppVersion;
              }
              const refreshHashes: Record<string, string> = {};
              if (candidate.profileQuery?.sha256Hash) {
                refreshHashes['profileAttributes'] = candidate.profileQuery.sha256Hash;
              }
              if (candidate.accountQuery?.sha256Hash) {
                refreshHashes['accountAttributes'] = candidate.accountQuery.sha256Hash;
              }
              if (Object.keys(refreshHashes).length > 0) {
                refreshed.pathfinderHashes = refreshHashes;
              }
              const market = check.market ?? input.market;
              if (market) {
                refreshed.market = market;
              }
              settled = true;
              resolveResult(refreshed);
            } catch (error) {
              if (settled) {
                return;
              }
              if (error instanceof AuthExpiredError) {
                sawExplicitUnauthorized = true;
                collector?.markFailed(candidate.fingerprint);
                return;
              }
              // 一旦收到 RateLimitedError，立刻中止本次续期剩余等待/校验并向上抛出，严禁换候选 100ms 追打
              if (error instanceof RateLimitedError) {
                settled = true;
                checkAbortController.abort();
                rejectResult(
                  new RateLimitedError(
                    clampRetryAfterMs(error.retryAfterMs),
                    error.message
                  )
                );
                return;
              }
              const transientError = normalizeTransientError(error);
              lastTransientError = transientError;
              collector?.markTransientFailure(
                candidate.fingerprint,
                TRANSIENT_FINGERPRINT_COOLDOWN_MS,
                candidate.pathfinderProfile !== undefined
              );
            }
          };

          const pumpCandidate = (candidate: SpotifyCapturedCandidate): void => {
            if (settled) {
              return;
            }
            if (verifying) {
              pendingCandidate = candidate;
              return;
            }
            verifying = true;
            void (async () => {
              let current: SpotifyCapturedCandidate | null = candidate;
              while (current && !settled) {
                pendingCandidate = null;
                await processCandidate(current);
                current = pendingCandidate;
              }
              verifying = false;
            })();
          };

          timer = setTimeout(() => fail(), timeoutMs);
          timer.unref?.();

          collector = createSpotifyCdpCollector({
            wsEndpoint,
            createWebSocket,
            nudgeUrl: `${targetUrl.replace(/\/+$/, '')}/collection`,
            nudgeDelayMs,
            isActive: () => !settled,
            now,
            onCandidate: pumpCandidate,
            onFailure: (reason) => fail(reason)
          });
          collector.start();
        }
      );

      return outcome;
    } catch (error) {
      throw normalizeTransientError(error);
    } finally {
      await cleanup();
    }
  }
}
