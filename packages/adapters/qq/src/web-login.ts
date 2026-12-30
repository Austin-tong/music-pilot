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
  DomainError,
  type AuthCheckResult,
  type DecryptedPlatformAccount
} from '../../../core/src/index.js';
import {
  buildQqCookieString,
  extractQqCookieFields,
  formatCookieJar,
  normalizeQqUin,
  serializeQqCredentials,
  type QqCredentials
} from './credentials.js';
import { QqMusicSourceAdapter } from './qq-source-adapter.js';

export const DEFAULT_QQ_WEB_LOGIN_URL = 'https://y.qq.com';
export const DEFAULT_QQ_WEB_LOGIN_TIMEOUT_MS = 3 * 60_000;
export const DEFAULT_QQ_DATA_DIR = join(homedir(), '.music-pilot');

const COOKIE_POLL_URLS = [
  'https://y.qq.com',
  'https://u.y.qq.com',
  'https://c.y.qq.com',
  'https://qq.com'
];
const COOKIE_POLL_INTERVAL_MS = 1_500;
const MAX_ALLOWED_REQUEST_IDS = 512;
const WEB_LOGIN_TIMEOUT_MESSAGE = '网页登录等待超时，请重新点击「一键打开网页登录」';
const ATTACHABLE_NETWORK_TARGET_TYPES = new Set(['page', 'iframe', 'worker', 'service_worker']);
const DEVTOOLS_WS_RE = /DevTools listening on (ws:\/\/[^\s]+)/i;
const DEVTOOLS_PORT_MTIME_TOLERANCE_MS = 10;
const WS_RETRY_WINDOW_MS = 3_000;
const WS_RETRY_DELAY_MS = 200;
const MAX_WS_CONNECT_RETRIES = 5;
const MAX_REJECTED_CREDENTIAL_FINGERPRINTS = 64;
const TRANSIENT_ERROR_COOLDOWN_MS = 3_000;
/** 允许回显给用户的失败原因白名单：仅本仓库自己产出的脱敏文案，绝不透传上游或第三方文本。 */
const SAFE_REJECTION_REASONS = new Set([
  'QQ 音乐凭据格式无效或缺失',
  'QQ 音乐授权已过期，请重新连接',
  'QQ 音乐授权已失效，请重新连接',
  'QQ 音乐响应缺少登录用户信息',
  'QQ 音乐响应缺少有效用户标识',
  'QQ 音乐返回账号标识与凭据不一致'
]);
const DEFAULT_REJECTION_REASON = 'QQ 音乐暂未确认登录状态';

/** 凭证指纹：仅在内存中保存 sha256，绝不落盘或外泄，用于跳过已校验失败的同一份 Cookie。 */
function buildCredentialFingerprint(uin: string, qmKeyst: string, cookie: string): string {
  return createHash('sha256').update(`${uin}\n${qmKeyst}\n${cookie}`).digest('hex');
}

function sanitizeRejectionReason(reason: unknown): string {
  if (typeof reason === 'string' && SAFE_REJECTION_REASONS.has(reason.trim())) {
    return reason.trim();
  }
  return DEFAULT_REJECTION_REASON;
}

function appendRejectionReason(baseMessage: string, reason: string | null): string {
  return reason ? `${baseMessage}（上次校验未通过：${reason}）` : baseMessage;
}

export type QqWebLoginSessionStatus = 'waiting' | 'confirmed' | 'expired' | 'failed';

export interface QqWebLoginPublicState {
  sessionId: string;
  status: QqWebLoginSessionStatus;
  message: string;
  accountLabel: string | null;
  expiresAt: number;
}

export interface QqSpawnedBrowserHandle {
  pid: number | null;
  wsEndpoint: string;
  isAlive?: () => boolean;
  close(): Promise<void>;
}

