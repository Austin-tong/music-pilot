import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AuthExpiredError, DomainError, RateLimitedError } from '../../../../core/src/index.js';
import { checkAppleMusicAuth } from '../../../apple-music/src/protocol.js';
import { HttpBridgeNeteaseTransport } from '../../../netease/src/transport.js';
import { QishuiSourceAdapter, QISHUI_PC_USER_AGENT } from '../../../qishui/src/qishui-source-adapter.js';
import { QqQrLoginClient } from '../../../qq/src/qr-login.js';
import { QqMusicSourceAdapter } from '../../../qq/src/qq-source-adapter.js';
import {
  SPOTIFY_ACCEPT_LANGUAGE,
  SPOTIFY_DESKTOP_USER_AGENT,
  refreshSpotifyToken
} from '../oauth.js';
import {
  checkSpotifyAuth,
  searchSpotifyCatalog
} from '../protocol.js';
import {
  DEFAULT_SPOTIFY_HEADLESS_REFRESH_NUDGE_DELAY_MS,
  DEFAULT_SPOTIFY_HEADLESS_REFRESH_TIMEOUT_MS,
  buildSpotifyHeadlessLaunchArgs,
  createSpotifyWebSessionRefresher,
  verifySpotifyWebSession,
  type CdpWebSocketLike,
  type SpawnedBrowserHandle
} from '../web-login.js';
import { SpotifyTargetAdapter } from '../spotify-target-adapter.js';
import { SPOTIFY_AUTH_MODE_WEB_SESSION, serializeSpotifyCredentials } from '../credentials.js';

class FakeCdpSocket implements CdpWebSocketLike {
  readyState = 1;
  private listeners = new Map<string, Array<(event: unknown) => void>>();

  addEventListener(type: 'open', listener: () => void): void;
  addEventListener(type: 'message', listener: (event: { data: unknown }) => void): void;
  addEventListener(type: 'error', listener: (event: unknown) => void): void;
  addEventListener(type: 'close', listener: () => void): void;
  addEventListener(type: string, listener: (...args: never[]) => void): void {
    const list = this.listeners.get(type) ?? [];
    list.push(listener as (event: unknown) => void);
    this.listeners.set(type, list);
  }

  send(): void {}
  close(): void {}

  emit(type: string, event: unknown = {}): void {
    for (const listener of this.listeners.get(type) ?? []) {
      listener(event);
    }
  }

  emitCdp(payload: Record<string, unknown>): void {
    this.emit('message', { data: JSON.stringify(payload) });
  }
}

function makeBrowserHandle(): { handle: SpawnedBrowserHandle; closeSpy: ReturnType<typeof vi.fn> } {
  const closeSpy = vi.fn(() => Promise.resolve());
  return {
    closeSpy,
    handle: {
      pid: 12345,
      wsEndpoint: 'ws://127.0.0.1:9222/devtools/browser/fake',
      isAlive: () => true,
      close: closeSpy
    }
  };
}

