import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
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
  DomainError,
  type AuthCheckResult
} from '../../../core/src/index.js';
import {
  DEFAULT_APPLE_MUSIC_API_BASE_URL,
  DEFAULT_APPLE_MUSIC_ORIGIN,
  type AppleMusicWebCredentials
} from './credentials.js';
import { checkAppleMusicAuth, type AppleMusicFetch } from './protocol.js';

export const DEFAULT_APPLE_MUSIC_LOGIN_URL = 'https://music.apple.com';
export const DEFAULT_WEB_LOGIN_TIMEOUT_MS = 3 * 60_000;
export const DEFAULT_APPLE_MUSIC_DATA_DIR = join(homedir(), '.music-pilot');

const DEFAULT_API_HOSTS = new Set([
  'amp-api.music.apple.com',
  'amp-api-edge.music.apple.com',
  'api.music.apple.com'
]);
const EDGE_API_HOST_RE = /^amp-api(?:-[a-z0-9-]+)?\.music\.apple\.com$/i;
const COOKIE_POLL_URLS = [
  'https://music.apple.com',
  'https://amp-api.music.apple.com',
  'https://amp-api-edge.music.apple.com'
];
const COOKIE_POLL_INTERVAL_MS = 1_500;
const MAX_ALLOWED_REQUEST_IDS = 512;
const WEB_LOGIN_TIMEOUT_MESSAGE = '网页登录等待超时，请重新点击「一键打开网页登录」';
const ATTACHABLE_NETWORK_TARGET_TYPES = new Set(['page', 'iframe', 'worker', 'service_worker']);
const EXTRACT_DEV_TOKEN_EXPRESSION = `(() => {
  try {
    const meta = document.querySelector('meta[name="desktop-music-app/config/environment"]');
    const content = meta && meta.getAttribute('content');
    if (!content) return null;
    const parsed = JSON.parse(decodeURIComponent(content));
    const token = parsed && parsed.MEDIA_API && parsed.MEDIA_API.token;
    return typeof token === 'string' && token.trim() ? token.trim() : null;
  } catch {
    return null;
  }
})()`;
const STOREFRONT_CODE_RE = /^[a-z]{2}$/;
const CATALOG_PATH_RE = /\/v1\/catalog\/([a-z]{2})(?:\/|$|\?)/i;
const PAGE_STOREFRONT_RE = /^https?:\/\/music\.apple\.com\/([a-z]{2})(?:\/|$|\?)/i;
const DEVTOOLS_WS_RE = /DevTools listening on (ws:\/\/[^\s]+)/i;
const DEVTOOLS_PORT_MTIME_TOLERANCE_MS = 10;
const WS_RETRY_WINDOW_MS = 3_000;
const WS_RETRY_DELAY_MS = 200;
const MAX_WS_CONNECT_RETRIES = 5;

export type WebLoginSessionStatus = 'waiting' | 'confirmed' | 'expired' | 'failed';

export interface AppleMusicWebLoginPublicState {
  sessionId: string;
  status: WebLoginSessionStatus;
  message: string;
  storefront: string | null;
  accountLabel: string | null;
  expiresAt: number;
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
export type BrowserLauncher = (input: LaunchBrowserInput) => Promise<SpawnedBrowserHandle>;
export type CdpWebSocketFactory = (url: string) => CdpWebSocketLike;

export interface AccountVersionSnapshot {
  id: string;
  updatedAt: number;
  credentials?: string;
}

export interface AppleMusicWebLoginManagerOptions {
  dataDir?: string;
  targetUrl?: string;
  apiBaseUrl?: string;
  origin?: string;
  allowedApiHosts?: string[];
  timeoutMs?: number;
  fetchImpl?: AppleMusicFetch;
  detectBrowser?: BrowserDetector;
  launchBrowser?: BrowserLauncher;
  createWebSocket?: CdpWebSocketFactory;
  checkAuth?: (credentials: AppleMusicWebCredentials) => Promise<AuthCheckResult>;
  getAccountSnapshot?: (userId: string) => AccountVersionSnapshot | null;
  onConfirmed?: (
    userId: string,
    credentials: AppleMusicWebCredentials,
    checkResult: AuthCheckResult,
    context: { initialSnapshot: AccountVersionSnapshot | null; isStillActive: () => boolean }
  ) => Promise<boolean | void> | boolean | void;
  now?: () => number;
  /** 若页面已登录但迟迟未触发 amp-api 请求，延迟触发一次温和导航以唤醒令牌请求（毫秒）。 */
  nudgeDelayMs?: number;
}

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
      entries = readdirSync(root).filter((name) => name.startsWith('chromium-')).sort().reverse();
    } catch {
      continue;
    }
    for (const entry of entries) {
      const base = join(root, entry);
      results.push(
        join(base, 'chrome-mac-arm64', 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing'),
        join(base, 'chrome-mac', 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing'),
        join(base, 'chrome-mac', 'Chromium.app', 'Contents', 'MacOS', 'Chromium'),
        join(base, 'chrome-linux', 'chrome')
      );
    }
  }
  return results;
}

