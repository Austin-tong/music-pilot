import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import {
  AuthExpiredError,
  DomainError,
  NotFoundError,
  RateLimitedError,
  type DecryptedPlatformAccount
} from '../../../../core/src/index.js';
import {
  SpotifyTargetAdapter,
  buildSpotifyAuthUrl,
  createSpotifyPkcePair,
  exchangeSpotifyCode,
  mapSpotifyTrackToCatalogTrack,
  serializeSpotifyCredentials
} from '../index.js';

const CLIENT_ID = 'spotify-client-id-123';
const CLIENT_SECRET = 'spotify-client-secret-super-secret';
const ACCESS_TOKEN = 'spotify-access-token-secret-old';
const NEW_ACCESS_TOKEN = 'spotify-access-token-secret-new';
const REFRESH_TOKEN = 'spotify-refresh-token-secret-old';
const NEW_REFRESH_TOKEN = 'spotify-refresh-token-secret-new';

function requestUrl(input: string | URL | Request): string {
  if (typeof input === 'string') {
    return input;
  }
  if (input instanceof URL) {
    return input.toString();
  }
  return input.url;
}

function makeAccount(
  overrides: Partial<{
    accessToken: string;
    refreshToken: string;
    expiresAt: number;
    clientSecret: string | undefined;
    market: string | undefined;
    updatedAt: number;
  }> = {}
): DecryptedPlatformAccount {
  const credentials = serializeSpotifyCredentials({
    clientId: CLIENT_ID,
    clientSecret: overrides.clientSecret,
    accessToken: overrides.accessToken ?? ACCESS_TOKEN,
    refreshToken: overrides.refreshToken ?? REFRESH_TOKEN,
    expiresAt: overrides.expiresAt ?? Date.now() + 3_600_000,
    market: overrides.market,
    apiBaseUrl: 'https://api.spotify.test',
    accountsBaseUrl: 'https://accounts.spotify.test'
  });
  return {
    id: 'acc-spotify-1',
    userId: 'user-1',
    platform: 'spotify',
    status: 'connected',
    credentials,
    cursor: null,
    lastVerifiedAt: 1_000,
    createdAt: 1_000,
    updatedAt: overrides.updatedAt ?? 1_000
  };
}

