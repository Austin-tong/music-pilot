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
  RateLimitedError
} from '../../../core/src/index.js';
import { hasMusicUCookie } from './credentials.js';
import { NeteaseSourceAdapter } from './netease-source-adapter.js';

export const DEFAULT_NETEASE_LOGIN_URL = 'https://music.163.com';
export const DEFAULT_NETEASE_WEB_LOGIN_TIMEOUT_MS = 3 * 60_000;
export const DEFAULT_NETEASE_DATA_DIR = join(homedir(), '.music-pilot');
export const NETEASE_BROWSER_PROFILE_DIRNAME = 'browser-profile-netease';

const COOKIE_POLL_URLS = ['https://music.163.com', 'https://interface.music.163.com'];
const COOKIE_POLL_INTERVAL_MS = 400;
const DEVTOOLS_WS_RE = /DevTools listening on (ws:\/\/[^\s]+)/i;
const DEVTOOLS_PORT_MTIME_TOLERANCE_MS = 10;
const WS_RETRY_WINDOW_MS = 3_000;
const WS_RETRY_DELAY_MS = 200;
const MAX_WS_CONNECT_RETRIES = 5;
const TRANSIENT_ERROR_COOLDOWN_MS = 3_000;
const TERMINAL_SESSION_TTL_MS = 60_000;

export type NeteaseWebLoginSessionStatus = 'waiting' | 'confirmed' | 'expired' | 'failed';
export type NeteaseWebLoginStage =
  | 'opening'
  | 'awaiting_login'
  | 'verifying'
  | 'connected'
  | 'expired'
  | 'failed';

export interface NeteaseWebLoginPublicState {
  sessionId: string;
  status: NeteaseWebLoginSessionStatus;
  stage: NeteaseWebLoginStage;
  message: string;
  accountLabel: string | null;
  expiresAt: number;
}

export interface NeteaseWebLoginCookieEntry {
  name: string;
  value: string;
  domain: string;
}

export interface NeteaseWebLoginIdentity {
  cookie: string;
  uid: string;
  nickname: string;
  bridgeBaseUrl: string | null;
}

export interface NeteaseSpawnedBrowserHandle {
  pid: number | null;
  wsEndpoint: string;
  isAlive?: () => boolean;
  close(): Promise<void>;
}

export interface NeteaseCdpWebSocketLike {
  readyState: number;
  send(data: string): void;
  close(): void;
  addEventListener(type: 'open', listener: () => void): void;
  addEventListener(type: 'message', listener: (event: { data: unknown }) => void): void;
  addEventListener(type: 'error', listener: (event: unknown) => void): void;
  addEventListener(type: 'close', listener: () => void): void;
}

export interface NeteaseLaunchBrowserInput {
  executablePath: string;
  userDataDir: string;
  targetUrl: string;
  signal: AbortSignal;
}

export type NeteaseBrowserDetector = () => string | null;
export type NeteaseBrowserLauncher = (
  input: NeteaseLaunchBrowserInput
) => Promise<NeteaseSpawnedBrowserHandle>;
export type NeteaseCdpWebSocketFactory = (url: string) => NeteaseCdpWebSocketLike;

export interface NeteaseAccountVersionSnapshot {
  id: string;
  updatedAt: number;
  credentials?: string;
}

export interface NeteaseWebLoginManagerOptions {
  dataDir?: string;
  targetUrl?: string;
  timeoutMs?: number;
  pollIntervalMs?: number;
  sourceAdapter?: NeteaseSourceAdapter;
  verifyCookie?: (
    cookie: string,
    bridgeBaseUrl: string | null
  ) => Promise<{ uid: string; nickname: string; bridgeBaseUrl: string | null }>;
  detectBrowser?: NeteaseBrowserDetector;
  launchBrowser?: NeteaseBrowserLauncher;
  createWebSocket?: NeteaseCdpWebSocketFactory;
  getAccountSnapshot?: (userId: string) => NeteaseAccountVersionSnapshot | null;
  onConfirmed?: (
    userId: string,
    identity: NeteaseWebLoginIdentity,
    context: {
      initialSnapshot: NeteaseAccountVersionSnapshot | null;
      isStillActive: () => boolean;
    }
  ) => Promise<boolean | void> | boolean | void;
  now?: () => number;
}

