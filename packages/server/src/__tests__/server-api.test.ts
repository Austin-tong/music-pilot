import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  AesGcmSecretCipher,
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
});