function toHeaders(init?: RequestInit): Headers {
  return new Headers(init?.headers);
}

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('五平台真实桌面浏览器请求头与反自动化启动参数', () => {
  it('Spotify OAuth / Web API / Pathfinder / verify 均携带真实桌面 Chrome UA 与 Accept-Language', async () => {
    const captured: Array<{ url: string; headers: Headers }> = [];
    const fetchImpl: typeof globalThis.fetch = vi.fn(
      (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      captured.push({ url, headers: toHeaders(init) });
      if (url.endsWith('/api/token')) {
        return Promise.resolve(
          new Response(JSON.stringify({ access_token: 'new-tok', expires_in: 3600 }), {
            status: 200,
            headers: { 'content-type': 'application/json' }
          })
        );
      }
      if (url.endsWith('/pathfinder/v2/query')) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              data: {
                me: { profile: { accountId: 'u1', name: 'User1', uri: 'spotify:user:u1' } },
                searchV2: { tracksV2: { items: [] } }
              }
            }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          )
        );
      }
      return Promise.resolve(
        new Response(JSON.stringify({ id: 'u1', display_name: 'User1', country: 'US' }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        })
      );
    });

    await refreshSpotifyToken({
      clientId: 'cid',
      refreshToken: 'rtok',
      accountsBaseUrl: 'https://accounts.spotify.test',
      fetchImpl
    });
    await checkSpotifyAuth(
      {
        authMode: SPOTIFY_AUTH_MODE_WEB_SESSION,
        accessToken: 'wtok',
        clientToken: 'ctok',
        expiresAt: Date.now() + 3_600_000,
        apiBaseUrl: 'https://api.spotify.test'
      },
      { fetchImpl, pathfinderUrl: 'https://api-partner.spotify.test/pathfinder/v2/query' }
    );
    await searchSpotifyCatalog(
      {
        authMode: SPOTIFY_AUTH_MODE_WEB_SESSION,
        accessToken: 'wtok',
        expiresAt: Date.now() + 3_600_000,
        apiBaseUrl: 'https://api.spotify.test'
      },
      'test',
      { fetchImpl }
    );
    await verifySpotifyWebSession(
      {
        accessToken: 'wtok',
        apiBaseUrl: 'https://api.spotify.test'
      },
      { fetchImpl }
    );

    expect(captured.length).toBeGreaterThanOrEqual(4);
    for (const entry of captured) {
      const ua = entry.headers.get('user-agent') ?? '';
      expect(ua).toBe(SPOTIFY_DESKTOP_USER_AGENT);
      expect(ua).not.toContain('HeadlessChrome');
      expect(entry.headers.get('accept-language')).toBe(SPOTIFY_ACCEPT_LANGUAGE);
    }

    const webSessionCalls = captured.filter((c) => !c.url.endsWith('/api/token'));
    for (const entry of webSessionCalls) {
      expect(entry.headers.get('origin')).toBe('https://open.spotify.com');
      expect(entry.headers.get('referer')).toBe('https://open.spotify.com/');
    }

    const headlessArgs = buildSpotifyHeadlessLaunchArgs();
    expect(headlessArgs).toContain('--disable-blink-features=AutomationControlled');
    expect(headlessArgs).toContain('--lang=en-US');
    expect(headlessArgs).toContain(`--user-agent=${SPOTIFY_DESKTOP_USER_AGENT}`);
    expect(headlessArgs.join(' ')).not.toContain('HeadlessChrome');
  });

  it('Apple Music / QQ / 网易云 / 汽水音乐均补齐对应浏览器请求头', async () => {
    const appleHeaders: Headers[] = [];
    await checkAppleMusicAuth(
      {
        developerToken: 'dev',
        mediaUserToken: 'mut',
        storefront: 'us',
        origin: 'https://music.apple.com',
        apiBaseUrl: 'https://amp-api.music.apple.test'
      },
      {
        fetchImpl: vi.fn((_input: string | URL | Request, init?: RequestInit) => {
          appleHeaders.push(toHeaders(init));
          return Promise.resolve(
            new Response(JSON.stringify({ data: [{ id: 'us' }] }), { status: 200 })
          );
        })
      }
    );
    expect(appleHeaders[0]?.get('user-agent')).toContain('Chrome/');
    expect(appleHeaders[0]?.get('accept-language')).toBe('en-US,en;q=0.9');

    const qqHeaders: Headers[] = [];
    const qqAdapter = new QqMusicSourceAdapter({
      baseUrl: 'https://u.y.qq.test',
      fetchImpl: vi.fn((_input: string | URL | Request, init?: RequestInit) => {
        qqHeaders.push(toHeaders(init));
        return Promise.resolve(
          new Response(
            JSON.stringify({ code: 0, req_0: { code: 0, data: { info: { nick: 'Q' } } } }),
            { status: 200 }
          )
        );
      })
    });
    await qqAdapter.checkAuth({
      id: 'acc-qq',
      userId: 'u1',
      platform: 'qq',
      status: 'connected',
      credentials: JSON.stringify({ uin: '123456', qmKeyst: 'key', cookie: 'uin=123456; qm_keyst=key' }),
      cursor: null,
      lastVerifiedAt: null,
      createdAt: 1,
      updatedAt: 1
    });
    expect(qqHeaders[0]?.get('user-agent')).toContain('Chrome/');
    expect(qqHeaders[0]?.get('accept-language')).toBe('zh-CN,zh;q=0.9');
    expect(qqHeaders[0]?.get('origin')).toBe('https://y.qq.com');

    const qqQrHeaders: Headers[] = [];
    const qqQr = new QqQrLoginClient({
      baseUrl: 'https://ssl.ptlogin2.qq.test',
      fetchImpl: vi.fn((input: string | URL | Request, init?: RequestInit) => {
        qqQrHeaders.push(toHeaders(init));
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.includes('/ptqrshow')) {
          return Promise.resolve(
            new Response(JSON.stringify({ qrsig: 'sig-1', qrUrl: 'https://qr.test' }), {
              status: 200,
              headers: { 'content-type': 'application/json' }
            })
          );
        }
        return Promise.resolve(
          new Response(JSON.stringify({ code: 66, status: 'waiting' }), {
            status: 200,
            headers: { 'content-type': 'application/json' }
          })
        );
      })
    });
    const session = await qqQr.startQrLogin();
    await qqQr.pollQrLogin(session);
    expect(qqQrHeaders).toHaveLength(2);
    for (const h of qqQrHeaders) {
      expect(h.get('user-agent')).toContain('Chrome/');
      expect(h.get('accept-language')).toBe('zh-CN,zh;q=0.9');
      expect(h.get('referer')).toBe('https://y.qq.com/');
    }

    const neteaseHeaders: Headers[] = [];
    const neteaseTransport = new HttpBridgeNeteaseTransport({
      bridgeBaseUrl: 'http://127.0.0.1:3000',
      fetchImpl: vi.fn((_input: string | URL | Request, init?: RequestInit) => {
        neteaseHeaders.push(toHeaders(init));
        return Promise.resolve(new Response(JSON.stringify({ code: 200 }), { status: 200 }));
      })
    });
    await neteaseTransport.send({ path: '/login/status' });
    expect(neteaseHeaders[0]?.get('user-agent')).toContain('Chrome/');
    expect(neteaseHeaders[0]?.get('accept-language')).toBe('zh-CN,zh;q=0.9');

    const qishuiHeaders: Headers[] = [];
    const qishuiAdapter = new QishuiSourceAdapter({
      baseUrl: 'https://api.qishui.test',
      fetchImpl: vi.fn((_input: string | URL | Request, init?: RequestInit) => {
        qishuiHeaders.push(toHeaders(init));
        return Promise.resolve(
          new Response(
            JSON.stringify({ status_code: 0, my_info: { id: '123', nickname: 'QS' } }),
            { status: 200 }
          )
        );
      })
    });
    await qishuiAdapter.fetchMe({
      cookie: 'sessionid=abc',
      sessionId: 'abc',
      device: { aid: '1', deviceId: 'd', installId: 'i' },
      expiresAt: null
    });
    expect(qishuiHeaders[0]?.get('user-agent')).toBe(QISHUI_PC_USER_AGENT);
    expect(qishuiHeaders[0]?.get('accept-language')).toBe('zh-CN,zh;q=0.9');
  });
});