/**
 * 自动探测本机可用的 Chromium 系图形浏览器可执行文件。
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
    // macOS 常见浏览器
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
    // Playwright 预装 Chromium
    ...findPlaywrightChromiumPaths(home),
    // Linux 常见浏览器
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

function readDevToolsActivePort(userDataDir: string, minMtimeMs?: number): string | null {
  const portFile = join(userDataDir, 'DevToolsActivePort');
  try {
    if (!existsSync(portFile)) {
      return null;
    }
    if (minMtimeMs !== undefined && statSync(portFile).mtimeMs < minMtimeMs - DEVTOOLS_PORT_MTIME_TOLERANCE_MS) {
      return null;
    }
    const content = readFileSync(portFile, 'utf8');
    const lines = content.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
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
      // 等进程在 SIGKILL 后真正触发 exit 再返回，避免遗留存活进程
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

export async function defaultLaunchBrowser(input: LaunchBrowserInput): Promise<SpawnedBrowserHandle> {
  mkdirSync(input.userDataDir, { recursive: true });
  removeDevToolsActivePort(input.userDataDir);
  const launchStartedAtMs = Date.now();
  const args = [
    `--user-data-dir=${input.userDataDir}`,
    '--remote-debugging-port=0',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-blink-features=AutomationControlled',
    '--new-window',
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

function defaultCreateWebSocket(url: string): CdpWebSocketLike {
  return new WebSocket(url);
}

function readHeaderCaseInsensitive(headers: Record<string, unknown>, targetName: string): string | null {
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

function extractCookieValue(cookieHeader: string | null, targetName: string): string | null {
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

function extractStorefrontFromUrl(rawUrl: string): string | null {
  const catalogMatch = CATALOG_PATH_RE.exec(rawUrl);
  if (catalogMatch?.[1] && STOREFRONT_CODE_RE.test(catalogMatch[1].toLowerCase())) {
    return catalogMatch[1].toLowerCase();
  }
  const pageMatch = PAGE_STOREFRONT_RE.exec(rawUrl);
  if (pageMatch?.[1] && STOREFRONT_CODE_RE.test(pageMatch[1].toLowerCase())) {
    return pageMatch[1].toLowerCase();
  }
  return null;
}

function snapshotsMatch(
  a: AccountVersionSnapshot | null,
  b: AccountVersionSnapshot | null
): boolean {
  if (a === null || b === null) {
    return a === b;
  }
  return a.id === b.id && a.updatedAt === b.updatedAt && a.credentials === b.credentials;
}

interface InternalWebLoginSession {
  sessionId: string;
  userId: string;
  status: WebLoginSessionStatus;
  message: string;
  storefront: string | null;
  accountLabel: string | null;
  createdAt: number;
  expiresAt: number;
  initialSnapshot: AccountVersionSnapshot | null;
  abortController: AbortController;
  browserHandle: SpawnedBrowserHandle | null;
  ws: CdpWebSocketLike | null;
  timer: ReturnType<typeof setTimeout> | null;
  nudgeTimer: ReturnType<typeof setTimeout> | null;
  cookiePollTimer: ReturnType<typeof setInterval> | null;
  wsRetryTimer: ReturnType<typeof setTimeout> | null;
  cleanupStarted: boolean;
  cleanupPromise: Promise<void> | null;
  finalizing: boolean;
  capturedDeveloperToken: string | null;
  capturedMediaUserToken: string | null;
  capturedStorefront: string | null;
  attachedPageSessionIds: Set<string>;
  attachedTargetIds: Set<string>;
  allowedRequestIds: Set<string>;
}

/**
 * Apple Music 本机一键网页登录自动捕获管理器。
 * 通过独立持久化浏览器目录 + Node 原生 WebSocket CDP 被动监听 amp-api 请求头，
 * 自动提取 Developer Token / Media User Token / Storefront 并校验加密落盘。
 * 任何日志与返回值均严禁包含任何 Token 原文。
 */
