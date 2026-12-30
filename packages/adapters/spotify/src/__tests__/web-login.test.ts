import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AesGcmSecretCipher,
  AuthExpiredError,
  DomainError,
  RateLimitedError,
  type DecryptedPlatformAccount
} from '../../../../core/src/index.js';
import {
  SPOTIFY_AUTH_MODE_WEB_SESSION,
  SPOTIFY_PERSISTED_QUERY_NOT_FOUND_MESSAGE,
  SPOTIFY_WEB_SESSION_EXPIRED_MESSAGE,
  SpotifyTargetAdapter,
  SpotifyWebLoginManager,
  addSpotifyTrackToLibrary,
  checkSpotifyAuth,
  createSpotifyWebSessionRefresher,
  isAllowedSpotifyHost,
  isAllowedSpotifyUrl,
  parseSpotifyCredentials,
  searchSpotifyCatalog,
  serializeSpotifyCredentials,
  verifySpotifyWebSession,
  type CdpWebSocketLike,
  type SpawnedBrowserHandle
} from '../index.js';

const MASTER_KEY = '00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff';
const ACCESS_TOKEN_1 = 'sp-web-token-old-secret';
const ACCESS_TOKEN_2 = 'sp-web-token-fresh-secret';
const CLIENT_TOKEN = 'sp-client-token-secret';
const SP_DC = 'sp-dc-cookie-secret';

class FakeCdpSocket implements CdpWebSocketLike {
  readyState = 1;
  sent: Array<Record<string, unknown>> = [];
  closed = false;
  private readonly listeners = new Map<string, Array<(event?: unknown) => void>>();

  send(data: string): void {
    const msg = JSON.parse(data) as Record<string, unknown>;
    this.sent.push(msg);
  }

  close(): void {
    this.closed = true;
    this.emit('close');
  }

  addEventListener(type: 'open', listener: () => void): void;
  addEventListener(type: 'message', listener: (event: { data: unknown }) => void): void;
  addEventListener(type: 'error', listener: (event: unknown) => void): void;
  addEventListener(type: 'close', listener: () => void): void;
  addEventListener(
    type: 'open' | 'message' | 'error' | 'close',
    listener:
      | (() => void)
      | ((event: { data: unknown }) => void)
      | ((event: unknown) => void)
  ): void {
    const list = this.listeners.get(type) ?? [];
    list.push(listener as (event?: unknown) => void);
    this.listeners.set(type, list);
  }

  emit(type: 'open' | 'message' | 'error' | 'close', event?: unknown): void {
    const list = this.listeners.get(type) ?? [];
    for (const listener of list) {
      listener(event);
    }
  }

  emitCdp(payload: Record<string, unknown>): void {
    this.emit('message', { data: JSON.stringify(payload) });
  }

  findLastCommandId(method: string): number | undefined {
    for (let i = this.sent.length - 1; i >= 0; i -= 1) {
      const entry = this.sent[i];
      if (entry?.['method'] === method && typeof entry['id'] === 'number') {
        return entry['id'];
      }
    }
    return undefined;
  }
}

function makeBrowserHandle(
  overrides: Partial<SpawnedBrowserHandle> = {}
): { handle: SpawnedBrowserHandle; closeSpy: ReturnType<typeof vi.fn> } {
  const closeSpy = vi.fn().mockResolvedValue(undefined);
  return {
    handle: {
      pid: 4242,
      wsEndpoint: 'ws://127.0.0.1:9222/devtools/browser/test',
      isAlive: () => true,
      close: closeSpy,
      ...overrides
    },
    closeSpy
  };
}