/**
 * 仅允许 music.163.com 与 163.com（及其子域）的 Cookie，严禁跨域采集无关站点凭据。
 */
export function isAllowedNeteaseCookieDomain(rawDomain: string): boolean {
  const normalized = rawDomain.trim().toLowerCase().replace(/^\.+/, '');
  if (!normalized) {
    return false;
  }
  return (
    normalized === 'music.163.com' ||
    normalized === '163.com' ||
    normalized.endsWith('.163.com')
  );
}

/**
 * 从 CDP 返回的 Cookie 列表中筛选网易云域 Cookie 并合并为 Cookie 请求头字符串。
 * 仅在存在非空 MUSIC_U 时返回有效字符串，否则返回 null。
 */
export function buildNeteaseCookieHeader(
  cookies: readonly NeteaseWebLoginCookieEntry[]
): string | null {
  const jar = new Map<string, string>();
  for (const entry of cookies) {
    if (!isAllowedNeteaseCookieDomain(entry.domain)) {
      continue;
    }
    const name = entry.name.trim();
    const value = entry.value.trim();
    if (!name || !value) {
      continue;
    }
    // 更贴近 music.163.com 的同名 Cookie 覆盖泛域名 .163.com
    const domain = entry.domain.trim().toLowerCase().replace(/^\.+/, '');
    if (!jar.has(name) || domain === 'music.163.com') {
      jar.set(name, value);
    }
  }
  if (jar.size === 0) {
    return null;
  }
  const header = [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
  return hasMusicUCookie(header) ? header : null;
}

/**
 * 计算 Cookie 指纹（SHA-256），仅用于内存去重防止旧失效 Cookie 触发早退或重复请求，绝不存明文。
 */
export function fingerprintCookie(cookieHeader: string): string {
  return createHash('sha256').update(cookieHeader).digest('hex');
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

export function detectNeteaseChromiumExecutable(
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
    // 仅清理旧调试端口标记，严禁触碰持久化登录态文件
  }
}

function readDevToolsActivePort(userDataDir: string, minMtimeMs?: number): string | null {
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

async function defaultLaunchNeteaseBrowser(
  input: NeteaseLaunchBrowserInput
): Promise<NeteaseSpawnedBrowserHandle> {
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

    const timeoutId = setTimeout(() => {
      void closeChildProcess(child);
      fail(new DomainError('UPSTREAM_TIMEOUT', '启动浏览器超时，请重试或改用手机扫码登录'));
    }, 15_000);
    timeoutId.unref?.();
  });

  return {
    pid: child.pid ?? null,
    wsEndpoint,
    isAlive: () => child.exitCode === null && child.signalCode === null,
    close: async () => {
      await closeChildProcess(child);
      removeDevToolsActivePort(input.userDataDir);
    }
  };
}

function defaultCreateWebSocket(url: string): NeteaseCdpWebSocketLike {
  if (typeof WebSocket === 'undefined') {
    throw new DomainError('BROWSER_UNAVAILABLE', '当前 Node 运行时不支持 WebSocket');
  }
  return new WebSocket(url);
}

class SimpleCdpClient {
  private readonly ws: NeteaseCdpWebSocketLike;
  private nextId = 1;
  private closed = false;
  private readonly pending = new Map<
    number,
    { resolve: (value: Record<string, unknown>) => void; reject: (reason: Error) => void }
  >();

