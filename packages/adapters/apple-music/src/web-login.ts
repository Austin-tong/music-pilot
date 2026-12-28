import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  accessSync,
  constants as fsConstants,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync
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

const DEFAULT_API_HOSTS = new Set(['amp-api.music.apple.com', 'api.music.apple.com']);
const STOREFRONT_CODE_RE = /^[a-z]{2}$/;
const CATALOG_PATH_RE = /\/v1\/catalog\/([a-z]{2})(?:\/|$|\?)/i;
const PAGE_STOREFRONT_RE = /^https?:\/\/music\.apple\.com\/([a-z]{2})(?:\/|$|\?)/i;
const DEVTOOLS_WS_RE = /DevTools listening on (ws:\/\/[^\s]+)/i;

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

function readDevToolsActivePort(userDataDir: string): string | null {
  const portFile = join(userDataDir, 'DevToolsActivePort');
  try {
    if (!existsSync(portFile)) {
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

async function defaultLaunchBrowser(input: LaunchBrowserInput): Promise<SpawnedBrowserHandle> {
  mkdirSync(input.userDataDir, { recursive: true });
  const args = [
    `--user-data-dir=${input.userDataDir}`,
    '--remote-debugging-port=0',
    '--no-first-run',
    '--no-default-browser-check',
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
      const fromFile = readDevToolsActivePort(input.userDataDir);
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
    close: () => closeChildProcess(child)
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
  cleanupStarted: boolean;
  cleanupPromise: Promise<void> | null;
  finalizing: boolean;
  capturedDeveloperToken: string | null;
  capturedMediaUserToken: string | null;
  capturedStorefront: string | null;
  attachedPageSessionIds: Set<string>;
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
      cleanupStarted: false,
      cleanupPromise: null,
      finalizing: false,
      capturedDeveloperToken: null,
      capturedMediaUserToken: null,
      capturedStorefront: null,
      attachedPageSessionIds: new Set()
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

    session.timer = setTimeout(() => {
      if (session.status === 'waiting') {
        session.status = 'expired';
        session.message = '网页登录等待超时，请重新点击「一键网页登录续期」';
        void this.cleanupSessionResources(session);
      }
    }, this.timeoutMs);
    session.timer.unref?.();

    this.attachCdpListener(session, browserHandle.wsEndpoint);
    return this.toPublicState(session);
  }

  getSession(userId: string, sessionId: string): AppleMusicWebLoginPublicState | null {
    const session = this.sessions.get(sessionId);
    if (!session || session.userId !== userId) {
      return null;
    }
    if (session.status === 'waiting' && this.now() >= session.expiresAt) {
      session.status = 'expired';
      session.message = '网页登录等待超时，请重新点击「一键网页登录续期」';
      void this.cleanupSessionResources(session);
    }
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

  private attachCdpListener(session: InternalWebLoginSession, wsEndpoint: string): void {
    const ws = this.createWebSocket(wsEndpoint);
    session.ws = ws;

    let nextCmdId = 1;
    const sendCdp = (method: string, params: Record<string, unknown> = {}, cdpSessionId?: string) => {
      if (session.cleanupStarted || session.status !== 'waiting') {
        return;
      }
      try {
        const payload: Record<string, unknown> = {
          id: nextCmdId++,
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

    const enableOnTarget = (cdpSessionId: string) => {
      if (!session.attachedPageSessionIds.has(cdpSessionId)) {
        session.attachedPageSessionIds.add(cdpSessionId);
      }
      sendCdp('Network.enable', {}, cdpSessionId);
      sendCdp('Page.enable', {}, cdpSessionId);
    };

    ws.addEventListener('open', () => {
      sendCdp('Target.setAutoAttach', {
        autoAttach: true,
        waitForDebuggerOnStart: false,
        flatten: true
      });
      sendCdp('Network.enable', {});

      // 若使用持久化目录且用户已登录但未触发 amp-api 请求，短暂等待后温和导航到资料库页以唤醒请求
      if (this.nudgeDelayMs > 0) {
        session.nudgeTimer = setTimeout(() => {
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
        const targetType = typeof targetInfo?.['type'] === 'string' ? targetInfo['type'] : '';
        const targetUrl = typeof targetInfo?.['url'] === 'string' ? targetInfo['url'] : '';
        if (targetUrl) {
          const sf = extractStorefrontFromUrl(targetUrl);
          if (sf && !session.capturedStorefront) {
            session.capturedStorefront = sf;
          }
        }
        if (attachedSessionId && (targetType === '' || targetType === 'page')) {
          enableOnTarget(attachedSessionId);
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
        const req =
          params['request'] && typeof params['request'] === 'object'
            ? (params['request'] as Record<string, unknown>)
            : null;
        const reqUrl = typeof req?.['url'] === 'string' ? req['url'] : '';
        if (reqUrl && this.isAllowedApiRequestUrl(reqUrl)) {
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
        const headers =
          params['headers'] && typeof params['headers'] === 'object'
            ? (params['headers'] as Record<string, unknown>)
            : null;
        if (headers) {
          this.captureHeaders(session, headers);
        }
      }
    });

    ws.addEventListener('error', () => {
      if (session.status === 'waiting' && !session.finalizing) {
        session.status = 'failed';
        session.message = '浏览器调试连接异常中断，请重试';
        void this.cleanupSessionResources(session);
      }
    });

    ws.addEventListener('close', () => {
      if (session.status === 'waiting' && !session.finalizing) {
        session.status = 'expired';
        session.message = '浏览器窗口已关闭，登录尚未完成';
        void this.cleanupSessionResources(session);
      }
    });
  }

  private isAllowedApiRequestUrl(rawUrl: string): boolean {
    try {
      const parsed = new URL(rawUrl);
      return this.allowedApiHosts.has(parsed.hostname.toLowerCase());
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

    const mediaUserToken = readHeaderCaseInsensitive(headers, 'music-user-token');
    if (mediaUserToken) {
      session.capturedMediaUserToken = mediaUserToken;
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
      // 校验返回后先检查会话是否仍处于活跃 waiting 态（期间若被取消/超时则彻底丢弃，绝不写库或翻回 confirmed）
      if (session.status !== 'waiting' || session.cleanupStarted) {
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
            isStillActive: () => session.status === 'waiting' && !session.cleanupStarted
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

      if (session.status !== 'waiting' || session.cleanupStarted) {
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