function makeWebAccount(
  overrides: Partial<{
    accessToken: string;
    expiresAt: number;
    clientToken: string;
    spDc: string;
    market: string;
    platformAccountIdentity: string;
  }> = {}
): DecryptedPlatformAccount {
  const credentials = serializeSpotifyCredentials({
    authMode: SPOTIFY_AUTH_MODE_WEB_SESSION,
    accessToken: overrides.accessToken ?? ACCESS_TOKEN_1,
    expiresAt: overrides.expiresAt ?? Date.now() + 3_600_000,
    clientToken: overrides.clientToken ?? CLIENT_TOKEN,
    spDc: overrides.spDc ?? SP_DC,
    market: overrides.market ?? 'US',
    apiBaseUrl: 'https://api.spotify.test',
    platformAccountIdentity: overrides.platformAccountIdentity ?? 'id-hash-alice'
  });
  return {
    id: 'acc-sp-web-1',
    userId: 'user-1',
    platform: 'spotify',
    status: 'connected',
    credentials,
    cursor: null,
    lastVerifiedAt: 1_000,
    createdAt: 1_000,
    updatedAt: 1_000
  };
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

describe('Spotify web_session 凭据模型与域名白名单', () => {
  it('web_session 序列化/加密/解密 round-trip 且 OAuth2 100% 向后兼容', () => {
    const cipher = new AesGcmSecretCipher(Buffer.from(MASTER_KEY, 'hex'));

    // web_session
    const webRaw = serializeSpotifyCredentials({
      authMode: SPOTIFY_AUTH_MODE_WEB_SESSION,
      accessToken: ACCESS_TOKEN_1,
      expiresAt: 1_800_000_000_000,
      clientToken: CLIENT_TOKEN,
      spDc: SP_DC,
      market: 'jp',
      apiBaseUrl: 'https://api.spotify.com/',
      platformAccountIdentity: 'sha256:alice'
    });
    const encrypted = cipher.encrypt(webRaw);
    expect(encrypted.startsWith('v1:')).toBe(true);
    expect(encrypted).not.toContain(ACCESS_TOKEN_1);
    expect(encrypted).not.toContain(SP_DC);
    expect(encrypted).not.toContain(CLIENT_TOKEN);

    const parsedWeb = parseSpotifyCredentials(cipher.decrypt(encrypted));
    expect(parsedWeb.authMode).toBe('web_session');
    if (parsedWeb.authMode === 'web_session') {
      expect(parsedWeb.accessToken).toBe(ACCESS_TOKEN_1);
      expect(parsedWeb.expiresAt).toBe(1_800_000_000_000);
      expect(parsedWeb.clientToken).toBe(CLIENT_TOKEN);
      expect(parsedWeb.spDc).toBe(SP_DC);
      expect(parsedWeb.market).toBe('JP');
      expect(parsedWeb.apiBaseUrl).toBe('https://api.spotify.com');
      expect(parsedWeb.platformAccountIdentity).toBe('sha256:alice');
    }

    // 校验失败文案绝不泄露原始凭据
    let caught: unknown;
    try {
      parseSpotifyCredentials(
        JSON.stringify({
          authMode: 'web_session',
          accessToken: ACCESS_TOKEN_1,
          expiresAt: 'bad-expiry'
        })
      );
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(Error);
    expect(String(caught)).not.toContain(ACCESS_TOKEN_1);
    expect(String(caught)).toContain('expiresAt');

    // 旧版无 authMode 的 OAuth2 凭据完全兼容
    const legacyOauth = JSON.stringify({
      clientId: 'cid-1',
      accessToken: 'at-1',
      refreshToken: 'rt-1',
      expiresAt: 1_800_000_000_000
    });
    const parsedOauth = parseSpotifyCredentials(legacyOauth);
    expect(parsedOauth.authMode).toBeUndefined();
    if (parsedOauth.authMode !== 'web_session') {
      expect(parsedOauth.clientId).toBe('cid-1');
      expect(parsedOauth.refreshToken).toBe('rt-1');
    }
  });

  it('严格域名白名单仅放行 spotify.com 及其子域', () => {
    expect(isAllowedSpotifyHost('spotify.com')).toBe(true);
    expect(isAllowedSpotifyHost('open.spotify.com')).toBe(true);
    expect(isAllowedSpotifyHost('api.spotify.com:443')).toBe(true);
    expect(isAllowedSpotifyHost('api-partner.spotify.com')).toBe(true);
    expect(isAllowedSpotifyHost('evilspotify.com')).toBe(false);
    expect(isAllowedSpotifyHost('spotify.com.evil.com')).toBe(false);
    expect(isAllowedSpotifyUrl('https://open.spotify.com/api/token')).toBe(true);
    expect(isAllowedSpotifyUrl('https://api.github.com/user')).toBe(false);
    expect(isAllowedSpotifyUrl('javascript:alert(1)')).toBe(false);
  });

  it('protocol 层仅在 web_session 下携带 client-token，且拒绝 HTTP 200 无真实 id 的匿名响应', async () => {
    const seenHeaders: Array<Headers> = [];
    const fetchImpl: typeof globalThis.fetch = vi.fn(
      (_input: string | URL | Request, init?: RequestInit) => {
        seenHeaders.push(new Headers(init?.headers));
        return Promise.resolve(
          new Response(JSON.stringify({ tracks: { items: [] } }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' }
          })
        );
      }
    );

    await searchSpotifyCatalog(
      {
        authMode: 'web_session',
        accessToken: ACCESS_TOKEN_1,
        clientToken: CLIENT_TOKEN,
        expiresAt: Date.now() + 60_000,
        apiBaseUrl: 'https://api.spotify.test'
      },
      '晴天',
      { fetchImpl }
    );
    expect(seenHeaders[0]?.get('client-token')).toBe(CLIENT_TOKEN);

    await searchSpotifyCatalog(
      {
        clientId: 'cid-1',
        accessToken: ACCESS_TOKEN_1,
        refreshToken: 'rt-1',
        expiresAt: Date.now() + 60_000,
        apiBaseUrl: 'https://api.spotify.test',
        accountsBaseUrl: 'https://accounts.spotify.test'
      },
      '晴天',
      { fetchImpl }
    );
    expect(seenHeaders[1]?.get('client-token')).toBeNull();

    // web_session 收到 HTTP 200 但缺少真实用户 id（匿名会话）-> valid: false
    const anonFetch: typeof globalThis.fetch = vi.fn(() =>
      Promise.resolve(
        new Response(JSON.stringify({ display_name: 'Anonymous' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        })
      )
    );
    const anonCheck = await checkSpotifyAuth(
      {
        authMode: 'web_session',
        accessToken: 'guest-token',
        expiresAt: Date.now() + 60_000,
        apiBaseUrl: 'https://api.spotify.test'
      },
      { fetchImpl: anonFetch }
    );
    expect(anonCheck.valid).toBe(false);
    expect(anonCheck.platformUserId).toBeNull();
  });
});

describe('SpotifyWebLoginManager 防匿名误判、防早退与资源清理', () => {
  it('未检测到浏览器时抛出 BROWSER_UNAVAILABLE', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sp-web-login-'));
    tempDirs.push(dir);
    const manager = new SpotifyWebLoginManager({
      dataDir: dir,
      detectBrowser: () => null
    });
    let caught: unknown;
    try {
      await manager.startSession('u1');
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(DomainError);
    expect((caught as DomainError).code).toBe('BROWSER_UNAVAILABLE');
  });

  it('无 sp_dc 时匿名 Bearer 不触发校验；旧失效 token 校验失败不早退，后续真实登录成功 confirmed', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sp-web-login-'));
    tempDirs.push(dir);
    const socket = new FakeCdpSocket();
    const { handle, closeSpy } = makeBrowserHandle();
    const checkAuth = vi.fn((input: { accessToken: string }) => {
      if (input.accessToken === ACCESS_TOKEN_1) {
        return Promise.resolve({ valid: false, accountLabel: null, platformUserId: null, market: null });
      }
      return Promise.resolve({ valid: true, accountLabel: 'Alice', platformUserId: 'sp-alice', market: 'HK' });
    });
    const onConfirmed = vi.fn().mockResolvedValue(true);

    const manager = new SpotifyWebLoginManager({
      dataDir: dir,
      detectBrowser: () => '/usr/bin/fake-chrome',
      launchBrowser: () => Promise.resolve(handle),
      createWebSocket: () => socket,
      checkAuth,
      onConfirmed,
      nudgeDelayMs: 0
    });

    const state = await manager.startSession('u1');
    expect(state.status).toBe('waiting');
    socket.emit('open');

    // 1) 仅有匿名 Bearer、没有 sp_dc -> 不触发 checkAuth
    socket.emitCdp({
      method: 'Network.requestWillBeSent',
      params: {
        requestId: 'req-anon',
        request: {
          url: 'https://api-partner.spotify.com/pathfinder/v1/query',
          headers: { Authorization: 'Bearer anon-guest-token' }
        }
      }
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(checkAuth).not.toHaveBeenCalled();

    // 2) 出现 sp_dc + 失效旧 token -> 校验失败但不早退、不关窗
    socket.emitCdp({
      method: 'Network.requestWillBeSent',
      params: {
        requestId: 'req-stale',
        request: {
          url: 'https://api.spotify.com/v1/me',
          headers: {
            Authorization: `Bearer ${ACCESS_TOKEN_1}`,
            'client-token': CLIENT_TOKEN,
            Cookie: `sp_dc=${SP_DC}`
          }
        }
      }
    });
    await new Promise((r) => setTimeout(r, 30));
    expect(checkAuth).toHaveBeenCalledTimes(1);
    expect(closeSpy).not.toHaveBeenCalled();
    expect(manager.getSession('u1', state.sessionId)?.status).toBe('waiting');

    // 3) 真实登录产出新 token -> confirmed 并关闭浏览器
    socket.emitCdp({
      method: 'Network.requestWillBeSent',
      params: {
        requestId: 'req-real',
        request: {
          url: 'https://api.spotify.com/v1/me',
          headers: {
            Authorization: `Bearer ${ACCESS_TOKEN_2}`,
            'client-token': CLIENT_TOKEN
          }
        }
      }
    });
    await new Promise((r) => setTimeout(r, 40));

    const done = manager.getSession('u1', state.sessionId);
    expect(done?.status).toBe('confirmed');
    expect(done?.market).toBe('HK');
    expect(done?.accountLabel).toBe('Alice');
    expect(onConfirmed).toHaveBeenCalledTimes(1);
    expect(closeSpy).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(done)).not.toContain(ACCESS_TOKEN_2);
    expect(JSON.stringify(done)).not.toContain(SP_DC);
  });

  it('显式 cancelSession 立即清理浏览器进程', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sp-web-login-'));
    tempDirs.push(dir);
    const socket = new FakeCdpSocket();
    const { handle, closeSpy } = makeBrowserHandle();
    const manager = new SpotifyWebLoginManager({
      dataDir: dir,
      detectBrowser: () => '/usr/bin/fake-chrome',
      launchBrowser: () => Promise.resolve(handle),
      createWebSocket: () => socket,
      nudgeDelayMs: 0
    });

    const state = await manager.startSession('u1');
    socket.emit('open');
    const cancelled = await manager.cancelSession('u1', state.sessionId);
    expect(cancelled?.status).toBe('expired');
    expect(closeSpy).toHaveBeenCalledTimes(1);
    expect(socket.closed).toBe(true);
  });

  it('校验期间 WS 关闭且校验未通过时立即收敛为 expired 并清理资源', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sp-web-login-'));
    tempDirs.push(dir);
    const socket = new FakeCdpSocket();
    const { handle, closeSpy } = makeBrowserHandle();
    const deferred: { resolve: ((v: { valid: boolean; accountLabel: string | null; platformUserId: string | null; market: string | null }) => void) | null } = { resolve: null };

    const manager = new SpotifyWebLoginManager({
      dataDir: dir,
      detectBrowser: () => '/usr/bin/fake-chrome',
      launchBrowser: () => Promise.resolve(handle),
      createWebSocket: () => socket,
      checkAuth: () =>
        new Promise((resolve) => {
          deferred.resolve = resolve;
        }),
      timeoutMs: 60_000,
      nudgeDelayMs: 0
    });

    const state = await manager.startSession('u1');
    socket.emit('open');
    socket.emitCdp({
      method: 'Network.requestWillBeSent',
      params: {
        requestId: 'r1',
        request: {
          url: 'https://api.spotify.com/v1/me',
          headers: { Authorization: `Bearer ${ACCESS_TOKEN_1}`, Cookie: `sp_dc=${SP_DC}` }
        }
      }
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(manager.getSession('u1', state.sessionId)?.message).toContain('正在验证');

    // finalizing 期间关闭窗口 -> 不立即中断，等待校验结果
    socket.emit('close');
    await new Promise((r) => setTimeout(r, 10));

    // 校验返回未通过 -> 立即收敛为 expired 并清理资源
    deferred.resolve?.({ valid: false, accountLabel: null, platformUserId: null, market: null });
    await new Promise((r) => setTimeout(r, 30));

    const after = manager.getSession('u1', state.sessionId);
    expect(after?.status).toBe('expired');
    expect(after?.message).toBe('浏览器窗口已关闭，登录尚未完成');
    expect(closeSpy).toHaveBeenCalledTimes(1);
  });

  it('上游临时网络异常仅冷却 3000ms，不永久拉黑凭据指纹，恢复后可重校成功', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sp-web-login-'));
    tempDirs.push(dir);
    const socket = new FakeCdpSocket();
    const { handle, closeSpy } = makeBrowserHandle();
    let nowMs = 1_000_000;
    let calls = 0;

    const manager = new SpotifyWebLoginManager({
      dataDir: dir,
      detectBrowser: () => '/usr/bin/fake-chrome',
      launchBrowser: () => Promise.resolve(handle),
      createWebSocket: () => socket,
      now: () => nowMs,
      checkAuth: () => {
        calls += 1;
        if (calls === 1) {
          return Promise.reject(new DomainError('UPSTREAM_ERROR', '临时网络抖动'));
        }
        return Promise.resolve({
          valid: true,
          accountLabel: 'Alice',
          platformUserId: 'sp-alice',
          market: 'US'
        });
      },
      nudgeDelayMs: 0
    });

    const state = await manager.startSession('u1');
    socket.emit('open');
    const emitToken = (reqId: string) => {
      socket.emitCdp({
        method: 'Network.requestWillBeSent',
        params: {
          requestId: reqId,
          request: {
            url: 'https://api.spotify.com/v1/me',
            headers: { Authorization: `Bearer ${ACCESS_TOKEN_1}`, Cookie: `sp_dc=${SP_DC}` }
          }
        }
      });
    };

    emitToken('r1');
    await new Promise((r) => setTimeout(r, 30));
    expect(calls).toBe(1);
    expect(manager.getSession('u1', state.sessionId)?.status).toBe('waiting');

    // 冷却期内（+1000ms）不重复触发
    nowMs += 1_000;
    emitToken('r2');
    await new Promise((r) => setTimeout(r, 30));
    expect(calls).toBe(1);

    // 超过 3000ms 冷却后允许重校并成功 confirmed
    nowMs += 2_500;
    emitToken('r3');
    await new Promise((r) => setTimeout(r, 40));
    expect(calls).toBe(2);
    expect(manager.getSession('u1', state.sessionId)?.status).toBe('confirmed');
    expect(closeSpy).toHaveBeenCalledTimes(1);
  });
});

describe('createSpotifyWebSessionRefresher 单飞互斥、失败冷却与过期处理', () => {
  it('同用户并发续期共享单飞 Promise（仅拉起 1 次无头浏览器）且关闭干净', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sp-refresh-'));
    tempDirs.push(dir);
    const socket = new FakeCdpSocket();
    const { handle, closeSpy } = makeBrowserHandle();
    const launchBrowser = vi.fn(async () => {
      await new Promise((r) => setTimeout(r, 20));
      return handle;
    });
    const refresher = createSpotifyWebSessionRefresher({
      dataDir: dir,
      detectBrowser: () => '/usr/bin/fake-chrome',
      launchBrowser,
      createWebSocket: () => socket,
      checkAuth: () =>
        Promise.resolve({
          valid: true,
          accountLabel: 'Alice',
          platformUserId: 'sp-alice',
          market: 'US'
        }),
      nudgeDelayMs: 0,
      timeoutMs: 5_000
    });

    const p1 = refresher({ userId: 'u1', spDc: SP_DC });
    const p2 = refresher({ userId: 'u1', spDc: SP_DC });
    const p3 = refresher({ userId: 'u1', spDc: SP_DC });

    // 等待 socket 创建完成
    await new Promise((r) => setTimeout(r, 40));
    socket.emit('open');
    socket.emitCdp({
      method: 'Network.requestWillBeSent',
      params: {
        requestId: 'r1',
        request: {
          url: 'https://api.spotify.com/v1/me',
          headers: {
            Authorization: `Bearer ${ACCESS_TOKEN_2}`,
            'client-token': CLIENT_TOKEN,
            Cookie: `sp_dc=${SP_DC}`
          }
        }
      }
    });

    const results = await Promise.all([p1, p2, p3]);
    expect(launchBrowser).toHaveBeenCalledTimes(1);
    expect(closeSpy).toHaveBeenCalledTimes(1);
    for (const r of results) {
      expect(r.accessToken).toBe(ACCESS_TOKEN_2);
      expect(r.clientToken).toBe(CLIENT_TOKEN);
    }
  });

  it('sp_dc 失效时抛 AuthExpiredError 并进入失败冷却（冷却期内不重复拉起浏览器）', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sp-refresh-'));
    tempDirs.push(dir);
    let nowMs = 1_000_000;
    const { handle, closeSpy } = makeBrowserHandle();
    const launchBrowser = vi.fn(() => Promise.resolve(handle));
    const socket = new FakeCdpSocket();

    const refresher = createSpotifyWebSessionRefresher({
      dataDir: dir,
      detectBrowser: () => '/usr/bin/fake-chrome',
      launchBrowser,
      createWebSocket: () => socket,
      checkAuth: () =>
        Promise.resolve({
          valid: false,
          accountLabel: null,
          platformUserId: null,
          market: null
        }),
      now: () => nowMs,
      cooldownMs: 60_000,
      timeoutMs: 5_000,
      nudgeDelayMs: 0
    });

    const first = refresher({ userId: 'u1', spDc: SP_DC });
    await new Promise((r) => setTimeout(r, 20));
    socket.emit('open');
    socket.emitCdp({
      method: 'Network.requestWillBeSent',
      params: {
        requestId: 'r-anon',
        request: {
          url: 'https://api.spotify.com/v1/me',
          headers: {
            Authorization: 'Bearer anon-token',
            Cookie: `sp_dc=${SP_DC}`
          }
        }
      }
    });

    let caught1: unknown;
    try {
      await first;
    } catch (error) {
      caught1 = error;
    }
    expect(caught1).toBeInstanceOf(AuthExpiredError);
    expect((caught1 as AuthExpiredError).message).toBe(SPOTIFY_WEB_SESSION_EXPIRED_MESSAGE);
    expect(launchBrowser).toHaveBeenCalledTimes(1);
    expect(closeSpy).toHaveBeenCalledTimes(1);

    // 冷却期内再次调用：直接复抛 AuthExpiredError，不再次拉起浏览器
    nowMs += 10_000;
    await expect(refresher({ userId: 'u1', spDc: SP_DC })).rejects.toBeInstanceOf(
      AuthExpiredError
    );
    expect(launchBrowser).toHaveBeenCalledTimes(1);
  });

  it('SpotifyTargetAdapter 在 web_session 过期时调用 webSessionRefresher 并透传 platformAccountIdentity', async () => {
    const nowMs = 5_000_000;
    const onRefreshed = vi.fn();
    const webSessionRefresher = vi.fn(() =>
      Promise.resolve({
        accessToken: ACCESS_TOKEN_2,
        expiresAt: nowMs + 3_600_000,
        clientToken: CLIENT_TOKEN,
        spDc: SP_DC,
        market: 'US',
        apiBaseUrl: 'https://api.spotify.test',
        accountLabel: 'Alice',
        platformUserId: 'sp-alice'
      })
    );
    const fetchImpl: typeof globalThis.fetch = vi.fn(
      (_input: string | URL | Request, init?: RequestInit) => {
        const headers = new Headers(init?.headers);
        expect(headers.get('authorization')).toBe(`Bearer ${ACCESS_TOKEN_2}`);
        expect(headers.get('client-token')).toBe(CLIENT_TOKEN);
        return Promise.resolve(new Response(null, { status: 204 }));
      }
    );

    const adapter = new SpotifyTargetAdapter({
      fetchImpl,
      webSessionRefresher,
      onCredentialsRefreshed: onRefreshed,
      now: () => nowMs
    });
    const expiring = makeWebAccount({ expiresAt: nowMs - 1_000 });
    const res = await adapter.addToLibrary(expiring, 'track-abc');
    expect(res.added).toBe(true);
    expect(webSessionRefresher).toHaveBeenCalledTimes(1);
    expect(onRefreshed).toHaveBeenCalledTimes(1);
    const updatedCreds = String(onRefreshed.mock.calls[0]?.[1] ?? '');
    expect(updatedCreds).toContain('"authMode":"web_session"');
    expect(updatedCreds).toContain('id-hash-alice');

    // 未注入 refresher 时直接抛 AuthExpiredError
    const noRefresherAdapter = new SpotifyTargetAdapter({ fetchImpl, now: () => nowMs });
    await expect(
      noRefresherAdapter.addToLibrary(expiring, 'track-abc')
    ).rejects.toBeInstanceOf(AuthExpiredError);
  });
});