  private constructor(ws: NeteaseCdpWebSocketLike) {
    this.ws = ws;
    this.ws.addEventListener('message', (event) => {
      const raw = typeof event.data === 'string' ? event.data : String(event.data);
      let msg: Record<string, unknown>;
      try {
        const parsed: unknown = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object') {
          return;
        }
        msg = parsed as Record<string, unknown>;
      } catch {
        return;
      }
      const id = typeof msg['id'] === 'number' ? msg['id'] : null;
      if (id === null) {
        return;
      }
      const entry = this.pending.get(id);
      if (!entry) {
        return;
      }
      this.pending.delete(id);
      if (msg['error']) {
        entry.reject(new Error('CDP 调用失败'));
        return;
      }
      const result = msg['result'];
      entry.resolve(result && typeof result === 'object' ? (result as Record<string, unknown>) : {});
    });
    this.ws.addEventListener('close', () => {
      this.closed = true;
      for (const entry of this.pending.values()) {
        entry.reject(new Error('CDP 连接已关闭'));
      }
      this.pending.clear();
    });
  }

  static async connect(
    wsUrl: string,
    createWebSocket: NeteaseCdpWebSocketFactory,
    signal: AbortSignal
  ): Promise<SimpleCdpClient> {
    const deadline = Date.now() + WS_RETRY_WINDOW_MS;
    let lastError: Error | null = null;
    for (let attempt = 0; attempt < MAX_WS_CONNECT_RETRIES; attempt += 1) {
      if (signal.aborted) {
        throw new Error('已取消连接');
      }
      try {
        const ws = await new Promise<NeteaseCdpWebSocketLike>((resolveWs, rejectWs) => {
          const socket = createWebSocket(wsUrl);
          let settled = false;
          const finishErr = (err: Error) => {
            if (!settled) {
              settled = true;
              try {
                socket.close();
              } catch {
                // 忽略关闭异常
              }
              rejectWs(err);
            }
          };
          socket.addEventListener('open', () => {
            if (!settled) {
              settled = true;
              resolveWs(socket);
            }
          });
          socket.addEventListener('error', () => {
            finishErr(new Error('CDP WebSocket 连接失败'));
          });
          socket.addEventListener('close', () => {
            finishErr(new Error('CDP WebSocket 已关闭'));
          });
        });
        return new SimpleCdpClient(ws);
      } catch (err) {
        lastError = err instanceof Error ? err : new Error('CDP 连接失败');
        if (Date.now() >= deadline) {
          break;
        }
        await new Promise((r) => setTimeout(r, WS_RETRY_DELAY_MS));
      }
    }
    throw lastError ?? new Error('CDP 连接失败');
  }

  isClosed(): boolean {
    return this.closed;
  }

  async send(method: string, params: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    if (this.closed) {
      throw new Error('CDP 连接已关闭');
    }
    const id = this.nextId;
    this.nextId += 1;
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error(`CDP ${method} 超时`));
        }
      }, 5_000);
      timer.unref?.();
      this.pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        }
      });
      try {
        this.ws.send(JSON.stringify({ id, method, params }));
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err instanceof Error ? err : new Error('CDP 发送失败'));
      }
    });
  }

  close(): void {
    this.closed = true;
    try {
      this.ws.close();
    } catch {
      // 忽略关闭异常
    }
  }
}

interface InternalSession {
  sessionId: string;
  userId: string;
  bridgeBaseUrl: string | null;
  status: NeteaseWebLoginSessionStatus;
  stage: NeteaseWebLoginStage;
  message: string;
  accountLabel: string | null;
  expiresAt: number;
  initialSnapshot: NeteaseAccountVersionSnapshot | null;
  browser: NeteaseSpawnedBrowserHandle | null;
  cdp: SimpleCdpClient | null;
  pollTimer: ReturnType<typeof setTimeout> | null;
  expireTimer: ReturnType<typeof setTimeout> | null;
  cleanupTimer: ReturnType<typeof setTimeout> | null;
  abortController: AbortController;
  failedFingerprints: Set<string>;
  verifyingInFlight: boolean;
  rateLimitUntil: number;
  transientCooldownUntil: number;
  settled: boolean;
}