describe('Spotify 隔夜 expired 根因修复', () => {
  it('默认无头续期超时与 nudge 延迟已放宽', () => {
    expect(DEFAULT_SPOTIFY_HEADLESS_REFRESH_TIMEOUT_MS).toBe(30_000);
    expect(DEFAULT_SPOTIFY_HEADLESS_REFRESH_NUDGE_DELAY_MS).toBe(10_000);
  });

  it('verifySpotifyWebSession 在已捕获有效 pathfinderProfile 时跳过 /v1/me', async () => {
    const fetchImpl = vi.fn();
    const res = await verifySpotifyWebSession(
      {
        accessToken: 'tok',
        apiBaseUrl: 'https://api.spotify.test',
        pathfinderProfile: {
          platformUserId: 'user-pf',
          accountLabel: 'Pf Name',
          market: 'US'
        }
      },
      { fetchImpl }
    );
    expect(res).toEqual({
      valid: true,
      accountLabel: 'Pf Name',
      platformUserId: 'user-pf',
      market: 'US'
    });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('忽略与 previousAccessToken 相同的陈旧候选，遇瞬态 503 不早退并等待新令牌成功', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sp-anti-ban-'));
    tempDirs.push(dir);
    const { handle } = makeBrowserHandle();
    const socket = new FakeCdpSocket();
    const seenTokens: string[] = [];
    let attempt = 0;

    const refresher = createSpotifyWebSessionRefresher({
      dataDir: dir,
      detectBrowser: () => '/usr/bin/fake-chrome',
      launchBrowser: () => Promise.resolve(handle),
      createWebSocket: () => socket,
      checkAuth: (input) => {
        seenTokens.push(input.accessToken);
        attempt += 1;
        if (attempt === 1) {
          return Promise.reject(new DomainError('UPSTREAM_ERROR', 'upstream 503'));
        }
        return Promise.resolve({
          valid: true,
          accountLabel: 'FreshUser',
          platformUserId: 'fresh-uid',
          market: 'US'
        });
      },
      timeoutMs: 5_000,
      nudgeDelayMs: 0
    });

    const promise = refresher({
      userId: 'u1',
      spDc: 'sp-dc-1',
      previousAccessToken: 'old-stale-token'
    });

    await new Promise((r) => setTimeout(r, 15));
    socket.emit('open');

    // 陈旧候选 1：与 previousAccessToken 一致，应直接忽略
    socket.emitCdp({
      method: 'Network.requestWillBeSent',
      params: {
        requestId: 'r-stale',
        request: {
          url: 'https://api-partner.spotify.com/pathfinder/v2/query',
          headers: { Authorization: 'Bearer old-stale-token', Cookie: 'sp_dc=sp-dc-1' }
        }
      }
    });

    // 候选 2：瞬态 503，不得早退
    socket.emitCdp({
      method: 'Network.requestWillBeSent',
      params: {
        requestId: 'r-temp-503',
        request: {
          url: 'https://api-partner.spotify.com/pathfinder/v2/query',
          headers: { Authorization: 'Bearer token-503', Cookie: 'sp_dc=sp-dc-1' }
        }
      }
    });

    await new Promise((r) => setTimeout(r, 20));

    // 候选 3：新令牌校验成功
    socket.emitCdp({
      method: 'Network.requestWillBeSent',
      params: {
        requestId: 'r-fresh',
        request: {
          url: 'https://api-partner.spotify.com/pathfinder/v2/query',
          headers: { Authorization: 'Bearer token-fresh', Cookie: 'sp_dc=sp-dc-1' }
        }
      }
    });

    const result = await promise;
    expect(result.accessToken).toBe('token-fresh');
    expect(seenTokens).toEqual(['token-503', 'token-fresh']);
  });

  it('P1②: 新 accessToken 到来时清零旧 expiresAt，不再被旧过期时间污染', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sp-stale-exp-'));
    tempDirs.push(dir);
    const nowMs = 1_000_000;
    const { handle } = makeBrowserHandle();
    const socket = new FakeCdpSocket();
    const checkAuth = vi.fn(() =>
      Promise.resolve({
        valid: true,
        accountLabel: 'FreshUser',
        platformUserId: 'fresh-uid',
        market: 'US'
      })
    );

    const refresher = createSpotifyWebSessionRefresher({
      dataDir: dir,
      detectBrowser: () => '/usr/bin/fake-chrome',
      launchBrowser: () => Promise.resolve(handle),
      createWebSocket: () => socket,
      checkAuth,
      now: () => nowMs,
      timeoutMs: 5_000,
      nudgeDelayMs: 0
    });

    const promise = refresher({
      userId: 'u1',
      spDc: 'sp-dc-1',
      previousAccessToken: 'old-token'
    });

    await new Promise((r) => setTimeout(r, 15));
    socket.emit('open');

    // 先捕获带已过期 expiresAt 的旧 token 响应体
    socket.emitCdp({
      method: 'Network.requestWillBeSent',
      params: {
        requestId: 'req-old',
        request: {
          url: 'https://open.spotify.com/api/token',
          headers: { Cookie: 'sp_dc=sp-dc-1' }
        }
      }
    });
    socket.emitCdp({
      method: 'Network.loadingFinished',
      params: { requestId: 'req-old' }
    });
    // 直接通过 getTokenBody 匹配（FakeCdpSocket.send 不追踪 id，故用新 token 的 Authorization 头验证清零）
    socket.emitCdp({
      method: 'Network.requestWillBeSent',
      params: {
        requestId: 'req-old-auth',
        request: {
          url: 'https://api-partner.spotify.com/pathfinder/v2/query',
          headers: { Authorization: 'Bearer old-token', Cookie: 'sp_dc=sp-dc-1' }
        }
      }
    });
    socket.emitCdp({
      method: 'Network.requestWillBeSent',
      params: {
        requestId: 'req-new-auth',
        request: {
          url: 'https://api-partner.spotify.com/pathfinder/v2/query',
          headers: { Authorization: 'Bearer brand-new-token', Cookie: 'sp_dc=sp-dc-1' }
        }
      }
    });

    const refreshed = await promise;
    expect(refreshed.accessToken).toBe('brand-new-token');
    expect(refreshed.expiresAt).toBe(nowMs + 3_600_000);
    expect(checkAuth).toHaveBeenCalledTimes(1);
  });

  it('P1②: 总超时触发时中止在途 checkAuth 并返回 UPSTREAM_TIMEOUT 而非 AuthExpiredError', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sp-inflight-timeout-'));
    tempDirs.push(dir);
    const { handle } = makeBrowserHandle();
    const socket = new FakeCdpSocket();
    let aborted = false;

    const refresher = createSpotifyWebSessionRefresher({
      dataDir: dir,
      detectBrowser: () => '/usr/bin/fake-chrome',
      launchBrowser: () => Promise.resolve(handle),
      createWebSocket: () => socket,
      checkAuth: (input) =>
        new Promise((_resolve, reject) => {
          input.signal?.addEventListener('abort', () => {
            aborted = true;
            reject(new DomainError('UPSTREAM_TIMEOUT', 'aborted'));
          });
        }),
      timeoutMs: 60,
      nudgeDelayMs: 0
    });

    const promise = refresher({ userId: 'u1', spDc: 'sp-dc-1' });
    await new Promise((r) => setTimeout(r, 10));
    socket.emit('open');
    socket.emitCdp({
      method: 'Network.requestWillBeSent',
      params: {
        requestId: 'r-slow',
        request: {
          url: 'https://api-partner.spotify.com/pathfinder/v2/query',
          headers: { Authorization: 'Bearer slow-new-token', Cookie: 'sp_dc=sp-dc-1' }
        }
      }
    });

    let caught: unknown;
    try {
      await promise;
    } catch (error) {
      caught = error;
    }
    expect(aborted).toBe(true);
    expect(caught).toBeInstanceOf(DomainError);
    expect(caught).not.toBeInstanceOf(AuthExpiredError);
    expect((caught as DomainError).code).toBe('UPSTREAM_TIMEOUT');
  });

  it('回归3: 先候选被拒(valid=false)、再新候选慢校验遇总超时仍返回 UPSTREAM_TIMEOUT 而非 AUTH_EXPIRED', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sp-reject-then-slow-'));
    tempDirs.push(dir);
    const { handle } = makeBrowserHandle();
    const socket = new FakeCdpSocket();
    let callCount = 0;
    let secondAborted = false;

    const refresher = createSpotifyWebSessionRefresher({
      dataDir: dir,
      detectBrowser: () => '/usr/bin/fake-chrome',
      launchBrowser: () => Promise.resolve(handle),
      createWebSocket: () => socket,
      checkAuth: (input) => {
        callCount += 1;
        if (callCount === 1) {
          return Promise.resolve({
            valid: false,
            accountLabel: null,
            platformUserId: null,
            market: null
          });
        }
        return new Promise((_resolve, reject) => {
          input.signal?.addEventListener('abort', () => {
            secondAborted = true;
            reject(new DomainError('UPSTREAM_TIMEOUT', 'aborted'));
          });
        });
      },
      timeoutMs: 80,
      nudgeDelayMs: 0
    });

    const promise = refresher({ userId: 'u1', spDc: 'sp-dc-1' });
    await new Promise((r) => setTimeout(r, 10));
    socket.emit('open');
    // 第一个坏/旧候选 -> valid=false
    socket.emitCdp({
      method: 'Network.requestWillBeSent',
      params: {
        requestId: 'r-bad',
        request: {
          url: 'https://api-partner.spotify.com/pathfinder/v2/query',
          headers: { Authorization: 'Bearer bad-old-token', Cookie: 'sp_dc=sp-dc-1' }
        }
      }
    });
    await new Promise((r) => setTimeout(r, 15));
    // 第二个新候选 -> 慢校验中被总超时中止
    socket.emitCdp({
      method: 'Network.requestWillBeSent',
      params: {
        requestId: 'r-good-slow',
        request: {
          url: 'https://api-partner.spotify.com/pathfinder/v2/query',
          headers: { Authorization: 'Bearer good-slow-token', Cookie: 'sp_dc=sp-dc-1' }
        }
      }
    });

    let caught: unknown;
    try {
      await promise;
    } catch (error) {
      caught = error;
    }
    expect(callCount).toBe(2);
    expect(secondAborted).toBe(true);
    expect(caught).toBeInstanceOf(DomainError);
    expect(caught).not.toBeInstanceOf(AuthExpiredError);
    expect((caught as DomainError).code).toBe('UPSTREAM_TIMEOUT');
  });

  it('P1③: 收到 600s RateLimitedError 立刻中止续期且冷却不截断到 60s/90s', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sp-429-full-'));
    tempDirs.push(dir);
    let nowMs = 1_000_000;
    const { handle } = makeBrowserHandle();
    const launchBrowser = vi.fn(() => Promise.resolve(handle));
    const socket = new FakeCdpSocket();
    const checkAuth = vi.fn(() => Promise.reject(new RateLimitedError(600_000, 'Spotify 限流')));

    const refresher = createSpotifyWebSessionRefresher({
      dataDir: dir,
      detectBrowser: () => '/usr/bin/fake-chrome',
      launchBrowser,
      createWebSocket: () => socket,
      checkAuth,
      now: () => nowMs,
      cooldownMs: 60_000,
      timeoutMs: 5_000,
      nudgeDelayMs: 0
    });

    const first = refresher({ userId: 'u1', spDc: 'sp-dc-1' });
    await new Promise((r) => setTimeout(r, 15));
    socket.emit('open');
    socket.emitCdp({
      method: 'Network.requestWillBeSent',
      params: {
        requestId: 'r1',
        request: {
          url: 'https://api-partner.spotify.com/pathfinder/v2/query',
          headers: { Authorization: 'Bearer tok-1', Cookie: 'sp_dc=sp-dc-1' }
        }
      }
    });
    // 立即再发一个新候选：也不得追打
    socket.emitCdp({
      method: 'Network.requestWillBeSent',
      params: {
        requestId: 'r2',
        request: {
          url: 'https://api-partner.spotify.com/pathfinder/v2/query',
          headers: { Authorization: 'Bearer tok-2', Cookie: 'sp_dc=sp-dc-1' }
        }
      }
    });

    await expect(first).rejects.toBeInstanceOf(RateLimitedError);
    expect(checkAuth).toHaveBeenCalledTimes(1);

    // 100s 后仍在 600s 冷却期内，绝不被 60s/90s 击穿
    nowMs += 100_000;
    let caught: unknown;
    try {
      await refresher({ userId: 'u1', spDc: 'sp-dc-1' });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(RateLimitedError);
    expect((caught as RateLimitedError).retryAfterMs).toBe(500_000);
    expect(launchBrowser).toHaveBeenCalledTimes(1);
  });

  it('超时前仅遭遇 429 时保留 RateLimitedError 而非误判 AuthExpiredError', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sp-429-'));
    tempDirs.push(dir);
    let nowMs = 1_000_000;
    const { handle } = makeBrowserHandle();
    const launchBrowser = vi.fn(() => Promise.resolve(handle));
    const socket = new FakeCdpSocket();

    const refresher = createSpotifyWebSessionRefresher({
      dataDir: dir,
      detectBrowser: () => '/usr/bin/fake-chrome',
      launchBrowser,
      createWebSocket: () => socket,
      checkAuth: () => Promise.reject(new RateLimitedError(5_000, 'Spotify 限流')),
      now: () => nowMs,
      cooldownMs: 60_000,
      timeoutMs: 80,
      nudgeDelayMs: 0
    });

    const first = refresher({ userId: 'u1', spDc: 'sp-dc-1' });
    await new Promise((r) => setTimeout(r, 15));
    socket.emit('open');
    socket.emitCdp({
      method: 'Network.requestWillBeSent',
      params: {
        requestId: 'r1',
        request: {
          url: 'https://api-partner.spotify.com/pathfinder/v2/query',
          headers: { Authorization: 'Bearer tok-1', Cookie: 'sp_dc=sp-dc-1' }
        }
      }
    });

    await expect(first).rejects.toBeInstanceOf(RateLimitedError);
    // 冷却期内再次调用同样复抛 RateLimitedError，且不再拉起浏览器
    nowMs += 5_000;
    await expect(refresher({ userId: 'u1', spDc: 'sp-dc-1' })).rejects.toBeInstanceOf(
      RateLimitedError
    );
    expect(launchBrowser).toHaveBeenCalledTimes(1);
  });

  it('浏览器启动失败保留非 AuthExpiredError 的 DomainError', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sp-launch-fail-'));
    tempDirs.push(dir);
    const refresher = createSpotifyWebSessionRefresher({
      dataDir: dir,
      detectBrowser: () => '/usr/bin/fake-chrome',
      launchBrowser: () => Promise.reject(new DomainError('UPSTREAM_TIMEOUT', '等待浏览器调试端口超时')),
      cooldownMs: 60_000
    });

    let caught: unknown;
    try {
      await refresher({ userId: 'u1', spDc: 'sp-dc-1' });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(DomainError);
    expect(caught).not.toBeInstanceOf(AuthExpiredError);
    expect((caught as DomainError).code).toBe('UPSTREAM_TIMEOUT');
  });

  it('SpotifyTargetAdapter 续期时向 webSessionRefresher 透传 previousAccessToken', async () => {
    const webSessionRefresher = vi.fn(() =>
      Promise.resolve({
        accessToken: 'new-web-token',
        expiresAt: 10_000_000,
        clientToken: 'ct',
        spDc: 'dc',
        apiBaseUrl: 'https://api.spotify.test',
        accountLabel: 'U',
        platformUserId: 'u1'
      })
    );
    const adapter = new SpotifyTargetAdapter({
      now: () => 5_000_000,
      webSessionRefresher,
      fetchImpl: vi.fn(() =>
        Promise.resolve(
          new Response(JSON.stringify({ tracks: { items: [] } }), { status: 200 })
        )
      )
    });

    await adapter.searchCatalog(
      {
        id: 'acc-1',
        userId: 'u1',
        platform: 'spotify',
        status: 'connected',
        credentials: serializeSpotifyCredentials({
          authMode: SPOTIFY_AUTH_MODE_WEB_SESSION,
          accessToken: 'prev-web-token',
          expiresAt: 4_000_000,
          spDc: 'dc',
          apiBaseUrl: 'https://api.spotify.test'
        }),
        cursor: null,
        lastVerifiedAt: null,
        createdAt: 1,
        updatedAt: 1
      },
      'query'
    );

    expect(webSessionRefresher).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 'u1',
        previousAccessToken: 'prev-web-token'
      })
    );
  });

  it('启动时序回归: 半成品候选(无 clientToken/pathfinderProfile)静默等待，完整候选到达后直连 Pathfinder 且 /v1/me 调用为 0', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sp-startup-order-'));
    tempDirs.push(dir);
    const { handle } = makeBrowserHandle();
    const socket = new FakeCdpSocket();
    let meCalls = 0;
    let pfCalls = 0;
    const fetchImpl: typeof globalThis.fetch = vi.fn((input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/v1/me')) {
        meCalls += 1;
        return Promise.resolve(new Response('rate limited', { status: 429 }));
      }
      if (url.includes('/pathfinder/v2/query')) {
        pfCalls += 1;
        const body = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as {
          operationName?: string;
        };
        if (body.operationName === 'profileAttributes') {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                data: {
                  me: {
                    profile: { accountId: 'acc-real-1', name: 'RealOwner', uri: 'spotify:user:acc-real-1' }
                  }
                }
              }),
              { status: 200, headers: { 'content-type': 'application/json' } }
            )
          );
        }
        return Promise.resolve(
          new Response(
            JSON.stringify({ data: { me: { account: { country: 'US' } } } }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          )
        );
      }
      return Promise.resolve(new Response('not found', { status: 404 }));
    });

    const refresher = createSpotifyWebSessionRefresher({
      dataDir: dir,
      detectBrowser: () => '/usr/bin/fake-chrome',
      launchBrowser: () => Promise.resolve(handle),
      createWebSocket: () => socket,
      fetchImpl,
      timeoutMs: 5_000,
      nudgeDelayMs: 0
    });

    const promise = refresher({ userId: 'u1', spDc: 'sp-dc-1' });
    await new Promise((r) => setTimeout(r, 15));
    socket.emit('open');

    // 先到达半成品候选：有 accessToken 与 sp_dc，但无 clientToken 与 pathfinderProfile
    socket.emitCdp({
      method: 'Network.requestWillBeSent',
      params: {
        requestId: 'r-half',
        request: {
          url: 'https://open.spotify.com/api/token',
          headers: { Authorization: 'Bearer tok-startup', Cookie: 'sp_dc=sp-dc-1' }
        }
      }
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(meCalls).toBe(0);
    expect(pfCalls).toBe(0);

    // 几百毫秒后同一 accessToken 补充 client-token 到达 -> collector 重新上报并直连 Pathfinder 成功
    socket.emitCdp({
      method: 'Network.requestWillBeSent',
      params: {
        requestId: 'r-full',
        request: {
          url: 'https://api-partner.spotify.com/pathfinder/v2/query',
          headers: {
            Authorization: 'Bearer tok-startup',
            'client-token': 'ct-ready-1',
            Cookie: 'sp_dc=sp-dc-1'
          }
        }
      }
    });

    const refreshed = await promise;
    expect(refreshed.accessToken).toBe('tok-startup');
    expect(refreshed.clientToken).toBe('ct-ready-1');
    expect(refreshed.platformUserId).toBe('acc-real-1');
    expect(refreshed.market).toBe('US');
    expect(meCalls).toBe(0);
    expect(pfCalls).toBeGreaterThanOrEqual(1);
  });

  it('默认 apiBaseUrl 且有 clientToken 时 verifySpotifyWebSession 直连 Pathfinder，/v1/me 调用为 0', async () => {
    let meCalls = 0;
    let pfCalls = 0;
    const fetchImpl: typeof globalThis.fetch = vi.fn((input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/v1/me')) {
        meCalls += 1;
        return Promise.resolve(new Response('rate limited', { status: 429 }));
      }
      if (url.includes('/pathfinder/v2/query')) {
        pfCalls += 1;
        const body = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as {
          operationName?: string;
        };
        if (body.operationName === 'profileAttributes') {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                data: {
                  me: {
                    profile: { accountId: 'acc-direct-pf', name: 'DirectPf', uri: 'spotify:user:acc-direct-pf' }
                  }
                }
              }),
              { status: 200, headers: { 'content-type': 'application/json' } }
            )
          );
        }
        return Promise.resolve(
          new Response(
            JSON.stringify({ data: { me: { account: { country: 'JP' } } } }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          )
        );
      }
      return Promise.resolve(new Response('not found', { status: 404 }));
    });

    const result = await verifySpotifyWebSession(
      {
        accessToken: 'tok-live',
        clientToken: 'ct-live',
        apiBaseUrl: 'https://api.spotify.com'
      },
      { fetchImpl }
    );
    expect(result).toEqual({
      valid: true,
      accountLabel: 'DirectPf',
      platformUserId: 'acc-direct-pf',
      market: 'JP'
    });
    expect(meCalls).toBe(0);
    expect(pfCalls).toBeGreaterThanOrEqual(1);
  });
});
