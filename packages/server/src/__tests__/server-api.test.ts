import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  AesGcmSecretCipher,
  AuthExpiredError,
  DefaultTrackResolver,
  OpenSourceEntitlementGate,
  SqliteVaultStore,
  SyncPipeline,
  type SourceAdapter,
  type TargetAdapter
} from '../../../core/src/index.js';
import { createServer } from '../index.js';

const MASTER_KEY = '9988776655443322110099887766554433221100998877665544332211009988';
const SECRET_TOKEN = 'SUPER-SECRET-USER-TOKEN-NEVER-LEAK';

describe('Fastify HTTP API (L2 契约 + L3 Live 真实 HTTP + 临时 SQLite)', () => {
  let tempDir: string;
  let dbPath: string;
  let vault: SqliteVaultStore;
  let server: FastifyInstance;
  let baseUrl: string;

  beforeEach(async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'music-pilot-server-test-'));
    dbPath = join(tempDir, 'vault.db');
    vault = new SqliteVaultStore({
      dbPath,
      cipher: new AesGcmSecretCipher(Buffer.from(MASTER_KEY, 'hex'))
    });

    vault.saveAccount({
      userId: 'local-user',
      platform: 'apple_music',
      status: 'connected',
      plaintextCredentials: JSON.stringify({ musicUserToken: SECRET_TOKEN })
    });

    const targetAdapter: TargetAdapter = {
      id: 'apple_music',
      checkAuth: () => Promise.resolve({ valid: true, accountLabel: 'am', expiresAt: null }),
      searchCatalog: (_acc, query) => {
        if (query.includes('晴天')) {
          return Promise.resolve([
            {
              platform: 'apple_music',
              catalogTrackId: 'am-qingtian',
              title: '晴天',
              artist: '周杰伦',
              album: '叶惠美',
              releaseYear: 2003,
              isrc: 'CNZ120300001',
              url: 'https://music.apple.com/song/am-qingtian',
              variantKind: 'original'
            }
          ]);
        }
        return Promise.resolve([]);
      },
      addToLibrary: (_acc, catalogTrackId) =>
        Promise.resolve({ added: true, alreadyPresent: false, catalogTrackId })
    };

    const sourceAdapter: SourceAdapter = {
      id: 'qishui',
      checkAuth: () => Promise.resolve({ valid: true, accountLabel: 'qs', expiresAt: null }),
      fetchLikesSince: () =>
        Promise.resolve({
          items: [
            {
              platform: 'qishui',
              platformTrackId: 'qs-from-sync-run',
              title: '晴天',
              artist: '周杰伦',
              album: '叶惠美',
              isrc: 'CNZ120300001',
              durationMs: 269000,
              url: null
            }
          ],
          nextCursor: 'cursor-2',
          hasMore: false
        }),
      fetchAllLikesPaged: () =>
        Promise.resolve({ items: [], nextCursor: null, hasMore: false })
    };

    const pipeline = new SyncPipeline({
      vaultStore: vault,
      trackResolver: new DefaultTrackResolver({ vaultStore: vault }),
      entitlementGate: new OpenSourceEntitlementGate(),
      targetAdapters: { apple_music: targetAdapter }
    });

    server = createServer({
      vaultStore: vault,
      syncPipeline: pipeline,
      sourceAdapters: { qishui: sourceAdapter }
    });
    await server.listen({ host: '127.0.0.1', port: 0 });
    const addr = server.server.address();
    if (!addr || typeof addr === 'string') {
      throw new Error('server address unavailable');
    }
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterEach(async () => {
    await server.close();
    vault.close();
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('跑通全链路 Live HTTP 冒烟并验证凭据绝不泄露与跨 userId 隔离', async () => {
    // 1. GET /health
    const healthRes = await fetch(`${baseUrl}/health`);
    expect(healthRes.status).toBe(200);
    const healthBody = (await healthRes.json()) as { status: string; database: string };
    expect(healthBody.status).toBe('ok');
    expect(healthBody.database).toBe('connected');

    // 2. POST /v1/vault/ingest
    const ingestRes = await fetch(`${baseUrl}/v1/vault/ingest`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        targetPlatform: 'apple_music',
        allowAgentFallback: false,
        items: [
          {
            platform: 'qishui',
            platformTrackId: 'qs-1',
            title: '晴天',
            artist: '周杰伦',
            album: '叶惠美',
            isrc: 'CNZ120300001'
          },
          {
            platform: 'qishui',
            platformTrackId: 'qs-2',
            title: '不存在的歌',
            artist: '未知歌手'
          }
        ]
      })
    });
    expect(ingestRes.status).toBe(200);
    const ingestBody = (await ingestRes.json()) as {
      synced: number;
      unavailable: number;
      results: Array<{ canonicalTrackId: string | null; status: string }>;
    };
    expect(ingestBody.synced).toBe(1);
    expect(ingestBody.unavailable).toBe(1);
    const trackId = ingestBody.results[0]?.canonicalTrackId;
    if (!trackId) {
      throw new Error('canonicalTrackId missing');
    }

    // 3. GET /v1/vault/tracks (含跨 userId 隔离)
    const listRes = await fetch(`${baseUrl}/v1/vault/tracks?keyword=晴天`);
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as { total: number; items: Array<{ canonical: { id: string } }> };
    expect(listBody.total).toBe(1);
    expect(listBody.items[0]?.canonical.id).toBe(trackId);

    const otherUserRes = await fetch(`${baseUrl}/v1/vault/tracks`, {
      headers: { 'x-user-id': 'other-user' }
    });
    const otherUserBody = (await otherUserRes.json()) as { total: number };
    expect(otherUserBody.total).toBe(0);

    // 4. GET /v1/vault/tracks/:id
    const detailRes = await fetch(`${baseUrl}/v1/vault/tracks/${trackId}`);
    expect(detailRes.status).toBe(200);
    const detailBody = (await detailRes.json()) as {
      canonical: { title: string };
      sourceItems: unknown[];
      targetItems: Array<{ platformTrackId: string }>;
      recentEvents: unknown[];
    };
    expect(detailBody.canonical.title).toBe('晴天');
    expect(detailBody.sourceItems).toHaveLength(1);
    expect(detailBody.targetItems[0]?.platformTrackId).toBe('am-qingtian');
    expect(detailBody.recentEvents.length).toBeGreaterThanOrEqual(1);

    // 5. POST /v1/vault/tracks/:id/rebind
    const rebindRes = await fetch(`${baseUrl}/v1/vault/tracks/${trackId}/rebind`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        targetPlatform: 'apple_music',
        targetCatalogId: 'am-rebound-888',
        matchReason: '人工换绑测试'
      })
    });
    expect(rebindRes.status).toBe(200);
    const rebindBody = (await rebindRes.json()) as { status: string; targetCatalogTrackId: string };
    expect(rebindBody.status).toBe('synced');
    expect(rebindBody.targetCatalogTrackId).toBe('am-rebound-888');

    // 6. POST /v1/vault/tracks/:id/retry
    const unavailTrackId = ingestBody.results[1]?.canonicalTrackId;
    if (!unavailTrackId) {
      throw new Error('unavailable canonicalTrackId missing');
    }
    const retryRes = await fetch(`${baseUrl}/v1/vault/tracks/${unavailTrackId}/retry`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ targetPlatform: 'apple_music', allowAgentFallback: false })
    });
    expect(retryRes.status).toBe(200);
    const retryBody = (await retryRes.json()) as { status: string };
    expect(retryBody.status).toBe('unavailable');

    // 7. GET /v1/activity
    const activityRes = await fetch(`${baseUrl}/v1/activity?limit=10`);
    expect(activityRes.status).toBe(200);
    const activityBody = (await activityRes.json()) as { total: number; items: unknown[] };
    expect(activityBody.total).toBeGreaterThanOrEqual(4);

    // 8. GET /v1/connections 绝不泄露加密或明文凭据
    const connRes = await fetch(`${baseUrl}/v1/connections`);
    expect(connRes.status).toBe(200);
    const connText = await connRes.text();
    expect(connText).not.toContain(SECRET_TOKEN);
    expect(connText).not.toContain('encryptedCredentials');
    expect(connText).not.toContain('v1:');
    const connBody = JSON.parse(connText) as {
      items: Array<{ platform: string; hasCredentials: boolean }>;
    };
    expect(connBody.items[0]).toMatchObject({
      platform: 'apple_music',
      hasCredentials: true
    });

    // 9. Zod 400 参数校验拒绝
    const badRes = await fetch(`${baseUrl}/v1/vault/ingest`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ targetPlatform: 'invalid_platform', items: [] })
    });
    expect(badRes.status).toBe(400);
    const badBody = (await badRes.json()) as { error: { code: string; message: string } };
    expect(badBody.error.code).toBe('VALIDATION_ERROR');

    // 10. POST /v1/sync/run (无已连接源平台时返回结构化结果)
    const syncRunRes = await fetch(`${baseUrl}/v1/sync/run`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ targetPlatform: 'apple_music' })
    });
    expect(syncRunRes.status).toBe(200);
    const syncRunBody = (await syncRunRes.json()) as { status: string };
    expect(syncRunBody.status).toBe('no_connected_sources');
  });

  it('无注册源平台适配器时 POST /v1/sync/run 返回清晰结构化状态', async () => {
    const emptyPipeline = new SyncPipeline({
      vaultStore: vault,
      trackResolver: new DefaultTrackResolver({ vaultStore: vault }),
      entitlementGate: new OpenSourceEntitlementGate()
    });
    const bareServer = createServer({ vaultStore: vault, syncPipeline: emptyPipeline });
    const res = await bareServer.inject({
      method: 'POST',
      url: '/v1/sync/run',
      payload: {}
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ status: 'no_sources_registered', batches: [] });
    await bareServer.close();
  });

  it('回归：非法 JSON 返回 400、非法 ISRC 返回 400、冲突换绑返回 409', async () => {
    const invalidJsonRes = await fetch(`${baseUrl}/v1/vault/ingest`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{invalid-json'
    });
    expect(invalidJsonRes.status).toBe(400);
    expect(await invalidJsonRes.json()).toMatchObject({
      error: { code: 'VALIDATION_ERROR' }
    });

    const invalidIsrcRes = await fetch(`${baseUrl}/v1/vault/ingest`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        targetPlatform: 'apple_music',
        items: [
          {
            platform: 'qishui',
            platformTrackId: 'qs-bad-isrc',
            title: '晴天',
            artist: '周杰伦',
            isrc: 'NOT-AN-ISRC'
          }
        ]
      })
    });
    expect(invalidIsrcRes.status).toBe(400);
    expect(await invalidIsrcRes.json()).toMatchObject({
      error: { code: 'VALIDATION_ERROR' }
    });

    // 冲突换绑 409
    const a = vault.upsertCanonicalTrack({ userId: 'local-user', title: 'A', artist: 'X' });
    const b = vault.upsertCanonicalTrack({ userId: 'local-user', title: 'B', artist: 'Y' });
    vault.linkPlatformItem({
      userId: 'local-user',
      canonicalTrackId: b.id,
      platform: 'apple_music',
      role: 'target',
      platformTrackId: 'am-owned-by-b',
      rawTitle: 'B',
      rawArtist: 'Y',
      syncStatus: 'synced'
    });
    const conflictRes = await fetch(`${baseUrl}/v1/vault/tracks/${a.id}/rebind`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        targetPlatform: 'apple_music',
        targetCatalogId: 'am-owned-by-b'
      })
    });
    expect(conflictRes.status).toBe(409);
    expect(await conflictRes.json()).toMatchObject({
      error: { code: 'CONFLICT' }
    });
  });

  it('回归：POST /v1/sync/run 多页续拉与熔断冻结游标', async () => {
    vault.saveAccount({
      userId: 'local-user',
      platform: 'qishui',
      status: 'connected',
      plaintextCredentials: JSON.stringify({ cookie: 'c' }),
      cursor: 'start-cursor'
    });

    let call = 0;
    const pagedSource: SourceAdapter = {
      id: 'qishui',
      checkAuth: () => Promise.resolve({ valid: true, accountLabel: 'ok', expiresAt: null }),
      fetchLikesSince: () => {
        call += 1;
        if (call === 1) {
          return Promise.resolve({
            items: [
              {
                platform: 'qishui',
                platformTrackId: 'qs-p1',
                title: '晴天',
                artist: '周杰伦',
                album: null,
                isrc: 'CNZ120300001',
                durationMs: null,
                url: null
              }
            ],
            nextCursor: 'cursor-p2',
            hasMore: true
          });
        }
        return Promise.resolve({
          items: [
            {
              platform: 'qishui',
              platformTrackId: 'qs-p2',
              title: '第二页触发过期',
              artist: '周杰伦',
              album: null,
              isrc: null,
              durationMs: null,
              url: null
            }
          ],
          nextCursor: 'cursor-p3',
          hasMore: false
        });
      },
      fetchAllLikesPaged: () => Promise.resolve({ items: [], nextCursor: null, hasMore: false })
    };

    const expiringTarget: TargetAdapter = {
      id: 'apple_music',
      checkAuth: () => Promise.resolve({ valid: true, accountLabel: 'ok', expiresAt: null }),
      searchCatalog: (_acc, query) => {
        if (query.includes('第二页')) {
          return Promise.reject(new AuthExpiredError('apple_music', 'token=EXPIRED'));
        }
        return Promise.resolve([
          {
            platform: 'apple_music',
            catalogTrackId: 'am-p1',
            title: '晴天',
            artist: '周杰伦',
            album: null,
            releaseYear: 2003,
            isrc: 'CNZ120300001',
            url: null,
            variantKind: 'original'
          }
        ]);
      },
      addToLibrary: (_acc, id) =>
        Promise.resolve({ added: true, alreadyPresent: false, catalogTrackId: id })
    };

    const p = new SyncPipeline({
      vaultStore: vault,
      trackResolver: new DefaultTrackResolver({ vaultStore: vault }),
      entitlementGate: new OpenSourceEntitlementGate(),
      targetAdapters: { apple_music: expiringTarget }
    });
    const s = createServer({
      vaultStore: vault,
      syncPipeline: p,
      sourceAdapters: { qishui: pagedSource }
    });

    const runRes = await s.inject({
      method: 'POST',
      url: '/v1/sync/run',
      payload: { targetPlatform: 'apple_music', allowAgentFallback: false }
    });
    expect(runRes.statusCode).toBe(200);
    const body = runRes.json<{ hasMore: boolean; nextCursor: string; batches: unknown[] }>();
    expect(body.batches).toHaveLength(2);
    expect(body.hasMore).toBe(true);
    // 第 1 页成功推进到 cursor-p2；第 2 页熔断必须冻结在 cursor-p2 而非推进到 cursor-p3
    expect(body.nextCursor).toBe('cursor-p2');
    expect(vault.getAccount('local-user', 'qishui')?.cursor).toBe('cursor-p2');
    await s.close();
  });

  it('回归：CLI 启动 PORT=0 打印真实监听端口而非 :0', async () => {
    const child = spawn(
      process.execPath,
      ['dist/packages/server/src/main.js'],
      {
        env: {
          ...process.env,
          HOST: '127.0.0.1',
          PORT: '0',
          MUSICPILOT_DB_PATH: join(tempDir, 'cli.db'),
          MUSICPILOT_MASTER_KEY: Buffer.from(MASTER_KEY, 'hex').toString('base64')
        }
      }
    );

    const output = await new Promise<string>((resolve, reject) => {
      let buf = '';
      const timer = setTimeout(() => {
        child.kill('SIGTERM');
        reject(new Error(`timeout waiting for server listen log: ${buf}`));
      }, 8_000);

      child.stdout.on('data', (chunk: Buffer) => {
        buf += chunk.toString('utf8');
        if (buf.includes('music-pilot server listening on')) {
          clearTimeout(timer);
          child.kill('SIGTERM');
          resolve(buf);
        }
      });
      child.stderr.on('data', (chunk: Buffer) => {
        buf += chunk.toString('utf8');
      });
      child.once('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });

    expect(output).toMatch(/music-pilot server listening on http:\/\/127\.0\.0\.1:[1-9]\d*/);
  });

  it('二轮回归：POST /v1/sync/run 目标未连接前置拒绝、多源熔断立即停止后续源', async () => {
    vault.saveAccount({
      userId: 'local-user',
      platform: 'qishui',
      status: 'connected',
      plaintextCredentials: JSON.stringify({ c: '1' }),
      cursor: 'qs-c0'
    });
    vault.saveAccount({
      userId: 'local-user',
      platform: 'netease',
      status: 'connected',
      plaintextCredentials: JSON.stringify({ c: '2' }),
      cursor: 'ne-c0'
    });

    let qsCalls = 0;
    let neCalls = 0;
    const qsSource: SourceAdapter = {
      id: 'qishui',
      checkAuth: () => Promise.resolve({ valid: true, accountLabel: 'qs', expiresAt: null }),
      fetchLikesSince: () => {
        qsCalls += 1;
        return Promise.resolve({
          items: [
            {
              platform: 'qishui',
              platformTrackId: 'qs-exp',
              title: '过期曲',
              artist: '艺人',
              album: null,
              isrc: null,
              durationMs: null,
              url: null
            }
          ],
          nextCursor: 'qs-c1',
          hasMore: false
        });
      },
      fetchAllLikesPaged: () => Promise.resolve({ items: [], nextCursor: null, hasMore: false })
    };
    const neSource: SourceAdapter = {
      id: 'netease',
      checkAuth: () => Promise.resolve({ valid: true, accountLabel: 'ne', expiresAt: null }),
      fetchLikesSince: () => {
        neCalls += 1;
        return Promise.resolve({ items: [], nextCursor: 'ne-c1', hasMore: false });
      },
      fetchAllLikesPaged: () => Promise.resolve({ items: [], nextCursor: null, hasMore: false })
    };

    const expTarget: TargetAdapter = {
      id: 'apple_music',
      checkAuth: () => Promise.resolve({ valid: false, accountLabel: null, expiresAt: null }),
      searchCatalog: () => Promise.reject(new AuthExpiredError('apple_music', 'token=SECRET')),
      addToLibrary: (_acc, id) =>
        Promise.resolve({ added: true, alreadyPresent: false, catalogTrackId: id })
    };

    const p = new SyncPipeline({
      vaultStore: vault,
      trackResolver: new DefaultTrackResolver({ vaultStore: vault }),
      entitlementGate: new OpenSourceEntitlementGate(),
      targetAdapters: { apple_music: expTarget }
    });
    const s = createServer({
      vaultStore: vault,
      syncPipeline: p,
      sourceAdapters: { qishui: qsSource, netease: neSource }
    });

    // 1) 目标账户 disconnected 时 0 源拉取、0 事件
    vault.saveAccount({
      userId: 'local-user',
      platform: 'apple_music',
      status: 'disconnected',
      plaintextCredentials: JSON.stringify({ t: 'x' })
    });
    const discRes = await s.inject({
      method: 'POST',
      url: '/v1/sync/run',
      payload: { targetPlatform: 'apple_music' }
    });
    expect(discRes.statusCode).toBe(400);
    expect(discRes.json()).toMatchObject({ error: { code: 'ACCOUNT_NOT_CONNECTED' } });
    expect(qsCalls).toBe(0);
    expect(neCalls).toBe(0);

    // 2) 多源运行时首个源触发熔断，立刻终止第二个源并冻结游标
    vault.saveAccount({
      userId: 'local-user',
      platform: 'apple_music',
      status: 'connected',
      plaintextCredentials: JSON.stringify({ t: 'ok' })
    });
    const abortRes = await s.inject({
      method: 'POST',
      url: '/v1/sync/run',
      payload: { targetPlatform: 'apple_music', allowAgentFallback: false }
    });
    expect(abortRes.statusCode).toBe(200);
    const body = abortRes.json<{ status: string; aborted: boolean; batches: unknown[] }>();
    expect(body.status).toBe('aborted');
    expect(body.aborted).toBe(true);
    expect(body.batches).toHaveLength(1);
    expect(qsCalls).toBe(1);
    expect(neCalls).toBe(0);
    expect(vault.getAccount('local-user', 'qishui')?.cursor).toBe('qs-c0');
    await s.close();
  });

  it('Bug B/C/D/E 回归：多目标音乐库稳定按 createdAt 倒序、需留意不漏 Spotify 异常、动态返回真实歌名', async () => {
    const cipher = new AesGcmSecretCipher(Buffer.alloc(32, 7));
    const vault = new SqliteVaultStore({ dbPath: ':memory:', cipher });
    const p = new SyncPipeline({
      vaultStore: vault,
      trackResolver: new DefaultTrackResolver({ vaultStore: vault }),
      entitlementGate: new OpenSourceEntitlementGate()
    });
    const s = createServer({ vaultStore: vault, syncPipeline: p });

    try {
      const older = vault.upsertCanonicalTrack({
        userId: 'local-user',
        title: '旧歌 A',
        artist: '艺人 A',
        now: 1_000
      });
      const newer = vault.upsertCanonicalTrack({
        userId: 'local-user',
        title: '新歌 B',
        artist: '艺人 B',
        now: 2_000
      });

      // 模拟旧歌在 Apple Music 已 synced，Spotify 仍是 unavailable 事件；且 updatedAt 被刷到最新
      vault.linkPlatformItem({
        userId: 'local-user',
        canonicalTrackId: older.id,
        platform: 'qishui',
        role: 'source',
        platformTrackId: 'qs-a',
        rawTitle: '旧歌 A',
        rawArtist: '艺人 A',
        syncStatus: 'unavailable',
        now: 1_000
      });
      vault.linkPlatformItem({
        userId: 'local-user',
        canonicalTrackId: older.id,
        platform: 'apple_music',
        role: 'target',
        platformTrackId: 'am-a',
        rawTitle: '旧歌 A',
        rawArtist: '艺人 A',
        syncStatus: 'synced',
        now: 50_000
      });
      vault.rebindTargetItem({
        userId: 'local-user',
        canonicalTrackId: older.id,
        platform: 'apple_music',
        newPlatformTrackId: 'am-a',
        rawTitle: '旧歌 A',
        rawArtist: '艺人 A',
        syncStatus: 'synced',
        now: 60_000
      });
      vault.recordSyncEvent({
        userId: 'local-user',
        canonicalTrackId: older.id,
        sourcePlatform: 'qishui',
        targetPlatform: 'spotify',
        resolutionStage: 'agent',
        status: 'unavailable',
        reason: 'Spotify 暂无正版',
        createdAt: 61_000
      });

      vault.linkPlatformItem({
        userId: 'local-user',
        canonicalTrackId: newer.id,
        platform: 'apple_music',
        role: 'target',
        platformTrackId: 'am-b',
        rawTitle: '新歌 B',
        rawArtist: '艺人 B',
        syncStatus: 'synced',
        now: 2_000
      });
      vault.linkPlatformItem({
        userId: 'local-user',
        canonicalTrackId: newer.id,
        platform: 'spotify',
        role: 'target',
        platformTrackId: 'sp-b',
        rawTitle: '新歌 B',
        rawArtist: '艺人 B',
        syncStatus: 'synced',
        now: 2_500
      });
      vault.recordSyncEvent({
        userId: 'local-user',
        canonicalTrackId: newer.id,
        sourcePlatform: 'qishui',
        targetPlatform: 'spotify',
        resolutionStage: 'cache',
        status: 'synced',
        reason: '命中已有来源映射缓存',
        createdAt: 62_000
      });

      // Bug B & C：全部列表非空、无重复行、严格按 createdAt DESC 排序
      const allRes = await s.inject({ method: 'GET', url: '/v1/vault/tracks?limit=50&offset=0' });
      expect(allRes.statusCode).toBe(200);
      const allBody = allRes.json<{
        total: number;
        items: Array<{ canonical: { id: string; title: string } }>;
      }>();
      expect(allBody.total).toBe(2);
      expect(allBody.items.map((item) => item.canonical.id)).toEqual([newer.id, older.id]);

      // Bug D：Apple Music 已 synced 但 Spotify unavailable 的曲目仍出现在 status=unavailable
      const unavailRes = await s.inject({
        method: 'GET',
        url: '/v1/vault/tracks?status=unavailable&limit=50&offset=0'
      });
      expect(unavailRes.statusCode).toBe(200);
      const unavailBody = unavailRes.json<{
        total: number;
        items: Array<{ canonical: { id: string; title: string } }>;
      }>();
      expect(unavailBody.total).toBe(1);
      expect(unavailBody.items[0]?.canonical.id).toBe(older.id);

      // Bug E：GET /v1/activity 返回真实的 trackTitle 与 trackArtist
      const activityRes = await s.inject({ method: 'GET', url: '/v1/activity?limit=10&offset=0' });
      expect(activityRes.statusCode).toBe(200);
      const activityBody = activityRes.json<{
        total: number;
        items: Array<{
          resolutionStage: string;
          trackTitle: string | null;
          trackArtist: string | null;
        }>;
      }>();
      expect(activityBody.total).toBe(2);
      expect(activityBody.items[0]).toMatchObject({
        resolutionStage: 'cache',
        trackTitle: '新歌 B',
        trackArtist: '艺人 B'
      });
      expect(activityBody.items[1]).toMatchObject({
        resolutionStage: 'agent',
        trackTitle: '旧歌 A',
        trackArtist: '艺人 A'
      });
    } finally {
      await s.close();
      vault.close();
    }
  });
});
