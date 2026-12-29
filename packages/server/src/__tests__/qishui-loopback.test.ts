import http from 'node:http';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AesGcmSecretCipher,
  AuthExpiredError,
  DEFAULT_SCHEDULER_INTERVAL_MS,
  DefaultTrackResolver,
  OpenSourceEntitlementGate,
  SqliteVaultStore,
  SyncPipeline,
  SyncScheduler,
  type TargetAdapter
} from '../../../core/src/index.js';
import {
  QishuiQrLoginClient,
  QishuiSourceAdapter,
  loadOrCreateQishuiDeviceIdentity,
  parseBaselineCursor,
  parseQishuiCredentials,
  serializeQishuiCredentials
} from '../../../adapters/qishui/src/index.js';
import { createServer } from '../server.js';

const MOCK_SESSION_ID = 'loopback_secret_session_42';

async function scan(app: ReturnType<typeof createServer>) {
  const start = await app.inject({ method: 'POST', url: '/v1/connections/qishui/qr/start' });
  const { sessionId } = start.json<{ sessionId: string }>();
  const response = await app.inject({ method: 'GET', url: `/v1/connections/qishui/qr/${sessionId}` });
  expect(response.statusCode).toBe(200);
  return response.json<unknown>();
}

interface MockTrack {
  id: string;
  name: string;
  artists: Array<{ name: string }>;
  album: { name: string };
  duration: number;
  isrc?: string;
}

