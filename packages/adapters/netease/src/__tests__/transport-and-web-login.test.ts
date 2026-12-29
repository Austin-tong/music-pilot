import { createRequire } from 'node:module';
import { describe, expect, it, vi } from 'vitest';
import { AuthExpiredError, DomainError, RateLimitedError } from '../../../../core/src/index.js';
import {
  EmbeddedNeteaseTransport,
  NeteaseQrLoginClient,
  NeteaseSourceAdapter,
  NeteaseWebLoginManager,
  buildNeteaseCookieHeader,
  isAllowedNeteaseCookieDomain,
  resolveNeteaseTransportKind,
  type NeteaseCdpWebSocketLike,
  type NeteaseEmbeddedApi,
  type NeteaseSpawnedBrowserHandle,
  type NeteaseWebLoginCookieEntry
} from '../index.js';

function createFakeEmbeddedApi(
  overrides: Partial<NeteaseEmbeddedApi> = {}
): NeteaseEmbeddedApi {
  const defaultFn = () => ({ status: 200, body: { code: 200 }, cookie: [] });
  return {
    login_status: overrides.login_status ?? defaultFn,
    likelist: overrides.likelist ?? defaultFn,
    user_playlist: overrides.user_playlist ?? defaultFn,
    playlist_track_all: overrides.playlist_track_all ?? defaultFn,
    song_detail: overrides.song_detail ?? defaultFn,
    login_qr_key: overrides.login_qr_key ?? defaultFn,
    login_qr_create: overrides.login_qr_create ?? defaultFn,
    login_qr_check: overrides.login_qr_check ?? defaultFn
  };
}

class FakeCdpWebSocket implements NeteaseCdpWebSocketLike {
  readyState = 1;
  private listeners = new Map<string, Array<(event: { data: unknown }) => void>>();
  private readonly cookieProvider: () => NeteaseWebLoginCookieEntry[];

  constructor(cookieProvider: () => NeteaseWebLoginCookieEntry[]) {
    this.cookieProvider = cookieProvider;
    queueMicrotask(() => {
      this.emit('open', { data: null });
    });
  }

  addEventListener(type: string, listener: (event: { data: unknown }) => void): void {
    const list = this.listeners.get(type) ?? [];
    list.push(listener);
    this.listeners.set(type, list);
  }

  private emit(type: string, event: { data: unknown }): void {
    for (const listener of this.listeners.get(type) ?? []) {
      listener(event);
    }
  }

  send(data: string): void {
    const msg = JSON.parse(data) as { id: number; method: string };
    queueMicrotask(() => {
      if (msg.method === 'Storage.getCookies' || msg.method === 'Network.getCookies') {
        this.emit('message', {
          data: JSON.stringify({
            id: msg.id,
            result: { cookies: this.cookieProvider() }
          })
        });
        return;
      }
      this.emit('message', {
        data: JSON.stringify({ id: msg.id, result: {} })
      });
    });
  }

  close(): void {
    this.readyState = 3;
    this.emit('close', { data: null });
  }
}

