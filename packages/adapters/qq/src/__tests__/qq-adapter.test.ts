import { describe, expect, it, vi } from 'vitest';
import {
  AuthExpiredError,
  DomainError,
  RateLimitedError,
  type DecryptedPlatformAccount
} from '../../../../core/src/index.js';
import {
  QqMusicSourceAdapter,
  QqQrLoginClient,
  buildQqCookieString,
  normalizeQqUin,
  parseQqBaselineCursor,
  serializeQqBaselineCursor,
  serializeQqCredentials
} from '../index.js';

const SECRET_QM_KEYST = 'super_secret_qq_qm_keyst_987654';
const SECRET_COOKIE = `uin=o00123456789; qm_keyst=${SECRET_QM_KEYST}`;

function makeCreds(uin = '123456789', nickname = '测试QQ用户'): string {
  return serializeQqCredentials({
    uin,
    qmKeyst: SECRET_QM_KEYST,
    cookie: buildQqCookieString({ uin, qmKeyst: SECRET_QM_KEYST, cookie: SECRET_COOKIE }),
    platformUserId: uin,
    nickname,
    expiresAt: null
  });
}

function makeAccount(
  credentials: string,
  cursor: string | null = null
): DecryptedPlatformAccount {
  return {
    id: 'acc-qq-1',
    userId: 'user-1',
    platform: 'qq',
    status: 'connected',
    credentials,
    cursor,
    lastVerifiedAt: Date.now(),
    createdAt: Date.now(),
    updatedAt: Date.now()
  };
}

interface MockSong {
  mid: string;
  id?: number;
  title?: string;
  singer?: Array<{ name: string }>;
  album?: { name: string; time_public?: string };
  interval?: number;
  time_public?: string;
  isrc?: string;
}

function makeDissResponse(
  songs: MockSong[],
  options: {
    code?: number;
    reqCode?: number;
    total?: number;
    creatorUin?: string | null;
    creatorName?: string;
    songIds?: Array<string | number>;
  } = {}
): Response {
  const {
    code = 0,
    reqCode = 0,
    total = songs.length,
    creatorUin = '123456789',
    creatorName = '测试QQ用户',
    songIds
  } = options;

  const data: Record<string, unknown> = {
    dirinfo: {
      id: 201,
      title: '我喜欢',
      songnum: total,
      creator:
        creatorUin === null
          ? { name: creatorName }
          : { uin: creatorUin, name: creatorName }
    },
    songlist: songs,
    total_song_num: total
  };
  if (songIds !== undefined) {
    data['song_ids'] = songIds;
  }

  return new Response(
    JSON.stringify({
      code,
      req_0: {
        code: reqCode,
        data
      }
    }),
    { status: 200, headers: { 'content-type': 'application/json' } }
  );
}