describe('Spotify OAuth2 PKCE 与凭据交换', () => {
  it('生成合规 PKCE verifier/challenge 与授权链接', () => {
    const pkce = createSpotifyPkcePair();
    const expectedChallenge = createHash('sha256')
      .update(pkce.codeVerifier)
      .digest('base64url');
    expect(pkce.codeChallenge).toBe(expectedChallenge);

    const url = new URL(
      buildSpotifyAuthUrl({
        clientId: CLIENT_ID,
        redirectUri: 'http://127.0.0.1:8730/callback',
        state: 'state-abc',
        codeChallenge: pkce.codeChallenge
      })
    );
    expect(url.origin).toBe('https://accounts.spotify.com');
    expect(url.pathname).toBe('/authorize');
    expect(url.searchParams.get('client_id')).toBe(CLIENT_ID);
    expect(url.searchParams.get('response_type')).toBe('code');
    expect(url.searchParams.get('state')).toBe('state-abc');
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
    expect(url.searchParams.get('code_challenge')).toBe(pkce.codeChallenge);
    expect(url.searchParams.get('scope')).toBe('user-library-modify user-library-read');
  });

  it('支持 PKCE 公开客户端与机密客户端授权码换 Token', async () => {
    const calls: Array<{ url: string; auth: string | null; body: string }> = [];
    const fetchImpl: typeof globalThis.fetch = vi.fn(
      (input: string | URL | Request, init?: RequestInit) => {
        const headers = new Headers(init?.headers);
        calls.push({
          url: requestUrl(input),
          auth: headers.get('authorization'),
          body: typeof init?.body === 'string' ? init.body : ''
        });
        return Promise.resolve(
          new Response(
            JSON.stringify({
              access_token: NEW_ACCESS_TOKEN,
              refresh_token: NEW_REFRESH_TOKEN,
              expires_in: 3600,
              scope: 'user-library-modify user-library-read',
              token_type: 'Bearer'
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          )
        );
      }
    );

    const pkceResult = await exchangeSpotifyCode({
      clientId: CLIENT_ID,
      code: 'auth-code-1',
      redirectUri: 'http://127.0.0.1:8730/callback',
      codeVerifier: 'verifier-123',
      accountsBaseUrl: 'https://accounts.spotify.test',
      fetchImpl,
      now: () => 10_000
    });
    expect(pkceResult.accessToken).toBe(NEW_ACCESS_TOKEN);
    expect(pkceResult.refreshToken).toBe(NEW_REFRESH_TOKEN);
    expect(pkceResult.expiresAt).toBe(3_610_000);
    expect(calls[0]?.auth).toBeNull();
    expect(calls[0]?.body).toContain('code_verifier=verifier-123');

    await exchangeSpotifyCode({
      clientId: CLIENT_ID,
      clientSecret: CLIENT_SECRET,
      code: 'auth-code-2',
      redirectUri: 'http://127.0.0.1:8730/callback',
      accountsBaseUrl: 'https://accounts.spotify.test',
      fetchImpl,
      now: () => 10_000
    });
    const expectedBasic = Buffer.from(`${CLIENT_ID}:${CLIENT_SECRET}`).toString('base64');
    expect(calls[1]?.auth).toBe(`Basic ${expectedBasic}`);
  });
});

describe('SpotifyTargetAdapter 行为与安全边界', () => {
  it('临近过期时主动刷新 Token 并回调持久化新凭据', async () => {
    const nowMs = 1_000_000;
    const onRefreshed = vi.fn();
    let tokenCalls = 0;
    let meAuthHeader: string | null = null;

    const fetchImpl: typeof globalThis.fetch = vi.fn(
      (input: string | URL | Request, init?: RequestInit) => {
        const url = requestUrl(input);
        if (url === 'https://accounts.spotify.test/api/token') {
          tokenCalls += 1;
          return Promise.resolve(
            new Response(
              JSON.stringify({
                access_token: NEW_ACCESS_TOKEN,
                refresh_token: NEW_REFRESH_TOKEN,
                expires_in: 3600
              }),
              { status: 200, headers: { 'Content-Type': 'application/json' } }
            )
          );
        }
        if (url === 'https://api.spotify.test/v1/me') {
          meAuthHeader = new Headers(init?.headers).get('authorization');
          return Promise.resolve(
            new Response(JSON.stringify({ id: 'u1', display_name: 'Alice' }), {
              status: 200,
              headers: { 'Content-Type': 'application/json' }
            })
          );
        }
        return Promise.resolve(new Response(null, { status: 404 }));
      }
    );

    const adapter = new SpotifyTargetAdapter({
      fetchImpl,
      now: () => nowMs,
      refreshLeewayMs: 60_000,
      onCredentialsRefreshed: onRefreshed
    });

    const account = makeAccount({ expiresAt: nowMs + 30_000 });
    const result = await adapter.checkAuth(account);
    expect(result.valid).toBe(true);
    expect(result.accountLabel).toBe('Alice');
    expect(tokenCalls).toBe(1);
    expect(meAuthHeader).toBe(`Bearer ${NEW_ACCESS_TOKEN}`);
    expect(onRefreshed).toHaveBeenCalledTimes(1);
    const updatedCreds = String(onRefreshed.mock.calls[0]?.[1] ?? '');
    expect(updatedCreds).toContain(NEW_ACCESS_TOKEN);
    expect(updatedCreds).toContain(NEW_REFRESH_TOKEN);
  });

  it('同账户并发刷新互斥防抖（3 个并发请求只触发 1 次 /api/token）', async () => {
    const nowMs = 2_000_000;
    let tokenCalls = 0;
    const onRefreshed = vi.fn();

    const fetchImpl: typeof globalThis.fetch = vi.fn(
      async (input: string | URL | Request, init?: RequestInit) => {
        const url = requestUrl(input);
        if (url === 'https://accounts.spotify.test/api/token') {
          tokenCalls += 1;
          await new Promise((resolve) => setTimeout(resolve, 25));
          return new Response(
            JSON.stringify({
              access_token: NEW_ACCESS_TOKEN,
              refresh_token: NEW_REFRESH_TOKEN,
              expires_in: 3600
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        if (url === 'https://api.spotify.test/v1/me/tracks') {
          const auth = new Headers(init?.headers).get('authorization');
          if (auth !== `Bearer ${NEW_ACCESS_TOKEN}`) {
            return new Response(null, { status: 401 });
          }
          return new Response(null, { status: 204 });
        }
        return new Response(null, { status: 404 });
      }
    );

    const adapter = new SpotifyTargetAdapter({
      fetchImpl,
      now: () => nowMs,
      onCredentialsRefreshed: onRefreshed
    });
    const expiringAccount = makeAccount({ expiresAt: nowMs - 1_000 });

    const results = await Promise.all([
      adapter.addToLibrary(expiringAccount, 't1'),
      adapter.addToLibrary(expiringAccount, 't2'),
      adapter.addToLibrary(expiringAccount, 't3')
    ]);

    expect(results.map((r) => r.catalogTrackId)).toEqual(['t1', 't2', 't3']);
    expect(tokenCalls).toBe(1);
    expect(onRefreshed).toHaveBeenCalledTimes(1);
  });

  it('401 自动刷新后重试成功；刷新返回 invalid_grant 时抛脱敏 AuthExpiredError 且零泄密', async () => {
    let tokenShouldFail = false;
    let searchCalls = 0;

    const fetchImpl: typeof globalThis.fetch = vi.fn(
      (input: string | URL | Request, init?: RequestInit) => {
        const url = requestUrl(input);
        if (url === 'https://accounts.spotify.test/api/token') {
          if (tokenShouldFail) {
            return Promise.resolve(
              new Response(
                JSON.stringify({
                  error: 'invalid_grant',
                  error_description: `bad ${REFRESH_TOKEN} ${CLIENT_SECRET}`
                }),
                { status: 400, headers: { 'Content-Type': 'application/json' } }
              )
            );
          }
          return Promise.resolve(
            new Response(
              JSON.stringify({
                access_token: NEW_ACCESS_TOKEN,
                expires_in: 3600
              }),
              { status: 200, headers: { 'Content-Type': 'application/json' } }
            )
          );
        }
        if (url.startsWith('https://api.spotify.test/v1/search')) {
          searchCalls += 1;
          const auth = new Headers(init?.headers).get('authorization');
          if (auth === `Bearer ${ACCESS_TOKEN}`) {
            return Promise.resolve(new Response(null, { status: 401 }));
          }
          return Promise.resolve(
            new Response(JSON.stringify({ tracks: { items: [] } }), {
              status: 200,
              headers: { 'Content-Type': 'application/json' }
            })
          );
        }
        return Promise.resolve(new Response(null, { status: 404 }));
      }
    );

    const adapter = new SpotifyTargetAdapter({ fetchImpl });
    const account = makeAccount({ clientSecret: CLIENT_SECRET });

    // 401 -> 刷新 -> 重试成功
    const items = await adapter.searchCatalog(account, '晴天');
    expect(items).toEqual([]);
    expect(searchCalls).toBe(2);

    // invalid_grant -> 脱敏 AuthExpiredError，绝不含 secret/token
    tokenShouldFail = true;
    const failingAccount = makeAccount({
      clientSecret: CLIENT_SECRET,
      refreshToken: `${REFRESH_TOKEN}-revoked`
    });
    let caught: unknown;
    try {
      await adapter.searchCatalog(failingAccount, '晴天');
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(AuthExpiredError);
    const message = caught instanceof Error ? caught.message : String(caught);
    expect(message).not.toContain(ACCESS_TOKEN);
    expect(message).not.toContain(REFRESH_TOKEN);
    expect(message).not.toContain(CLIENT_SECRET);
  });

  it('刷新成功但重试仍返回 401/403 时抛出脱敏 AuthExpiredError', async () => {
    let tokenCalls = 0;
    const fetchImpl: typeof globalThis.fetch = vi.fn((input: string | URL | Request) => {
      const url = requestUrl(input);
      if (url === 'https://accounts.spotify.test/api/token') {
        tokenCalls += 1;
        return Promise.resolve(
          new Response(
            JSON.stringify({ access_token: NEW_ACCESS_TOKEN, expires_in: 3600 }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          )
        );
      }
      return Promise.resolve(new Response(null, { status: 403 }));
    });

    const adapter = new SpotifyTargetAdapter({ fetchImpl });
    await expect(
      adapter.addToLibrary(makeAccount(), 'track-1')
    ).rejects.toBeInstanceOf(AuthExpiredError);
    expect(tokenCalls).toBe(1);
  });

  it('searchCatalog 提取 ISRC、精确 4 位年份、多艺人拼接并安全跳过坏项', async () => {
    const fetchImpl: typeof globalThis.fetch = vi.fn((input: string | URL | Request) => {
      const url = new URL(requestUrl(input));
      expect(url.pathname).toBe('/v1/search');
      expect(url.searchParams.get('market')).toBe('US');
      return Promise.resolve(
        new Response(
          JSON.stringify({
            tracks: {
              items: [
                null,
                { id: 'bad-no-artist', name: 'No Artist' },
                { id: 'bad-empty-name', name: '   ', artists: [{ name: 'A' }] },
                {
                  id: 'sp-track-1',
                  name: '晴天',
                  artists: [{ name: '周杰伦' }, { name: 'Guest' }],
                  album: { name: '叶惠美', release_date: '2003-07-31' },
                  external_ids: { isrc: ' cnz120300001 ' },
                  external_urls: { spotify: 'https://open.spotify.com/track/sp-track-1' }
                },
                {
                  id: 'sp-track-2',
                  name: '七里香 (Live)',
                  artists: [{ name: '周杰伦' }],
                  album: { name: 'Concert', release_date: '2004' },
                  external_ids: { isrc: 'INVALID-ISRC' },
                  external_urls: { spotify: 'https://open.spotify.com/track/sp-track-2' }
                }
              ]
            }
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      );
    });

    const adapter = new SpotifyTargetAdapter({ fetchImpl });
    const tracks = await adapter.searchCatalog(makeAccount({ market: 'US' }), '晴天');
    expect(tracks).toHaveLength(2);
    expect(tracks[0]).toEqual({
      platform: 'spotify',
      catalogTrackId: 'sp-track-1',
      title: '晴天',
      artist: '周杰伦, Guest',
      album: '叶惠美',
      releaseYear: 2003,
      isrc: 'CNZ120300001',
      url: 'https://open.spotify.com/track/sp-track-1',
      artworkUrl: null,
      variantKind: 'original'
    });
    expect(tracks[1]?.variantKind).toBe('live');
    expect(tracks[1]?.releaseYear).toBe(2004);
    expect(tracks[1]?.isrc).toBeNull();
    expect(mapSpotifyTrackToCatalogTrack({ album: { release_date: '20034-01-01' } })).toBeNull();
  });

  it('正确映射 429 Retry-After、404 NotFoundError 及 200/201/204 入库成功', async () => {
    const fetch429: typeof globalThis.fetch = vi.fn(() =>
      Promise.resolve(new Response(null, { status: 429, headers: { 'Retry-After': '3' } }))
    );
    const adapter429 = new SpotifyTargetAdapter({ fetchImpl: fetch429 });
    try {
      await adapter429.searchCatalog(makeAccount(), 'test');
      expect.unreachable('should throw RateLimitedError');
    } catch (error) {
      expect(error).toBeInstanceOf(RateLimitedError);
      expect((error as RateLimitedError).retryAfterMs).toBe(3_000);
    }

    const fetch404: typeof globalThis.fetch = vi.fn(() =>
      Promise.resolve(new Response(null, { status: 404 }))
    );
    const adapter404 = new SpotifyTargetAdapter({ fetchImpl: fetch404 });
    await expect(adapter404.addToLibrary(makeAccount(), 'missing')).rejects.toBeInstanceOf(
      NotFoundError
    );

    for (const status of [200, 201, 204] as const) {
      const fetchOk: typeof globalThis.fetch = vi.fn(() =>
        Promise.resolve(new Response(null, { status }))
      );
      const adapterOk = new SpotifyTargetAdapter({ fetchImpl: fetchOk });
      const res = await adapterOk.addToLibrary(makeAccount(), `sp-${status}`);
      expect(res).toEqual({
        added: true,
        alreadyPresent: false,
        catalogTrackId: `sp-${status}`
      });
    }
  });

  it('响应体读取超时时抛出 UPSTREAM_TIMEOUT', async () => {
    const fetchImpl: typeof globalThis.fetch = vi.fn(
      (_input: string | URL | Request, init?: RequestInit) => {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          init?.signal?.addEventListener('abort', () => {
            controller.error(new DOMException('Aborted', 'AbortError'));
          });
        }
      });
      return Promise.resolve(new Response(body, { status: 200 }));
    });

    const adapter = new SpotifyTargetAdapter({ fetchImpl, timeoutMs: 40 });
    try {
      await adapter.searchCatalog(makeAccount(), 'slow-body');
      expect.unreachable('should throw UPSTREAM_TIMEOUT');
    } catch (error) {
      expect(error).toBeInstanceOf(DomainError);
      expect((error as DomainError).code).toBe('UPSTREAM_TIMEOUT');
    }
  });

  it('回归(P2): addToLibrary 返回 200 但响应体挂起时受超时约束抛 UPSTREAM_TIMEOUT', async () => {
    const fetchImpl: typeof globalThis.fetch = vi.fn(
      (_input: string | URL | Request, init?: RequestInit) => {
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new Uint8Array([123]));
            init?.signal?.addEventListener('abort', () => {
              controller.error(new DOMException('Aborted', 'AbortError'));
            });
          }
        });
        return Promise.resolve(
          new Response(body, {
            status: 200,
            headers: { 'Content-Length': '100' }
          })
        );
      }
    );

    const adapter = new SpotifyTargetAdapter({ fetchImpl, timeoutMs: 40 });
    try {
      await adapter.addToLibrary(makeAccount(), 'stalled-track');
      expect.unreachable('should throw UPSTREAM_TIMEOUT');
    } catch (error) {
      expect(error).toBeInstanceOf(DomainError);
      expect((error as DomainError).code).toBe('UPSTREAM_TIMEOUT');
    }
  });

  it('回归(P1): 错峰 60ms 返回的并发 401 复用已轮换凭据，/api/token 仅调用 1 次', async () => {
    let tokenCalls = 0;
    const fetchImpl: typeof globalThis.fetch = vi.fn(
      async (input: string | URL | Request, init?: RequestInit) => {
        const url = requestUrl(input);
        if (url === 'https://accounts.spotify.test/api/token') {
          tokenCalls += 1;
          const body = new URLSearchParams(
            typeof init?.body === 'string' ? init.body : ''
          );
          if (body.get('refresh_token') !== REFRESH_TOKEN) {
            return new Response(JSON.stringify({ error: 'invalid_grant' }), {
              status: 400
            });
          }
          return new Response(
            JSON.stringify({
              access_token: NEW_ACCESS_TOKEN,
              refresh_token: NEW_REFRESH_TOKEN,
              expires_in: 3600
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        if (url === 'https://api.spotify.test/v1/me/tracks') {
          const auth = new Headers(init?.headers).get('authorization');
          const reqBody = JSON.parse(
            typeof init?.body === 'string' ? init.body : '{}'
          ) as { ids?: string[] };
          if (auth === `Bearer ${ACCESS_TOKEN}`) {
            if (reqBody.ids?.[0] === 'staggered-b') {
              await new Promise((resolve) => setTimeout(resolve, 60));
            }
            return new Response(null, { status: 401 });
          }
          if (auth === `Bearer ${NEW_ACCESS_TOKEN}`) {
            return new Response(null, { status: 200 });
          }
          return new Response(null, { status: 401 });
        }
        return new Response(null, { status: 404 });
      }
    );

    const adapter = new SpotifyTargetAdapter({ fetchImpl });
    const sharedSnapshot = makeAccount();
    const [resA, resB] = await Promise.all([
      adapter.addToLibrary(sharedSnapshot, 'staggered-a'),
      adapter.addToLibrary(sharedSnapshot, 'staggered-b')
    ]);

    expect(resA.added).toBe(true);
    expect(resB.added).toBe(true);
    expect(tokenCalls).toBe(1);
  });

  it('回归(P1): onCredentialsRefreshed 返回 false 时不得将旧刷新结果写入内存缓存', async () => {
    let tokenCalls = 0;
    const seenAuthHeaders: string[] = [];

    const fetchImpl: typeof globalThis.fetch = vi.fn(
      (input: string | URL | Request, init?: RequestInit) => {
        const url = requestUrl(input);
        if (url === 'https://accounts.spotify.test/api/token') {
          tokenCalls += 1;
          return Promise.resolve(
            new Response(
              JSON.stringify({
                access_token: 'STALE-REFRESHED-TOKEN',
                refresh_token: 'STALE-REFRESHED-R',
                expires_in: 3600
              }),
              { status: 200, headers: { 'Content-Type': 'application/json' } }
            )
          );
        }
        if (url === 'https://api.spotify.test/v1/me') {
          const auth = new Headers(init?.headers).get('authorization') ?? '';
          seenAuthHeaders.push(auth);
          if (auth === 'Bearer before' || auth === 'Bearer STALE-REFRESHED-TOKEN') {
            return Promise.resolve(new Response(null, { status: 401 }));
          }
          return Promise.resolve(
            new Response(JSON.stringify({ id: 'u1', display_name: 'Reconnected' }), {
              status: 200,
              headers: { 'Content-Type': 'application/json' }
            })
          );
        }
        return Promise.resolve(new Response(null, { status: 404 }));
      }
    );

    const adapter = new SpotifyTargetAdapter({
      fetchImpl,
      onCredentialsRefreshed: () => false
    });

    const beforeAccount = makeAccount({
      accessToken: 'before',
      refreshToken: 'orig'
    });
    const staleResult = await adapter.checkAuth(beforeAccount);
    expect(staleResult.valid).toBe(false);
    expect(tokenCalls).toBe(1);

    // 同一 refreshToken 搭配新 accessToken 'after'，绝不得命中旧缓存
    const afterAccount = makeAccount({
      accessToken: 'after',
      refreshToken: 'orig'
    });
    const freshResult = await adapter.checkAuth(afterAccount);
    expect(freshResult.valid).toBe(true);
    expect(seenAuthHeaders[seenAuthHeaders.length - 1]).toBe('Bearer after');
  });
});