describe('Netease transport seam', () => {
  it('默认使用 embedded 直连；仅显式配置自定义 bridgeBaseUrl 或注入 fetchImpl 时走 http-bridge', () => {
    expect(resolveNeteaseTransportKind({})).toBe('embedded');
    expect(resolveNeteaseTransportKind({ bridgeBaseUrl: null })).toBe('embedded');
    expect(resolveNeteaseTransportKind({ bridgeBaseUrl: '   ' })).toBe('embedded');
    expect(resolveNeteaseTransportKind({ bridgeBaseUrl: 'http://127.0.0.1:3099' })).toBe(
      'http-bridge'
    );
    expect(resolveNeteaseTransportKind({ fetchImpl: vi.fn<typeof fetch>() })).toBe(
      'http-bridge'
    );
  });

  it('EmbeddedNeteaseTransport 脱敏控制台输出且正确映射 301/401 与 429/-460', async () => {
    const secret = 'SUPER_SECRET_MUSIC_U_TOKEN_987654';
    const logged: string[] = [];
    const origLog = console.log;
    console.log = (...args: unknown[]) => {
      logged.push(args.map(String).join(' '));
    };

    try {
      const api = createFakeEmbeddedApi({
        login_status: (query) => {
          console.log('upstream debug', query, { cookie: `MUSIC_U=${secret}; __csrf=abc123` });
          // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors -- 模拟 @neteasecloudmusicapienhanced/api 对非 200 状态以 answer 对象 reject
          return Promise.reject({
            status: 301,
            body: { code: 301, msg: `need login MUSIC_U=${secret}` }
          });
        },
        likelist: () =>
          Promise.resolve({
            status: 429,
            body: { code: -460, msg: 'cheating' }
          })
      });

      const adapter = new NeteaseSourceAdapter({
        embeddedApi: api,
        embeddedRequestFn: () => Promise.resolve({})
      });

      await expect(adapter.verifyCookie(`MUSIC_U=${secret}; __csrf=abc123`)).rejects.toBeInstanceOf(
        AuthExpiredError
      );
      expect(logged.join('\n')).not.toContain(secret);
      expect(logged.join('\n')).toContain('[REDACTED]');

      const transport = new EmbeddedNeteaseTransport({
        api,
        requestFn: () => Promise.resolve({})
      });
      const rateLimited = await transport.send({ path: '/likelist', query: { uid: '1' } });
      expect(rateLimited.status).toBe(429);

      await expect(
        adapter.fetchLikesSince(
          {
            id: 'acc-1',
            userId: 'u-1',
            platform: 'netease',
            status: 'connected',
            credentials: JSON.stringify({
              cookie: `MUSIC_U=${secret}`,
              uid: '12345',
              bridgeBaseUrl: null
            }),
            cursor: null,
            lastVerifiedAt: Date.now(),
            createdAt: Date.now(),
            updatedAt: Date.now()
          },
          null
        )
      ).rejects.toBeInstanceOf(RateLimitedError);
    } finally {
      console.log = origLog;
    }
  });

  it('NeteaseQrLoginClient 默认通过 embedded 直连完成扫码创建与确认（无需 3000 桥）', async () => {
    const api = createFakeEmbeddedApi({
      login_qr_key: () =>
        Promise.resolve({
          status: 200,
          body: { code: 200, data: { unikey: '12345678-1234-1234-1234-1234567890ab' } }
        }),
      login_qr_create: () =>
        Promise.resolve({
          status: 200,
          body: {
            code: 200,
            data: {
              qrurl: 'https://music.163.com/login?codekey=test',
              qrimg: 'data:image/png;base64,iVBORw0KGgo='
            }
          }
        }),
      login_qr_check: () =>
        Promise.resolve({
          status: 200,
          body: { code: 803 },
          cookie: ['MUSIC_U=embedded_qr_token_xyz; Path=/; HttpOnly', '__csrf=csrf_123; Path=/']
        })
    });

    const client = new NeteaseQrLoginClient({
      embeddedApi: api,
      embeddedRequestFn: () => Promise.resolve({})
    });

    const session = await client.startQrLogin(null);
    expect(session.bridgeBaseUrl).toBeNull();
    expect(session.qrImageDataUrl).toContain('data:image/png;base64,');

    const poll = await client.pollQrLogin(session);
    expect(poll.status).toBe('confirmed');
    if (poll.status === 'confirmed') {
      expect(poll.bridgeBaseUrl).toBeNull();
      expect(poll.cookie).toContain('MUSIC_U=embedded_qr_token_xyz');
    }
  });

  it('回归 P2-1：模拟 util/request.js 包装的 status=400(-460) / status=502(429/401/403/timeout) 准确映射', async () => {
    const rejectAnswer = (answer: { status: number; body: Record<string, unknown> }) =>
      // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors -- 模拟 @neteasecloudmusicapienhanced/api 对非 200 状态以 answer 对象 reject
      Promise.reject(answer);
    const wrappedApi = createFakeEmbeddedApi({
      likelist: () =>
        rejectAnswer({ status: 400, body: { code: -460, msg: 'Cheating' } }),
      user_playlist: () =>
        rejectAnswer({ status: 502, body: { code: 429, msg: 'too many requests' } }),
      login_status: () =>
        rejectAnswer({ status: 502, body: { code: 401, msg: 'unauthorized' } }),
      song_detail: () =>
        rejectAnswer({ status: 502, body: { msg: 'timeout of 10000ms exceeded' } }),
      login_qr_key: () =>
        Promise.resolve({
          status: 200,
          body: { code: 200, data: { unikey: '12345678-1234-1234-1234-1234567890cd' } }
        }),
      login_qr_create: () =>
        Promise.resolve({
          status: 200,
          body: { code: 200, data: { qrurl: 'https://music.163.com/login?k=1' } }
        }),
      login_qr_check: () =>
        rejectAnswer({ status: 502, body: { code: 429, msg: 'rate limited' } })
    });

    const adapter = new NeteaseSourceAdapter({
      embeddedApi: wrappedApi,
      embeddedRequestFn: () => Promise.resolve({})
    });
    const fakeAccount = {
      id: 'acc-p2-1',
      userId: 'u-1',
      platform: 'netease' as const,
      status: 'connected' as const,
      credentials: JSON.stringify({
        cookie: 'MUSIC_U=wrapped_secret_token',
        uid: '999',
        bridgeBaseUrl: null
      }),
      cursor: null,
      lastVerifiedAt: Date.now(),
      createdAt: Date.now(),
      updatedAt: Date.now()
    };

    await expect(adapter.fetchLikesSince(fakeAccount, null)).rejects.toBeInstanceOf(
      RateLimitedError
    );
    await expect(adapter.verifyCookie('MUSIC_U=wrapped_secret_token')).rejects.toBeInstanceOf(
      AuthExpiredError
    );

    const transport = new EmbeddedNeteaseTransport({
      api: wrappedApi,
      requestFn: () => Promise.resolve({})
    });
    await expect(transport.send({ path: '/song/detail', query: { ids: '1' } })).rejects.toMatchObject({
      code: 'UPSTREAM_TIMEOUT'
    } satisfies Partial<DomainError>);
    const wrapped429 = await transport.send({ path: '/user/playlist', query: { uid: '1' } });
    expect(wrapped429.status).toBe(429);

    const qrClient = new NeteaseQrLoginClient({
      embeddedApi: wrappedApi,
      embeddedRequestFn: () => Promise.resolve({})
    });
    const session = await qrClient.startQrLogin(null);
    const poll = await qrClient.pollQrLogin(session);
    expect(poll.status).toBe('waiting');
    if (poll.status === 'waiting') {
      expect(poll.cooling).toBe(true);
    }
  });

  it('回归真实安装版依赖：替换 Axios adapter 验证 401/403/429(Retry-After)/-460 与 qr-login 429', async () => {
    const nodeRequire = createRequire(import.meta.url);
    const pkgRequire = createRequire(
      nodeRequire.resolve('@neteasecloudmusicapienhanced/api/util/request.js')
    );
    const axiosMod = pkgRequire('axios') as {
      default?: { defaults: { adapter: unknown } };
      defaults?: { adapter: unknown };
    };
    const axiosInstance = axiosMod.default ?? axiosMod;
    const defaults = axiosInstance.defaults as { adapter: unknown };
    const originalAdapter = defaults.adapter;

    type MockReply =
      | { kind: 'reject'; status: number; headers?: Record<string, string>; data?: unknown }
      | { kind: 'resolve'; status: number; headers?: Record<string, string>; data: unknown };

    let nextReply: MockReply = { kind: 'reject', status: 500 };

    defaults.adapter = (config: unknown) => {
      if (nextReply.kind === 'resolve') {
        return Promise.resolve({
          status: nextReply.status,
          statusText: 'OK',
          headers: nextReply.headers ?? {},
          data: nextReply.data,
          config
        });
      }
      const err = new Error(`Request failed with status code ${String(nextReply.status)}`) as Error & {
        isAxiosError: boolean;
        response: {
          status: number;
          statusText: string;
          headers: Record<string, string>;
          data: unknown;
          config: unknown;
        };
      };
      err.isAxiosError = true;
      err.response = {
        status: nextReply.status,
        statusText: String(nextReply.status),
        headers: nextReply.headers ?? {},
        data: nextReply.data ?? { code: nextReply.status, msg: 'upstream error' },
        config
      };
      return Promise.reject(err);
    };

    try {
      const adapter = new NeteaseSourceAdapter();
      const fakeAccount = {
        id: 'acc-real-pkg',
        userId: 'u-real',
        platform: 'netease' as const,
        status: 'connected' as const,
        credentials: JSON.stringify({
          cookie: 'MUSIC_U=real_pkg_secret_token',
          uid: '123456',
          bridgeBaseUrl: null
        }),
        cursor: null,
        lastVerifiedAt: Date.now(),
        createdAt: Date.now(),
        updatedAt: Date.now()
      };

      // 1) HTTP 401 -> AuthExpiredError
      nextReply = { kind: 'reject', status: 401 };
      await expect(adapter.verifyCookie('MUSIC_U=real_pkg_secret_token')).rejects.toBeInstanceOf(
        AuthExpiredError
      );

      // 2) HTTP 403 -> AuthExpiredError
      nextReply = { kind: 'reject', status: 403 };
      await expect(adapter.verifyCookie('MUSIC_U=real_pkg_secret_token')).rejects.toBeInstanceOf(
        AuthExpiredError
      );

      // 3) HTTP 429 with Retry-After -> RateLimitedError (保留 17s 退避)
      nextReply = {
        kind: 'reject',
        status: 429,
        headers: { 'retry-after': '17' }
      };
      try {
        await adapter.fetchLikesSince(fakeAccount, null);
        expect.fail('expected RateLimitedError for HTTP 429');
      } catch (err) {
        expect(err).toBeInstanceOf(RateLimitedError);
        expect((err as RateLimitedError).retryAfterMs).toBe(17_000);
      }

      // 4) body.code = -460 -> RateLimitedError
      nextReply = {
        kind: 'resolve',
        status: 200,
        data: { code: -460, msg: 'Cheating' }
      };
      await expect(adapter.fetchLikesSince(fakeAccount, null)).rejects.toBeInstanceOf(
        RateLimitedError
      );

      // 5) 真实 login_qr_check 路径遇 HTTP 429 + Retry-After -> waiting/cooling（绝不误转 failed）
      const qrClient = new NeteaseQrLoginClient();
      const fakeSession = {
        sessionId: 'real-qr-429',
        unikey: '12345678-1234-1234-1234-1234567890ab',
        bridgeBaseUrl: null,
        qrUrl: 'https://music.163.com/login?codekey=test',
        qrImageDataUrl: null,
        createdAt: Date.now(),
        expiresAt: Date.now() + 60_000,
        cooldownUntil: 0
      };
      nextReply = {
        kind: 'reject',
        status: 429,
        headers: { 'retry-after': '23' }
      };
      const poll = await qrClient.pollQrLogin(fakeSession);
      expect(poll.status).toBe('waiting');
      if (poll.status === 'waiting') {
        expect(poll.cooling).toBe(true);
        expect(poll.retryAfterMs).toBe(23_000);
      }
    } finally {
      defaults.adapter = originalAdapter;
    }
  });
});