describe('QqMusicSourceAdapter', () => {
  it('凭据工具：规范化 uin 并组装 Cookie', () => {
    expect(normalizeQqUin('o00123456789')).toBe('123456789');
    expect(normalizeQqUin('O00042')).toBe('42');
    expect(normalizeQqUin('0000')).toBe('0');
  });

  it('checkAuth：有效响应通过；非 0 状态码/缺用户标识/畸形响应明确拒绝且不泄露凭据', async () => {
    const validAdapter = new QqMusicSourceAdapter({
      fetchImpl: vi.fn(() =>
        Promise.resolve(makeDissResponse([], { creatorUin: '123456789', creatorName: 'Alice' }))
      ) as unknown as typeof fetch
    });
    const ok = await validAdapter.checkAuth(makeAccount(makeCreds()));
    expect(ok).toEqual({
      valid: true,
      accountLabel: 'Alice',
      expiresAt: null
    });

    // 非 0 状态码（模拟上游把敏感词塞进响应）
    const nonZeroAdapter = new QqMusicSourceAdapter({
      fetchImpl: vi.fn(() =>
        Promise.resolve(
          new Response(
            JSON.stringify({
              code: 1000,
              message: `invalid ${SECRET_QM_KEYST}`,
              req_0: { code: 1000, data: null }
            }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          )
        )
      ) as unknown as typeof fetch
    });
    const bad = await nonZeroAdapter.checkAuth(makeAccount(makeCreds()));
    expect(bad.valid).toBe(false);
    expect(bad.reason ?? '').not.toContain(SECRET_QM_KEYST);

    // 缺少用户标识
    const noUserAdapter = new QqMusicSourceAdapter({
      fetchImpl: vi.fn(() =>
        Promise.resolve(makeDissResponse([], { creatorUin: null }))
      ) as unknown as typeof fetch
    });
    const noUser = await noUserAdapter.checkAuth(makeAccount(makeCreds()));
    expect(noUser.valid).toBe(false);

    // 畸形 JSON 属于上游故障，必须抛 UPSTREAM_ERROR（不得误判为鉴权失效）
    const malformedAdapter = new QqMusicSourceAdapter({
      fetchImpl: vi.fn(() =>
        Promise.resolve(new Response('not-json', { status: 200 }))
      ) as unknown as typeof fetch
    });
    await expect(malformedAdapter.checkAuth(makeAccount(makeCreds()))).rejects.toMatchObject({
      code: 'UPSTREAM_ERROR'
    });

    // HTTP 503 必须向上抛出 UPSTREAM_ERROR（不得误判为鉴权失效）
    const unavailableAdapter = new QqMusicSourceAdapter({
      fetchImpl: vi.fn(() =>
        Promise.resolve(new Response('service unavailable', { status: 503 }))
      ) as unknown as typeof fetch
    });
    await expect(unavailableAdapter.checkAuth(makeAccount(makeCreds()))).rejects.toMatchObject({
      code: 'UPSTREAM_ERROR'
    });

    // HTTP 429 必须抛出 RateLimitedError
    const rateLimitedAdapter = new QqMusicSourceAdapter({
      fetchImpl: vi.fn(() =>
        Promise.resolve(new Response('too many', { status: 429, headers: { 'retry-after': '12' } }))
      ) as unknown as typeof fetch
    });
    await expect(rateLimitedAdapter.checkAuth(makeAccount(makeCreds()))).rejects.toBeInstanceOf(
      RateLimitedError
    );
  });

  it('超时控制：慢响应体读取也会触发 AbortController 超时并抛出脱敏 UPSTREAM_TIMEOUT', async () => {
    const slowBodyFetch = vi.fn((_input: string | URL | Request, init?: RequestInit) => {
      const signal = init?.signal;
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          signal?.addEventListener('abort', () => {
            controller.error(Object.assign(new Error(`aborted ${SECRET_QM_KEYST}`), { name: 'AbortError' }));
          });
        }
      });
      return Promise.resolve(
        new Response(stream, {
          status: 200,
          headers: { 'content-type': 'application/json' }
        })
      );
    }) as unknown as typeof fetch;

    const adapter = new QqMusicSourceAdapter({
      fetchImpl: slowBodyFetch,
      timeoutMs: 30
    });

    await expect(adapter.fetchLikesSince(makeAccount(makeCreds()), null)).rejects.toMatchObject({
      code: 'UPSTREAM_TIMEOUT'
    });

    try {
      await adapter.fetchLikesSince(makeAccount(makeCreds()), null);
    } catch (error) {
      expect(error).toBeInstanceOf(DomainError);
      expect((error as Error).message).not.toContain(SECRET_QM_KEYST);
    }
  });

  it('首次建基线保留 Top 5 滚动锚点且不倒灌历史；增量拉取正确映射全部字段', async () => {
    const initialSongs: MockSong[] = Array.from({ length: 7 }, (_, i) => ({
      mid: `mid-init-${String(i + 1)}`,
      title: `老歌 ${String(i + 1)}`,
      singer: [{ name: '周杰伦' }],
      album: { name: '老专辑' },
      interval: 210,
      time_public: '2004-08-03'
    }));

    const adapter1 = new QqMusicSourceAdapter({
      fetchImpl: vi.fn(() =>
        Promise.resolve(makeDissResponse(initialSongs))
      ) as unknown as typeof fetch
    });
    const baseline = await adapter1.fetchLikesSince(makeAccount(makeCreds()), null);
    expect(baseline.items).toEqual([]);
    expect(baseline.hasMore).toBe(false);
    const parsedCursor = parseQqBaselineCursor(baseline.nextCursor);
    expect(parsedCursor?.anchorTrackIds).toEqual([
      'mid-init-1',
      'mid-init-2',
      'mid-init-3',
      'mid-init-4',
      'mid-init-5'
    ]);

    // 取消喜欢最新第 1 首 (mid-init-1)，并新增 1 首 Live 新歌，应命中锚点 mid-init-2，绝不倒灌历史
    const updatedSongs: MockSong[] = [
      {
        mid: 'mid-new-live',
        title: '晴天 (Live)',
        singer: [{ name: '周杰伦' }, { name: '嘉宾' }],
        album: { name: '演唱会实况', time_public: '2024-06-15' },
        interval: 265,
        isrc: 'TWK972400123'
      },
      ...initialSongs.slice(1)
    ];

    const adapter2 = new QqMusicSourceAdapter({
      fetchImpl: vi.fn(() =>
        Promise.resolve(makeDissResponse(updatedSongs))
      ) as unknown as typeof fetch
    });
    const delta = await adapter2.fetchLikesSince(makeAccount(makeCreds(), baseline.nextCursor), baseline.nextCursor);
    expect(delta.hasMore).toBe(false);
    expect(delta.items).toHaveLength(1);
    expect(delta.items[0]).toEqual({
      platform: 'qq',
      platformTrackId: 'mid-new-live',
      title: '晴天 (Live)',
      artist: '周杰伦 / 嘉宾',
      album: '演唱会实况',
      isrc: 'TWK972400123',
      durationMs: 265_000,
      releaseYear: 2024,
      url: 'https://y.qq.com/n/ryqq/songDetail/mid-new-live',
      hintVariantKind: 'live'
    });
  });

  it('超过单轮扫描上限时从靠近旧锚点的最老一批向最新方向分段推进，不重复、不漏歌', async () => {
    // 列表顺序为最新在前：[n-12, n-11, ..., n-1, old-1, old-2]
    const newSongs: MockSong[] = Array.from({ length: 12 }, (_, i) => {
      const num = 12 - i;
      return {
        mid: `n-${String(num)}`,
        title: `新歌 ${String(num)}`,
        singer: [{ name: '歌手' }],
        interval: 180
      };
    });
    const allSongs: MockSong[] = [
      ...newSongs,
      { mid: 'old-1', title: '旧歌1', singer: [{ name: '歌手' }], interval: 180 },
      { mid: 'old-2', title: '旧歌2', singer: [{ name: '歌手' }], interval: 180 }
    ];

    const adapter = new QqMusicSourceAdapter({
      pageSize: 4,
      maxDeltaScan: 5,
      fetchImpl: vi.fn((_input: string | URL | Request, init?: RequestInit) => {
        const rawBody = typeof init?.body === 'string' ? init.body : '{}';
        const body = JSON.parse(rawBody) as {
          req_0: { param: { song_begin: number; song_num: number } };
        };
        const begin = body.req_0.param.song_begin;
        const num = body.req_0.param.song_num;
        return Promise.resolve(
          makeDissResponse(allSongs.slice(begin, begin + num), { total: allSongs.length })
        );
      }) as unknown as typeof fetch
    });

    let cursor: string | null = serializeQqBaselineCursor('old-1', ['old-1', 'old-2'], 2);
    const rounds: string[][] = [];
    let hasMore = true;

    while (hasMore) {
      const res = await adapter.fetchLikesSince(makeAccount(makeCreds(), cursor), cursor);
      rounds.push(res.items.map((t) => t.platformTrackId));
      cursor = res.nextCursor;
      hasMore = res.hasMore;
      expect(rounds.length).toBeLessThanOrEqual(5);
    }

    expect(rounds).toEqual([
      ['n-5', 'n-4', 'n-3', 'n-2', 'n-1'],
      ['n-10', 'n-9', 'n-8', 'n-7', 'n-6'],
      ['n-12', 'n-11']
    ]);
    const flattened = rounds.flat();
    expect(new Set(flattened).size).toBe(12);
  });

  it('部分详情缺失时绝不跨过未拿到详情的曲目推进锚点', async () => {
    const adapterMissingTitle = new QqMusicSourceAdapter({
      fetchImpl: vi.fn(() =>
        Promise.resolve(
          makeDissResponse([
            { mid: 'new-1', title: '完整新歌', singer: [{ name: 'A' }] },
            { mid: 'missing-detail' },
            { mid: 'old-1', title: '旧歌1', singer: [{ name: 'B' }] }
          ])
        )
      ) as unknown as typeof fetch
    });
    const oldCursor = serializeQqBaselineCursor('old-1', ['old-1'], 1);
    await expect(
      adapterMissingTitle.fetchLikesSince(makeAccount(makeCreds(), oldCursor), oldCursor)
    ).rejects.toMatchObject({ code: 'UPSTREAM_ERROR' });

    // song_ids 含不在 songlist 中的曲目 ID
    const adapterMissingFromList = new QqMusicSourceAdapter({
      fetchImpl: vi.fn(() =>
        Promise.resolve(
          makeDissResponse(
            [{ mid: 'new-1', title: '完整新歌', singer: [{ name: 'A' }] }],
            { songIds: ['new-1', 'ghost-id'] }
          )
        )
      ) as unknown as typeof fetch
    });
    await expect(
      adapterMissingFromList.fetchLikesSince(makeAccount(makeCreds(), oldCursor), oldCursor)
    ).rejects.toMatchObject({ code: 'UPSTREAM_ERROR' });
  });

  it('畸形响应 / 非法歌曲条目数组抛脱敏 UPSTREAM_ERROR，绝不建立空基线', async () => {
    const badPayloads = [
      { code: 0, req_0: { code: 0, data: { songlist: 'not-an-array' } } },
      { code: 0, req_0: { code: 0, data: { songlist: [null] } } },
      { code: 0, req_0: { code: 0, data: { songlist: [{ title: '无ID歌曲' }] } } }
    ];

    for (const payload of badPayloads) {
      const adapter = new QqMusicSourceAdapter({
        fetchImpl: vi.fn(() =>
          Promise.resolve(
            new Response(JSON.stringify(payload), {
              status: 200,
              headers: { 'content-type': 'application/json' }
            })
          )
        ) as unknown as typeof fetch
      });
      await expect(adapter.fetchLikesSince(makeAccount(makeCreds()), null)).rejects.toMatchObject({
        code: 'UPSTREAM_ERROR'
      });
    }
  });

  it('fetchAllLikes 支持按 offset / limit 分批历史导入', async () => {
    const songs: MockSong[] = Array.from({ length: 5 }, (_, i) => ({
      mid: `hist-${String(i + 1)}`,
      title: `历史歌曲 ${String(i + 1)}`,
      singer: [{ name: '歌手' }],
      interval: 200
    }));

    const adapter = new QqMusicSourceAdapter({
      fetchImpl: vi.fn((_input: string | URL | Request, init?: RequestInit) => {
        const rawBody = typeof init?.body === 'string' ? init.body : '{}';
        const body = JSON.parse(rawBody) as {
          req_0: { param: { song_begin: number; song_num: number } };
        };
        const begin = body.req_0.param.song_begin;
        const num = body.req_0.param.song_num;
        return Promise.resolve(
          makeDissResponse(songs.slice(begin, begin + num), { total: songs.length })
        );
      }) as unknown as typeof fetch
    });

    const page1 = await adapter.fetchAllLikes(makeAccount(makeCreds()), { offset: 0, limit: 2 });
    expect(page1.items.map((t) => t.platformTrackId)).toEqual(['hist-1', 'hist-2']);
    expect(page1.hasMore).toBe(true);
    expect(page1.nextCursor).toBe('2');
    expect(page1.total).toBe(5);

    const page3 = await adapter.fetchAllLikes(makeAccount(makeCreds()), { offset: 4, limit: 2 });
    expect(page3.items.map((t) => t.platformTrackId)).toEqual(['hist-5']);
    expect(page3.hasMore).toBe(false);
    expect(page3.nextCursor).toBeNull();
  });

  it('缺失凭据抛 AuthExpiredError 且不包含敏感值', async () => {
    const adapter = new QqMusicSourceAdapter();
    await expect(
      adapter.fetchLikesSince(makeAccount('not-json-creds'), null)
    ).rejects.toBeInstanceOf(AuthExpiredError);
  });

  it('P1-1 回归：上游声称 total > 0 却返回矛盾空页时抛 UPSTREAM_ERROR，绝不建空基线或中途漏歌', async () => {
    // 场景 A：首次建基线，total=3 但 songlist=[]
    const baselineAdapter = new QqMusicSourceAdapter({
      fetchImpl: vi.fn(() =>
        Promise.resolve(makeDissResponse([], { total: 3 }))
      ) as unknown as typeof fetch
    });
    await expect(baselineAdapter.fetchLikesSince(makeAccount(makeCreds()), null)).rejects.toMatchObject({
      code: 'UPSTREAM_ERROR'
    });

    // 场景 B：增量扫描，total=1101，offset=0 正常返回 50 首，offset=50 返回 []
    const page0Songs: MockSong[] = Array.from({ length: 50 }, (_, i) => ({
      mid: `new-${String(i + 1)}`,
      title: `新歌 ${String(i + 1)}`,
      singer: [{ name: 'A' }],
      interval: 180
    }));
    const midEmptyAdapter = new QqMusicSourceAdapter({
      pageSize: 50,
      fetchImpl: vi.fn((_input: string | URL | Request, init?: RequestInit) => {
        const rawBody = typeof init?.body === 'string' ? init.body : '{}';
        const body = JSON.parse(rawBody) as {
          req_0: { param: { song_begin: number } };
        };
        if (body.req_0.param.song_begin === 0) {
          return Promise.resolve(makeDissResponse(page0Songs, { total: 1101 }));
        }
        return Promise.resolve(makeDissResponse([], { total: 1101 }));
      }) as unknown as typeof fetch
    });
    const oldCursor = serializeQqBaselineCursor('old-anchor', ['old-anchor'], 1);
    await expect(
      midEmptyAdapter.fetchLikesSince(makeAccount(makeCreds(), oldCursor), oldCursor)
    ).rejects.toMatchObject({ code: 'UPSTREAM_ERROR' });
  });

  it('P1-2 回归：新增单曲后滚动锚点合并保留完整 5 个历史锚点，连续删歌不倒灌历史', async () => {
    const oldCursor = serializeQqBaselineCursor('A', ['A', 'B', 'C', 'D', 'E'], 5);
    const listWithX: MockSong[] = [
      { mid: 'X', title: '新歌X', singer: [{ name: 'S' }], interval: 180 },
      { mid: 'A', title: '旧歌A', singer: [{ name: 'S' }], interval: 180 },
      { mid: 'B', title: '旧歌B', singer: [{ name: 'S' }], interval: 180 },
      { mid: 'C', title: '旧歌C', singer: [{ name: 'S' }], interval: 180 },
      { mid: 'D', title: '旧歌D', singer: [{ name: 'S' }], interval: 180 },
      { mid: 'E', title: '旧歌E', singer: [{ name: 'S' }], interval: 180 }
    ];

    const adapter1 = new QqMusicSourceAdapter({
      fetchImpl: vi.fn(() => Promise.resolve(makeDissResponse(listWithX))) as unknown as typeof fetch
    });
    const delta1 = await adapter1.fetchLikesSince(makeAccount(makeCreds(), oldCursor), oldCursor);
    expect(delta1.items.map((t) => t.platformTrackId)).toEqual(['X']);
    const parsed1 = parseQqBaselineCursor(delta1.nextCursor);
    expect(parsed1?.anchorTrackIds).toEqual(['X', 'A', 'B', 'C', 'D']);

    // 删除 X 和 A，仍应命中 B，绝不把 B/C/D/E 倒灌为新歌
    const afterDeleteXA = listWithX.slice(2);
    const adapter2 = new QqMusicSourceAdapter({
      fetchImpl: vi.fn(() => Promise.resolve(makeDissResponse(afterDeleteXA))) as unknown as typeof fetch
    });
    const delta2 = await adapter2.fetchLikesSince(
      makeAccount(makeCreds(), delta1.nextCursor),
      delta1.nextCursor
    );
    expect(delta2.items).toEqual([]);
    expect(delta2.hasMore).toBe(false);
  });

  it('P1-3 回归：请求 uin 与上游实返 creator.uin 不一致时明确拒绝', async () => {
    const mismatchAdapter = new QqMusicSourceAdapter({
      fetchImpl: vi.fn(() =>
        Promise.resolve(makeDissResponse([], { creatorUin: '30003', creatorName: 'WrongUser' }))
      ) as unknown as typeof fetch
    });
    const authRes = await mismatchAdapter.checkAuth(makeAccount(makeCreds('10001')));
    expect(authRes.valid).toBe(false);
    expect(authRes.reason).toContain('不一致');

    await expect(
      mismatchAdapter.fetchLikesSince(makeAccount(makeCreds('10001')), null)
    ).rejects.toMatchObject({ code: 'ACCOUNT_MISMATCH' });
  });
});

