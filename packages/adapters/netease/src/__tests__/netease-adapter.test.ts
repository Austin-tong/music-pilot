import { describe, expect, it, vi } from 'vitest';
import {
  AuthExpiredError,
  DomainError,
  RateLimitedError,
  type DecryptedPlatformAccount
} from '../../../../core/src/index.js';
import {
  NeteaseQrLoginClient,
  NeteaseSourceAdapter,
  isNeteaseUnikey,
  neteaseBridgeBaseUrlSchema,
  serializeBaselineCursor,
  serializeNeteaseCredentials
} from '../index.js';

const SECRET_COOKIE = 'MUSIC_U=super_secret_netease_token_98765; __csrf=csrf_secret_111';
const TEST_UID = '123456789';
const TEST_BRIDGE = 'http://127.0.0.1:3000';
const UUID_UNIKEY = 'a42623d5-31f4-4ff4-b302-a7f8de94bd4f';

function makeAccount(
  cursor: string | null = null,
  overrides: Partial<{
    cookie: string;
    uid: string;
    bridgeBaseUrl: string;
    likedPlaylistId: string | null;
    expiresAt: number | null;
  }> = {}
): DecryptedPlatformAccount {
  return {
    id: 'acc-netease-1',
    userId: 'user-1',
    platform: 'netease',
    status: 'connected',
    credentials: serializeNeteaseCredentials({
      cookie: overrides.cookie ?? SECRET_COOKIE,
      uid: overrides.uid ?? TEST_UID,
      bridgeBaseUrl: overrides.bridgeBaseUrl ?? TEST_BRIDGE,
      likedPlaylistId: overrides.likedPlaylistId ?? null,
      nickname: '测试乐迷',
      expiresAt: overrides.expiresAt ?? null
    }),
    cursor,
    lastVerifiedAt: 1_700_000_000_000,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000
  };
}

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers }
  });
}

function toUrl(input: string | URL | Request): URL {
  if (typeof input === 'string') {
    return new URL(input);
  }
  if (input instanceof URL) {
    return input;
  }
  return new URL(input.url);
}

describe('NeteaseQrLoginClient 扫码状态机', () => {
  it('校验 unikey 兼容标准 UUID 并拒绝非法字符', () => {
    expect(isNeteaseUnikey(UUID_UNIKEY)).toBe(true);
    expect(isNeteaseUnikey('simple_key-12345')).toBe(true);
    expect(isNeteaseUnikey('bad/key?x=1')).toBe(false);
    expect(isNeteaseUnikey('short')).toBe(false);
  });

  it('覆盖 801 待扫 / 802 待确认 / 803 确认成功 / 800 过期状态流转且不泄露 cookie', async () => {
    const checkCodes: Array<{ code: number; cookie?: string }> = [
      { code: 801 },
      { code: 802 },
      { code: 803, cookie: SECRET_COOKIE },
      { code: 800 }
    ];
    let checkIndex = 0;

    const fetchMock = vi.fn((input: string | URL | Request, _init?: RequestInit) => {
      const url = toUrl(input);
      expect(url.searchParams.get('timestamp')).toBeTruthy();
      if (url.pathname === '/login/qr/key') {
        return Promise.resolve(jsonResponse({ code: 200, data: { unikey: UUID_UNIKEY } }));
      }
      if (url.pathname === '/login/qr/create') {
        expect(url.searchParams.get('key')).toBe(UUID_UNIKEY);
        return Promise.resolve(
          jsonResponse({
            code: 200,
            data: {
              qrurl: 'https://music.163.com/login?codekey=' + UUID_UNIKEY,
              qrimg: 'data:image/png;base64,iVBORw0KGgo='
            }
          })
        );
      }
      if (url.pathname === '/login/qr/check') {
        const current = checkCodes[checkIndex++] ?? { code: 800 };
        return Promise.resolve(jsonResponse(current));
      }
      return Promise.resolve(jsonResponse({ code: 404 }, 404));
    });

    const client = new NeteaseQrLoginClient({
      fetchImpl: fetchMock as unknown as typeof fetch,
      defaultBridgeBaseUrl: TEST_BRIDGE
    });

    const session = await client.startQrLogin();
    expect(session.unikey).toBe(UUID_UNIKEY);
    expect(session.qrUrl).toContain(UUID_UNIKEY);

    const waiting = await client.pollQrLogin(session);
    expect(waiting.status).toBe('waiting');
    expect(JSON.stringify(waiting)).not.toContain(SECRET_COOKIE);

    const scanned = await client.pollQrLogin(session);
    expect(scanned.status).toBe('scanned');

    const confirmed = await client.pollQrLogin(session);
    expect(confirmed.status).toBe('confirmed');
    if (confirmed.status === 'confirmed') {
      expect(confirmed.cookie).toBe(SECRET_COOKIE);
      expect(confirmed.message).not.toContain(SECRET_COOKIE);
    }

    const expired = await client.pollQrLogin(session);
    expect(expired.status).toBe('expired');
  });

  it('并发慢确认防重入：同时发起两次 poll 只调用一次上游 /login/qr/check', async () => {
    let checkCalls = 0;
    let releaseCheck!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseCheck = resolve;
    });

    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = toUrl(input);
      if (url.pathname === '/login/qr/key') {
        return jsonResponse({ code: 200, data: { unikey: UUID_UNIKEY } });
      }
      if (url.pathname === '/login/qr/create') {
        return jsonResponse({ code: 200, data: { qrurl: 'https://music.163.com/qr' } });
      }
      if (url.pathname === '/login/qr/check') {
        checkCalls += 1;
        await gate;
        return jsonResponse({ code: 803, cookie: SECRET_COOKIE });
      }
      return jsonResponse({}, 404);
    });

    const client = new NeteaseQrLoginClient({
      fetchImpl: fetchMock as unknown as typeof fetch,
      defaultBridgeBaseUrl: TEST_BRIDGE
    });
    const session = await client.startQrLogin();

    const firstPromise = client.pollQrLogin(session);
    const secondPromise = client.pollQrLogin(session);
    const secondResult = await secondPromise;

    expect(secondResult.status).toBe('waiting');
    if (secondResult.status === 'waiting') {
      expect(secondResult.cooling).toBe(true);
    }
    expect(checkCalls).toBe(1);

    releaseCheck();
    const firstResult = await firstPromise;
    expect(firstResult.status).toBe('confirmed');
  });
});