describe('NeteaseWebLoginManager', () => {
  it('严格限制 Cookie 域为 music.163.com / 163.com 且必须包含非空 MUSIC_U', () => {
    expect(isAllowedNeteaseCookieDomain('music.163.com')).toBe(true);
    expect(isAllowedNeteaseCookieDomain('.163.com')).toBe(true);
    expect(isAllowedNeteaseCookieDomain('interface.music.163.com')).toBe(true);
    expect(isAllowedNeteaseCookieDomain('evil163.com')).toBe(false);
    expect(isAllowedNeteaseCookieDomain('google.com')).toBe(false);

    expect(
      buildNeteaseCookieHeader([
        { name: 'MUSIC_U', value: 'bad', domain: 'evil163.com' },
        { name: '__csrf', value: 'onlycsrf', domain: '.163.com' }
      ])
    ).toBeNull();

    const header = buildNeteaseCookieHeader([
      { name: 'MUSIC_U', value: 'old_generic', domain: '.163.com' },
      { name: 'MUSIC_U', value: 'preferred_music', domain: 'music.163.com' },
      { name: '__csrf', value: 'csrf_val', domain: '.163.com' },
      { name: 'TRACKER', value: 'ignore_me', domain: 'example.com' }
    ]);
    expect(header).toBe('MUSIC_U=preferred_music; __csrf=csrf_val');
  });

  it('无可用浏览器时抛出 BROWSER_UNAVAILABLE', async () => {
    const manager = new NeteaseWebLoginManager({
      detectBrowser: () => null
    });
    await expect(manager.startSession('u-1')).rejects.toMatchObject({
      code: 'BROWSER_UNAVAILABLE'
    } satisfies Partial<DomainError>);
  });

  it('关键防早退：旧失效 Cookie 校验失败时记录指纹不关窗，待用户登录后用新 Cookie 校验通过', async () => {
    let currentCookies: NeteaseWebLoginCookieEntry[] = [
      { name: 'MUSIC_U', value: 'stale_expired_cookie', domain: '.163.com' }
    ];
    let browserClosed = false;
    const browserHandle: NeteaseSpawnedBrowserHandle = {
      pid: 99999,
      wsEndpoint: 'ws://127.0.0.1:1/devtools/browser/fake',
      isAlive: () => !browserClosed,
      close: () => {
        browserClosed = true;
        return Promise.resolve();
      }
    };

    const verifyCalls: string[] = [];
    const confirmedIdentities: string[] = [];

    const manager = new NeteaseWebLoginManager({
      dataDir: '/tmp/music-pilot-nonexistent-test-dir',
      pollIntervalMs: 40,
      timeoutMs: 5_000,
      detectBrowser: () => '/fake/chrome',
      launchBrowser: () => Promise.resolve(browserHandle),
      createWebSocket: () => new FakeCdpWebSocket(() => currentCookies),
      verifyCookie: (cookie, bridgeBaseUrl) => {
        verifyCalls.push(cookie);
        if (cookie.includes('stale_expired_cookie')) {
          return Promise.reject(new AuthExpiredError('netease', 'expired'));
        }
        return Promise.resolve({ uid: '42', nickname: '测试乐迷', bridgeBaseUrl });
      },
      onConfirmed: (_userId, identity) => {
        confirmedIdentities.push(identity.uid);
        return true;
      }
    });

    const initial = await manager.startSession('user-a');
    expect(initial.status).toBe('waiting');

    // 等待首次轮询（默认 500ms 后启动）+ 后续轮询：旧 Cookie 只校验一次，绝不关窗判死
    await new Promise((r) => setTimeout(r, 700));
    const afterStale = manager.getSession('user-a', initial.sessionId);
    expect(afterStale?.status).toBe('waiting');
    expect(afterStale?.message).toContain('旧登录态已失效');
    expect(browserClosed).toBe(false);
    expect(verifyCalls.length).toBe(1);

    // 模拟用户在浏览器中完成登录，产生新 Cookie
    currentCookies = [
      { name: 'MUSIC_U', value: 'fresh_valid_cookie', domain: 'music.163.com' },
      { name: '__csrf', value: 'fresh_csrf', domain: '.163.com' }
    ];

    // 等待新 Cookie 校验成功并自动关窗
    await new Promise((r) => setTimeout(r, 200));
    const finalState = manager.getSession('user-a', initial.sessionId);
    expect(finalState?.status).toBe('confirmed');
    expect(finalState?.stage).toBe('connected');
    expect(finalState?.accountLabel).toBe('测试乐迷');
    expect(confirmedIdentities).toEqual(['42']);
    expect(browserClosed).toBe(true);
    expect(verifyCalls.length).toBe(2);
    expect(JSON.stringify(finalState)).not.toContain('fresh_valid_cookie');

    await manager.closeAll();
  });

  it('cancelSession 立即关闭浏览器并标记 expired', async () => {
    let browserClosed = false;
    const manager = new NeteaseWebLoginManager({
      dataDir: '/tmp/music-pilot-nonexistent-test-dir',
      pollIntervalMs: 500,
      timeoutMs: 5_000,
      detectBrowser: () => '/fake/chrome',
      launchBrowser: () =>
        Promise.resolve({
          pid: 12345,
          wsEndpoint: 'ws://127.0.0.1:1/devtools/browser/fake',
          isAlive: () => !browserClosed,
          close: () => {
            browserClosed = true;
            return Promise.resolve();
          }
        }),
      createWebSocket: () => new FakeCdpWebSocket(() => []),
      verifyCookie: () => Promise.resolve({ uid: '1', nickname: 'u', bridgeBaseUrl: null })
    });

    const started = await manager.startSession('user-b');
    const cancelled = await manager.cancelSession('user-b', started.sessionId);
    expect(cancelled?.status).toBe('expired');
    expect(browserClosed).toBe(true);
    await manager.closeAll();
    expect(manager.getSession('user-b', started.sessionId)).toBeNull();
  });

  it('回归 P1-2：503 瞬断不拉黑有效 Cookie 指纹，3 秒冷却后恢复重校成功；RateLimitedError 尊重完整 60s 退避', async () => {
    let fakeNow = 1_000_000;
    let verifyAttempt = 0;
    let browserClosed = false;
    const manager = new NeteaseWebLoginManager({
      dataDir: '/tmp/music-pilot-nonexistent-test-dir',
      pollIntervalMs: 30,
      timeoutMs: 120_000,
      now: () => fakeNow,
      detectBrowser: () => '/fake/chrome',
      launchBrowser: () =>
        Promise.resolve({
          pid: 22222,
          wsEndpoint: 'ws://127.0.0.1:1/devtools/browser/fake',
          isAlive: () => !browserClosed,
          close: () => {
            browserClosed = true;
            return Promise.resolve();
          }
        }),
      createWebSocket: () =>
        new FakeCdpWebSocket(() => [
          { name: 'MUSIC_U', value: 'valid_but_transient_503', domain: 'music.163.com' }
        ]),
      verifyCookie: (_cookie, bridgeBaseUrl) => {
        verifyAttempt += 1;
        if (verifyAttempt === 1) {
          return Promise.reject(new DomainError('UPSTREAM_ERROR', 'HTTP 503'));
        }
        return Promise.resolve({ uid: '77', nickname: '恢复成功', bridgeBaseUrl });
      }
    });

    const session = await manager.startSession('user-c');
    await new Promise((r) => setTimeout(r, 650));
    expect(verifyAttempt).toBe(1);
    expect(manager.getSession('user-c', session.sessionId)?.status).toBe('waiting');
    expect(manager.getSession('user-c', session.sessionId)?.message).toContain('暂时波动');
    expect(browserClosed).toBe(false);

    // 推进时钟越过 3000ms 瞬断冷却
    fakeNow += 3_100;
    await new Promise((r) => setTimeout(r, 150));
    expect(verifyAttempt).toBe(2);
    expect(manager.getSession('user-c', session.sessionId)?.status).toBe('confirmed');
    expect(browserClosed).toBe(true);
    await manager.closeAll();

    // 验证 RateLimitedError 60s 退避不被截断为 15s
    let rlNow = 2_000_000;
    let rlAttempts = 0;
    const rlManager = new NeteaseWebLoginManager({
      dataDir: '/tmp/music-pilot-nonexistent-test-dir',
      pollIntervalMs: 30,
      timeoutMs: 120_000,
      now: () => rlNow,
      detectBrowser: () => '/fake/chrome',
      launchBrowser: () =>
        Promise.resolve({
          pid: 22223,
          wsEndpoint: 'ws://127.0.0.1:1/devtools/browser/fake',
          isAlive: () => true,
          close: () => Promise.resolve()
        }),
      createWebSocket: () =>
        new FakeCdpWebSocket(() => [
          { name: 'MUSIC_U', value: 'valid_rl_cookie', domain: 'music.163.com' }
        ]),
      verifyCookie: (_cookie, bridgeBaseUrl) => {
        rlAttempts += 1;
        if (rlAttempts === 1) {
          return Promise.reject(new RateLimitedError(60_000, 'rate limited'));
        }
        return Promise.resolve({ uid: '88', nickname: '限流恢复', bridgeBaseUrl });
      }
    });
    const rlSession = await rlManager.startSession('user-rl');
    await new Promise((r) => setTimeout(r, 650));
    expect(rlAttempts).toBe(1);
    rlNow += 20_000;
    await new Promise((r) => setTimeout(r, 120));
    expect(rlAttempts).toBe(1);
    rlNow += 45_000;
    await new Promise((r) => setTimeout(r, 150));
    expect(rlAttempts).toBe(2);
    expect(rlManager.getSession('user-rl', rlSession.sessionId)?.status).toBe('confirmed');
    await rlManager.closeAll();
  });

  it('回归 P1-2：校验中用户关窗立刻收敛为 expired 并清理', async () => {
    let alive = true;
    let resolveVerify: ((value: { uid: string; nickname: string; bridgeBaseUrl: string | null }) => void) | null = null;
    const manager = new NeteaseWebLoginManager({
      dataDir: '/tmp/music-pilot-nonexistent-test-dir',
      pollIntervalMs: 30,
      timeoutMs: 10_000,
      detectBrowser: () => '/fake/chrome',
      launchBrowser: () =>
        Promise.resolve({
          pid: 33333,
          wsEndpoint: 'ws://127.0.0.1:1/devtools/browser/fake',
          isAlive: () => alive,
          close: () => {
            alive = false;
            return Promise.resolve();
          }
        }),
      createWebSocket: () =>
        new FakeCdpWebSocket(() => [
          { name: 'MUSIC_U', value: 'cookie_during_close', domain: 'music.163.com' }
        ]),
      verifyCookie: () =>
        new Promise((resolve) => {
          resolveVerify = resolve;
        })
    });

    const session = await manager.startSession('user-close');
    await new Promise((r) => setTimeout(r, 600));
    expect(resolveVerify).not.toBeNull();
    alive = false;
    const fn = resolveVerify as
      | ((value: { uid: string; nickname: string; bridgeBaseUrl: string | null }) => void)
      | null;
    fn?.({ uid: '1', nickname: 'late', bridgeBaseUrl: null });
    await new Promise((r) => setTimeout(r, 100));
    expect(manager.getSession('user-close', session.sessionId)?.status).toBe('expired');
    await manager.closeAll();
  });

  it('登录体验优化：verifyCookie 通过后立即触发关窗（不等 onConfirmed 慢建基线），且保留取消安全语义', async () => {
    let browserClosed = false;
    let releaseConfirm: ((accepted: boolean) => void) | null = null;
    let capturedIsStillActive: (() => boolean) | null = null;

    const manager = new NeteaseWebLoginManager({
      dataDir: '/tmp/music-pilot-nonexistent-test-dir',
      pollIntervalMs: 30,
      timeoutMs: 10_000,
      detectBrowser: () => '/fake/chrome',
      launchBrowser: () =>
        Promise.resolve({
          pid: 44444,
          wsEndpoint: 'ws://127.0.0.1:1/devtools/browser/fake',
          isAlive: () => !browserClosed,
          close: () => {
            browserClosed = true;
            return Promise.resolve();
          }
        }),
      createWebSocket: () =>
        new FakeCdpWebSocket(() => [
          { name: 'MUSIC_U', value: 'fast_close_cookie', domain: 'music.163.com' }
        ]),
      verifyCookie: (_cookie, bridgeBaseUrl) =>
        Promise.resolve({ uid: '55', nickname: '秒关体验', bridgeBaseUrl }),
      onConfirmed: (_userId, _identity, context) => {
        capturedIsStillActive = context.isStillActive;
        return new Promise<boolean>((resolve) => {
          releaseConfirm = resolve;
        });
      }
    });

    const session = await manager.startSession('user-fast-close');
    await new Promise((r) => setTimeout(r, 350));

    // verifyCookie 通过后、onConfirmed 尚未结束时：窗口应已立即关闭，状态仍为 verifying 并给出明确进度
    expect(browserClosed).toBe(true);
    expect(releaseConfirm).not.toBeNull();
    const midState = manager.getSession('user-fast-close', session.sessionId);
    expect(midState?.status).toBe('waiting');
    expect(midState?.stage).toBe('verifying');
    expect(midState?.message).toContain('同步起点');
    expect(midState?.accountLabel).toBe('秒关体验');
    const checkStillActive = capturedIsStillActive as (() => boolean) | null;
    expect(checkStillActive?.()).toBe(true);

    // 取消会话时 isStillActive 必须变为 false 且收敛为 expired
    await manager.cancelSession('user-fast-close', session.sessionId);
    expect(checkStillActive?.()).toBe(false);
    const finishConfirm = releaseConfirm as ((accepted: boolean) => void) | null;
    finishConfirm?.(true);
    await new Promise((r) => setTimeout(r, 50));
    expect(manager.getSession('user-fast-close', session.sessionId)?.status).toBe('expired');
    await manager.closeAll();
  });
});