describe('L3 离线回环：Mock 汽水 HTTP + 真实 Fastify + 临时 SQLite + SyncScheduler', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it('完整跑通 扫码 -> 建基线 -> 新增点赞 -> 调度器增量捕获 -> 分批导入历史，且无明文泄露/无残留定时器/耗时<50ms', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mp-qishui-loopback-'));
    tempDirs.push(dir);
    const dbPath = join(dir, 'vault.db');

    let likedTracks: MockTrack[] = [
      {
        id: 'old-2',
        name: '历史老歌二',
        artists: [{ name: '歌手乙' }],
        album: { name: '老专辑二' },
        duration: 210,
        isrc: 'CNB012400002'
      },
      {
        id: 'old-1',
        name: '历史老歌一',
        artists: [{ name: '歌手甲' }],
        album: { name: '老专辑一' },
        duration: 195,
        isrc: 'CNA012400001'
      }
    ];

    let collectionRequestCount = 0;
    const mockServer = http.createServer((req, res) => {
      const url = new URL(req.url ?? '/', `http://${req.headers.host ?? '127.0.0.1'}`);

      if (url.pathname === '/passport/web/get_qrcode/') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            message: 'success',
            data: {
              error_code: 0,
              token: 'loopback-qr-token',
              qrcode_index_url: `http://127.0.0.1/qr/loopback`,
              is_frontier: true
            }
          })
        );
        return;
      }

      if (url.pathname === '/passport/web/check_qrconnect/') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            message: 'success',
            data: {
              error_code: 0,
              status: 'confirmed',
              redirect_url: '/passport/callback?ok=1'
            }
          })
        );
        return;
      }

      if (url.pathname === '/passport/callback') {
        res.writeHead(302, {
          location: '/',
          'set-cookie': `sessionid=${MOCK_SESSION_ID}; Path=/; HttpOnly`
        });
        res.end();
        return;
      }

      if (url.pathname === '/') {
        // 真实汽水行为：终点返回 404，但上一步 Cookie 必须已捕获
        res.writeHead(404);
        res.end('Not Found');
        return;
      }

      if (url.pathname === '/luna/pc/me') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            status_code: 0,
            my_info: { id: '555666', nickname: '回环测试用户' }
          })
        );
        return;
      }

      if (url.pathname === '/luna/pc/user/collection/mixed') {
        collectionRequestCount += 1;
        const count = Number(url.searchParams.get('count') ?? '50');
        const cursor = url.searchParams.get('cursor') ?? '';
        const start = cursor ? Number(cursor) : 0;
        const slice = likedTracks.slice(start, start + count);
        const nextIdx = start + slice.length;
        const hasMore = nextIdx < likedTracks.length;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            status_code: 0,
            total_num: likedTracks.length,
            has_more: hasMore,
            next_cursor: hasMore ? String(nextIdx) : null,
            mixed_collections: slice.map((playable) => ({ playable }))
          })
        );
        return;
      }

      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => {
      mockServer.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = mockServer.address();
    if (!addr || typeof addr === 'string') {
      throw new Error('Failed to bind mock server');
    }
    const baseUrl = `http://127.0.0.1:${String(addr.port)}`;

    const cipher = AesGcmSecretCipher.fromBase64Key(
      Buffer.from('fedcba9876543210fedcba9876543210').toString('base64')
    );
    const vaultStore = new SqliteVaultStore({ dbPath, cipher });
    const trackResolver = new DefaultTrackResolver({ vaultStore });
    const entitlementGate = new OpenSourceEntitlementGate();

    const targetAdapter: TargetAdapter = {
      id: 'apple_music',
      checkAuth: vi.fn(() => Promise.resolve({ valid: true, accountLabel: 'AM', expiresAt: null })),
      searchCatalog: vi.fn((_acc, query: string) => {
        const matched = likedTracks.find(
          (t) =>
            (t.isrc && query.includes(t.isrc)) ||
            query.includes(t.name)
        );
        if (!matched) {
          return Promise.resolve([]);
        }
        return Promise.resolve([
          {
            platform: 'apple_music' as const,
            catalogTrackId: `am-${matched.id}`,
            title: matched.name,
            artist: matched.artists[0]?.name ?? '未知艺人',
            album: matched.album.name,
            releaseYear: 2024,
            isrc: matched.isrc ?? null,
            url: null,
            variantKind: 'original' as const
          }
        ]);
      }),
      addToLibrary: vi.fn((_acc, id: string) =>
        Promise.resolve({
          catalogTrackId: id,
          added: true,
          alreadyPresent: false
        })
      )
    };

    const syncPipeline = new SyncPipeline({
      vaultStore,
      trackResolver,
      entitlementGate,
      targetAdapters: { apple_music: targetAdapter }
    });

    vaultStore.saveAccount({
      userId: 'local-user',
      platform: 'apple_music',
      status: 'connected',
      plaintextCredentials: JSON.stringify({ token: 'am-loopback-token' })
    });

    const qishuiQrClient = new QishuiQrLoginClient({
      baseUrl,
      allowedRedirectHosts: ['127.0.0.1'],
      minPollIntervalMs: 0
    });
    const qishuiSourceAdapter = new QishuiSourceAdapter({ baseUrl });

    let virtualNow = Date.now();
    const scheduler = new SyncScheduler({
      vaultStore,
      syncPipeline,
      sourceAdapters: { qishui: qishuiSourceAdapter },
      targetPlatform: 'apple_music',
      now: () => virtualNow
    });

    const app = createServer({
      vaultStore,
      syncPipeline,
      sourceAdapters: { qishui: qishuiSourceAdapter },
      qishuiQrClient,
      qishuiSourceAdapter,
      syncScheduler: scheduler
    });

    try {
      await app.ready();
      const loopbackStart = performance.now();

      // 1. 启动扫码
      const startRes = await app.inject({
        method: 'POST',
        url: '/v1/connections/qishui/qr/start'
      });
      expect(startRes.statusCode).toBe(200);
      const startBody = startRes.json<{ sessionId: string; qrUrl: string }>();
      expect(startBody.sessionId).toBeTruthy();

      // 2. 轮询确认（捕获 302 -> 404 Cookie，加密落库，建立 baseline）
      const pollRes = await app.inject({
        method: 'GET',
        url: `/v1/connections/qishui/qr/${startBody.sessionId}`
      });
      expect(pollRes.statusCode).toBe(200);
      const pollRaw = pollRes.body;
      expect(pollRaw).not.toContain(MOCK_SESSION_ID);
      const pollBody = pollRes.json<{
        status: string;
        baselineEstablished: boolean;
        account: { status: string; cursor: string | null };
      }>();
      expect(pollBody.status).toBe('confirmed');
      expect(pollBody.baselineEstablished).toBe(true);
      expect(pollBody.account.cursor).toBeTruthy();

      // 验证落盘是 v1: 密文，不含明文 sessionid
      const listed = vaultStore.listAccounts('local-user');
      const qsRaw = listed.find((a) => a.platform === 'qishui');
      expect(qsRaw?.encryptedCredentials.startsWith('v1:')).toBe(true);
      expect(qsRaw?.encryptedCredentials).not.toContain(MOCK_SESSION_ID);

      // 基线建立后 Vault 尚无历史曲目
      expect(vaultStore.queryTracks({ userId: 'local-user' }).total).toBe(0);

      // 3. 无新增巡检 Perf：<= 2 次请求
      collectionRequestCount = 0;
      const noopStart = performance.now();
      const noopTick = await scheduler.tickSource('qishui');
      const noopElapsedMs = performance.now() - noopStart;
      expect(noopTick.status).toBe('completed');
      expect(noopTick.fetchedCount).toBe(0);
      const noopRequests = collectionRequestCount;
      expect(noopRequests).toBeLessThanOrEqual(2);

      // 4. 用户在汽水新点赞 1 首 -> 调度器增量捕获进入 Vault
      likedTracks = [
        {
          id: 'new-3',
          name: '新增点赞新歌',
          artists: [{ name: '歌手丙' }],
          album: { name: '新专辑' },
          duration: 230,
          isrc: 'CNC012400003'
        },
        ...likedTracks
      ];
      virtualNow += DEFAULT_SCHEDULER_INTERVAL_MS;
      const deltaStart = performance.now();
      const deltaTick = await scheduler.tickSource('qishui');
      const deltaElapsedMs = performance.now() - deltaStart;
      expect(deltaTick.status).toBe('completed');
      expect(deltaTick.fetchedCount).toBe(1);
      expect(vaultStore.queryTracks({ userId: 'local-user' }).total).toBe(1);

      // 5. 分批导入历史我喜欢
      const badImportRes = await app.inject({
        method: 'POST',
        url: '/v1/connections/qishui/import-history',
        payload: { page: 0, pageSize: 200 }
      });
      expect(badImportRes.statusCode).toBe(400);

      const importRes = await app.inject({
        method: 'POST',
        url: '/v1/connections/qishui/import-history',
        payload: { page: 1, pageSize: 2, targetPlatform: 'apple_music', cursor: '1' }
      });
      expect(importRes.statusCode).toBe(200);
      const importBody = importRes.json<{
        importedCount: number;
        hasMore: boolean;
      }>();
      expect(importBody.importedCount).toBe(2);
      expect(importBody.hasMore).toBe(false);
      expect(vaultStore.queryTracks({ userId: 'local-user' }).total).toBe(3);

      const elapsedMs = performance.now() - loopbackStart;
      console.log(
        `[perf] qishui-loopback: total=${elapsedMs.toFixed(2)}ms, noop=${noopElapsedMs.toFixed(2)}ms, delta=${deltaElapsedMs.toFixed(2)}ms, noopRequests=${String(noopRequests)}`
      );
      expect(noopElapsedMs).toBeLessThan(50);
      expect(deltaElapsedMs).toBeLessThan(50);
      expect(elapsedMs).toBeLessThan(200);

      // 6. A 已同步，B 在授权过期期间新增。扫码恢复后只能捕获一次 B。
      const account = () => vaultStore.getAccount('local-user', 'qishui');
      const cursorA = account()?.cursor ?? null;
      expect(parseBaselineCursor(cursorA)?.anchorTrackId).toBe('new-3');
      vi.spyOn(qishuiSourceAdapter, 'fetchLikesSince').mockRejectedValueOnce(
        new AuthExpiredError('qishui', '模拟授权过期')
      );
      virtualNow += DEFAULT_SCHEDULER_INTERVAL_MS;
      expect((await scheduler.tickSource('qishui')).status).toBe('auth_expired');
      expect(account()?.status).toBe('expired');
      expect(scheduler.getState('qishui')?.paused).toBe(true);
      const deliveries = vi.spyOn(targetAdapter, 'addToLibrary');
      likedTracks.unshift({
        id: 'pending-4',
        name: '待同步歌曲',
        artists: [{ name: '歌手丁' }],
        album: { name: '待同步专辑' },
        duration: 180,
        isrc: 'CND012400004'
      });
      collectionRequestCount = 0;
      expect.soft(await scan(app)).toMatchObject({
        status: 'confirmed',
        baselineEstablished: true,
        baselineWarning: null,
        account: { status: 'connected', cursor: cursorA }
      });
      expect.soft(account()?.cursor).toBe(cursorA);
      expect.soft(collectionRequestCount).toBe(0);
      expect(scheduler.getState('qishui')?.paused).toBe(false);
      expect.soft((await scheduler.tickSource('qishui')).fetchedCount).toBe(1);
      expect(parseBaselineCursor(account()?.cursor ?? null)?.anchorTrackId).toBe('pending-4');
      virtualNow += DEFAULT_SCHEDULER_INTERVAL_MS;
      expect((await scheduler.tickSource('qishui')).fetchedCount).toBe(0);
      expect.soft(vaultStore.queryTracks({ userId: 'local-user' }).total).toBe(4);
      expect(deliveries.mock.calls.filter(
        ([, id]) => id === 'am-pending-4'
      )).toHaveLength(1);

      // 7. 确认无残留定时器
      await scheduler.stop();
      expect(scheduler.getActiveTimerCount()).toBe(0);
    } finally {
      await scheduler.stop();
      await app.close();
      vaultStore.close();
      await new Promise<void>((resolve) => {
        mockServer.close(() => resolve());
      });
    }
  });

  it('首次扫码基线失败后可重试，迟到结果不覆盖同步进度', async () => {
    const vaultStore = new SqliteVaultStore({
      dbPath: ':memory:',
      cipher: AesGcmSecretCipher.fromBase64Key(Buffer.alloc(32, 1).toString('base64'))
    });
    const qishuiQrClient = new QishuiQrLoginClient({
      fetchImpl: () => Promise.resolve(Response.json({
        message: 'success', data: { error_code: 0, token: 'mock-token' }
      }))
    });
    const qishuiSourceAdapter = new QishuiSourceAdapter({ fetchImpl: vi.fn() });
    const app = createServer({
      vaultStore,
      syncPipeline: new SyncPipeline({
        vaultStore,
        trackResolver: new DefaultTrackResolver({ vaultStore }),
        entitlementGate: new OpenSourceEntitlementGate()
      }),
      qishuiQrClient,
      qishuiSourceAdapter
    });
    const credentials = {
      sessionId: MOCK_SESSION_ID,
      cookie: `sessionid=${MOCK_SESSION_ID}`,
      device: { deviceId: '1', installId: '2', aid: '386088' }
    };
    vi.spyOn(qishuiQrClient, 'pollQrLogin').mockResolvedValue({
      status: 'confirmed', message: '登录成功', credentials
    });
    vi.spyOn(qishuiSourceAdapter, 'fetchMe').mockResolvedValue({ userId: 'new-user', nickname: '' });
    const fetchLikes = vi.spyOn(qishuiSourceAdapter, 'fetchLikesSince')
      .mockRejectedValueOnce(new Error('模拟基线失败'))
      .mockImplementationOnce((account, cursor) => {
        expect(cursor).toBeNull();
        vaultStore.saveAccount({
          userId: account.userId,
          platform: 'qishui',
          status: 'connected',
          plaintextCredentials: account.credentials,
          cursor: 'newer',
          now: account.updatedAt
        });
        return Promise.resolve({ items: [], nextCursor: 'late', hasMore: false });
      });
    try {
      expect(await scan(app)).toMatchObject({
        status: 'confirmed', baselineEstablished: false, baselineWarning: '汽水基线拉取暂时失败，稍后会自动重试'
      });
      expect(parseBaselineCursor(vaultStore.getAccount('local-user', 'qishui')?.cursor ?? null)).toBeNull();
      expect(await scan(app)).toMatchObject({ baselineEstablished: true, account: { cursor: 'newer' } });
      expect(await scan(app)).toMatchObject({ baselineEstablished: true, account: { cursor: 'newer' } });
      expect(fetchLikes).toHaveBeenCalledTimes(2);
      expect(vaultStore.getAccount('local-user', 'qishui')?.cursor).toBe('newer');
    } finally {
      await app.close();
      vaultStore.close();
    }
  });

  it.each([
    { mode: 'qr', history: ['X', 'Y'] },
    { mode: 'qr', history: ['B', 'C', 'D'] },
    { mode: 'manual', history: ['X', 'Y'] },
    { mode: 'manual', history: ['B', 'C', 'D'] }
  ])('$mode 按真实身份迁移旧绑定，换号只建基线，失败保留原进度', async ({ mode, history }) => {
    const vaultStore = new SqliteVaultStore({
      dbPath: ':memory:',
      cipher: AesGcmSecretCipher.fromBase64Key(Buffer.alloc(32, 2).toString('base64'))
    });
    const credentials = {
      sessionId: 'fresh', cookie: 'sessionid=fresh',
      device: { deviceId: '1', installId: '2', aid: '386088' }
    };
    const qishuiQrClient = new QishuiQrLoginClient({
      fetchImpl: () => Promise.resolve(Response.json({
        message: 'success', data: { error_code: 0, token: 'mock-token' }
      }))
    });
    vi.spyOn(qishuiQrClient, 'pollQrLogin').mockResolvedValue({
      status: 'confirmed', message: '登录成功', credentials
    });
    let legacyStatus = 401;
    let currentId = 'old';
    let collectionStatus = 503;
    let collections = 0;
    const qishuiSourceAdapter = new QishuiSourceAdapter({
      fetchImpl: (input, init) => {
        const url = new URL(input instanceof Request ? input.url : input);
        if (url.pathname.endsWith('/me')) {
          const legacy = new Headers(init?.headers).get('cookie') === 'sessionid=legacy';
          return Promise.resolve(Response.json({
            status_code: 0, my_info: { id: legacy ? 'old' : currentId, nickname: '相同昵称' }
          }, { status: legacy ? legacyStatus : 200 }));
        }
        collections++;
        return Promise.resolve(Response.json({
          status_code: 0, has_more: false,
          mixed_collections: history.map(id => ({
            playable: { id, name: id, artists: [{ name: '歌手' }] }
          }))
        }, { status: collectionStatus }));
      }
    });
    const app = createServer({
      vaultStore, qishuiSourceAdapter, qishuiQrClient,
      syncPipeline: new SyncPipeline({
        vaultStore, trackResolver: new DefaultTrackResolver({ vaultStore }),
        entitlementGate: new OpenSourceEntitlementGate()
      })
    });
    const connect = async () => {
      if (mode === 'qr') return (await scan(app) as { status: string }).status;
      const result = await app.inject({
        method: 'POST', url: '/v1/connections/qishui', payload: { cookie: credentials.cookie }
      });
      return result.statusCode;
    };
    const read = () => vaultStore.getAccount('local-user', 'qishui');
    try {
      vaultStore.saveAccount({
        userId: 'local-user', platform: 'qishui', status: 'expired',
        plaintextCredentials: serializeQishuiCredentials({
          ...credentials, sessionId: 'legacy', cookie: 'sessionid=legacy'
        }),
        cursor: JSON.stringify({ mode: 'baseline', anchorTrackId: 'A',
          anchorTrackIds: ['A', 'B', 'C'], establishedAt: 1 })
      });
      const original = read();
      if (mode === 'qr') {
        const start = await app.inject({ method: 'POST', url: '/v1/connections/qishui/qr/start' });
        const { sessionId } = start.json<{ sessionId: string }>();
        const conflictRes = await app.inject({ method: 'GET', url: `/v1/connections/qishui/qr/${sessionId}` });
        expect(conflictRes.statusCode).toBe(409);
        const body = conflictRes.json<{ error: { code: string; recoveryToken?: string } }>();
        expect(body.error.code).toBe('ACCOUNT_IDENTITY_UNVERIFIED');
        expect(typeof body.error.recoveryToken).toBe('string');
        expect(conflictRes.body).not.toContain('fresh');
        expect(conflictRes.body).not.toContain('legacy');
      } else {
        expect(await connect()).toBe(409);
      }
      expect(read()).toEqual(original);
      legacyStatus = 503;
      expect(await connect()).toBe(mode === 'qr' ? 'failed' : 502);
      expect(read()).toEqual(original);
      legacyStatus = 200;
      expect(await connect()).toBe(mode === 'qr' ? 'confirmed' : 200);
      const renewed = read();
      expect(renewed?.cursor).toBe(original?.cursor);
      expect(parseQishuiCredentials(renewed?.credentials ?? '')?.platformUserId).toBe('old');
      expect(collections).toBe(0);

      currentId = '';
      expect(await connect()).toBe(mode === 'qr' ? 'failed' : 401);
      expect(read()).toEqual(renewed);
      currentId = 'new';
      expect(await connect()).toBe(mode === 'qr' ? 'failed' : 502);
      expect(read()).toEqual(renewed);
      collectionStatus = 200;
      expect(await connect()).toBe(mode === 'qr' ? 'confirmed' : 200);
      const switched = read();
      if (!switched) throw new Error('缺少换号后的绑定');
      expect(parseQishuiCredentials(switched.credentials)?.platformUserId).toBe('new');
      expect(parseBaselineCursor(switched.cursor)?.anchorTrackIds).toEqual(history);
      expect((await qishuiSourceAdapter.fetchLikesSince(switched, switched.cursor)).items).toEqual([]);
    } finally {
      await app.close();
      vaultStore.close();
    }
  });

  it.each(['verify', 'sync', 'scheduler'])('%s 复用旧账号身份，失败或并发变化不补写', async (mode) => {
    const vaultStore = new SqliteVaultStore({
      dbPath: ':memory:',
      cipher: AesGcmSecretCipher.fromBase64Key(Buffer.alloc(32, 3).toString('base64'))
    });
    const legacy = serializeQishuiCredentials({
      sessionId: 'legacy', cookie: 'sessionid=legacy',
      device: { deviceId: '1', installId: '2', aid: '386088' }
    });
    const save = (cursor: string, plaintextCredentials = legacy) => vaultStore.saveAccount({
      userId: 'local-user', platform: 'qishui', status: 'connected',
      plaintextCredentials, cursor, now: 1234
    });
    const read = () => vaultStore.getAccount('local-user', 'qishui');
    let race: (() => void) | undefined;
    let failing = true;
    let meCalls = 0;
    const adapter = new QishuiSourceAdapter({
      fetchImpl: (input) => {
        const url = new URL(input instanceof Request ? input.url : input);
        if (url.pathname.endsWith('/me')) {
          meCalls++;
          race?.();
          return Promise.resolve(Response.json({
            status_code: 0, my_info: { id: 'verified-private-id' }
          }, { status: failing && mode === 'verify' ? 503 : 200 }));
        }
        return Promise.resolve(Response.json({
          status_code: 0, has_more: false,
          mixed_collections: race ? [
            { playable: { id: 'X', name: '旧账号待同步', artists: [{ name: '歌手' }] } }
          ] : []
        }, { status: failing ? 503 : 200 }));
      }
    });
    const syncPipeline = new SyncPipeline({
      vaultStore, trackResolver: new DefaultTrackResolver({ vaultStore }),
      entitlementGate: new OpenSourceEntitlementGate()
    });
    const ingest = vi.spyOn(syncPipeline, 'ingestAndSync');
    const sourceAdapters = { qishui: adapter };
    const app = createServer({ vaultStore, syncPipeline, sourceAdapters });
    const run = async () => {
      if (mode === 'scheduler') {
        const scheduler = new SyncScheduler({
          vaultStore, syncPipeline, sourceAdapters, targetPlatform: 'apple_music'
        });
        const tick = await scheduler.tickSource('qishui');
        expect(tick.cursorUpdated).toBe(false);
        return;
      }
      const res = await app.inject({
        method: 'POST',
        url: mode === 'verify' ? '/v1/connections/qishui/verify' : '/v1/sync/run',
        payload: mode === 'verify' ? {} : { sourcePlatform: 'qishui', targetPlatform: 'apple_music' }
      });
      expect(res.body).not.toContain('verified-private-id');
      expect(res.body).not.toContain('sessionid=legacy');
      expect(res.statusCode).toBe(failing ? 502 : 200);
    };
    try {
      vaultStore.saveAccount({
        userId: 'local-user', platform: 'apple_music', status: 'connected', plaintextCredentials: '{}'
      });
      save('A');
      await run();
      expect(read()).toMatchObject({ credentials: legacy, cursor: 'A' });
      failing = false;
      race = () => save('B');
      await run();
      expect(read()).toMatchObject({ credentials: legacy, cursor: 'B' });
      race = () => save('B', 'replacement');
      await run();
      expect(read()).toMatchObject({ credentials: 'replacement', cursor: 'B' });
      expect(ingest).not.toHaveBeenCalled();
      expect(vaultStore.listSyncEvents({ userId: 'local-user', limit: 10 }).total).toBe(0);
      expect(vaultStore.queryTracks({ userId: 'local-user' }).total).toBe(0);
      race = undefined;
      save('B');
      await run();
      expect(meCalls).toBe(4);
      expect(read()?.cursor).toBe('B');
      expect(parseQishuiCredentials(read()?.credentials ?? '')?.platformUserId).toBe('verified-private-id');
      expect(vaultStore.listAccounts('local-user').find(a => a.platform === 'qishui')
        ?.encryptedCredentials).toMatch(/^v1:/);
    } finally {
      await app.close();
      vaultStore.close();
    }
  });

  it('回归 #1 & #9：未注册目标适配器返回 503；慢确认并发防重入；main.ts 完整接线双适配器', async () => {
    const mainSource = readFileSync(new URL('../main.ts', import.meta.url), 'utf8');
    expect(mainSource).toContain('QishuiSourceAdapter');
    expect(mainSource).toContain('AppleMusicWebAdapter');
    expect(mainSource).toContain('targetAdapters');
    expect(mainSource).toContain('sourceAdapters');
    expect(mainSource).toContain('SyncScheduler');
    expect(mainSource).toContain('syncScheduler.stop()');
    expect(mainSource).toContain('syncScheduler.start()');

    const cipher = AesGcmSecretCipher.fromBase64Key(
      Buffer.from('1234567890abcdef1234567890abcdef').toString('base64')
    );
    const vaultStore = new SqliteVaultStore({ dbPath: ':memory:', cipher });
    const trackResolver = new DefaultTrackResolver({ vaultStore });
    const entitlementGate = new OpenSourceEntitlementGate();
    // 故意不注册任何 targetAdapter
    const syncPipeline = new SyncPipeline({
      vaultStore,
      trackResolver,
      entitlementGate
    });

    let releasePoll!: () => void;
    let markEnteredPoll!: () => void;
    const pollGate = new Promise<void>((resolve) => {
      releasePoll = resolve;
    });
    const enteredPoll = new Promise<void>((resolve) => {
      markEnteredPoll = resolve;
    });
    let pollCalls = 0;

    const qrFetch = vi.fn((input: string | URL | Request) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
      if (url.pathname === '/passport/web/get_qrcode/') {
        return Promise.resolve(
          new Response(
            JSON.stringify({ message: 'success', data: { error_code: 0, token: 'tok-slow' } }),
            { status: 200 }
          )
        );
      }
      if (url.pathname === '/passport/web/check_qrconnect/') {
        pollCalls += 1;
        markEnteredPoll();
        return pollGate.then(
          () =>
            new Response(
              JSON.stringify({
                message: 'success',
                data: { error_code: 0, status: 'confirmed' }
              }),
              {
                status: 200,
                headers: { 'set-cookie': 'sessionid=slow_session_1; Path=/' }
              }
            )
        );
      }
      return Promise.resolve(
        new Response(
          JSON.stringify({ status_code: 0, mixed_collections: [], has_more: false }),
          { status: 200 }
        )
      );
    }) as unknown as typeof fetch;

    const qishuiQrClient = new QishuiQrLoginClient({
      baseUrl: 'https://api.qishui.com',
      fetchImpl: qrFetch,
      minPollIntervalMs: 0
    });
    const qishuiSourceAdapter = new QishuiSourceAdapter({ fetchImpl: qrFetch });

    const app = createServer({
      vaultStore,
      syncPipeline,
      sourceAdapters: { qishui: qishuiSourceAdapter },
      qishuiQrClient,
      qishuiSourceAdapter
    });

    try {
      const startRes = await app.inject({ method: 'POST', url: '/v1/connections/qishui/qr/start' });
      const { sessionId } = startRes.json<{ sessionId: string }>();

      // 并发发起 2 次慢轮询，只允许触发 1 次上游确认
      const p1 = app.inject({ method: 'GET', url: `/v1/connections/qishui/qr/${sessionId}` });
      await enteredPoll;
      const p2 = await app.inject({ method: 'GET', url: `/v1/connections/qishui/qr/${sessionId}` });
      expect(p2.statusCode).toBe(200);
      expect(p2.json<{ status: string; cooling: boolean }>().cooling).toBe(false);

      releasePoll();
      const r1 = await p1;
      expect(r1.statusCode).toBe(200);
      expect(pollCalls).toBe(1);

      // 无目标适配器时 import-history 应返回 503 TARGET_ADAPTER_UNAVAILABLE
      vaultStore.saveAccount({
        userId: 'local-user',
        platform: 'qishui',
        status: 'connected',
        plaintextCredentials: JSON.stringify({
          sessionId: 's1',
          cookie: 'sessionid=s1',
          platformUserId: '1',
          device: { deviceId: '1', installId: '2', aid: '386088' }
        })
      });
      const importRes = await app.inject({
        method: 'POST',
        url: '/v1/connections/qishui/import-history',
        payload: { page: 1, pageSize: 10 }
      });
      expect(importRes.statusCode).toBe(503);
      expect(importRes.json<{ error: { code: string } }>().error.code).toBe(
        'TARGET_ADAPTER_UNAVAILABLE'
      );
    } finally {
      await app.close();
      vaultStore.close();
    }
  });

  it('回归 4031：上游 get_qrcode 返回 error_code=4031 时路由返回 502 UPSTREAM_ERROR 且不含敏感原文', async () => {
    const cipher = AesGcmSecretCipher.fromBase64Key(
      Buffer.from('1234567890abcdef1234567890abcdef').toString('base64')
    );
    const vaultStore = new SqliteVaultStore({ dbPath: ':memory:', cipher });
    const trackResolver = new DefaultTrackResolver({ vaultStore });
    const entitlementGate = new OpenSourceEntitlementGate();
    const syncPipeline = new SyncPipeline({
      vaultStore,
      trackResolver,
      entitlementGate
    });

    const leakSecret = 'cookie_secret_should_never_leak_4031';
    const qrFetch = vi.fn(() =>
      Promise.resolve(
        new Response(
          JSON.stringify({
            message: 'error',
            data: {
              error_code: 4031,
              description: `当前版本过低，需要 2.8.8 及以上版本 ${leakSecret}`
            }
          }),
          { status: 200 }
        )
      )
    ) as unknown as typeof fetch;

    const qishuiQrClient = new QishuiQrLoginClient({
      baseUrl: 'https://api.qishui.com',
      fetchImpl: qrFetch
    });

    const app = createServer({
      vaultStore,
      syncPipeline,
      qishuiQrClient
    });

    try {
      const res = await app.inject({
        method: 'POST',
        url: '/v1/connections/qishui/qr/start'
      });
      expect(res.statusCode).toBe(502);
      const body = res.json<{ error: { code: string; message: string } }>();
      expect(body.error.code).toBe('UPSTREAM_ERROR');
      expect(body.error.message).toContain('4031');
      expect(body.error.message).toContain('版本过低');
      expect(res.body).not.toContain(leakSecret);
    } finally {
      await app.close();
      vaultStore.close();
    }
  });

  it('回归：旧版残缺设备身份在 qr/start 回退使用持久化完整 qishui-device.json，并发轮询返回 cooling: false', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'mp-qishui-legacy-device-'));
    const cipher = AesGcmSecretCipher.fromBase64Key(
      Buffer.from('1234567890abcdef1234567890abcdef').toString('base64')
    );
    const vaultStore = new SqliteVaultStore({ dbPath: ':memory:', cipher });
    const trackResolver = new DefaultTrackResolver({ vaultStore });
    const entitlementGate = new OpenSourceEntitlementGate();
    const syncPipeline = new SyncPipeline({
      vaultStore,
      trackResolver,
      entitlementGate
    });

    const persistedDevice = loadOrCreateQishuiDeviceIdentity(tempDir);

    // 写入旧版残缺设备（无 msToken / verifyPortraitId，19 位旧 deviceId/installId）
    vaultStore.saveAccount({
      userId: 'local-user',
      platform: 'qishui',
      status: 'connected',
      plaintextCredentials: serializeQishuiCredentials({
        sessionId: 'old_session_id',
        cookie: 'sessionid=old_session_id',
        device: {
          deviceId: '1234567890123456789',
          installId: '9876543210987654321',
          aid: '386088'
        },
        expiresAt: null
      }),
      cursor: null,
      lastVerifiedAt: Date.now()
    });

    const seenDeviceIds: string[] = [];
    const seenMsTokens: Array<string | null> = [];
    let releasePoll!: () => void;
    const pollGate = new Promise<void>((resolve) => {
      releasePoll = resolve;
    });

    const qrFetch = vi.fn(async (input: string | URL | Request) => {
      const url = new URL(
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      );
      if (url.pathname.endsWith('/get_qrcode/')) {
        seenDeviceIds.push(url.searchParams.get('device_id') ?? '');
        seenMsTokens.push(url.searchParams.get('msToken'));
        return new Response(
          JSON.stringify({
            message: 'success',
            data: {
              error_code: 0,
              token: 'tok-fallback',
              qrcode_index_url: 'https://api.qishui.com/qr/fallback',
              is_frontier: false
            }
          }),
          { status: 200 }
        );
      }
      await pollGate;
      return new Response(
        JSON.stringify({
          message: 'success',
          data: { error_code: 0, status: 'new' }
        }),
        { status: 200 }
      );
    }) as unknown as typeof fetch;

    const qishuiQrClient = new QishuiQrLoginClient({
      baseUrl: 'https://api.qishui.com',
      dataDir: tempDir,
      fetchImpl: qrFetch,
      minPollIntervalMs: 0
    });

    const app = createServer({
      vaultStore,
      syncPipeline,
      qishuiQrClient,
      dataDir: tempDir
    });

    try {
      const startRes = await app.inject({
        method: 'POST',
        url: '/v1/connections/qishui/qr/start'
      });
      expect(startRes.statusCode).toBe(200);
      const { sessionId } = startRes.json<{ sessionId: string }>();

      // 旧版残缺设备必须被丢弃，回退使用持久化完整设备指纹
      expect(seenDeviceIds).toEqual([persistedDevice.deviceId]);
      expect(seenMsTokens).toEqual([persistedDevice.msToken ?? null]);

      // 并发重入轮询必须返回 cooling: false（非上游限流）
      const firstPollPromise = app.inject({
        method: 'GET',
        url: `/v1/connections/qishui/qr/${sessionId}`
      });
      await new Promise((resolve) => setTimeout(resolve, 15));

      const secondPollRes = await app.inject({
        method: 'GET',
        url: `/v1/connections/qishui/qr/${sessionId}`
      });
      expect(secondPollRes.statusCode).toBe(200);
      const secondBody = secondPollRes.json<{
        status: string;
        cooling: boolean;
        retryAfterMs: number;
      }>();
      expect(secondBody.status).toBe('waiting');
      expect(secondBody.cooling).toBe(false);

      releasePoll();
      const firstPollRes = await firstPollPromise;
      expect(firstPollRes.statusCode).toBe(200);
      expect(firstPollRes.json<{ status: string; cooling: boolean }>().cooling).toBe(false);
    } finally {
      releasePoll();
      await app.close();
      vaultStore.close();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('手动粘贴 Cookie 兜底 POST /v1/connections/qishui：整段 Cookie 与纯 sessionid 校验通过加密落盘建基线、零明文泄露', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'mp-qishui-manual-connect-'));
    tempDirs.push(tempDir);
    const cipher = AesGcmSecretCipher.fromBase64Key(
      Buffer.from('1234567890abcdef1234567890abcdef').toString('base64')
    );
    const vaultStore = new SqliteVaultStore({ dbPath: ':memory:', cipher });
    const trackResolver = new DefaultTrackResolver({ vaultStore });
    const entitlementGate = new OpenSourceEntitlementGate();
    const syncPipeline = new SyncPipeline({
      vaultStore,
      trackResolver,
      entitlementGate
    });

    const fullCookieSecret = 'manual_full_session_secret_8899';
    const bareSessionSecret = 'manual_bare_session_secret_7766';
    const capturedCookies: string[] = [];

    const qsFetch = vi.fn((input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      );
      const headers = new Headers(init?.headers);
      const cookieHeader = headers.get('cookie') ?? '';
      capturedCookies.push(cookieHeader);

      if (url.pathname === '/luna/pc/me') {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              status_code: 0,
              my_info: { id: '998877', nickname: '手动连接测试号' }
            }),
            { status: 200 }
          )
        );
      }
      if (url.pathname === '/luna/pc/user/collection/mixed') {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              status_code: 0,
              has_more: false,
              next_cursor: null,
              mixed_collections: [
                {
                  playable: {
                    id: 'anchor-100',
                    name: '基线老歌',
                    artists: [{ name: '歌手' }],
                    album: { name: '专辑' },
                    duration: 180
                  }
                }
              ]
            }),
            { status: 200 }
          )
        );
      }
      return Promise.resolve(new Response('', { status: 404 }));
    }) as unknown as typeof fetch;

    const qishuiSourceAdapter = new QishuiSourceAdapter({ fetchImpl: qsFetch });
    const app = createServer({
      vaultStore,
      syncPipeline,
      sourceAdapters: { qishui: qishuiSourceAdapter },
      qishuiSourceAdapter,
      dataDir: tempDir
    });

    try {
      // 1. 整段 Cookie（带误粘 Cookie: 前缀和首尾空白）
      const res1 = await app.inject({
        method: 'POST',
        url: '/v1/connections/qishui',
        payload: {
          cookie: `  Cookie: sessionid=${fullCookieSecret}; sid_tt=manual_sid_tt_1122  `
        }
      });
      expect(res1.statusCode).toBe(200);
      expect(res1.body).not.toContain(fullCookieSecret);
      expect(res1.body).not.toContain('manual_sid_tt_1122');
      const body1 = res1.json<{
        accountLabel: string;
        baselineEstablished: boolean;
        connection: { status: string; cursor: string | null };
      }>();
      expect(body1.accountLabel).toBe('手动连接测试号');
      expect(body1.baselineEstablished).toBe(true);
      expect(body1.connection.status).toBe('connected');
      expect(body1.connection.cursor).toBeTruthy();

      const stored1 = vaultStore.listAccounts('local-user').find((a) => a.platform === 'qishui');
      expect(stored1?.encryptedCredentials.startsWith('v1:')).toBe(true);
      expect(stored1?.encryptedCredentials).not.toContain(fullCookieSecret);
      // 仅建立基线，绝不倒灌历史曲目
      expect(vaultStore.queryTracks({ userId: 'local-user' }).total).toBe(0);
      expect(capturedCookies[0]).toBe(`sessionid=${fullCookieSecret}; sid_tt=manual_sid_tt_1122`);

      // 2. 纯 sessionid 值自动规范化为 sessionid=<val>
      const res2 = await app.inject({
        method: 'POST',
        url: '/v1/connections/qishui',
        payload: {
          cookie: bareSessionSecret
        }
      });
      expect(res2.statusCode).toBe(200);
      expect(res2.body).not.toContain(bareSessionSecret);
      expect(capturedCookies[capturedCookies.length - 1]).toBe(`sessionid=${bareSessionSecret}`);
      const stored2 = vaultStore.listAccounts('local-user').find((a) => a.platform === 'qishui');
      expect(stored2?.cursor).toBe(body1.connection.cursor);
      expect(stored2?.encryptedCredentials.startsWith('v1:')).toBe(true);
      expect(stored2?.encryptedCredentials).not.toContain(bareSessionSecret);
    } finally {
      await app.close();
      vaultStore.close();
    }
  });

  it('手动粘贴 Cookie 兜底安全与异常门禁：401 无效不写库、503 转 502 不写库、未登录 401、控制字符 400', async () => {
    const cipher = AesGcmSecretCipher.fromBase64Key(
      Buffer.from('1234567890abcdef1234567890abcdef').toString('base64')
    );
    const vaultStore = new SqliteVaultStore({ dbPath: ':memory:', cipher });
    const trackResolver = new DefaultTrackResolver({ vaultStore });
    const entitlementGate = new OpenSourceEntitlementGate();
    const syncPipeline = new SyncPipeline({
      vaultStore,
      trackResolver,
      entitlementGate
    });

    let nextStatus = 401;
    const qsFetchMock = vi.fn(() =>
      Promise.resolve(
        new Response(JSON.stringify({ status_code: nextStatus }), { status: nextStatus })
      )
    );
    const qishuiSourceAdapter = new QishuiSourceAdapter({
      fetchImpl: qsFetchMock as unknown as typeof fetch
    });

    const app = createServer({
      vaultStore,
      syncPipeline,
      sourceAdapters: { qishui: qishuiSourceAdapter },
      qishuiSourceAdapter
    });

    const authedApp = createServer({
      vaultStore,
      syncPipeline,
      sourceAdapters: { qishui: qishuiSourceAdapter },
      qishuiSourceAdapter,
      auth: { adminPassword: 'strong-admin-password' }
    });

    try {
      // 1. 非法控制字符注入（内嵌 \r\n、首 \r、尾 \n）均返回 400 且零上游请求
      qsFetchMock.mockClear();
      for (const badCookie of [
        'sessionid=abc\r\nX-Injected: 1',
        '\rsessionid=abc',
        'sessionid=abc\n'
      ]) {
        const badCtrl = await app.inject({
          method: 'POST',
          url: '/v1/connections/qishui',
          payload: { cookie: badCookie }
        });
        expect(badCtrl.statusCode).toBe(400);
        expect(vaultStore.getAccount('local-user', 'qishui')).toBeNull();
      }
      expect(qsFetchMock).not.toHaveBeenCalled();

      // 2. 上游 401 无效凭据返回 401 且不写库
      nextStatus = 401;
      const badCred = await app.inject({
        method: 'POST',
        url: '/v1/connections/qishui',
        payload: { cookie: 'sessionid=invalid_secret_token' }
      });
      expect(badCred.statusCode).toBe(401);
      expect(badCred.body).not.toContain('invalid_secret_token');
      expect(badCred.json<{ error: { message: string } }>().error.message).toBe(
        '汽水音乐凭证无效或已过期，请检查后重新粘贴'
      );
      expect(vaultStore.getAccount('local-user', 'qishui')).toBeNull();

      // 3. 上游 503 瞬态故障返回 502 且不写库
      nextStatus = 503;
      const upstreamErr = await app.inject({
        method: 'POST',
        url: '/v1/connections/qishui',
        payload: { cookie: 'sessionid=transient_secret_token' }
      });
      expect(upstreamErr.statusCode).toBe(502);
      expect(upstreamErr.body).not.toContain('transient_secret_token');
      expect(vaultStore.getAccount('local-user', 'qishui')).toBeNull();

      // 4. 管理员口令模式下未登录返回 401
      const unauth = await authedApp.inject({
        method: 'POST',
        url: '/v1/connections/qishui',
        payload: { cookie: 'sessionid=should_not_pass' }
      });
      expect(unauth.statusCode).toBe(401);
    } finally {
      await authedApp.close();
      await app.close();
      vaultStore.close();
    }
  });

  it('回归 P1-2：首次手动连接 checkAuth 成功但基线收藏列表返回 503 时返回 502 且绝不写入空游标账号', async () => {
    const cipher = AesGcmSecretCipher.fromBase64Key(
      Buffer.from('1234567890abcdef1234567890abcdef').toString('base64')
    );
    const vaultStore = new SqliteVaultStore({ dbPath: ':memory:', cipher });
    const trackResolver = new DefaultTrackResolver({ vaultStore });
    const entitlementGate = new OpenSourceEntitlementGate();
    const syncPipeline = new SyncPipeline({
      vaultStore,
      trackResolver,
      entitlementGate
    });

    const qsFetch = vi.fn((input: string | URL | Request) => {
      const url = new URL(
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      );
      if (url.pathname === '/luna/pc/me') {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              status_code: 0,
              my_info: { id: '778899', nickname: '基线失败测试号' }
            }),
            { status: 200 }
          )
        );
      }
      if (url.pathname === '/luna/pc/user/collection/mixed') {
        return Promise.resolve(new Response('Service Unavailable', { status: 503 }));
      }
      return Promise.resolve(new Response('', { status: 404 }));
    }) as unknown as typeof fetch;

    const qishuiSourceAdapter = new QishuiSourceAdapter({ fetchImpl: qsFetch });
    const app = createServer({
      vaultStore,
      syncPipeline,
      sourceAdapters: { qishui: qishuiSourceAdapter },
      qishuiSourceAdapter
    });

    try {
      const res = await app.inject({
        method: 'POST',
        url: '/v1/connections/qishui',
        payload: { cookie: 'sessionid=baseline_503_secret' }
      });
      expect(res.statusCode).toBe(502);
      expect(res.body).not.toContain('baseline_503_secret');
      expect(vaultStore.getAccount('local-user', 'qishui')).toBeNull();
    } finally {
      await app.close();
      vaultStore.close();
    }
  });

  it('来源平台汽水 AUTH_EXPIRED 响应文案区分来源与目标，不误导为目标平台授权已过期', async () => {
    const cipher = AesGcmSecretCipher.fromBase64Key(
      Buffer.from('22'.repeat(32), 'hex').toString('base64')
    );
    const vaultStore = new SqliteVaultStore({ dbPath: ':memory:', cipher });
    vaultStore.saveAccount({
      userId: 'local-user',
      platform: 'qishui',
      status: 'connected',
      plaintextCredentials: serializeQishuiCredentials({
        sessionId: 'expired_source_secret',
        cookie: 'sessionid=expired_source_secret',
        platformUserId: '778899',
        nickname: '过期测试号',
        device: { deviceId: '1234567890123456', installId: '123456789012345', aid: '386088' }
      }),
      cursor: null
    });

    const targetAdapter: TargetAdapter = {
      id: 'apple_music',
      checkAuth: () => Promise.resolve({ valid: true, accountLabel: 'AM', expiresAt: null }),
      searchCatalog: () => Promise.resolve([]),
      addToLibrary: (_acc, id) =>
        Promise.resolve({ catalogTrackId: id, added: true, alreadyPresent: false })
    };
    const syncPipeline = new SyncPipeline({
      vaultStore,
      trackResolver: { resolve: () => Promise.reject(new Error('unused')) },
      entitlementGate: new OpenSourceEntitlementGate(),
      targetAdapters: { apple_music: targetAdapter }
    });
    const qishuiSourceAdapter = new QishuiSourceAdapter({
      fetchImpl: vi.fn(() => Promise.resolve(new Response('Unauthorized', { status: 401 }))) as unknown as typeof fetch
    });
    const app = createServer({
      vaultStore,
      syncPipeline,
      sourceAdapters: { qishui: qishuiSourceAdapter },
      targetAdapters: { apple_music: targetAdapter },
      qishuiSourceAdapter
    });

    try {
      const res = await app.inject({
        method: 'POST',
        url: '/v1/connections/qishui/import-history',
        payload: { page: 1, pageSize: 50 }
      });
      expect(res.statusCode).toBe(401);
      expect(res.body).not.toContain('expired_source_secret');
      const message = res.json<{ error: { message: string } }>().error.message;
      expect(message).toContain('来源平台');
      expect(message).toContain('汽水音乐');
      expect(message).not.toContain('目标平台');
    } finally {
      await app.close();
      vaultStore.close();
    }
  });
});