describe('2026 Web Player Pathfinder 兜底与 HTTP 429 回归', () => {
  it('CDP 忽略 isAnonymous=true 的 /api/token，仅在 isAnonymous=false 后上报并凭 Pathfinder 响应在 /v1/me 429 下确认登录', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sp-pf-login-'));
    tempDirs.push(dir);
    const socket = new FakeCdpSocket();
    const { handle, closeSpy } = makeBrowserHandle();
    let meCalls = 0;

    const fetchImpl: typeof globalThis.fetch = vi.fn((input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/v1/me')) {
        meCalls += 1;
        return Promise.resolve(
          new Response(
            JSON.stringify({ error: { status: 429, message: 'API rate limit exceeded' } }),
            { status: 429, headers: { 'retry-after': '19', 'content-type': 'application/json' } }
          )
        );
      }
      return Promise.resolve(new Response('unexpected', { status: 500 }));
    });

    const manager = new SpotifyWebLoginManager({
      dataDir: dir,
      detectBrowser: () => '/usr/bin/fake-chrome',
      launchBrowser: () => Promise.resolve(handle),
      createWebSocket: () => socket,
      fetchImpl,
      nudgeDelayMs: 0
    });

    const state = await manager.startSession('u1');
    socket.emit('open');

    // 先下发 sp_dc cookie
    const getCookiesId = socket.findLastCommandId('Network.getCookies');
    socket.emitCdp({
      id: getCookiesId,
      result: { cookies: [{ name: 'sp_dc', value: SP_DC, domain: '.spotify.com' }] }
    });

    // 1) 匿名 /api/token（isAnonymous: true）不应触发校验
    socket.emitCdp({
      method: 'Network.requestWillBeSent',
      params: {
        requestId: 'tok-anon',
        request: { url: 'https://open.spotify.com/api/token', headers: {} }
      }
    });
    socket.emitCdp({ method: 'Network.loadingFinished', params: { requestId: 'tok-anon' } });
    const anonBodyId = socket.findLastCommandId('Network.getResponseBody');
    socket.emitCdp({
      id: anonBodyId,
      result: {
        body: JSON.stringify({
          clientId: 'client-id-placeholder',
          accessToken: 'anon-bearer-token',
          accessTokenExpirationTimestampMs: Date.now() + 3_600_000,
          isAnonymous: true,
          _notes: 'anonymous'
        }),
        base64Encoded: false
      }
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(meCalls).toBe(0);
    expect(manager.getSession('u1', state.sessionId)?.status).toBe('waiting');

    // 2) 真实登录后，Web Player 调用 Pathfinder profileAttributes 与 accountAttributes
    socket.emitCdp({
      method: 'Network.requestWillBeSent',
      params: {
        requestId: 'pf-profile',
        request: {
          url: 'https://api-partner.spotify.com/pathfinder/v2/query',
          headers: {
            Authorization: `Bearer ${ACCESS_TOKEN_2}`,
            'client-token': CLIENT_TOKEN,
            'app-platform': 'WebPlayer',
            'spotify-app-version': '1.3.17.472'
          },
          postData: JSON.stringify({
            operationName: 'profileAttributes',
            variables: {},
            extensions: { persistedQuery: { version: 1, sha256Hash: 'hash-profile' } }
          })
        }
      }
    });
    socket.emitCdp({
      method: 'Network.requestWillBeSent',
      params: {
        requestId: 'pf-account',
        request: {
          url: 'https://api-partner.spotify.com/pathfinder/v2/query',
          headers: {
            Authorization: `Bearer ${ACCESS_TOKEN_2}`,
            'client-token': CLIENT_TOKEN
          },
          postData: JSON.stringify({
            operationName: 'accountAttributes',
            variables: {},
            extensions: { persistedQuery: { version: 1, sha256Hash: 'hash-account' } }
          })
        }
      }
    });
    socket.emitCdp({ method: 'Network.loadingFinished', params: { requestId: 'pf-account' } });
    const accBodyId = socket.findLastCommandId('Network.getResponseBody');
    socket.emitCdp({
      id: accBodyId,
      result: {
        body: JSON.stringify({
          data: { me: { account: { country: 'in', product: 'FREE' } } }
        }),
        base64Encoded: false
      }
    });
    socket.emitCdp({ method: 'Network.loadingFinished', params: { requestId: 'pf-profile' } });
    const profBodyId = socket.findLastCommandId('Network.getResponseBody');
    socket.emitCdp({
      id: profBodyId,
      result: {
        body: JSON.stringify({
          data: {
            me: {
              profile: {
                accountId: 'acc1234567',
                name: 'RealUser',
                uri: 'spotify:user:realuser-uri',
                username: 'realuser-uri'
              }
            }
          }
        }),
        base64Encoded: false
      }
    });

    await new Promise((r) => setTimeout(r, 50));
    const finalState = manager.getSession('u1', state.sessionId);
    expect(finalState?.status).toBe('confirmed');
    expect(finalState?.accountLabel).toBe('RealUser');
    expect(finalState?.market).toBe('IN');
    // 默认 apiBaseUrl + 有 clientToken/pathfinderProfile 时彻底绕过必然 429 的 /v1/me
    expect(meCalls).toBe(0);
    expect(closeSpy).toHaveBeenCalledTimes(1);
  });

  it('verifySpotifyWebSession 与 checkSpotifyAuth 在 /v1/me 429 时直连 Pathfinder 兜底成功', async () => {
    const fetchImpl: typeof globalThis.fetch = vi.fn(
      (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.endsWith('/v1/me')) {
          return Promise.resolve(
            new Response(
              JSON.stringify({ error: { status: 429, message: 'API rate limit exceeded' } }),
              { status: 429, headers: { 'retry-after': '46', 'content-type': 'application/json' } }
            )
          );
        }
        if (url.endsWith('/pathfinder/v2/query')) {
          const rawBody = typeof init?.body === 'string' ? init.body : '{}';
          const body = JSON.parse(rawBody) as { operationName?: string };
          if (body.operationName === 'profileAttributes') {
            return Promise.resolve(
              new Response(
                JSON.stringify({
                  data: {
                    me: {
                      profile: {
                        accountId: 'acc-pf-001',
                        name: 'PfUser',
                        uri: 'spotify:user:pf-user',
                        username: 'pf-user'
                      }
                    }
                  }
                }),
                { status: 200, headers: { 'content-type': 'application/json' } }
              )
            );
          }
          if (body.operationName === 'accountAttributes') {
            return Promise.resolve(
              new Response(
                JSON.stringify({ data: { me: { account: { country: 'US', product: 'FREE' } } } }),
                { status: 200, headers: { 'content-type': 'application/json' } }
              )
            );
          }
        }
        return Promise.resolve(new Response('not found', { status: 404 }));
      }
    );

    const verified = await verifySpotifyWebSession(
      {
        accessToken: ACCESS_TOKEN_1,
        clientToken: CLIENT_TOKEN,
        apiBaseUrl: 'https://api.spotify.test'
      },
      { fetchImpl, pathfinderUrl: 'https://api-partner.spotify.test/pathfinder/v2/query' }
    );
    expect(verified).toEqual({
      valid: true,
      accountLabel: 'PfUser',
      platformUserId: 'acc-pf-001',
      market: 'US'
    });

    const authCheck = await checkSpotifyAuth(
      {
        authMode: SPOTIFY_AUTH_MODE_WEB_SESSION,
        accessToken: ACCESS_TOKEN_1,
        clientToken: CLIENT_TOKEN,
        expiresAt: Date.now() + 3_600_000,
        apiBaseUrl: 'https://api.spotify.test'
      },
      { fetchImpl, pathfinderUrl: 'https://api-partner.spotify.test/pathfinder/v2/query' }
    );
    expect(authCheck.valid).toBe(true);
    expect(authCheck.platformUserId).toBe('acc-pf-001');
    expect(authCheck.accountLabel).toBe('PfUser');
    // checkSpotifyAuth 在 web_session 下优先直连 Pathfinder，不会先撞 /v1/me
    const calledUrls = (fetchImpl as ReturnType<typeof vi.fn>).mock.calls.map((c) => String(c[0]));
    expect(calledUrls.filter((u) => u.endsWith('/v1/me'))).toHaveLength(1);
  });

  it('web_session 全闭环：searchTracks 与 addToLibrary 走 Pathfinder（libraryItemUris）并保留抗哈希轮换语义', async () => {
    const requests: Array<{ url: string; headers: Headers; body: Record<string, unknown> }> = [];
    const fetchImpl: typeof globalThis.fetch = vi.fn(
      (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        const headers = new Headers(init?.headers);
        const rawBody = typeof init?.body === 'string' ? init.body : '{}';
        const body = JSON.parse(rawBody) as Record<string, unknown>;
        requests.push({ url, headers, body });

        if (body['operationName'] === 'searchTracks') {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                data: {
                  searchV2: {
                    tracksV2: {
                      items: [
                        {
                          item: {
                            __typename: 'TrackResponseWrapper',
                            data: {
                              __typename: 'Track',
                              id: '3AJwUDP919kvQ9QcozQPxg',
                              uri: 'spotify:track:3AJwUDP919kvQ9QcozQPxg',
                              name: 'Yellow',
                              artists: { items: [{ profile: { name: 'Coldplay' } }] },
                              albumOfTrack: {
                                name: 'Parachutes',
                                coverArt: {
                                  sources: [
                                    { width: 64, height: 64, url: 'https://i.scdn.co/64' },
                                    { width: 300, height: 300, url: 'https://i.scdn.co/300' }
                                  ]
                                }
                              },
                              duration: { totalMilliseconds: 266773 }
                            }
                          }
                        }
                      ]
                    }
                  }
                }
              }),
              { status: 200, headers: { 'content-type': 'application/json' } }
            )
          );
        }
        if (body['operationName'] === 'addToLibrary') {
          return Promise.resolve(
            new Response(JSON.stringify({ data: { addToLibrary: {} } }), {
              status: 200,
              headers: { 'content-type': 'application/json' }
            })
          );
        }
        return Promise.resolve(new Response('unexpected', { status: 500 }));
      }
    );

    const ctx = {
      authMode: SPOTIFY_AUTH_MODE_WEB_SESSION as 'web_session',
      accessToken: ACCESS_TOKEN_1,
      clientToken: CLIENT_TOKEN,
      appPlatform: 'WebPlayer',
      spotifyAppVersion: '1.3.17.498.ga5baf2f840cf',
      pathfinderHashes: {
        searchTracks: 'custom-search-hash',
        addToLibrary: 'custom-add-hash'
      },
      expiresAt: Date.now() + 3_600_000,
      apiBaseUrl: 'https://api.spotify.test'
    };

    const tracks = await searchSpotifyCatalog(ctx, 'Coldplay Yellow', {
      fetchImpl,
      pathfinderUrl: 'https://api-partner.spotify.test/pathfinder/v2/query',
      searchLimit: 5
    });
    expect(tracks).toEqual([
      {
        platform: 'spotify',
        catalogTrackId: '3AJwUDP919kvQ9QcozQPxg',
        title: 'Yellow',
        artist: 'Coldplay',
        album: 'Parachutes',
        releaseYear: null,
        isrc: null,
        url: 'https://open.spotify.com/track/3AJwUDP919kvQ9QcozQPxg',
        artworkUrl: 'https://i.scdn.co/300',
        variantKind: 'original'
      }
    ]);

    const addRes = await addSpotifyTrackToLibrary(ctx, '3AJwUDP919kvQ9QcozQPxg', {
      fetchImpl,
      pathfinderUrl: 'https://api-partner.spotify.test/pathfinder/v2/query'
    });
    expect(addRes).toEqual({
      added: true,
      alreadyPresent: false,
      catalogTrackId: '3AJwUDP919kvQ9QcozQPxg'
    });

    expect(requests).toHaveLength(2);
    expect(requests[0]?.headers.get('client-token')).toBe(CLIENT_TOKEN);
    expect(requests[0]?.headers.get('app-platform')).toBe('WebPlayer');
    expect(requests[0]?.headers.get('spotify-app-version')).toBe('1.3.17.498.ga5baf2f840cf');
    expect(requests[0]?.body['extensions']).toEqual({
      persistedQuery: { version: 1, sha256Hash: 'custom-search-hash' }
    });
    expect(requests[1]?.body['variables']).toEqual({
      libraryItemUris: ['spotify:track:3AJwUDP919kvQ9QcozQPxg'],
      interactionId: null
    });
    expect(requests[1]?.body['extensions']).toEqual({
      persistedQuery: { version: 1, sha256Hash: 'custom-add-hash' }
    });
  });

  it('PERSISTED_QUERY_NOT_FOUND 抛结构化 UPSTREAM_ERROR，绝不误报 AuthExpiredError；401 与 429 正确映射', async () => {
    const ctx = {
      authMode: SPOTIFY_AUTH_MODE_WEB_SESSION as 'web_session',
      accessToken: ACCESS_TOKEN_1,
      clientToken: CLIENT_TOKEN,
      expiresAt: Date.now() + 3_600_000,
      apiBaseUrl: 'https://api.spotify.test'
    };
    const pathfinderUrl = 'https://api-partner.spotify.test/pathfinder/v2/query';

    // 1) PERSISTED_QUERY_NOT_FOUND -> UPSTREAM_ERROR，不是 AuthExpiredError
    const hashFetch: typeof globalThis.fetch = () =>
      Promise.resolve(
        new Response(
          JSON.stringify({
            errors: [{ message: 'PersistedQueryNotFound', extensions: { code: 'PERSISTED_QUERY_NOT_FOUND' } }]
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        )
      );

    await expect(
      checkSpotifyAuth(ctx, { fetchImpl: hashFetch, pathfinderUrl })
    ).rejects.toMatchObject({
      code: 'UPSTREAM_ERROR',
      message: SPOTIFY_PERSISTED_QUERY_NOT_FOUND_MESSAGE
    });
    await expect(
      searchSpotifyCatalog(ctx, 'Yellow', { fetchImpl: hashFetch, pathfinderUrl })
    ).rejects.toMatchObject({
      code: 'UPSTREAM_ERROR',
      message: SPOTIFY_PERSISTED_QUERY_NOT_FOUND_MESSAGE
    });
    await expect(
      addSpotifyTrackToLibrary(ctx, '3AJwUDP919kvQ9QcozQPxg', {
        fetchImpl: hashFetch,
        pathfinderUrl
      })
    ).rejects.toMatchObject({
      code: 'UPSTREAM_ERROR',
      message: SPOTIFY_PERSISTED_QUERY_NOT_FOUND_MESSAGE
    });

    // 2) HTTP 401 -> AuthExpiredError / checkSpotifyAuth valid:false
    const unauthFetch: typeof globalThis.fetch = () =>
      Promise.resolve(new Response('unauthorized', { status: 401 }));
    expect((await checkSpotifyAuth(ctx, { fetchImpl: unauthFetch, pathfinderUrl })).valid).toBe(false);
    await expect(
      searchSpotifyCatalog(ctx, 'Yellow', { fetchImpl: unauthFetch, pathfinderUrl })
    ).rejects.toBeInstanceOf(AuthExpiredError);
    await expect(
      addSpotifyTrackToLibrary(ctx, '3AJwUDP919kvQ9QcozQPxg', {
        fetchImpl: unauthFetch,
        pathfinderUrl
      })
    ).rejects.toBeInstanceOf(AuthExpiredError);

    // 3) HTTP 429 -> RateLimitedError 且遵守 Retry-After
    const rlFetch: typeof globalThis.fetch = () =>
      Promise.resolve(
        new Response('rate limited', { status: 429, headers: { 'retry-after': '17' } })
      );
    let caughtSearch: unknown;
    try {
      await searchSpotifyCatalog(ctx, 'Yellow', { fetchImpl: rlFetch, pathfinderUrl });
    } catch (e) {
      caughtSearch = e;
    }
    expect(caughtSearch).toBeInstanceOf(RateLimitedError);
    expect((caughtSearch as RateLimitedError).retryAfterMs).toBe(17_000);

    let caughtAdd: unknown;
    try {
      await addSpotifyTrackToLibrary(ctx, '3AJwUDP919kvQ9QcozQPxg', {
        fetchImpl: rlFetch,
        pathfinderUrl
      });
    } catch (e) {
      caughtAdd = e;
    }
    expect(caughtAdd).toBeInstanceOf(RateLimitedError);
    expect((caughtAdd as RateLimitedError).retryAfterMs).toBe(17_000);
  });

  it('HTTP 429 无 Pathfinder 可用时，提示限流中并遵守 Retry-After 退避', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sp-429-msg-'));
    tempDirs.push(dir);
    const socket = new FakeCdpSocket();
    const { handle } = makeBrowserHandle();
    const nowMs = 1_000_000;
    const manager = new SpotifyWebLoginManager({
      dataDir: dir,
      detectBrowser: () => '/usr/bin/fake-chrome',
      launchBrowser: () => Promise.resolve(handle),
      createWebSocket: () => socket,
      now: () => nowMs,
      fetchImpl: () =>
        Promise.resolve(
          new Response(
            JSON.stringify({ error: { status: 429, message: 'API rate limit exceeded' } }),
            { status: 429, headers: { 'retry-after': '19', 'content-type': 'application/json' } }
          )
        ),
      apiBaseUrl: 'https://api.spotify.test',
      nudgeDelayMs: 0
    });

    const state = await manager.startSession('u1');
    socket.emit('open');
    socket.emitCdp({
      method: 'Network.requestWillBeSent',
      params: {
        requestId: 'r1',
        request: {
          url: 'https://api.spotify.com/v1/me',
          headers: { Authorization: `Bearer ${ACCESS_TOKEN_1}`, Cookie: `sp_dc=${SP_DC}` }
        }
      }
    });

    await new Promise((r) => setTimeout(r, 40));
    const after = manager.getSession('u1', state.sessionId);
    expect(after?.status).toBe('waiting');
    expect(after?.message).toBe('Spotify 接口限流中，正在等待重试...');
  });
});