export class AppleMusicWebLoginManager {
  private readonly dataDir: string;
  private readonly targetUrl: string;
  private readonly apiBaseUrl: string;
  private readonly origin: string;
  private readonly allowedApiHosts: Set<string>;
  private readonly timeoutMs: number;
  private readonly fetchImpl: AppleMusicFetch;
  private readonly detectBrowser: BrowserDetector;
  private readonly launchBrowser: BrowserLauncher;
  private readonly createWebSocket: CdpWebSocketFactory;
  private readonly checkAuthFn: (credentials: AppleMusicWebCredentials) => Promise<AuthCheckResult>;
  private readonly getAccountSnapshotFn: AppleMusicWebLoginManagerOptions['getAccountSnapshot'];
  private readonly onConfirmedFn: AppleMusicWebLoginManagerOptions['onConfirmed'];
  private readonly now: () => number;
  private readonly nudgeDelayMs: number;
  private readonly sessions = new Map<string, InternalWebLoginSession>();

  constructor(options: AppleMusicWebLoginManagerOptions = {}) {
    this.dataDir = options.dataDir ?? DEFAULT_APPLE_MUSIC_DATA_DIR;
    this.targetUrl = options.targetUrl ?? DEFAULT_APPLE_MUSIC_LOGIN_URL;
    this.apiBaseUrl = (options.apiBaseUrl ?? DEFAULT_APPLE_MUSIC_API_BASE_URL).replace(/\/+$/, '');
    this.origin = (options.origin ?? DEFAULT_APPLE_MUSIC_ORIGIN).replace(/\/+$/, '');
    this.allowedApiHosts = new Set([
      ...DEFAULT_API_HOSTS,
      ...(options.allowedApiHosts ?? []).map((h) => h.toLowerCase())
    ]);
    this.timeoutMs = options.timeoutMs ?? DEFAULT_WEB_LOGIN_TIMEOUT_MS;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.detectBrowser = options.detectBrowser ?? (() => detectChromiumExecutable());
    this.launchBrowser = options.launchBrowser ?? defaultLaunchBrowser;
    this.createWebSocket = options.createWebSocket ?? defaultCreateWebSocket;
    this.checkAuthFn =
      options.checkAuth ??
      ((credentials) =>
        checkAppleMusicAuth(
          {
            developerToken: credentials.developerToken,
            mediaUserToken: credentials.mediaUserToken,
            storefront: credentials.storefront,
            origin: credentials.origin ?? this.origin,
            apiBaseUrl: credentials.apiBaseUrl ?? this.apiBaseUrl
          },
          { fetchImpl: this.fetchImpl }
        ));
    this.getAccountSnapshotFn = options.getAccountSnapshot;
    this.onConfirmedFn = options.onConfirmed;
    this.now = options.now ?? (() => Date.now());
    this.nudgeDelayMs = options.nudgeDelayMs ?? 12_000;
  }