/**
 * 网易云音乐桌面端一键网页登录管理器（基于本机 Chrome / Chromium CDP）。
 * - 持久化配置目录：`<dataDir>/browser-profile-netease`；
 * - 仅读取 `music.163.com` / `163.com` 域 Cookie，捕获 `MUSIC_U` 后调用 `verifyCookie` 校验通过再落库；
 * - 关键防早退：若首次捕获到的 Cookie 校验未通过（如旧失效 Cookie），记录 SHA-256 指纹继续等待用户完成登录，
 *   仅在 Cookie 变化时重校验，绝不在打开浏览器瞬间因旧 Cookie 判死并强关浏览器。
 */
export class NeteaseWebLoginManager {
  private readonly dataDir: string;
  private readonly targetUrl: string;
  private readonly timeoutMs: number;
  private readonly pollIntervalMs: number;
  private readonly verifyCookieFn: (
    cookie: string,
    bridgeBaseUrl: string | null
  ) => Promise<{ uid: string; nickname: string; bridgeBaseUrl: string | null }>;
  private readonly detectBrowser: NeteaseBrowserDetector;
  private readonly launchBrowser: NeteaseBrowserLauncher;
  private readonly createWebSocket: NeteaseCdpWebSocketFactory;
  private readonly getAccountSnapshot?: (userId: string) => NeteaseAccountVersionSnapshot | null;
  private readonly onConfirmed?: NeteaseWebLoginManagerOptions['onConfirmed'];
  private readonly now: () => number;
  private readonly sessions = new Map<string, InternalSession>();

  constructor(options: NeteaseWebLoginManagerOptions = {}) {
    this.dataDir = options.dataDir ?? DEFAULT_NETEASE_DATA_DIR;
    this.targetUrl = options.targetUrl ?? DEFAULT_NETEASE_LOGIN_URL;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_NETEASE_WEB_LOGIN_TIMEOUT_MS;
    this.pollIntervalMs = options.pollIntervalMs ?? COOKIE_POLL_INTERVAL_MS;
    const adapter = options.sourceAdapter ?? new NeteaseSourceAdapter();
    this.verifyCookieFn =
      options.verifyCookie ??
      ((cookie, bridgeBaseUrl) => adapter.verifyCookie(cookie, bridgeBaseUrl));
    this.detectBrowser = options.detectBrowser ?? (() => detectNeteaseChromiumExecutable());
    this.launchBrowser = options.launchBrowser ?? defaultLaunchNeteaseBrowser;
    this.createWebSocket = options.createWebSocket ?? defaultCreateWebSocket;
    this.getAccountSnapshot = options.getAccountSnapshot;
    this.onConfirmed = options.onConfirmed;
    this.now = options.now ?? (() => Date.now());
  }

  private toPublicState(session: InternalSession): NeteaseWebLoginPublicState {
    return {
      sessionId: session.sessionId,
      status: session.status,
      stage: session.stage,
      message: session.message,
      accountLabel: session.accountLabel,
      expiresAt: session.expiresAt
    };
  }

  private getUserDataDir(): string {
    return join(this.dataDir, NETEASE_BROWSER_PROFILE_DIRNAME);
  }