describe('NeteaseSourceAdapter 只读采集与边界保护', () => {
  it('bridgeBaseUrl 仅允许 http / https 协议', () => {
    expect(neteaseBridgeBaseUrlSchema.safeParse('http://127.0.0.1:3000/').success).toBe(true);
    expect(neteaseBridgeBaseUrlSchema.safeParse('https://bridge.example.com').success).toBe(true);
    expect(neteaseBridgeBaseUrlSchema.safeParse('file:///etc/passwd').success).toBe(false);
    expect(neteaseBridgeBaseUrlSchema.safeParse('javascript:alert(1)').success).toBe(false);
  });

  it('checkAuth 带防缓存 timestamp 校验登录状态并识别 401/未登录脱敏', async () => {
    const timestamps: string[] = [];
    let mode: 'ok' | 'expired' = 'ok';
    const fetchMock = vi.fn((input: string | URL | Request, init?: RequestInit) => {
      const url = toUrl(input);
      expect(url.pathname).toBe('/login/status');
      const ts = url.searchParams.get('timestamp');
      expect(ts).toBeTruthy();
      if (ts) {
        timestamps.push(ts);
      }
      expect((init?.headers as Record<string, string>)['x-apicache-force-fetch']).toBe('true');
      if (mode === 'expired') {
        return Promise.resolve(jsonResponse({ data: { code: 200, account: null, profile: null } }, 200));
      }
      return Promise.resolve(
        jsonResponse({
          data: { code: 200, account: { id: 123456789 }, profile: { nickname: '网易云用户' } }
        })
      );
    });

    const adapter = new NeteaseSourceAdapter({ fetchImpl: fetchMock as unknown as typeof fetch });
    const okResult = await adapter.checkAuth(makeAccount());
    expect(okResult.valid).toBe(true);
    expect(okResult.accountLabel).toBe('网易云用户');

    mode = 'expired';
    const expiredResult = await adapter.checkAuth(makeAccount());
    expect(expiredResult.valid).toBe(false);
    expect(JSON.stringify(expiredResult)).not.toContain(SECRET_COOKIE);
    expect(new Set(timestamps).size).toBe(2);
  });

  it('首次无游标仅建立 Top 20 滚动锚点基线，不倒灌历史曲目', async () => {
    const ids = Array.from({ length: 25 }, (_, i) => 1000 + (25 - i));
    const fetchMock = vi.fn((input: string | URL | Request) => {
      const url = toUrl(input);
      if (url.pathname === '/likelist') {
        return Promise.resolve(jsonResponse({ code: 200, ids }));
      }
      if (url.pathname === '/user/playlist') {
        return Promise.resolve(
          jsonResponse({
            code: 200,
            playlist: [{ id: 555, specialType: 5, userId: 123456789 }],
            more: false
          })
        );
      }
      if (url.pathname === '/playlist/track/all') {
        return Promise.resolve(jsonResponse({ code: 200, songs: ids.map((id) => ({ id })) }));
      }
      return Promise.resolve(jsonResponse({}, 404));
    });

    const adapter = new NeteaseSourceAdapter({ fetchImpl: fetchMock as unknown as typeof fetch });
    const result = await adapter.fetchLikesSince(makeAccount(null), null);

    expect(result.items).toEqual([]);
    expect(result.hasMore).toBe(false);
    expect(result.nextCursor).toBeTruthy();
    const parsed = JSON.parse(result.nextCursor ?? '{}') as {
      anchorTrackId: string;
      anchorTrackIds: string[];
    };
    expect(parsed.anchorTrackId).toBe('1025');
    expect(parsed.anchorTrackIds).toHaveLength(20);
  });

  it('取消最新首曲时命中滚动锚点窗口第 2 首，返回 0 首新增不误导历史', async () => {
    const initialCursor = serializeBaselineCursor('1003', 1_700_000_000_000, [
      '1003',
      '1002',
      '1001'
    ]);
    const fetchMock = vi.fn((input: string | URL | Request) => {
      const url = toUrl(input);
      if (url.pathname === '/likelist') {
        return Promise.resolve(jsonResponse({ code: 200, ids: [1002, 1001] }));
      }
      if (url.pathname === '/user/playlist') {
        return Promise.resolve(
          jsonResponse({
            code: 200,
            playlist: [{ id: 555, specialType: 5, userId: 123456789 }],
            more: false
          })
        );
      }
      if (url.pathname === '/playlist/track/all') {
        return Promise.resolve(jsonResponse({ code: 200, songs: [{ id: 1002 }, { id: 1001 }] }));
      }
      return Promise.resolve(jsonResponse({}, 404));
    });

    const adapter = new NeteaseSourceAdapter({ fetchImpl: fetchMock as unknown as typeof fetch });
    const result = await adapter.fetchLikesSince(makeAccount(initialCursor), initialCursor);

    expect(result.items).toEqual([]);
    expect(result.hasMore).toBe(false);
    expect(result.nextCursor).toBe(initialCursor);
  });

  it('/likelist 滞后时与喜欢的音乐歌单交叉确认捕获最新曲目', async () => {
    const initialCursor = serializeBaselineCursor('1002', 1_700_000_000_000, ['1002', '1001']);
    const fetchMock = vi.fn((input: string | URL | Request) => {
      const url = toUrl(input);
      if (url.pathname === '/likelist') {
        // /likelist 滞后，尚未包含 1003
        return Promise.resolve(jsonResponse({ code: 200, ids: [1002, 1001] }));
      }
      if (url.pathname === '/user/playlist') {
        return Promise.resolve(
          jsonResponse({
            code: 200,
            playlist: [{ id: 555, specialType: 5, userId: 123456789 }],
            more: false
          })
        );
      }
      if (url.pathname === '/playlist/track/all') {
        return Promise.resolve(
          jsonResponse({ code: 200, songs: [{ id: 1003 }, { id: 1002 }, { id: 1001 }] })
        );
      }
      if (url.pathname === '/song/detail') {
        return Promise.resolve(
          jsonResponse({
            code: 200,
            songs: [
              {
                id: 1003,
                name: '新喜欢的歌',
                ar: [{ name: '歌手A' }, { name: '歌手B' }],
                al: { name: '新专辑' },
                dt: 215000
              }
            ]
          })
        );
      }
      return Promise.resolve(jsonResponse({}, 404));
    });

    const adapter = new NeteaseSourceAdapter({ fetchImpl: fetchMock as unknown as typeof fetch });
    const result = await adapter.fetchLikesSince(makeAccount(initialCursor), initialCursor);

    expect(result.items).toHaveLength(1);
    expect(result.items[0]).toEqual({
      platform: 'netease',
      platformTrackId: '1003',
      title: '新喜欢的歌',
      artist: '歌手A / 歌手B',
      album: '新专辑',
      isrc: null,
      durationMs: 215000,
      url: 'https://music.163.com/#/song?id=1003'
    });
    expect(result.hasMore).toBe(false);
  });

  it('跨页新增完整拉齐不漏歌（超过 pageSize）', async () => {
    const initialCursor = serializeBaselineCursor('100', 1_700_000_000_000, ['100']);
    const newIds = Array.from({ length: 120 }, (_, i) => 220 - i);
    const allIds = [...newIds, 100];

    const fetchMock = vi.fn((input: string | URL | Request) => {
      const url = toUrl(input);
      if (url.pathname === '/likelist') {
        return Promise.resolve(jsonResponse({ code: 200, ids: allIds }));
      }
      if (url.pathname === '/user/playlist') {
        return Promise.resolve(
          jsonResponse({
            code: 200,
            playlist: [{ id: 555, specialType: 5, userId: 123456789 }],
            more: false
          })
        );
      }
      if (url.pathname === '/playlist/track/all') {
        return Promise.resolve(jsonResponse({ code: 200, songs: allIds.map((id) => ({ id })) }));
      }
      if (url.pathname === '/song/detail') {
        const reqIds = (url.searchParams.get('ids') ?? '').split(',').filter(Boolean);
        return Promise.resolve(
          jsonResponse({
            code: 200,
            songs: reqIds.map((id) => ({
              id: Number(id),
              name: `曲目-${id}`,
              ar: [{ name: '测试艺人' }],
              al: { name: '测试专辑' },
              dt: 180000
            }))
          })
        );
      }
      return Promise.resolve(jsonResponse({}, 404));
    });

    const adapter = new NeteaseSourceAdapter({
      fetchImpl: fetchMock as unknown as typeof fetch,
      pageSize: 50
    });
    const result = await adapter.fetchLikesSince(makeAccount(initialCursor), initialCursor);

    expect(result.items).toHaveLength(120);
    expect(result.items[0]?.platformTrackId).toBe('220');
    expect(result.items[119]?.platformTrackId).toBe('101');
    expect(result.hasMore).toBe(false);
  });

  it('畸形/缺列表响应拒绝建空基线', async () => {
    const fetchMock = vi.fn(() => Promise.resolve(jsonResponse({ code: 200 })));
    const adapter = new NeteaseSourceAdapter({ fetchImpl: fetchMock as unknown as typeof fetch });
    await expect(adapter.fetchLikesSince(makeAccount(null), null)).rejects.toBeInstanceOf(
      DomainError
    );
  });

  it('遇 429 限流抛 RateLimitedError 并尊重 retry-after', async () => {
    const fetchMock = vi.fn(() =>
      Promise.resolve(
        jsonResponse({ code: 429, msg: 'too many requests' }, 429, { 'retry-after': '12' })
      )
    );
    const adapter = new NeteaseSourceAdapter({ fetchImpl: fetchMock as unknown as typeof fetch });
    let caught: unknown;
    try {
      await adapter.fetchLikesSince(makeAccount(null), null);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(RateLimitedError);
    expect((caught as RateLimitedError).retryAfterMs).toBe(12_000);
  });

  it('遇 401/301 抛脱敏 AuthExpiredError 且绝不泄露 cookie', async () => {
    const fetchMock = vi.fn(() =>
      Promise.resolve(jsonResponse({ code: 301, message: `bad cookie ${SECRET_COOKIE}` }, 401))
    );
    const adapter = new NeteaseSourceAdapter({ fetchImpl: fetchMock as unknown as typeof fetch });
    let caught: unknown;
    try {
      await adapter.fetchLikesSince(makeAccount(null), null);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(AuthExpiredError);
    expect((caught as AuthExpiredError).message).not.toContain(SECRET_COOKIE);
  });

  it('响应体读取超时抛出 UPSTREAM_TIMEOUT', async () => {
    const fetchMock = vi.fn((_input: string | URL | Request, init?: RequestInit) => {
      const signal = init?.signal;
      return Promise.resolve({
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'application/json' }),
        text: () =>
          new Promise<string>((_resolve, reject) => {
            signal?.addEventListener('abort', () => {
              const abortErr = new Error('aborted');
              abortErr.name = 'AbortError';
              reject(abortErr);
            });
          })
      } as Response);
    });

    const adapter = new NeteaseSourceAdapter({
      fetchImpl: fetchMock as unknown as typeof fetch,
      requestTimeoutMs: 30
    });
    let caught: unknown;
    try {
      await adapter.fetchLikesSince(makeAccount(null), null);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(DomainError);
    expect((caught as DomainError).code).toBe('UPSTREAM_TIMEOUT');
  });

  it('fetchAllLikesPaged 空页/越界页不死循环并准确返回 hasMore: false', async () => {
    const fetchMock = vi.fn((input: string | URL | Request) => {
      const url = toUrl(input);
      if (url.pathname === '/likelist') {
        return Promise.resolve(jsonResponse({ code: 200, ids: [2, 1] }));
      }
      if (url.pathname === '/user/playlist') {
        return Promise.resolve(
          jsonResponse({
            code: 200,
            playlist: [{ id: 555, specialType: 5, userId: 123456789 }],
            more: false
          })
        );
      }
      if (url.pathname === '/playlist/track/all') {
        return Promise.resolve(jsonResponse({ code: 200, songs: [{ id: 2 }, { id: 1 }] }));
      }
      if (url.pathname === '/song/detail') {
        return Promise.resolve(
          jsonResponse({
            code: 200,
            songs: [
              { id: 2, name: '歌二', ar: [{ name: '甲' }], dt: 1000 },
              { id: 1, name: '歌一', ar: [{ name: '乙' }], dt: 1000 }
            ]
          })
        );
      }
      return Promise.resolve(jsonResponse({}, 404));
    });

    const adapter = new NeteaseSourceAdapter({
      fetchImpl: fetchMock as unknown as typeof fetch,
      pageSize: 10
    });
    const page1 = await adapter.fetchAllLikesPaged(makeAccount(), 1);
    expect(page1.items).toHaveLength(2);
    expect(page1.hasMore).toBe(false);
    expect(page1.nextCursor).toBeNull();

    const page2 = await adapter.fetchAllLikesPaged(makeAccount(), 2);
    expect(page2.items).toEqual([]);
    expect(page2.hasMore).toBe(false);
    expect(page2.nextCursor).toBeNull();
  });

  it('回归 #3：/login/status 返回非数字 data.code（如 "bad"）时抛 UPSTREAM_ERROR', async () => {
    const fetchMock = vi.fn(() =>
      Promise.resolve(
        jsonResponse({
          data: { code: 'bad', account: { id: 123456789 }, profile: { nickname: '异常' } }
        })
      )
    );
    const adapter = new NeteaseSourceAdapter({ fetchImpl: fetchMock as unknown as typeof fetch });
    let caught: unknown;
    try {
      await adapter.verifyCookie(SECRET_COOKIE, TEST_BRIDGE);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(DomainError);
    expect((caught as DomainError).code).toBe('UPSTREAM_ERROR');
  });

  it('回归 #4：畸形 ids 数组（如 [null, "bad", {}]）抛 UPSTREAM_ERROR 绝不建空基线', async () => {
    let malformed = true;
    const fetchMock = vi.fn((input: string | URL | Request) => {
      const url = toUrl(input);
      if (url.pathname === '/likelist') {
        return Promise.resolve(
          jsonResponse({ code: 200, ids: malformed ? [null, 'bad', {}] : [201, 200] })
        );
      }
      if (url.pathname === '/user/playlist') {
        return Promise.resolve(
          jsonResponse({
            code: 200,
            playlist: [{ id: 555, specialType: 5, userId: 123456789 }],
            more: false
          })
        );
      }
      if (url.pathname === '/playlist/track/all') {
        return Promise.resolve(jsonResponse({ code: 200, songs: [{ id: 201 }, { id: 200 }] }));
      }
      return Promise.resolve(jsonResponse({}, 404));
    });

    const adapter = new NeteaseSourceAdapter({ fetchImpl: fetchMock as unknown as typeof fetch });
    let caught: unknown;
    try {
      await adapter.fetchLikesSince(makeAccount(null), null);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(DomainError);
    expect((caught as DomainError).code).toBe('UPSTREAM_ERROR');

    malformed = false;
    const baseline = await adapter.fetchLikesSince(makeAccount(null), null);
    expect(baseline.items).toEqual([]);
    expect(baseline.nextCursor).toBeTruthy();
  });

  it('回归 #5：超过单轮扫描上限（1001 首新增）从最老一批推进，无重复且不漏第 1001 首', async () => {
    const initialCursor = serializeBaselineCursor('1', 1_700_000_000_000, ['1']);
    const allIds = Array.from({ length: 1002 }, (_, i) => 1002 - i); // [1002, 1001, ..., 2, 1]

    const fetchMock = vi.fn((input: string | URL | Request) => {
      const url = toUrl(input);
      if (url.pathname === '/likelist') {
        return Promise.resolve(jsonResponse({ code: 200, ids: allIds }));
      }
      if (url.pathname === '/user/playlist') {
        return Promise.resolve(
          jsonResponse({
            code: 200,
            playlist: [{ id: 555, specialType: 5, userId: 123456789 }],
            more: false
          })
        );
      }
      if (url.pathname === '/playlist/track/all') {
        const offset = Number(url.searchParams.get('offset') ?? '0');
        const limit = Number(url.searchParams.get('limit') ?? '500');
        return Promise.resolve(
          jsonResponse({ code: 200, songs: allIds.slice(offset, offset + limit).map((id) => ({ id })) })
        );
      }
      if (url.pathname === '/song/detail') {
        const reqIds = (url.searchParams.get('ids') ?? '').split(',').filter(Boolean);
        return Promise.resolve(
          jsonResponse({
            code: 200,
            songs: reqIds.map((id) => ({ id: Number(id), name: `歌-${id}`, ar: [{ name: 'A' }], dt: 1000 }))
          })
        );
      }
      return Promise.resolve(jsonResponse({}, 404));
    });

    const adapter = new NeteaseSourceAdapter({
      fetchImpl: fetchMock as unknown as typeof fetch,
      pageSize: 50,
      maxDeltaPages: 20
    });

    const round1 = await adapter.fetchLikesSince(makeAccount(initialCursor), initialCursor);
    expect(round1.items).toHaveLength(1000);
    expect(round1.hasMore).toBe(true);
    expect(round1.items[0]?.platformTrackId).toBe('1001');
    expect(round1.items[999]?.platformTrackId).toBe('2');

    const round2 = await adapter.fetchLikesSince(makeAccount(round1.nextCursor), round1.nextCursor);
    expect(round2.items).toHaveLength(1);
    expect(round2.hasMore).toBe(false);
    expect(round2.items[0]?.platformTrackId).toBe('1002');

    const collected = new Set([...round1.items, ...round2.items].map((i) => i.platformTrackId));
    expect(collected.size).toBe(1001);
    expect(collected.has('2')).toBe(true);
    expect(collected.has('1002')).toBe(true);
  });

  it('回归 #6：/song/detail 部分缺失时抛 UPSTREAM_ERROR 不推进锚点，恢复后补回', async () => {
    const initialCursor = serializeBaselineCursor('1', 1_700_000_000_000, ['1']);
    let dropMiddle = true;

    const fetchMock = vi.fn((input: string | URL | Request) => {
      const url = toUrl(input);
      if (url.pathname === '/likelist') {
        return Promise.resolve(jsonResponse({ code: 200, ids: [4, 3, 2, 1] }));
      }
      if (url.pathname === '/user/playlist') {
        return Promise.resolve(
          jsonResponse({
            code: 200,
            playlist: [{ id: 555, specialType: 5, userId: 123456789 }],
            more: false
          })
        );
      }
      if (url.pathname === '/playlist/track/all') {
        return Promise.resolve(
          jsonResponse({ code: 200, songs: [{ id: 4 }, { id: 3 }, { id: 2 }, { id: 1 }] })
        );
      }
      if (url.pathname === '/song/detail') {
        const reqIds = (url.searchParams.get('ids') ?? '').split(',').filter(Boolean);
        const filtered = dropMiddle ? reqIds.filter((id) => id !== '3') : reqIds;
        return Promise.resolve(
          jsonResponse({
            code: 200,
            songs: filtered.map((id) => ({ id: Number(id), name: `歌-${id}`, ar: [{ name: 'A' }], dt: 1000 }))
          })
        );
      }
      return Promise.resolve(jsonResponse({}, 404));
    });

    const adapter = new NeteaseSourceAdapter({ fetchImpl: fetchMock as unknown as typeof fetch });
    let caught: unknown;
    try {
      await adapter.fetchLikesSince(makeAccount(initialCursor), initialCursor);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(DomainError);
    expect((caught as DomainError).code).toBe('UPSTREAM_ERROR');

    dropMiddle = false;
    const recovered = await adapter.fetchLikesSince(makeAccount(initialCursor), initialCursor);
    expect(recovered.items.map((i) => i.platformTrackId)).toEqual(['4', '3', '2']);
  });

  it('回归 #7：/likelist 滞后 [4,2,1] 而歌单为 [4,3,2,1] 时按完整歌单顺序返回 [4,3]', async () => {
    const initialCursor = serializeBaselineCursor('2', 1_700_000_000_000, ['2', '1']);
    const fetchMock = vi.fn((input: string | URL | Request) => {
      const url = toUrl(input);
      if (url.pathname === '/likelist') {
        return Promise.resolve(jsonResponse({ code: 200, ids: [4, 2, 1] }));
      }
      if (url.pathname === '/user/playlist') {
        return Promise.resolve(
          jsonResponse({
            code: 200,
            playlist: [{ id: 555, specialType: 5, userId: 123456789 }],
            more: false
          })
        );
      }
      if (url.pathname === '/playlist/track/all') {
        return Promise.resolve(
          jsonResponse({ code: 200, songs: [{ id: 4 }, { id: 3 }, { id: 2 }, { id: 1 }] })
        );
      }
      if (url.pathname === '/song/detail') {
        const reqIds = (url.searchParams.get('ids') ?? '').split(',').filter(Boolean);
        return Promise.resolve(
          jsonResponse({
            code: 200,
            songs: reqIds.map((id) => ({ id: Number(id), name: `歌-${id}`, ar: [{ name: 'A' }], dt: 1000 }))
          })
        );
      }
      return Promise.resolve(jsonResponse({}, 404));
    });

    const adapter = new NeteaseSourceAdapter({ fetchImpl: fetchMock as unknown as typeof fetch });
    const result = await adapter.fetchLikesSince(makeAccount(initialCursor), initialCursor);
    expect(result.items.map((i) => i.platformTrackId)).toEqual(['4', '3']);
  });

  it('回归 #7b：歌单缺尾 [4,3,2] 而 /likelist 为 [4,3,2,1] 时尾部旧曲 1 不得前置，返回 [4,3]', async () => {
    const initialCursor = serializeBaselineCursor('2', 1_700_000_000_000, ['2', '1']);
    const fetchMock = vi.fn((input: string | URL | Request) => {
      const url = toUrl(input);
      if (url.pathname === '/likelist') {
        return Promise.resolve(jsonResponse({ code: 200, ids: [4, 3, 2, 1] }));
      }
      if (url.pathname === '/user/playlist') {
        return Promise.resolve(
          jsonResponse({
            code: 200,
            playlist: [{ id: 555, specialType: 5, userId: 123456789 }],
            more: false
          })
        );
      }
      if (url.pathname === '/playlist/track/all') {
        return Promise.resolve(jsonResponse({ code: 200, songs: [{ id: 4 }, { id: 3 }, { id: 2 }] }));
      }
      if (url.pathname === '/song/detail') {
        const reqIds = (url.searchParams.get('ids') ?? '').split(',').filter(Boolean);
        return Promise.resolve(
          jsonResponse({
            code: 200,
            songs: reqIds.map((id) => ({ id: Number(id), name: `歌-${id}`, ar: [{ name: 'A' }], dt: 1000 }))
          })
        );
      }
      return Promise.resolve(jsonResponse({}, 404));
    });

    const adapter = new NeteaseSourceAdapter({ fetchImpl: fetchMock as unknown as typeof fetch });
    const result = await adapter.fetchLikesSince(makeAccount(initialCursor), initialCursor);
    expect(result.items.map((i) => i.platformTrackId)).toEqual(['4', '3']);
  });

  it('回归 #7c：头尾同时缺失（likelist=[5,4,2,1], playlist=[4,3,2]）返回 [5,4,3]', async () => {
    const initialCursor = serializeBaselineCursor('2', 1_700_000_000_000, ['2', '1']);
    const fetchMock = vi.fn((input: string | URL | Request) => {
      const url = toUrl(input);
      if (url.pathname === '/likelist') {
        return Promise.resolve(jsonResponse({ code: 200, ids: [5, 4, 2, 1] }));
      }
      if (url.pathname === '/user/playlist') {
        return Promise.resolve(
          jsonResponse({
            code: 200,
            playlist: [{ id: 555, specialType: 5, userId: 123456789 }],
            more: false
          })
        );
      }
      if (url.pathname === '/playlist/track/all') {
        return Promise.resolve(jsonResponse({ code: 200, songs: [{ id: 4 }, { id: 3 }, { id: 2 }] }));
      }
      if (url.pathname === '/song/detail') {
        const reqIds = (url.searchParams.get('ids') ?? '').split(',').filter(Boolean);
        return Promise.resolve(
          jsonResponse({
            code: 200,
            songs: reqIds.map((id) => ({ id: Number(id), name: `歌-${id}`, ar: [{ name: 'A' }], dt: 1000 }))
          })
        );
      }
      return Promise.resolve(jsonResponse({}, 404));
    });

    const adapter = new NeteaseSourceAdapter({ fetchImpl: fetchMock as unknown as typeof fetch });
    const result = await adapter.fetchLikesSince(makeAccount(initialCursor), initialCursor);
    expect(result.items.map((i) => i.platformTrackId)).toEqual(['5', '4', '3']);
  });

  it('回归 #7d：无交集且歌单含旧锚点（anchor=[2,1], playlist=[2,1], likelist=[4,3]）返回 [4,3]', async () => {
    const initialCursor = serializeBaselineCursor('2', 1_700_000_000_000, ['2', '1']);
    const fetchMock = vi.fn((input: string | URL | Request) => {
      const url = toUrl(input);
      if (url.pathname === '/likelist') {
        return Promise.resolve(jsonResponse({ code: 200, ids: [4, 3] }));
      }
      if (url.pathname === '/user/playlist') {
        return Promise.resolve(
          jsonResponse({
            code: 200,
            playlist: [{ id: 555, specialType: 5, userId: 123456789 }],
            more: false
          })
        );
      }
      if (url.pathname === '/playlist/track/all') {
        return Promise.resolve(jsonResponse({ code: 200, songs: [{ id: 2 }, { id: 1 }] }));
      }
      if (url.pathname === '/song/detail') {
        const reqIds = (url.searchParams.get('ids') ?? '').split(',').filter(Boolean);
        return Promise.resolve(
          jsonResponse({
            code: 200,
            songs: reqIds.map((id) => ({ id: Number(id), name: `歌-${id}`, ar: [{ name: 'A' }], dt: 1000 }))
          })
        );
      }
      return Promise.resolve(jsonResponse({}, 404));
    });

    const adapter = new NeteaseSourceAdapter({ fetchImpl: fetchMock as unknown as typeof fetch });
    const result = await adapter.fetchLikesSince(makeAccount(initialCursor), initialCursor);
    expect(result.items.map((i) => i.platformTrackId)).toEqual(['4', '3']);
  });

  it('回归 #7e：无交集且 /likelist 含旧锚点（anchor=[2,1], likelist=[2,1], playlist=[4,3]）返回 [4,3]', async () => {
    const initialCursor = serializeBaselineCursor('2', 1_700_000_000_000, ['2', '1']);
    const fetchMock = vi.fn((input: string | URL | Request) => {
      const url = toUrl(input);
      if (url.pathname === '/likelist') {
        return Promise.resolve(jsonResponse({ code: 200, ids: [2, 1] }));
      }
      if (url.pathname === '/user/playlist') {
        return Promise.resolve(
          jsonResponse({
            code: 200,
            playlist: [{ id: 555, specialType: 5, userId: 123456789 }],
            more: false
          })
        );
      }
      if (url.pathname === '/playlist/track/all') {
        return Promise.resolve(jsonResponse({ code: 200, songs: [{ id: 4 }, { id: 3 }] }));
      }
      if (url.pathname === '/song/detail') {
        const reqIds = (url.searchParams.get('ids') ?? '').split(',').filter(Boolean);
        return Promise.resolve(
          jsonResponse({
            code: 200,
            songs: reqIds.map((id) => ({ id: Number(id), name: `歌-${id}`, ar: [{ name: 'A' }], dt: 1000 }))
          })
        );
      }
      return Promise.resolve(jsonResponse({}, 404));
    });

    const adapter = new NeteaseSourceAdapter({ fetchImpl: fetchMock as unknown as typeof fetch });
    const result = await adapter.fetchLikesSince(makeAccount(initialCursor), initialCursor);
    expect(result.items.map((i) => i.platformTrackId)).toEqual(['4', '3']);
  });

  it('首次建基线 fetchLikesSince(null) 仅拉取单页 Top 20 锚点窗口，不分页拉取全量歌单', async () => {
    const allIds = Array.from({ length: 1200 }, (_, i) => 1200 - i);
    const playlistRequests: Array<{ limit: string | null; offset: string | null }> = [];
    const fetchMock = vi.fn((input: string | URL | Request) => {
      const url = toUrl(input);
      if (url.pathname === '/likelist') {
        return Promise.resolve(jsonResponse({ code: 200, ids: allIds }));
      }
      if (url.pathname === '/user/playlist') {
        return Promise.resolve(
          jsonResponse({
            code: 200,
            playlist: [{ id: 555, specialType: 5, userId: 123456789 }],
            more: false
          })
        );
      }
      if (url.pathname === '/playlist/track/all') {
        const limit = url.searchParams.get('limit');
        const offset = url.searchParams.get('offset');
        playlistRequests.push({ limit, offset });
        const start = Number(offset ?? '0');
        const size = Number(limit ?? '500');
        return Promise.resolve(
          jsonResponse({ code: 200, songs: allIds.slice(start, start + size).map((id) => ({ id })) })
        );
      }
      return Promise.resolve(jsonResponse({}, 404));
    });

    const adapter = new NeteaseSourceAdapter({ fetchImpl: fetchMock as unknown as typeof fetch });
    const baseline = await adapter.fetchLikesSince(makeAccount(null), null);

    expect(playlistRequests).toEqual([{ limit: '20', offset: '0' }]);
    expect(baseline.items).toEqual([]);
    expect(baseline.hasMore).toBe(false);
    const parsed = JSON.parse(baseline.nextCursor ?? '{}') as {
      anchorTrackId: string;
      anchorTrackIds: string[];
    };
    expect(parsed.anchorTrackId).toBe('1200');
    expect(parsed.anchorTrackIds).toHaveLength(20);
  });
});