  async startSession(userId: string): Promise<AppleMusicWebLoginPublicState> {
    const executablePath = this.detectBrowser();
    if (!executablePath) {
      throw new DomainError(
        'BROWSER_UNAVAILABLE',
        '当前环境未检测到可用的图形浏览器，请展开「高级：手动粘贴凭证」完成连接'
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
      message: '已在弹出的浏览器窗口中打开 Apple Music，登录完成后会自动识别并保存',
      storefront: null,
      accountLabel: null,
      createdAt,
      expiresAt,
      initialSnapshot: this.getAccountSnapshotFn ? this.getAccountSnapshotFn(userId) : null,
      abortController,
      browserHandle: null,
      ws: null,
      timer: null,
      nudgeTimer: null,
      cookiePollTimer: null,
      wsRetryTimer: null,
      cleanupStarted: false,
      cleanupPromise: null,
      finalizing: false,
      capturedDeveloperToken: null,
      capturedMediaUserToken: null,
      capturedStorefront: null,
      attachedPageSessionIds: new Set(),
      attachedTargetIds: new Set(),
      allowedRequestIds: new Set()
    };

    this.sessions.set(sessionId, session);

    const userDataDir = join(this.dataDir, 'apple-music-browser');
    let browserHandle: SpawnedBrowserHandle;
    try {
      browserHandle = await this.launchBrowser({
        executablePath,
        userDataDir,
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
          : '未能启动浏览器登录窗口，请展开「高级：手动粘贴凭证」';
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

    this.attachCdpListener(session, browserHandle.wsEndpoint);
    return this.toPublicState(session);
  }

  getSession(userId: string, sessionId: string): AppleMusicWebLoginPublicState | null {
    const session = this.sessions.get(sessionId);
    if (!session || session.userId !== userId) {
      return null;
    }
    this.expireIfPastDeadline(session);
    return this.toPublicState(session);
  }

  async cancelSession(userId: string, sessionId: string): Promise<AppleMusicWebLoginPublicState | null> {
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
   * 启动中的会话会在启动完成后立即关闭浏览器句柄并保持取消态。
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

  private toPublicState(session: InternalWebLoginSession): AppleMusicWebLoginPublicState {
    return {
      sessionId: session.sessionId,
      status: session.status,
      message: session.message,
      storefront: session.storefront,
      accountLabel: session.accountLabel,
      expiresAt: session.expiresAt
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

  private attachCdpListener(session: InternalWebLoginSession, wsEndpoint: string): void {
    const connectStartedAt = this.now();

    const connectWs = (attempt: number): void => {
      if (!this.isSessionActive(session) || session.finalizing) {
        return;
      }

      const ws = this.createWebSocket(wsEndpoint);
      session.ws = ws;
      let opened = false;
      let retrying = false;

      let nextCmdId = 1;
      const pendingCommands = new Map<number, 'getTargets' | 'getCookies' | 'extractDevToken'>();

      const sendCdp = (
        method: string,
        params: Record<string, unknown> = {},
        cdpSessionId?: string,
        trackAs?: 'getTargets' | 'getCookies' | 'extractDevToken'
      ) => {
        if (session.ws !== ws || session.cleanupStarted || session.status !== 'waiting') {
          return;
        }
        try {
          const id = nextCmdId++;
          if (trackAs) {
            pendingCommands.set(id, trackAs);
          }
          const payload: Record<string, unknown> = {
            id,
            method,
            params
          };
          if (cdpSessionId) {
            payload['sessionId'] = cdpSessionId;
          }
          ws.send(JSON.stringify(payload));
        } catch {
          // 连接已关闭时忽略
        }
      };

      const requestCookies = (cdpSessionId?: string) => {
        if (session.capturedMediaUserToken || !this.isSessionActive(session) || session.finalizing) {
          return;
        }
        sendCdp('Network.getCookies', { urls: COOKIE_POLL_URLS }, cdpSessionId, 'getCookies');
      };

      const requestDevTokenFallback = (cdpSessionId: string) => {
        if (session.capturedDeveloperToken || !this.isSessionActive(session) || session.finalizing) {
          return;
        }
        sendCdp(
          'Runtime.evaluate',
          {
            expression: EXTRACT_DEV_TOKEN_EXPRESSION,
            returnByValue: true
          },
          cdpSessionId,
          'extractDevToken'
        );
      };

      const enableOnTarget = (cdpSessionId: string, targetType: string) => {
        sendCdp('Network.enable', {}, cdpSessionId);
        if (targetType === '' || targetType === 'page') {
          session.attachedPageSessionIds.add(cdpSessionId);
          sendCdp('Page.enable', {}, cdpSessionId);
          requestCookies(cdpSessionId);
          requestDevTokenFallback(cdpSessionId);
        }
      };

      ws.addEventListener('open', () => {
        if (session.ws !== ws) {
          return;
        }
        opened = true;
        if (this.expireIfPastDeadline(session)) {
          return;
        }
        sendCdp('Target.setAutoAttach', {
          autoAttach: true,
          waitForDebuggerOnStart: false,
          flatten: true
        });
        sendCdp('Target.getTargets', {}, undefined, 'getTargets');
        sendCdp('Network.enable', {});
        requestCookies();

        // 主动轮询已登录 Cookie，避免持久化 Profile 已处于登录态时长时间空等
        session.cookiePollTimer = setInterval(() => {
          if (this.expireIfPastDeadline(session)) {
            return;
          }
          if (session.status !== 'waiting' || session.finalizing) {
            return;
          }
          if (!session.capturedMediaUserToken) {
            if (session.attachedPageSessionIds.size > 0) {
              for (const pageSessionId of session.attachedPageSessionIds) {
                requestCookies(pageSessionId);
              }
            } else {
              requestCookies();
            }
          }
          if (!session.capturedDeveloperToken) {
            for (const pageSessionId of session.attachedPageSessionIds) {
              requestDevTokenFallback(pageSessionId);
            }
          }
        }, COOKIE_POLL_INTERVAL_MS);
        session.cookiePollTimer.unref?.();

        // 若使用持久化目录且用户已登录但未触发 amp-api 请求，短暂等待后温和导航到资料库页以唤醒请求
        if (this.nudgeDelayMs > 0) {
          session.nudgeTimer = setTimeout(() => {
            if (this.expireIfPastDeadline(session)) {
              return;
            }
            if (session.status !== 'waiting' || session.finalizing) {
              return;
            }
            if (!session.capturedDeveloperToken || !session.capturedMediaUserToken) {
              for (const pageSessionId of session.attachedPageSessionIds) {
                sendCdp('Page.navigate', { url: `${this.targetUrl}/library/songs` }, pageSessionId);
              }
            }
          }, this.nudgeDelayMs);
          session.nudgeTimer.unref?.();
        }
      });

      ws.addEventListener('message', (event) => {
        if (session.ws !== ws) {
          return;
        }
        if (this.expireIfPastDeadline(session)) {
          return;
        }
        if (session.status !== 'waiting' || session.finalizing) {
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
          const result =
            msg['result'] && typeof msg['result'] === 'object' && !Array.isArray(msg['result'])
              ? (msg['result'] as Record<string, unknown>)
              : null;
          if (!commandKind || !result) {
            return;
          }
          if (commandKind === 'getTargets') {
            const targetInfos = Array.isArray(result['targetInfos']) ? result['targetInfos'] : [];
            for (const entry of targetInfos) {
              if (!entry || typeof entry !== 'object') {
                continue;
              }
              const info = entry as Record<string, unknown>;
              const targetId = typeof info['targetId'] === 'string' ? info['targetId'] : '';
              const targetType = typeof info['type'] === 'string' ? info['type'] : '';
              if (targetType === 'page' && targetId && !session.attachedTargetIds.has(targetId)) {
                session.attachedTargetIds.add(targetId);
                sendCdp('Target.attachToTarget', { targetId, flatten: true });
              }
            }
            return;
          }
          if (commandKind === 'getCookies') {
            const cookies = Array.isArray(result['cookies']) ? result['cookies'] : [];
            for (const entry of cookies) {
              if (!entry || typeof entry !== 'object') {
                continue;
              }
              const cookie = entry as Record<string, unknown>;
              const name = typeof cookie['name'] === 'string' ? cookie['name'].toLowerCase() : '';
              const value = typeof cookie['value'] === 'string' ? cookie['value'].trim() : '';
              if (name === 'media-user-token' && value.length > 0) {
                const decoded = safeDecodeUriComponent(value).trim();
                if (decoded.length > 0) {
                  session.capturedMediaUserToken = decoded;
                  this.maybeFinalizeCredentials(session);
                  break;
                }
              }
            }
            return;
          }
          if (commandKind === 'extractDevToken') {
            const evalResult =
              result['result'] && typeof result['result'] === 'object'
                ? (result['result'] as Record<string, unknown>)
                : null;
            const value = typeof evalResult?.['value'] === 'string' ? evalResult['value'].trim() : '';
            if (value.length > 0 && !session.capturedDeveloperToken) {
              session.capturedDeveloperToken = value;
              this.maybeFinalizeCredentials(session);
            }
            return;
          }
          return;
        }

        const method = typeof msg['method'] === 'string' ? msg['method'] : '';
        const params =
          msg['params'] && typeof msg['params'] === 'object' && !Array.isArray(msg['params'])
            ? (msg['params'] as Record<string, unknown>)
            : null;

        if (!method || !params) {
          return;
        }

        if (method === 'Target.attachedToTarget') {
          const attachedSessionId = typeof params['sessionId'] === 'string' ? params['sessionId'] : '';
          const targetInfo =
            params['targetInfo'] && typeof params['targetInfo'] === 'object'
              ? (params['targetInfo'] as Record<string, unknown>)
              : null;
          const targetId = typeof targetInfo?.['targetId'] === 'string' ? targetInfo['targetId'] : '';
          const targetType = typeof targetInfo?.['type'] === 'string' ? targetInfo['type'] : '';
          const targetUrl = typeof targetInfo?.['url'] === 'string' ? targetInfo['url'] : '';
          if (targetId) {
            session.attachedTargetIds.add(targetId);
          }
          if (targetUrl) {
            const sf = extractStorefrontFromUrl(targetUrl);
            if (sf && !session.capturedStorefront) {
              session.capturedStorefront = sf;
            }
          }
          if (
            attachedSessionId &&
            (targetType === '' || ATTACHABLE_NETWORK_TARGET_TYPES.has(targetType))
          ) {
            enableOnTarget(attachedSessionId, targetType);
          }
          return;
        }

        if (method === 'Page.frameNavigated') {
          const frame =
            params['frame'] && typeof params['frame'] === 'object'
              ? (params['frame'] as Record<string, unknown>)
              : null;
          const url = typeof frame?.['url'] === 'string' ? frame['url'] : '';
          if (url) {
            const sf = extractStorefrontFromUrl(url);
            if (sf && !session.capturedStorefront) {
              session.capturedStorefront = sf;
            }
          }
          return;
        }

        if (method === 'Network.requestWillBeSent') {
          const requestId = typeof params['requestId'] === 'string' ? params['requestId'] : '';
          const req =
            params['request'] && typeof params['request'] === 'object'
              ? (params['request'] as Record<string, unknown>)
              : null;
          const reqUrl = typeof req?.['url'] === 'string' ? req['url'] : '';
          if (reqUrl && this.isAllowedApiRequestUrl(reqUrl)) {
            if (requestId) {
              this.recordAllowedRequestId(session, requestId);
            }
            const sf = extractStorefrontFromUrl(reqUrl);
            if (sf && !session.capturedStorefront) {
              session.capturedStorefront = sf;
            }
            const headers =
              req?.['headers'] && typeof req['headers'] === 'object'
                ? (req['headers'] as Record<string, unknown>)
                : null;
            if (headers) {
              this.captureHeaders(session, headers);
            }
          }
          return;
        }

        if (method === 'Network.requestWillBeSentExtraInfo') {
          const requestId = typeof params['requestId'] === 'string' ? params['requestId'] : '';
          const headers =
            params['headers'] && typeof params['headers'] === 'object'
              ? (params['headers'] as Record<string, unknown>)
              : null;
          if (!headers) {
            return;
          }
          const authority =
            readHeaderCaseInsensitive(headers, ':authority') ??
            readHeaderCaseInsensitive(headers, 'host');
          const allowedByRequestId = requestId.length > 0 && session.allowedRequestIds.has(requestId);
          const allowedByHost = authority !== null && this.isAllowedApiHost(authority);
          if (allowedByRequestId || allowedByHost) {
            this.captureHeaders(session, headers);
          }
        }
      });

      ws.addEventListener('error', () => {
        if (
          session.ws !== ws ||
          session.status !== 'waiting' ||
          session.finalizing ||
          session.cleanupStarted ||
          retrying
        ) {
          return;
        }
        const elapsedMs = this.now() - connectStartedAt;
        const processAlive = session.browserHandle?.isAlive?.() ?? true;
        if (
          !opened &&
          attempt < MAX_WS_CONNECT_RETRIES &&
          elapsedMs < WS_RETRY_WINDOW_MS &&
          processAlive
        ) {
          retrying = true;
          try {
            ws.close();
          } catch {
            // 忽略关闭异常
          }
          if (session.ws === ws) {
            session.ws = null;
          }
          if (session.wsRetryTimer !== null) {
            clearTimeout(session.wsRetryTimer);
          }
          session.wsRetryTimer = setTimeout(() => {
            session.wsRetryTimer = null;
            if (!this.isSessionActive(session) || session.finalizing) {
              return;
            }
            connectWs(attempt + 1);
          }, WS_RETRY_DELAY_MS);
          session.wsRetryTimer.unref?.();
          return;
        }
        session.status = 'failed';
        session.message = '浏览器调试连接异常中断，请重试';
        void this.cleanupSessionResources(session);
      });

      ws.addEventListener('close', () => {
        if (retrying || session.ws !== ws) {
          return;
        }
        if (session.status === 'waiting' && !session.finalizing) {
          session.status = 'expired';
          session.message = '浏览器窗口已关闭，登录尚未完成';
          void this.cleanupSessionResources(session);
        }
      });
    };

    connectWs(0);
  }

  private recordAllowedRequestId(session: InternalWebLoginSession, requestId: string): void {
    session.allowedRequestIds.delete(requestId);
    session.allowedRequestIds.add(requestId);
    while (session.allowedRequestIds.size > MAX_ALLOWED_REQUEST_IDS) {
      const oldest = session.allowedRequestIds.values().next().value;
      if (oldest === undefined) {
        break;
      }
      session.allowedRequestIds.delete(oldest);
    }
  }

  private isAllowedApiHost(rawHost: string): boolean {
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
    return this.allowedApiHosts.has(hostname) || EDGE_API_HOST_RE.test(hostname);
  }

  private isAllowedApiRequestUrl(rawUrl: string): boolean {
    try {
      const parsed = new URL(rawUrl);
      return this.isAllowedApiHost(parsed.hostname);
    } catch {
      return false;
    }
  }

  private captureHeaders(session: InternalWebLoginSession, headers: Record<string, unknown>): void {
    const authHeader = readHeaderCaseInsensitive(headers, 'authorization');
    const bearer = extractBearerToken(authHeader);
    if (bearer) {
      session.capturedDeveloperToken = bearer;
    }

    const mediaUserToken =
      readHeaderCaseInsensitive(headers, 'media-user-token') ??
      readHeaderCaseInsensitive(headers, 'music-user-token') ??
      extractCookieValue(readHeaderCaseInsensitive(headers, 'cookie'), 'media-user-token');
    if (mediaUserToken) {
      session.capturedMediaUserToken = mediaUserToken;
    }

    this.maybeFinalizeCredentials(session);
  }

  private maybeFinalizeCredentials(session: InternalWebLoginSession): void {
    if (this.expireIfPastDeadline(session)) {
      return;
    }
    if (
      session.capturedDeveloperToken &&
      session.capturedMediaUserToken &&
      !session.finalizing &&
      session.status === 'waiting'
    ) {
      session.finalizing = true;
      void this.finalizeCapturedCredentials(session);
    }
  }

  private async finalizeCapturedCredentials(session: InternalWebLoginSession): Promise<void> {
    if (!this.isSessionActive(session)) {
      this.expireIfPastDeadline(session);
      await this.cleanupSessionResources(session);
      return;
    }
    const developerToken = session.capturedDeveloperToken;
    const mediaUserToken = session.capturedMediaUserToken;
    if (!developerToken || !mediaUserToken) {
      session.finalizing = false;
      return;
    }

    const initialStorefront = session.capturedStorefront ?? 'us';
    const probeCredentials: AppleMusicWebCredentials = {
      developerToken,
      mediaUserToken,
      storefront: initialStorefront,
      origin: this.origin,
      apiBaseUrl: this.apiBaseUrl
    };

    try {
      const checkResult = await this.checkAuthFn(probeCredentials);
      // 校验返回后先检查会话是否仍处于活跃 waiting 态且未超过绝对截止时间（绝不写库或翻回 confirmed）
      if (!this.isSessionActive(session)) {
        this.expireIfPastDeadline(session);
        await this.cleanupSessionResources(session);
        return;
      }
      if (!checkResult.valid) {
        session.finalizing = false;
        session.status = 'failed';
        session.message = '已捕获凭证但 Apple Music 校验未通过，请重新登录';
        await this.cleanupSessionResources(session);
        return;
      }

      // 写库前核对账号版本快照，防止迟到捕获覆盖用户并发手动保存的新凭据
      if (this.getAccountSnapshotFn) {
        const latestSnapshot = this.getAccountSnapshotFn(session.userId);
        if (!snapshotsMatch(session.initialSnapshot, latestSnapshot)) {
          session.status = 'failed';
          session.message = '检测到 Apple Music 凭据已更新，已保留最新连接';
          await this.cleanupSessionResources(session);
          return;
        }
      }

      const detectedStorefront =
        checkResult.accountLabel && STOREFRONT_CODE_RE.test(checkResult.accountLabel.toLowerCase())
          ? checkResult.accountLabel.toLowerCase()
          : initialStorefront;

      const finalCredentials: AppleMusicWebCredentials = {
        ...probeCredentials,
        storefront: detectedStorefront
      };

      if (this.onConfirmedFn) {
        const accepted = await this.onConfirmedFn(
          session.userId,
          finalCredentials,
          checkResult,
          {
            initialSnapshot: session.initialSnapshot,
            isStillActive: () => this.isSessionActive(session)
          }
        );
        if (accepted === false) {
          if (session.status === 'waiting') {
            session.status = 'failed';
            session.message = '检测到 Apple Music 凭据已更新，已保留最新连接';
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

      session.storefront = detectedStorefront;
      session.accountLabel = checkResult.accountLabel ?? detectedStorefront;
      session.status = 'confirmed';
      session.message = `Apple Music 已连接（区域：${detectedStorefront.toUpperCase()}）`;
      await this.cleanupSessionResources(session);
    } catch (error) {
      if (session.status === 'waiting') {
        session.status = 'failed';
        session.message =
          error instanceof DomainError
            ? error.message
            : '校验或保存 Apple Music 凭证失败，请重试';
      }
      await this.cleanupSessionResources(session);
    }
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
      if (session.nudgeTimer !== null) {
        clearTimeout(session.nudgeTimer);
        session.nudgeTimer = null;
      }
      if (session.cookiePollTimer !== null) {
        clearInterval(session.cookiePollTimer);
        session.cookiePollTimer = null;
      }
      if (session.wsRetryTimer !== null) {
        clearTimeout(session.wsRetryTimer);
        session.wsRetryTimer = null;
      }
      session.allowedRequestIds.clear();

      if (session.ws) {
        try {
          session.ws.close();
        } catch {
          // 忽略关闭异常
        }
        session.ws = null;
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