  async startSession(
    userId: string,
    options: { bridgeBaseUrl?: string | null } = {}
  ): Promise<NeteaseWebLoginPublicState> {
    const executablePath = this.detectBrowser();
    if (!executablePath) {
      throw new DomainError(
        'BROWSER_UNAVAILABLE',
        '当前服务器无法弹出浏览器（Docker / NAS 无界面环境），建议直接改用手机扫码登录'
      );
    }

    // 同一用户只保留一个活跃窗口，启动前温和清理旧会话
    await this.cancelUserSessions(userId);

    const sessionId = randomUUID();
    const abortController = new AbortController();
    const session: InternalSession = {
      sessionId,
      userId,
      bridgeBaseUrl: options.bridgeBaseUrl?.trim() || null,
      status: 'waiting',
      stage: 'opening',
      message: '正在打开网易云音乐网页...',
      accountLabel: null,
      expiresAt: this.now() + this.timeoutMs,
      initialSnapshot: this.getAccountSnapshot ? this.getAccountSnapshot(userId) : null,
      browser: null,
      cdp: null,
      pollTimer: null,
      expireTimer: null,
      cleanupTimer: null,
      abortController,
      failedFingerprints: new Set(),
      verifyingInFlight: false,
      rateLimitUntil: 0,
      transientCooldownUntil: 0,
      settled: false
    };
    this.sessions.set(sessionId, session);

    let browser: NeteaseSpawnedBrowserHandle;
    try {
      browser = await this.launchBrowser({
        executablePath,
        userDataDir: this.getUserDataDir(),
        targetUrl: this.targetUrl,
        signal: abortController.signal
      });
    } catch (error) {
      session.settled = true;
      session.status = 'failed';
      session.stage = 'failed';
      session.message = '未能打开网易云音乐登录窗口，可改用手机扫码登录';
      this.sessions.delete(sessionId);
      if (error instanceof DomainError) {
        throw error;
      }
      throw new DomainError('BROWSER_UNAVAILABLE', '未能启动本地浏览器窗口');
    }

    if (session.settled || abortController.signal.aborted) {
      await browser.close().catch(() => undefined);
      return this.toPublicState(session);
    }
    session.browser = browser;

    try {
      const cdp = await SimpleCdpClient.connect(
        browser.wsEndpoint,
        this.createWebSocket,
        abortController.signal
      );
      if (session.settled || abortController.signal.aborted) {
        cdp.close();
        await browser.close().catch(() => undefined);
        return this.toPublicState(session);
      }
      session.cdp = cdp;
    } catch {
      await this.finalizeSession(
        session,
        'failed',
        'failed',
        '未能连接到登录浏览器窗口，请重试或切换为手机扫码登录'
      );
      return this.toPublicState(session);
    }

    session.stage = 'awaiting_login';
    session.message = '请在弹出的网易云音乐窗口完成登录';

    session.expireTimer = setTimeout(() => {
      void this.finalizeSession(
        session,
        'expired',
        'expired',
        '未完成网易云网页登录，可重新尝试或切换为手机扫码登录'
      );
    }, this.timeoutMs);
    session.expireTimer.unref?.();

    this.scheduleNextPoll(session, 200);
    return this.toPublicState(session);
  }

  getSession(userId: string, sessionId: string): NeteaseWebLoginPublicState | null {
    const session = this.sessions.get(sessionId);
    if (!session || session.userId !== userId) {
      return null;
    }
    return this.toPublicState(session);
  }

  async cancelSession(userId: string, sessionId: string): Promise<NeteaseWebLoginPublicState | null> {
    const session = this.sessions.get(sessionId);
    if (!session || session.userId !== userId) {
      return null;
    }
    if (!session.settled) {
      await this.finalizeSession(
        session,
        'expired',
        'expired',
        '未完成网易云网页登录，可重新尝试或切换为手机扫码登录'
      );
    }
    return this.toPublicState(session);
  }

  async cancelUserSessions(userId: string): Promise<void> {
    const targets: InternalSession[] = [];
    for (const session of this.sessions.values()) {
      if (session.userId === userId && !session.settled) {
        targets.push(session);
      }
    }
    await Promise.all(
      targets.map((session) =>
        this.finalizeSession(session, 'expired', 'expired', '已取消本次网易云网页登录')
      )
    );
  }

  async closeAll(): Promise<void> {
    const targets = [...this.sessions.values()];
    await Promise.all(
      targets.map((session) =>
        session.settled
          ? Promise.resolve()
          : this.finalizeSession(session, 'expired', 'expired', '服务关闭，已取消登录窗口')
      )
    );
    for (const session of targets) {
      if (session.cleanupTimer !== null) {
        clearTimeout(session.cleanupTimer);
        session.cleanupTimer = null;
      }
      session.failedFingerprints.clear();
    }
    this.sessions.clear();
  }

  private isBrowserGone(session: InternalSession): boolean {
    if (session.browser?.isAlive && !session.browser.isAlive()) {
      return true;
    }
    if (session.cdp?.isClosed()) {
      return true;
    }
    return false;
  }

