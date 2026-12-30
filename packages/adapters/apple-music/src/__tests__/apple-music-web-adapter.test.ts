import { describe, expect, it, vi } from 'vitest';
import {
  AesGcmSecretCipher,
  AuthExpiredError,
  DefaultTrackResolver,
  DomainError,
  NotFoundError,
  OpenSourceEntitlementGate,
  RateLimitedError,
  SqliteVaultStore,
  SyncPipeline,
  ValidationError,
  type DecryptedPlatformAccount
} from '../../../../core/src/index.js';
import {
  APPLE_MUSIC_ACCEPT_LANGUAGE,
  APPLE_MUSIC_DESKTOP_USER_AGENT,
  AppleMusicKitAdapter,
  AppleMusicWebAdapter,
  DEFAULT_APPLE_MUSIC_PUBLIC_ENTRY_URL,
  PublicDeveloperTokenRefresher,
  isValidDeveloperJwt,
  parseAppleMusicWebCredentials,
  searchAppleMusicCatalog
} from '../index.js';

const DEV_TOKEN = 'DEV-TOKEN-SECRET-XYZ-123456';
const USER_TOKEN = 'MEDIA-USER-TOKEN-SECRET-ABC-789012';
const TEST_MASTER_KEY = 'abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789';

function requestUrl(input: string | URL | Request): string {
  if (typeof input === 'string') {
    return input;
  }
  return input instanceof URL ? input.toString() : input.url;
}

function makeJwt(expSeconds: number, alg = 'ES256'): string {
  const header = Buffer.from(JSON.stringify({ alg, typ: 'JWT', kid: 'test-kid' })).toString(
    'base64url'
  );
  const payload = Buffer.from(
    JSON.stringify({ iss: 'AMPWebPlay', iat: expSeconds - 3600, exp: expSeconds })
  ).toString('base64url');
  return `${header}.${payload}.signatureSegment123456`;
}

function makeAccount(
  overrides: Partial<{
    developerToken: string;
    mediaUserToken: string;
    storefront: string;
    origin: string;
    apiBaseUrl: string;
  }> = {}
): DecryptedPlatformAccount {
  const now = Date.now();
  return {
    id: 'acc-1',
    userId: 'local-user',
    platform: 'apple_music',
    status: 'connected',
    credentials: JSON.stringify({
      developerToken: overrides.developerToken ?? DEV_TOKEN,
      mediaUserToken: overrides.mediaUserToken ?? USER_TOKEN,
      storefront: overrides.storefront ?? 'cn',
      ...(overrides.origin ? { origin: overrides.origin } : {}),
      ...(overrides.apiBaseUrl ? { apiBaseUrl: overrides.apiBaseUrl } : {})
    }),
    cursor: null,
    lastVerifiedAt: null,
    createdAt: now,
    updatedAt: now
  };
}

function assertNoSecretLeak(value: unknown): void {
  const causeText =
    value instanceof Error && value.cause !== undefined ? JSON.stringify(value.cause) : '';
  const text =
    value instanceof Error
      ? `${value.name} ${value.message} ${value.stack ?? ''} ${causeText}`
      : JSON.stringify(value);
  expect(text).not.toContain(DEV_TOKEN);
  expect(text).not.toContain(USER_TOKEN);
}