export interface QqCdpWebSocketLike {
  readyState: number;
  send(data: string): void;
  close(): void;
  addEventListener(type: 'open', listener: () => void): void;
  addEventListener(type: 'message', listener: (event: { data: unknown }) => void): void;
  addEventListener(type: 'error', listener: (event: unknown) => void): void;
  addEventListener(type: 'close', listener: () => void): void;
}

export interface QqLaunchBrowserInput {
  executablePath: string;
  userDataDir: string;
  targetUrl: string;
  signal: AbortSignal;
}

export type QqBrowserDetector = () => string | null;
export type QqBrowserLauncher = (input: QqLaunchBrowserInput) => Promise<QqSpawnedBrowserHandle>;
export type QqCdpWebSocketFactory = (url: string) => QqCdpWebSocketLike;

export interface QqAccountVersionSnapshot {
  id: string;
  updatedAt: number;
  credentials?: string;
}

export interface QqMusicWebLoginManagerOptions {
  dataDir?: string;
  targetUrl?: string;
  timeoutMs?: number;
  sourceAdapter?: QqMusicSourceAdapter;
  detectBrowser?: QqBrowserDetector;
  launchBrowser?: QqBrowserLauncher;
  createWebSocket?: QqCdpWebSocketFactory;
  checkAuth?: (credentials: QqCredentials) => Promise<AuthCheckResult>;
  getAccountSnapshot?: (userId: string) => QqAccountVersionSnapshot | null;
  onConfirmed?: (
    userId: string,
    credentials: QqCredentials,
    checkResult: AuthCheckResult,
    context: { initialSnapshot: QqAccountVersionSnapshot | null; isStillActive: () => boolean }
  ) => Promise<boolean | void> | boolean | void;
  now?: () => number;
}

/**
 * 严格判定域名是否属于 qq.com 或其子域，防止 evilqq.com / qq.com.evil.com 越权注入。
 */
export function isAllowedQqDomain(rawDomain: string): boolean {
  const normalized = rawDomain.trim().toLowerCase().replace(/^\.+/, '');
  if (!normalized) {
    return false;
  }
  const hostname = normalized.startsWith('[')
    ? normalized.slice(0, normalized.indexOf(']') + 1)
    : (normalized.split(':')[0] ?? '');
  return hostname === 'qq.com' || hostname.endsWith('.qq.com');
}

function isAllowedQqRequestUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return false;
    }
    return isAllowedQqDomain(parsed.hostname);
  } catch {
    return false;
  }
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
export function detectQqChromiumExecutable(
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

export async function defaultLaunchQqBrowser(input: QqLaunchBrowserInput): Promise<QqSpawnedBrowserHandle> {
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

function defaultCreateWebSocket(url: string): QqCdpWebSocketLike {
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

function snapshotsMatch(
  a: QqAccountVersionSnapshot | null,
  b: QqAccountVersionSnapshot | null
): boolean {
  if (a === null || b === null) {
    return a === b;
  }
  return a.id === b.id && a.updatedAt === b.updatedAt && a.credentials === b.credentials;
}

interface InternalQqWebLoginSession {
  sessionId: string;
  userId: string;
  status: QqWebLoginSessionStatus;
  message: string;
  accountLabel: string | null;
  createdAt: number;
  expiresAt: number;
  initialSnapshot: QqAccountVersionSnapshot | null;
  abortController: AbortController;
  browserHandle: QqSpawnedBrowserHandle | null;
  ws: QqCdpWebSocketLike | null;
  timer: ReturnType<typeof setTimeout> | null;
  cookiePollTimer: ReturnType<typeof setInterval> | null;
  wsRetryTimer: ReturnType<typeof setTimeout> | null;
  cleanupStarted: boolean;
  cleanupPromise: Promise<void> | null;
  browserClosed: boolean;
  finalizing: boolean;
  cookieJar: Map<string, string>;
  capturedUin: string | null;
  capturedQmKeyst: string | null;
  rejectedCredentialFingerprints: Set<string>;
  transientRetryAfter: Map<string, number>;
  lastRejectionReason: string | null;
  attachedPageSessionIds: Set<string>;
  attachedTargetIds: Set<string>;
  allowedRequestIds: Set<string>;
}

/**
 * QQ 音乐本机一键网页登录自动捕获管理器。
 * 通过独立持久化浏览器目录 + Node 原生 WebSocket CDP 被动监听 qq.com 域 Cookie / 请求头，
 * 自动提取 uin（含 wxuin / p_uin）与 qm_keyst / qqmusic_key 并校验加密落盘。
 * 任何日志、异常与公开返回值均严禁包含 Cookie、Token 或原始错误详情。
 */
export class QqMusicWebLoginManager {
  private readonly dataDir: string;
  private readonly targetUrl: string;
  private readonly timeoutMs: number;
  private readonly detectBrowser: QqBrowserDetector;
  private readonly launchBrowser: QqBrowserLauncher;
  private readonly createWebSocket: QqCdpWebSocketFactory;
  private readonly checkAuthFn: (credentials: QqCredentials) => Promise<AuthCheckResult>;
  private readonly getAccountSnapshotFn: QqMusicWebLoginManagerOptions['getAccountSnapshot'];
  private readonly onConfirmedFn: QqMusicWebLoginManagerOptions['onConfirmed'];
  private readonly now: () => number;
  private readonly sessions = new Map<string, InternalQqWebLoginSession>();

  constructor(options: QqMusicWebLoginManagerOptions = {}) {
    this.dataDir = options.dataDir ?? DEFAULT_QQ_DATA_DIR;
    this.targetUrl = options.targetUrl ?? DEFAULT_QQ_WEB_LOGIN_URL;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_QQ_WEB_LOGIN_TIMEOUT_MS;
    this.detectBrowser = options.detectBrowser ?? (() => detectQqChromiumExecutable());
    this.launchBrowser = options.launchBrowser ?? defaultLaunchQqBrowser;
    this.createWebSocket = options.createWebSocket ?? defaultCreateWebSocket;
    const adapter = options.sourceAdapter ?? new QqMusicSourceAdapter();
    this.now = options.now ?? (() => Date.now());
    this.checkAuthFn =
      options.checkAuth ??
      ((credentials) => {
        const ts = this.now();
        const probeAccount: DecryptedPlatformAccount = {
          id: 'probe',
          userId: 'probe',
          platform: 'qq',
          status: 'disconnected',
          credentials: serializeQqCredentials(credentials),
          cursor: null,
          lastVerifiedAt: null,
          createdAt: ts,
          updatedAt: ts
        };
        return adapter.checkAuth(probeAccount);
      });
    this.getAccountSnapshotFn = options.getAccountSnapshot;
    this.onConfirmedFn = options.onConfirmed;
  }

  async startSession(userId: string): Promise<QqWebLoginPublicState> {
    const executablePath = this.detectBrowser();
    if (!executablePath) {
      throw new DomainError(
        'BROWSER_UNAVAILABLE',
        '当前环境未检测到可用的图形浏览器，请使用扫码或手动粘贴 Cookie 完成连接'
      );
    }

    const sessionId = randomUUID();
    const createdAt = this.now();
    const expiresAt = createdAt + this.timeoutMs;
    const abortController = new AbortController();

    const session: InternalQqWebLoginSession = {
      sessionId,
      userId,
      status: 'waiting',
      message: '已在弹出的浏览器窗口中打开 QQ 音乐，登录完成后会自动识别并保存',
      accountLabel: null,
      createdAt,
      expiresAt,
      initialSnapshot: this.getAccountSnapshotFn ? this.getAccountSnapshotFn(userId) : null,
      abortController,
      browserHandle: null,
      ws: null,
      timer: null,
      cookiePollTimer: null,
      wsRetryTimer: null,
      cleanupStarted: false,
      cleanupPromise: null,
      browserClosed: false,
      finalizing: false,
      cookieJar: new Map(),
      capturedUin: null,
      capturedQmKeyst: null,
      rejectedCredentialFingerprints: new Set(),
      transientRetryAfter: new Map(),
      lastRejectionReason: null,
      attachedPageSessionIds: new Set(),
      attachedTargetIds: new Set(),
      allowedRequestIds: new Set()
    };

    this.sessions.set(sessionId, session);

    const userDataDir = join(this.dataDir, 'qq-music-browser');
    let browserHandle: QqSpawnedBrowserHandle;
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
          : '未能启动浏览器登录窗口，请使用扫码或手动粘贴 Cookie';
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
        session.message = appendRejectionReason(
          WEB_LOGIN_TIMEOUT_MESSAGE,
          session.lastRejectionReason
        );
        void this.cleanupSessionResources(session);
      }
    }, remainingMs);
    session.timer.unref?.();

    this.attachCdpListener(session, browserHandle.wsEndpoint);
    return this.toPublicState(session);
  }

  getSession(userId: string, sessionId: string): QqWebLoginPublicState | null {
    const session = this.sessions.get(sessionId);
    if (!session || session.userId !== userId) {
      return null;
    }
    this.expireIfPastDeadline(session);
    return this.toPublicState(session);
  }

  async cancelSession(userId: string, sessionId: string): Promise<QqWebLoginPublicState | null> {
    const session = this.sessions.get(sessionId);
    if (!session || session.userId !== userId) {
      return null;
    }
    if (session.status === 'waiting') {
      session.status = 'expired';
      session.message = appendRejectionReason('已取消网页登录', session.lastRejectionReason);
    }
    await this.cleanupSessionResources(session);
    return this.toPublicState(session);
  }

  async cancelUserSessions(userId: string): Promise<void> {
    const matching = Array.from(this.sessions.values()).filter((s) => s.userId === userId);
    await Promise.all(
      matching.map(async (session) => {
        if (session.status === 'waiting') {
          session.status = 'expired';
          session.message = appendRejectionReason(
            '已断开连接，本次网页登录已取消',
            session.lastRejectionReason
          );
        }
        await this.cleanupSessionResources(session);
      })
    );
  }

  async closeAll(): Promise<void> {
    const all = Array.from(this.sessions.values());
    await Promise.all(all.map((session) => this.cleanupSessionResources(session)));
  }

  private toPublicState(session: InternalQqWebLoginSession): QqWebLoginPublicState {
    return {
      sessionId: session.sessionId,
      status: session.status,
      message: session.message,
      accountLabel: session.accountLabel,
      expiresAt: session.expiresAt
    };
  }

  private isSessionActive(session: InternalQqWebLoginSession): boolean {
    return (
      session.status === 'waiting' &&
      !session.cleanupStarted &&
      this.now() < session.expiresAt
    );
  }

  private expireIfPastDeadline(session: InternalQqWebLoginSession): boolean {
    if (session.status === 'waiting' && this.now() >= session.expiresAt) {
      session.status = 'expired';
      session.message = appendRejectionReason(
        WEB_LOGIN_TIMEOUT_MESSAGE,
        session.lastRejectionReason
      );
      void this.cleanupSessionResources(session);
      return true;
    }
    return false;
  }

  private attachCdpListener(session: InternalQqWebLoginSession, wsEndpoint: string): void {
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
      const pendingCommands = new Map<number, 'getTargets' | 'getCookies'>();

      const sendCdp = (
        method: string,
        params: Record<string, unknown> = {},
        cdpSessionId?: string,
        trackAs?: 'getTargets' | 'getCookies'
      ) => {
        if (session.ws !== ws || session.cleanupStarted || session.status !== 'waiting') {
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
          ws.send(JSON.stringify(payload));
        } catch {
          // 连接已关闭时忽略
        }
      };

      const requestCookies = (cdpSessionId?: string) => {
        // 捕获到 uin + qm_keyst 后仍需持续轮询：首份 Cookie 可能是残留的失效凭证，
        // 只有持续感知 Cookie 变化才能在用户真正完成登录后重新校验。
        if (!this.isSessionActive(session) || session.finalizing) {
          return;
        }
        sendCdp('Network.getCookies', { urls: COOKIE_POLL_URLS }, cdpSessionId, 'getCookies');
      };

      const enableOnTarget = (cdpSessionId: string, targetType: string) => {
        sendCdp('Network.enable', {}, cdpSessionId);
        if (targetType === '' || targetType === 'page') {
          session.attachedPageSessionIds.add(cdpSessionId);
          sendCdp('Page.enable', {}, cdpSessionId);
          requestCookies(cdpSessionId);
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

        session.cookiePollTimer = setInterval(() => {
          if (this.expireIfPastDeadline(session)) {
            return;
          }
          if (session.status !== 'waiting' || session.finalizing) {
            return;
          }
          if (session.attachedPageSessionIds.size > 0) {
            for (const pageSessionId of session.attachedPageSessionIds) {
              requestCookies(pageSessionId);
            }
          } else {
            requestCookies();
          }
        }, COOKIE_POLL_INTERVAL_MS);
        session.cookiePollTimer.unref?.();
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
            this.captureCdpCookies(session, cookies);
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
          if (targetId) {
            session.attachedTargetIds.add(targetId);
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
          const requestId = typeof params['requestId'] === 'string' ? params['requestId'] : '';
          const req =
            params['request'] && typeof params['request'] === 'object'
              ? (params['request'] as Record<string, unknown>)
              : null;
          const reqUrl = typeof req?.['url'] === 'string' ? req['url'] : '';
          if (reqUrl && isAllowedQqRequestUrl(reqUrl)) {
            if (requestId) {
              this.recordAllowedRequestId(session, requestId);
            }
            const headers =
              req?.['headers'] && typeof req['headers'] === 'object'
                ? (req['headers'] as Record<string, unknown>)
                : null;
            if (headers) {
              this.captureCookieHeader(session, readHeaderCaseInsensitive(headers, 'cookie'));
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
          const allowedByHost = authority !== null && isAllowedQqDomain(authority);
          if (allowedByRequestId || allowedByHost) {
            this.captureCookieHeader(session, readHeaderCaseInsensitive(headers, 'cookie'));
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
        session.browserClosed = true;
        if (session.status === 'waiting' && !session.finalizing) {
          session.status = 'expired';
          session.message = appendRejectionReason(
            '浏览器窗口已关闭，登录尚未完成',
            session.lastRejectionReason
          );
          void this.cleanupSessionResources(session);
        }
      });
    };

    connectWs(0);
  }

  private recordAllowedRequestId(session: InternalQqWebLoginSession, requestId: string): void {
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

  private captureCdpCookies(session: InternalQqWebLoginSession, cookies: unknown[]): void {
    let updated = false;
    for (const entry of cookies) {
      if (!entry || typeof entry !== 'object') {
        continue;
      }
      const cookie = entry as Record<string, unknown>;
      const domain = typeof cookie['domain'] === 'string' ? cookie['domain'] : '';
      if (!isAllowedQqDomain(domain)) {
        continue;
      }
      const name = typeof cookie['name'] === 'string' ? cookie['name'].trim() : '';
      const value = typeof cookie['value'] === 'string' ? cookie['value'].trim() : '';
      if (!name || !value) {
        continue;
      }
      session.cookieJar.set(name, value);
      updated = true;
    }
    if (updated) {
      this.refreshCapturedFields(session);
    }
  }

  private captureCookieHeader(session: InternalQqWebLoginSession, cookieHeader: string | null): void {
    if (!cookieHeader) {
      return;
    }
    let updated = false;
    for (const part of cookieHeader.split(';')) {
      const eqIndex = part.indexOf('=');
      if (eqIndex <= 0) {
        continue;
      }
      const name = part.slice(0, eqIndex).trim();
      const value = part.slice(eqIndex + 1).trim();
      if (!name || !value) {
        continue;
      }
      session.cookieJar.set(name, value);
      updated = true;
    }
    if (updated) {
      this.refreshCapturedFields(session);
    }
  }

  private refreshCapturedFields(session: InternalQqWebLoginSession): void {
    const cookieString = formatCookieJar(session.cookieJar);
    const fields = extractQqCookieFields(cookieString);
    if (fields.uin) {
      session.capturedUin = fields.uin;
    }
    if (fields.qmKeyst) {
      session.capturedQmKeyst = fields.qmKeyst;
    }
    this.maybeFinalizeCredentials(session);
  }

  private computeProbeCredentials(
    session: InternalQqWebLoginSession
  ): { probeCredentials: QqCredentials; fingerprint: string } | null {
    const uin = session.capturedUin;
    const qmKeyst = session.capturedQmKeyst;
    if (!uin || !qmKeyst) {
      return null;
    }
    const normalizedUin = normalizeQqUin(uin);
    const cookie = buildQqCookieString({
      uin: normalizedUin,
      qmKeyst,
      cookie: formatCookieJar(session.cookieJar)
    });
    return {
      probeCredentials: {
        uin: normalizedUin,
        qmKeyst,
        cookie,
        expiresAt: null
      },
      fingerprint: buildCredentialFingerprint(normalizedUin, qmKeyst, cookie)
    };
  }

  /**
   * 记录一份「已校验失败」的凭证指纹并继续等待：
   * 不置 failed、不关闭浏览器，仅在 Cookie 发生变化时才会重新校验。
   */
  private noteRejectedCredentials(
    session: InternalQqWebLoginSession,
    fingerprint: string,
    reason: unknown
  ): void {
    session.transientRetryAfter.delete(fingerprint);
    session.rejectedCredentialFingerprints.add(fingerprint);
    while (session.rejectedCredentialFingerprints.size > MAX_REJECTED_CREDENTIAL_FINGERPRINTS) {
      const oldest = session.rejectedCredentialFingerprints.values().next().value;
      if (oldest === undefined) {
        break;
      }
      session.rejectedCredentialFingerprints.delete(oldest);
    }
    session.lastRejectionReason = sanitizeRejectionReason(reason);
    session.finalizing = false;
    if (session.status === 'waiting') {
      session.message = `已捕获到登录凭证但暂未通过 QQ 音乐校验（${session.lastRejectionReason}），请在浏览器中完成登录或重新登录，凭证更新后会自动重试`;
    }
  }

  /**
   * 记录一份「校验链路临时异常」的退避冷却，不永久拉黑该指纹：
   * 上游恢复且冷却期过后，同一份有效 Cookie 可自动重新校验。
   */
  private noteTransientCheckError(
    session: InternalQqWebLoginSession,
    fingerprint: string
  ): void {
    session.transientRetryAfter.delete(fingerprint);
    session.transientRetryAfter.set(fingerprint, this.now() + TRANSIENT_ERROR_COOLDOWN_MS);
    while (session.transientRetryAfter.size > MAX_REJECTED_CREDENTIAL_FINGERPRINTS) {
      const oldest = session.transientRetryAfter.keys().next().value;
      if (oldest === undefined) {
        break;
      }
      session.transientRetryAfter.delete(oldest);
    }
    session.lastRejectionReason = sanitizeRejectionReason(DEFAULT_REJECTION_REASON);
    session.finalizing = false;
    if (session.status === 'waiting') {
      session.message = `已捕获到登录凭证但暂未通过 QQ 音乐校验（${session.lastRejectionReason}），请在浏览器中完成登录或重新登录，稍后会自动重试`;
    }
  }

  private expireForClosedBrowser(session: InternalQqWebLoginSession): void {
    session.status = 'expired';
    session.message = appendRejectionReason(
      '浏览器窗口已关闭，登录尚未完成',
      session.lastRejectionReason
    );
  }

  private maybeFinalizeCredentials(session: InternalQqWebLoginSession): void {
    if (this.expireIfPastDeadline(session)) {
      return;
    }
    if (session.finalizing || session.status !== 'waiting' || session.browserClosed) {
      return;
    }
    if (!session.capturedUin || !session.capturedQmKeyst) {
      return;
    }
    const probe = this.computeProbeCredentials(session);
    if (!probe) {
      return;
    }
    if (session.rejectedCredentialFingerprints.has(probe.fingerprint)) {
      // 同一份 Cookie 已校验失败：既不早退也不重复打接口，静候用户完成登录
      return;
    }
    const retryAfter = session.transientRetryAfter.get(probe.fingerprint);
    if (retryAfter !== undefined) {
      if (this.now() < retryAfter) {
        return;
      }
      session.transientRetryAfter.delete(probe.fingerprint);
    }
    session.finalizing = true;
    void this.finalizeCapturedCredentials(session, probe);
  }

  private async finalizeCapturedCredentials(
    session: InternalQqWebLoginSession,
    probe: { probeCredentials: QqCredentials; fingerprint: string }
  ): Promise<void> {
    if (!this.isSessionActive(session)) {
      this.expireIfPastDeadline(session);
      await this.cleanupSessionResources(session);
      return;
    }
    const { probeCredentials, fingerprint } = probe;

    let checkResult: AuthCheckResult;
    try {
      checkResult = await this.checkAuthFn(probeCredentials);
    } catch {
      // 校验链路异常（上游不可用/超时）不等于凭证无效：仅短暂退避冷却，不永久拉黑该指纹
      if (!this.isSessionActive(session)) {
        this.expireIfPastDeadline(session);
        await this.cleanupSessionResources(session);
        return;
      }
      this.noteTransientCheckError(session, fingerprint);
      if (session.browserClosed) {
        this.expireForClosedBrowser(session);
        await this.cleanupSessionResources(session);
      }
      return;
    }

    if (!this.isSessionActive(session)) {
      this.expireIfPastDeadline(session);
      await this.cleanupSessionResources(session);
      return;
    }

    if (!checkResult.valid) {
      // 典型场景：持久化浏览器目录里残留的旧失效 Cookie，或跳转中尚未写全的 Cookie。
      // 绝不立刻 failed / 关闭浏览器，否则用户没有机会完成登录。
      this.noteRejectedCredentials(session, fingerprint, checkResult.reason);
      if (session.browserClosed) {
        this.expireForClosedBrowser(session);
        await this.cleanupSessionResources(session);
      }
      return;
    }

    try {
      if (this.getAccountSnapshotFn) {
        const latestSnapshot = this.getAccountSnapshotFn(session.userId);
        if (!snapshotsMatch(session.initialSnapshot, latestSnapshot)) {
          session.status = 'failed';
          session.message = '检测到 QQ 音乐凭据已更新，已保留最新连接';
          await this.cleanupSessionResources(session);
          return;
        }
      }

      const finalCredentials: QqCredentials = {
        ...probeCredentials,
        nickname: checkResult.accountLabel ?? undefined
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
            session.message = '检测到 QQ 音乐凭据已更新，已保留最新连接';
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

      session.accountLabel = checkResult.accountLabel ?? null;
      session.status = 'confirmed';
      session.message = 'QQ 音乐已连接';
      await this.cleanupSessionResources(session);
    } catch {
      if (session.status === 'waiting') {
        session.status = 'failed';
        session.message = '校验或保存 QQ 音乐凭证失败，请重试';
      }
      await this.cleanupSessionResources(session);
    }
  }

  private cleanupSessionResources(session: InternalQqWebLoginSession): Promise<void> {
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
      if (session.cookiePollTimer !== null) {
        clearInterval(session.cookiePollTimer);
        session.cookiePollTimer = null;
      }
      if (session.wsRetryTimer !== null) {
        clearTimeout(session.wsRetryTimer);
        session.wsRetryTimer = null;
      }
      session.allowedRequestIds.clear();
      session.cookieJar.clear();
      session.rejectedCredentialFingerprints.clear();
      session.transientRetryAfter.clear();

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