  private scheduleNextPoll(session: InternalSession, delayMs = this.pollIntervalMs): void {
    if (session.settled) {
      return;
    }
    if (session.pollTimer !== null) {
      clearTimeout(session.pollTimer);
    }
    session.pollTimer = setTimeout(() => {
      void this.pollOnce(session);
    }, Math.max(50, delayMs));
    session.pollTimer.unref?.();
  }

  private async pollOnce(session: InternalSession): Promise<void> {
    if (session.settled) {
      return;
    }
    if (this.now() >= session.expiresAt) {
      await this.finalizeSession(
        session,
        'expired',
        'expired',
        '未完成网易云网页登录，可重新尝试或切换为手机扫码登录'
      );
      return;
    }
    if (this.isBrowserGone(session)) {
      await this.finalizeSession(
        session,
        'expired',
        'expired',
        '未完成网易云网页登录，可重新尝试或切换为手机扫码登录'
      );
      return;
    }
    if (
      session.verifyingInFlight ||
      this.now() < session.rateLimitUntil ||
      this.now() < session.transientCooldownUntil
    ) {
      this.scheduleNextPoll(session);
      return;
    }

    const cdp = session.cdp;
    if (!cdp) {
      return;
    }

    let rawCookies: NeteaseWebLoginCookieEntry[] = [];
    try {
      const response = await cdp.send('Storage.getCookies');
      const list = response['cookies'];
      if (Array.isArray(list)) {
        rawCookies = list.filter(
          (item): item is NeteaseWebLoginCookieEntry =>
            typeof item === 'object' &&
            item !== null &&
            typeof (item as { name?: unknown }).name === 'string' &&
            typeof (item as { value?: unknown }).value === 'string' &&
            typeof (item as { domain?: unknown }).domain === 'string'
        );
      }
    } catch {
      try {
        const fallback = await cdp.send('Network.getCookies', { urls: COOKIE_POLL_URLS });
        const list = fallback['cookies'];
        if (Array.isArray(list)) {
          rawCookies = list.filter(
            (item): item is NeteaseWebLoginCookieEntry =>
              typeof item === 'object' &&
              item !== null &&
              typeof (item as { name?: unknown }).name === 'string' &&
              typeof (item as { value?: unknown }).value === 'string' &&
              typeof (item as { domain?: unknown }).domain === 'string'
          );
        }
      } catch {
        this.scheduleNextPoll(session);
        return;
      }
    }

    const cookieHeader = buildNeteaseCookieHeader(rawCookies);
    if (!cookieHeader) {
      this.scheduleNextPoll(session);
      return;
    }

    // 关键防早退：若此 Cookie 指纹曾校验失败（例如浏览器遗留旧失效 MUSIC_U），
    // 不再重复校验、更绝不判死关窗，继续等待用户在网页完成新登录。
    const fp = fingerprintCookie(cookieHeader);
    if (session.failedFingerprints.has(fp)) {
      this.scheduleNextPoll(session);
      return;
    }

    session.verifyingInFlight = true;
    session.stage = 'verifying';
    session.message = '已检测到登录，正在验证账号并建立同步起点...';

    let proactiveBrowserClose: Promise<void> | null = null;
    try {
      const identity = await this.verifyCookieFn(cookieHeader, session.bridgeBaseUrl);
      if (session.settled) {
        return;
      }
      if (this.isBrowserGone(session)) {
        await this.finalizeSession(
          session,
          'expired',
          'expired',
          '未完成网易云网页登录，可重新尝试或切换为手机扫码登录'
        );
        return;
      }

      // 账号校验一旦通过，立刻释放 CDP 并异步触发关窗，不等建基线/落库慢请求拖着 Chrome 窗口悬空
      session.accountLabel = identity.nickname || null;
      session.message = '登录已确认，正在建立同步起点...';
      if (session.pollTimer !== null) {
        clearTimeout(session.pollTimer);
        session.pollTimer = null;
      }
      const cdpToClose = session.cdp;
      session.cdp = null;
      if (cdpToClose) {
        cdpToClose.close();
      }
      const browserToClose = session.browser;
      session.browser = null;
      if (browserToClose) {
        proactiveBrowserClose = browserToClose.close().catch(() => undefined);
      }

      if (this.onConfirmed) {
        const accepted = await this.onConfirmed(
          session.userId,
          {
            cookie: cookieHeader,
            uid: identity.uid,
            nickname: identity.nickname,
            bridgeBaseUrl: identity.bridgeBaseUrl
          },
          {
            initialSnapshot: session.initialSnapshot,
            isStillActive: () => !session.settled && !session.abortController.signal.aborted
          }
        );
        if (proactiveBrowserClose) {
          await proactiveBrowserClose;
          proactiveBrowserClose = null;
        }
        if (session.settled || session.abortController.signal.aborted) {
          return;
        }
        if (accepted === false) {
          await this.finalizeSession(
            session,
            'expired',
            'expired',
            '网易云连接状态已变更，本次登录未覆盖新连接'
          );
          return;
        }
      }

      if (proactiveBrowserClose) {
        await proactiveBrowserClose;
        proactiveBrowserClose = null;
      }
      session.accountLabel = identity.nickname || null;
      await this.finalizeSession(session, 'confirmed', 'connected', '已连接网易云音乐');
    } catch (error) {
      if (proactiveBrowserClose) {
        await proactiveBrowserClose;
        proactiveBrowserClose = null;
      }
      if (session.settled) {
        return;
      }
      if (this.isBrowserGone(session)) {
        await this.finalizeSession(
          session,
          'expired',
          'expired',
          '未完成网易云网页登录，可重新尝试或切换为手机扫码登录'
        );
        return;
      }
      if (error instanceof RateLimitedError) {
        // 尊重上游完整的 retryAfterMs，不人为截断
        session.rateLimitUntil = this.now() + Math.max(1_000, error.retryAfterMs);
        session.stage = 'awaiting_login';
        session.message = '请求稍快，将在稍后自动重试验证登录状态';
        this.scheduleNextPoll(session);
        return;
      }
      if (error instanceof AuthExpiredError) {
        // 仅在明确鉴权拒绝（valid === false / AuthExpiredError）时记入失败指纹去重，绝不早退关窗！
        session.failedFingerprints.add(fp);
        session.stage = 'awaiting_login';
        session.message = '检测到旧登录态已失效，请在弹出的网易云音乐窗口重新登录';
        this.scheduleNextPoll(session);
        return;
      }
      // 503 / 超时 / 网络瞬断绝不永久拉黑有效 Cookie 指纹：进入 3s 短冷却后允许自动恢复重校
      session.transientCooldownUntil = this.now() + TRANSIENT_ERROR_COOLDOWN_MS;
      session.stage = 'awaiting_login';
      session.message = '网络或服务暂时波动，将在稍后自动重试验证';
      this.scheduleNextPoll(session);
    } finally {
      session.verifyingInFlight = false;
    }
  }

  private async finalizeSession(
    session: InternalSession,
    status: NeteaseWebLoginSessionStatus,
    stage: NeteaseWebLoginStage,
    message: string
  ): Promise<void> {
    if (session.settled) {
      return;
    }
    session.settled = true;
    session.status = status;
    session.stage = stage;
    session.message = message;
    session.verifyingInFlight = false;
    session.rateLimitUntil = 0;
    session.transientCooldownUntil = 0;
    session.failedFingerprints.clear();
    session.abortController.abort();
    if (session.pollTimer !== null) {
      clearTimeout(session.pollTimer);
      session.pollTimer = null;
    }
    if (session.expireTimer !== null) {
      clearTimeout(session.expireTimer);
      session.expireTimer = null;
    }
    const cdp = session.cdp;
    session.cdp = null;
    if (cdp) {
      cdp.close();
    }
    const browser = session.browser;
    session.browser = null;
    if (browser) {
      await browser.close().catch(() => undefined);
    }
    if (session.cleanupTimer === null) {
      session.cleanupTimer = setTimeout(() => {
        session.cleanupTimer = null;
        this.sessions.delete(session.sessionId);
      }, TERMINAL_SESSION_TTL_MS);
      session.cleanupTimer.unref?.();
    }
  }
}