describe('AppleMusicWebAdapter (L2 行为单测)', () => {
  it('parseAppleMusicWebCredentials 校验字段并脱敏错误', () => {
    const parsed = parseAppleMusicWebCredentials(
      JSON.stringify({
        developerToken: `  ${DEV_TOKEN}  `,
        mediaUserToken: `  ${USER_TOKEN}  `,
        storefront: 'JP'
      })
    );
    expect(parsed.developerToken).toBe(DEV_TOKEN);
    expect(parsed.mediaUserToken).toBe(USER_TOKEN);
    expect(parsed.storefront).toBe('jp');
    expect(parsed.origin).toBe('https://music.apple.com');
    expect(parsed.apiBaseUrl).toBe('https://amp-api.music.apple.com');

    try {
      parseAppleMusicWebCredentials(`not-json-${DEV_TOKEN}-${USER_TOKEN}`);
      expect.fail('应当抛出 ValidationError');
    } catch (error) {
      expect(error).toBeInstanceOf(ValidationError);
      assertNoSecretLeak(error);
    }

    try {
      parseAppleMusicWebCredentials(
        JSON.stringify({
          developerToken: DEV_TOKEN,
          mediaUserToken: USER_TOKEN,
          storefront: 'invalid-region'
        })
      );
      expect.fail('应当抛出 ValidationError');
    } catch (error) {
      expect(error).toBeInstanceOf(ValidationError);
      assertNoSecretLeak(error);
    }
  });

  it('checkAuth 发送标准头并正确识别 200 与 401/403', async () => {
    const fetchMock = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(
      new Response(JSON.stringify({ data: [{ id: 'hk' }] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      })
    );
    const adapter = new AppleMusicWebAdapter({ fetchImpl: fetchMock });
    const account = makeAccount({ storefront: 'cn' });

    const ok = await adapter.checkAuth(account);
    expect(ok).toEqual({
      valid: true,
      accountLabel: 'hk',
      expiresAt: null
    });

    const [url, init] = fetchMock.mock.calls[0] ?? [];
    expect(url).toBe('https://amp-api.music.apple.com/v1/me/storefront');
    expect(init?.method).toBe('GET');
    const headers = init?.headers as Record<string, string>;
    expect(headers['Authorization']).toBe(`Bearer ${DEV_TOKEN}`);
    expect(headers['Media-User-Token']).toBe(USER_TOKEN);
    expect(headers['Music-User-Token']).toBe(USER_TOKEN);
    expect(headers['Origin']).toBe('https://music.apple.com');
    expect(headers['Referer']).toBe('https://music.apple.com/');
    expect(headers['Accept-Language']).toBe(APPLE_MUSIC_ACCEPT_LANGUAGE);
    expect(headers['User-Agent']).toBe(APPLE_MUSIC_DESKTOP_USER_AGENT);
    expect(headers['User-Agent']).not.toContain('HeadlessChrome');

    fetchMock.mockResolvedValueOnce(
      new Response(`unauthorized ${DEV_TOKEN} ${USER_TOKEN}`, { status: 401 })
    );
    const expired = await adapter.checkAuth(account);
    expect(expired.valid).toBe(false);
    expect(expired.accountLabel).toBeNull();
    assertNoSecretLeak(expired.reason);
  });

  it('searchCatalog 准确提取 ISRC、releaseYear、variantKind 与空结果', async () => {
    const fetchMock = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          results: {
            songs: {
              data: [
                {
                  id: '1001',
                  attributes: {
                    name: '晴天',
                    artistName: '周杰伦',
                    albumName: '叶惠美',
                    releaseDate: '2003-07-31',
                    isrc: '  cnz120300001  ',
                    url: 'https://music.apple.com/cn/album/1001',
                    contentRating: 'explicit'
                  }
                },
                {
                  id: '1002',
                  attributes: {
                    name: '晴天 (Live)',
                    artistName: '周杰伦',
                    albumName: '地表最强演唱会',
                    releaseDate: '2019-11-01',
                    isrc: 'invalid-isrc',
                    url: 'https://music.apple.com/cn/album/1002'
                  }
                }
              ]
            }
          }
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    );

    const adapter = new AppleMusicWebAdapter({ fetchImpl: fetchMock, searchLimit: 5 });
    const tracks = await adapter.searchCatalog(makeAccount({ storefront: 'cn' }), '晴天 周杰伦');

    expect(tracks).toEqual([
      {
        platform: 'apple_music',
        catalogTrackId: '1001',
        title: '晴天',
        artist: '周杰伦',
        album: '叶惠美',
        releaseYear: 2003,
        isrc: 'CNZ120300001',
        url: 'https://music.apple.com/cn/album/1001',
        artworkUrl: null,
        variantKind: 'original'
      },
      {
        platform: 'apple_music',
        catalogTrackId: '1002',
        title: '晴天 (Live)',
        artist: '周杰伦',
        album: '地表最强演唱会',
        releaseYear: 2019,
        isrc: null,
        url: 'https://music.apple.com/cn/album/1002',
        artworkUrl: null,
        variantKind: 'live'
      }
    ]);

    const [url] = fetchMock.mock.calls[0] ?? [];
    expect(url).toContain('/v1/catalog/cn/search?');
    expect(url).toContain('types=songs');
    expect(url).toContain('limit=5');

    // 空结果返回 []
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ results: {} }), { status: 200 })
    );
    expect(await adapter.searchCatalog(makeAccount(), '不存在的曲目')).toEqual([]);

    // 空查询直接短路返回 []
    expect(await adapter.searchCatalog(makeAccount(), '   ')).toEqual([]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('searchCatalog 请求头严格剥离用户个人 token，含桌面 Chrome UA 与 Accept-Language 且保留 storefront', async () => {
    const fetchMock = vi.fn<typeof globalThis.fetch>().mockImplementation(() =>
      Promise.resolve(
        new Response(JSON.stringify({ results: { songs: { data: [] } } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        })
      )
    );

    for (const storefront of ['cn', 'us', 'jp']) {
      await searchAppleMusicCatalog(
        {
          developerToken: DEV_TOKEN,
          storefront,
          origin: 'https://music.apple.com',
          apiBaseUrl: 'https://amp-api.music.apple.com'
        },
        '晴天',
        { fetchImpl: fetchMock }
      );
    }

    expect(fetchMock).toHaveBeenCalledTimes(3);
    const storefronts = ['cn', 'us', 'jp'];
    for (let i = 0; i < storefronts.length; i++) {
      const [url, init] = fetchMock.mock.calls[i] ?? [];
      expect(url).toContain(`/v1/catalog/${storefronts[i]}/search?`);
      const headers = init?.headers as Record<string, string>;
      expect(headers['Authorization']).toBe(`Bearer ${DEV_TOKEN}`);
      expect(headers['Media-User-Token']).toBeUndefined();
      expect(headers['Music-User-Token']).toBeUndefined();
      expect(headers['Accept-Language']).toBe('en-US,en;q=0.9');
      expect(headers['User-Agent']).toBe(APPLE_MUSIC_DESKTOP_USER_AGENT);
      expect(headers['User-Agent']).not.toContain('HeadlessChrome');
      expect(headers['Origin']).toBe('https://music.apple.com');
      expect(headers['Referer']).toBe('https://music.apple.com/');
    }
  });

  it('searchCatalog 对 401/403 不再抛 AuthExpiredError（刷新失败返 UPSTREAM_UNAVAILABLE），对 429 抛 RateLimitedError', async () => {
    let clock = 1_700_000_000_000;
    const fetchMock = vi.fn<typeof globalThis.fetch>();
    const adapter = new AppleMusicWebAdapter({
      fetchImpl: fetchMock,
      now: () => clock,
      publicTokenRefreshCooldownMs: 60_000
    });

    for (const status of [401, 403]) {
      fetchMock.mockResolvedValueOnce(
        new Response(`error ${DEV_TOKEN} ${USER_TOKEN}`, { status })
      );
      if (status === 401) {
        // 首次刷新失败进入冷却期
        fetchMock.mockResolvedValueOnce(new Response('unavailable', { status: 503 }));
      } else {
        // 推进时钟超出冷却期以再次验证 403 路径
        clock += 61_000;
        fetchMock.mockResolvedValueOnce(new Response('unavailable', { status: 503 }));
      }
      try {
        await adapter.searchCatalog(makeAccount(), '晴天');
        expect.fail(`HTTP ${status} 应当抛出 UPSTREAM_UNAVAILABLE`);
      } catch (error) {
        expect(error).not.toBeInstanceOf(AuthExpiredError);
        expect(error).toBeInstanceOf(DomainError);
        expect((error as DomainError).code).toBe('UPSTREAM_UNAVAILABLE');
        assertNoSecretLeak(error);
      }
    }

    fetchMock.mockResolvedValueOnce(
      new Response(`rate limited ${DEV_TOKEN}`, {
        status: 429,
        headers: { 'Retry-After': '7' }
      })
    );
    try {
      await adapter.searchCatalog(makeAccount(), '晴天');
      expect.fail('HTTP 429 应当抛出 RateLimitedError');
    } catch (error) {
      expect(error).toBeInstanceOf(RateLimitedError);
      expect((error as RateLimitedError).retryAfterMs).toBe(7000);
      assertNoSecretLeak(error);
    }

    // HTTP 400 等非鉴权单曲错误保持原有 UPSTREAM_ERROR
    fetchMock.mockResolvedValueOnce(
      new Response(`bad request ${DEV_TOKEN}`, { status: 400 })
    );
    try {
      await adapter.searchCatalog(makeAccount(), '晴天');
      expect.fail('HTTP 400 应当抛出 UPSTREAM_ERROR');
    } catch (error) {
      expect(error).not.toBeInstanceOf(AuthExpiredError);
      expect(error).toBeInstanceOf(DomainError);
      expect((error as DomainError).code).toBe('UPSTREAM_ERROR');
      assertNoSecretLeak(error);
    }
  });

  it('searchCatalog 遇 401 时单飞抓取公开 JS bundle 刷新 developerToken、并发仅抓 1 次并缓存复用', async () => {
    const nowMs = 1_700_000_000_000;
    const expiredToken = makeJwt(Math.floor(nowMs / 1_000) - 60);
    const freshToken = makeJwt(Math.floor(nowMs / 1_000) + 86_400 * 30);

    expect(isValidDeveloperJwt(expiredToken, nowMs)).toBe(false);
    expect(isValidDeveloperJwt(freshToken, nowMs)).toBe(true);
    expect(isValidDeveloperJwt('not-a-jwt', nowMs)).toBe(false);

    let entryFetchCount = 0;
    let bundleFetchCount = 0;
    const seenSearchAuthHeaders: string[] = [];

    const fetchMock = vi.fn<typeof globalThis.fetch>((input, init) => {
      const url = requestUrl(input);
      if (url === DEFAULT_APPLE_MUSIC_PUBLIC_ENTRY_URL) {
        entryFetchCount += 1;
        return new Promise<Response>((resolve) => {
          setTimeout(() => {
            resolve(
              new Response(
                '<html><head><script type="module" src="/assets/index~abc123.js"></script></head></html>',
                { status: 200, headers: { 'Content-Type': 'text/html' } }
              )
            );
          }, 20);
        });
      }
      if (url === 'https://music.apple.com/assets/index~abc123.js') {
        bundleFetchCount += 1;
        return Promise.resolve(
          new Response(`const expired="${expiredToken}";const token="${freshToken}";`, {
            status: 200,
            headers: { 'Content-Type': 'application/javascript' }
          })
        );
      }
      if (url.includes('/v1/catalog/')) {
        const headers = init?.headers as Record<string, string>;
        seenSearchAuthHeaders.push(headers['Authorization'] ?? '');
        expect(headers['Media-User-Token']).toBeUndefined();
        expect(headers['Music-User-Token']).toBeUndefined();
        if (headers['Authorization'] === `Bearer ${expiredToken}`) {
          return Promise.resolve(new Response('token expired', { status: 401 }));
        }
        if (headers['Authorization'] === `Bearer ${freshToken}`) {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                results: {
                  songs: {
                    data: [
                      {
                        id: 'fresh-1',
                        attributes: { name: '晴天', artistName: '周杰伦' }
                      }
                    ]
                  }
                }
              }),
              { status: 200, headers: { 'Content-Type': 'application/json' } }
            )
          );
        }
      }
      return Promise.resolve(new Response('unexpected', { status: 500 }));
    });

    const adapter = new AppleMusicWebAdapter({
      fetchImpl: fetchMock,
      now: () => nowMs
    });
    const account = makeAccount({ developerToken: expiredToken, storefront: 'cn' });

    // 并发 2 个搜索，均使用过期 token 触发 401，但只应抓取 1 次 music.apple.com 入口与 bundle
    const [r1, r2] = await Promise.all([
      adapter.searchCatalog(account, '晴天'),
      adapter.searchCatalog(account, '七里香')
    ]);
    expect(r1[0]?.catalogTrackId).toBe('fresh-1');
    expect(r2[0]?.catalogTrackId).toBe('fresh-1');
    expect(entryFetchCount).toBe(1);
    expect(bundleFetchCount).toBe(1);

    // 后续搜索直接复用缓存的新 token，不再先发旧 token
    seenSearchAuthHeaders.length = 0;
    const r3 = await adapter.searchCatalog(account, '夜曲');
    expect(r3[0]?.catalogTrackId).toBe('fresh-1');
    expect(seenSearchAuthHeaders).toEqual([`Bearer ${freshToken}`]);
    expect(entryFetchCount).toBe(1);
  });

  it('公开刷新失败进入冷却期不连环重试；重试仍 401/403 抛 UPSTREAM_UNAVAILABLE（非 AuthExpiredError）', async () => {
    let clock = 1_700_000_000_000;
    const staleToken = makeJwt(Math.floor(clock / 1_000) - 60);
    const rejectedFreshToken = makeJwt(Math.floor(clock / 1_000) + 86_400);

    let entryFetchCount = 0;
    let shouldReturnFreshBundle = false;
    const fetchMock = vi.fn<typeof globalThis.fetch>((input) => {
      const url = requestUrl(input);
      if (url === DEFAULT_APPLE_MUSIC_PUBLIC_ENTRY_URL) {
        entryFetchCount += 1;
        if (!shouldReturnFreshBundle) {
          return Promise.resolve(new Response('gateway down', { status: 502 }));
        }
        return Promise.resolve(
          new Response('<script src="/assets/index~def456.js"></script>', { status: 200 })
        );
      }
      if (url === 'https://music.apple.com/assets/index~def456.js') {
        return Promise.resolve(
          new Response(`const t="${rejectedFreshToken}";`, { status: 200 })
        );
      }
      if (url.includes('/v1/catalog/')) {
        return Promise.resolve(new Response(`rejected ${staleToken}`, { status: 403 }));
      }
      return Promise.resolve(new Response('unexpected', { status: 500 }));
    });

    const refresher = new PublicDeveloperTokenRefresher({
      fetchImpl: fetchMock,
      cooldownMs: 60_000,
      now: () => clock
    });
    const adapter = new AppleMusicWebAdapter({
      fetchImpl: fetchMock,
      publicTokenRefresher: refresher,
      now: () => clock
    });
    const account = makeAccount({ developerToken: staleToken });

    // 第 1 次：搜索 403 -> 抓取失败 -> 抛 UPSTREAM_UNAVAILABLE
    await expect(adapter.searchCatalog(account, '晴天')).rejects.toMatchObject({
      code: 'UPSTREAM_UNAVAILABLE'
    });
    expect(entryFetchCount).toBe(1);

    // 冷却期内第 2 次：不再次抓取 music.apple.com
    clock += 10_000;
    try {
      await adapter.searchCatalog(account, '晴天');
      expect.fail('应当抛出 UPSTREAM_UNAVAILABLE');
    } catch (error) {
      expect(error).not.toBeInstanceOf(AuthExpiredError);
      expect((error as DomainError).code).toBe('UPSTREAM_UNAVAILABLE');
      expect(String(error)).not.toContain(staleToken);
    }
    expect(entryFetchCount).toBe(1);

    // 超过冷却期，抓取到新 token 但重试仍返回 403 -> 仍抛 UPSTREAM_UNAVAILABLE，绝不抛 AuthExpiredError
    clock += 60_000;
    shouldReturnFreshBundle = true;
    try {
      await adapter.searchCatalog(account, '晴天');
      expect.fail('应当抛出 UPSTREAM_UNAVAILABLE');
    } catch (error) {
      expect(error).not.toBeInstanceOf(AuthExpiredError);
      expect((error as DomainError).code).toBe('UPSTREAM_UNAVAILABLE');
      expect(String(error)).not.toContain(rejectedFreshToken);
    }
    expect(entryFetchCount).toBe(2);
  });

  it('SyncPipeline 集成：Apple 搜索 401 + 公开刷新失败不会将 SQLite 账号翻成 expired', async () => {
    const vault = new SqliteVaultStore({
      dbPath: ':memory:',
      cipher: new AesGcmSecretCipher(Buffer.from(TEST_MASTER_KEY, 'hex'))
    });
    try {
      const userId = 'user-am-anon-test';
      vault.saveAccount({
        userId,
        platform: 'apple_music',
        status: 'connected',
        plaintextCredentials: JSON.stringify({
          developerToken: DEV_TOKEN,
          mediaUserToken: USER_TOKEN,
          storefront: 'cn'
        }),
        lastVerifiedAt: Date.now()
      });

      const fetchMock = vi.fn<typeof globalThis.fetch>((input) => {
        const url = requestUrl(input);
        if (url.includes('/v1/catalog/')) {
          return Promise.resolve(new Response('unauthorized', { status: 401 }));
        }
        return Promise.resolve(new Response('refresh unavailable', { status: 503 }));
      });
      const appleAdapter = new AppleMusicWebAdapter({ fetchImpl: fetchMock });

      const pipeline = new SyncPipeline({
        vaultStore: vault,
        trackResolver: new DefaultTrackResolver({ vaultStore: vault }),
        entitlementGate: new OpenSourceEntitlementGate(),
        targetAdapters: { apple_music: appleAdapter }
      });

      const res = await pipeline.ingestAndSync(
        userId,
        [
          {
            platform: 'qishui',
            platformTrackId: 'qs-101',
            title: '晴天',
            artist: '周杰伦',
            album: '叶惠美',
            isrc: null,
            durationMs: null,
            url: null
          }
        ],
        { targetPlatform: 'apple_music', allowAgentFallback: false }
      );

      expect(res.abortedByAuthExpired).toBe(false);
      expect(res.failed).toBe(1);

      const persistedAccount = vault.getAccount(userId, 'apple_music');
      expect(persistedAccount?.status).toBe('connected');
    } finally {
      vault.close();
    }
  });

  it('addToLibrary 接受 200/201/202 空体/204 并正确映射 401/403/404/429/500 与超时', async () => {
    const fetchMock = vi.fn<typeof globalThis.fetch>();
    const adapter = new AppleMusicWebAdapter({ fetchImpl: fetchMock, timeoutMs: 25 });

    for (const status of [200, 201, 202, 204]) {
      fetchMock.mockResolvedValueOnce(new Response(null, { status }));
      const result = await adapter.addToLibrary(makeAccount(), '1001');
      expect(result).toEqual({
        added: true,
        alreadyPresent: false,
        catalogTrackId: '1001'
      });
    }

    const [firstUrl, firstInit] = fetchMock.mock.calls[0] ?? [];
    expect(firstUrl).toBe('https://amp-api.music.apple.com/v1/me/library?ids[songs]=1001');
    expect(firstInit?.method).toBe('POST');
    const firstHeaders = firstInit?.headers as Record<string, string>;
    expect(firstHeaders['Media-User-Token']).toBe(USER_TOKEN);
    expect(firstHeaders['Music-User-Token']).toBe(USER_TOKEN);
    expect(firstHeaders['User-Agent']).toBe(APPLE_MUSIC_DESKTOP_USER_AGENT);
    expect(firstHeaders['Accept-Language']).toBe(APPLE_MUSIC_ACCEPT_LANGUAGE);

    // 401 / 403 -> AuthExpiredError
    for (const status of [401, 403]) {
      fetchMock.mockResolvedValueOnce(
        new Response(`forbidden ${DEV_TOKEN} ${USER_TOKEN}`, { status })
      );
      try {
        await adapter.addToLibrary(makeAccount(), '1001');
        expect.fail(`HTTP ${status} 应当抛出 AuthExpiredError`);
      } catch (error) {
        expect(error).toBeInstanceOf(AuthExpiredError);
        assertNoSecretLeak(error);
      }
    }

    // 404 -> NotFoundError
    fetchMock.mockResolvedValueOnce(
      new Response(`missing ${DEV_TOKEN} ${USER_TOKEN}`, { status: 404 })
    );
    try {
      await adapter.addToLibrary(makeAccount(), '9999');
      expect.fail('HTTP 404 应当抛出 NotFoundError');
    } catch (error) {
      expect(error).toBeInstanceOf(NotFoundError);
      assertNoSecretLeak(error);
    }

    // 429 -> RateLimitedError
    fetchMock.mockResolvedValueOnce(
      new Response(`slow down ${USER_TOKEN}`, {
        status: 429,
        headers: { 'Retry-After': '3' }
      })
    );
    try {
      await adapter.addToLibrary(makeAccount(), '1001');
      expect.fail('HTTP 429 应当抛出 RateLimitedError');
    } catch (error) {
      expect(error).toBeInstanceOf(RateLimitedError);
      expect((error as RateLimitedError).retryAfterMs).toBe(3000);
      assertNoSecretLeak(error);
    }

    // 500 -> DomainError(UPSTREAM_ERROR)
    fetchMock.mockResolvedValueOnce(
      new Response(`boom ${DEV_TOKEN} ${USER_TOKEN}`, { status: 500 })
    );
    try {
      await adapter.addToLibrary(makeAccount(), '1001');
      expect.fail('HTTP 500 应当抛出 DomainError');
    } catch (error) {
      expect(error).toBeInstanceOf(DomainError);
      expect((error as DomainError).code).toBe('UPSTREAM_ERROR');
      assertNoSecretLeak(error);
    }

    // 超时 -> DomainError(UPSTREAM_TIMEOUT)
    fetchMock.mockImplementationOnce((_input, init) => {
      return new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          const abortErr = new Error(`aborted ${DEV_TOKEN} ${USER_TOKEN}`);
          abortErr.name = 'AbortError';
          reject(abortErr);
        });
      });
    });
    try {
      await adapter.addToLibrary(makeAccount(), '1001');
      expect.fail('超时应当抛出 DomainError(UPSTREAM_TIMEOUT)');
    } catch (error) {
      expect(error).toBeInstanceOf(DomainError);
      expect((error as DomainError).code).toBe('UPSTREAM_TIMEOUT');
      assertNoSecretLeak(error);
    }
  });

  it('AppleMusicKitAdapter 骨架明确声明 Phase 3 未启用', async () => {
    const kit = new AppleMusicKitAdapter({
      tokenProvider: { getDeveloperToken: () => Promise.resolve('jwt') }
    });
    expect(kit.id).toBe('apple_music');
    await expect(kit.checkAuth(makeAccount())).rejects.toMatchObject({
      code: 'NOT_IMPLEMENTED'
    });
    await expect(kit.searchCatalog(makeAccount(), '晴天')).rejects.toMatchObject({
      code: 'NOT_IMPLEMENTED'
    });
    await expect(kit.addToLibrary(makeAccount(), '1001')).rejects.toMatchObject({
      code: 'NOT_IMPLEMENTED'
    });
  });

  it('回归(P1): checkAuth 收到 HTTP 200 但非合法 JSON 对象时抛出 UPSTREAM_ERROR', async () => {
    const fetchMock = vi.fn<typeof globalThis.fetch>();
    const adapter = new AppleMusicWebAdapter({ fetchImpl: fetchMock });

    for (const badBody of ['not-json', 'null', '{}', '[]', JSON.stringify({ data: 'oops' })]) {
      fetchMock.mockResolvedValueOnce(
        new Response(badBody, {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        })
      );
      await expect(adapter.checkAuth(makeAccount())).rejects.toMatchObject({
        code: 'UPSTREAM_ERROR'
      });
    }
  });

  it('回归(P1): 超时控制覆盖完整响应体读取（慢 body 同样中止并抛 UPSTREAM_TIMEOUT）', async () => {
    const fetchMock = vi.fn<typeof globalThis.fetch>().mockImplementationOnce(() => {
      const slowStream = new ReadableStream<Uint8Array>({
        start() {
          // 模拟响应头已返回但响应体长期挂死
        }
      });
      return Promise.resolve(
        new Response(slowStream, {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        })
      );
    });

    const adapter = new AppleMusicWebAdapter({ fetchImpl: fetchMock, timeoutMs: 30 });
    const start = performance.now();
    await expect(adapter.checkAuth(makeAccount())).rejects.toMatchObject({
      code: 'UPSTREAM_TIMEOUT'
    });
    const elapsed = performance.now() - start;
    expect(elapsed).toBeLessThan(500);

    // searchCatalog 慢响应体同样超时
    fetchMock.mockImplementationOnce(() => {
      const slowStream = new ReadableStream<Uint8Array>({
        start() {
          // 挂死
        }
      });
      return Promise.resolve(
        new Response(slowStream, {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        })
      );
    });
    await expect(adapter.searchCatalog(makeAccount(), '晴天')).rejects.toMatchObject({
      code: 'UPSTREAM_TIMEOUT'
    });
  });

  it('回归(P2): searchCatalog 处理根 null 与 data 数组内畸形元素不抛 TypeError', async () => {
    const fetchMock = vi.fn<typeof globalThis.fetch>();
    const adapter = new AppleMusicWebAdapter({ fetchImpl: fetchMock });

    fetchMock.mockResolvedValueOnce(
      new Response('null', { status: 200, headers: { 'Content-Type': 'application/json' } })
    );
    await expect(adapter.searchCatalog(makeAccount(), '晴天')).rejects.toMatchObject({
      code: 'UPSTREAM_ERROR'
    });

    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          results: {
            songs: {
              data: [
                null,
                { id: 'missing-attrs' },
                { id: 'bad-attrs', attributes: null },
                {
                  id: 'valid-1',
                  attributes: {
                    name: '七里香',
                    artistName: '周杰伦',
                    albumName: '七里香',
                    releaseDate: '2004-08-03',
                    isrc: 'CNZ120400001'
                  }
                }
              ]
            }
          }
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    );
    const tracks = await adapter.searchCatalog(makeAccount(), '七里香');
    expect(tracks).toHaveLength(1);
    expect(tracks[0]?.catalogTrackId).toBe('valid-1');
    expect(tracks[0]?.releaseYear).toBe(2004);
  });

  it('回归(P3): parseReleaseYear 不将五位年份 "20245" 截断为 2024', async () => {
    const fetchMock = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          results: {
            songs: {
              data: [
                {
                  id: 'y-bad',
                  attributes: {
                    name: '异常年份',
                    artistName: '测试歌手',
                    releaseDate: '20245'
                  }
                },
                {
                  id: 'y-ok-full',
                  attributes: {
                    name: '完整日期',
                    artistName: '测试歌手',
                    releaseDate: '2024-05-01'
                  }
                },
                {
                  id: 'y-ok-year',
                  attributes: {
                    name: '仅年份',
                    artistName: '测试歌手',
                    releaseDate: '2024'
                  }
                }
              ]
            }
          }
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    );

    const adapter = new AppleMusicWebAdapter({ fetchImpl: fetchMock });
    const tracks = await adapter.searchCatalog(makeAccount(), '年份');
    expect(tracks.find((t) => t.catalogTrackId === 'y-bad')?.releaseYear).toBeNull();
    expect(tracks.find((t) => t.catalogTrackId === 'y-ok-full')?.releaseYear).toBe(2024);
    expect(tracks.find((t) => t.catalogTrackId === 'y-ok-year')?.releaseYear).toBe(2024);
  });
});