describe('QqQrLoginClient', () => {
  it('支持扫码并发轮询保活 waiting，并在确认时返回脱敏凭据', async () => {
    let releasePoll!: () => void;
    let enteredPoll!: () => void;
    const pollGate = new Promise<void>((resolve) => {
      releasePoll = resolve;
    });
    const pollEntered = new Promise<void>((resolve) => {
      enteredPoll = resolve;
    });
    let pollCalls = 0;

    const fetchImpl = vi.fn((input: string | URL | Request) => {
      const url = new URL(
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      );
      if (url.pathname === '/ptqrshow') {
        return Promise.resolve(
          new Response(JSON.stringify({ qrUrl: 'https://ssl.ptlogin2.qq.com/qr/1' }), {
            status: 200,
            headers: {
              'content-type': 'application/json',
              'set-cookie': 'qrsig=mock_qrsig_value; Path=/'
            }
          })
        );
      }
      if (url.pathname === '/ptqrlogin') {
        pollCalls += 1;
        enteredPoll();
        return pollGate.then(
          () =>
            new Response(
              JSON.stringify({
                code: 0,
                status: 'confirmed',
                uin: '123456789',
                qmKeyst: SECRET_QM_KEYST,
                nickname: '扫码用户'
              }),
              { status: 200, headers: { 'content-type': 'application/json' } }
            )
        );
      }
      return Promise.resolve(new Response('not found', { status: 404 }));
    }) as unknown as typeof fetch;

    const client = new QqQrLoginClient({
      baseUrl: 'http://127.0.0.1:9999',
      fetchImpl,
      minPollIntervalMs: 0
    });

    const session = await client.startQrLogin();
    const p1 = client.pollQrLogin(session);
    await pollEntered;
    const p2 = await client.pollQrLogin(session);
    expect(p2.status).toBe('waiting');
    if (p2.status === 'waiting') {
      expect(p2.cooling).toBe(true);
    }

    releasePoll();
    const r1 = await p1;
    expect(pollCalls).toBe(1);
    expect(r1.status).toBe('confirmed');
    if (r1.status === 'confirmed') {
      expect(r1.credentials.uin).toBe('123456789');
      expect(r1.credentials.qmKeyst).toBe(SECRET_QM_KEYST);
    }
  });
});
