import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mapAppleMusicSongToCatalogTrack } from '../../../adapters/apple-music/src/index.js';
import { mapSpotifyTrackToCatalogTrack } from '../../../adapters/spotify/src/index.js';
import { QishuiSourceAdapter, serializeQishuiCredentials } from '../../../adapters/qishui/src/index.js';
import {
  AesGcmSecretCipher,
  DefaultTrackResolver,
  OpenSourceEntitlementGate,
  SqliteVaultStore,
  SyncPipeline,
  SyncScheduler,
  type LlmGateway,
  type SourceAdapter,
  type TargetAdapter,
  type TargetCatalogTrack
} from '../../../core/src/index.js';
import { createServer } from '../server.js';

function createTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function makeTestCipher(): AesGcmSecretCipher {
  return AesGcmSecretCipher.fromBase64Key(Buffer.alloc(32, 7).toString('base64'));
}

function makeFakeTargetAdapter(results: TargetCatalogTrack[] = []): TargetAdapter {
  return {
    id: 'apple_music',
    checkAuth: vi.fn().mockResolvedValue({ valid: true, accountLabel: 'cn', expiresAt: null }),
    searchCatalog: vi.fn().mockResolvedValue(results),
    addToLibrary: vi.fn().mockImplementation((_account, catalogTrackId: string) =>
      Promise.resolve({ added: true, alreadyPresent: false, catalogTrackId })
    )
  };
}

describe('PR-5 后端轻量能力补齐', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it('artworkUrl：迁移持久化、不以 null 覆盖有效封面、Apple Music 与汽水提取封面', async () => {
    const store = new SqliteVaultStore({ dbPath: ':memory:', cipher: makeTestCipher() });
    try {
      const created = store.upsertCanonicalTrack({
        userId: 'u1',
        isrc: 'TWA530300403',
        title: '晴天',
        artist: '周杰伦',
        artworkUrl: 'https://is1-ssl.mzstatic.com/image/thumb/cover/300x300bb.jpg'
      });
      expect(created.artworkUrl).toBe('https://is1-ssl.mzstatic.com/image/thumb/cover/300x300bb.jpg');

      const updatedWithNull = store.upsertCanonicalTrack({
        userId: 'u1',
        isrc: 'TWA530300403',
        title: '晴天',
        artist: '周杰伦',
        artworkUrl: null
      });
      expect(updatedWithNull.artworkUrl).toBe(
        'https://is1-ssl.mzstatic.com/image/thumb/cover/300x300bb.jpg'
      );

      // Apple Music {w}x{h} 模板替换
      const amTrack = mapAppleMusicSongToCatalogTrack({
        id: '123456',
        attributes: {
          name: '晴天',
          artistName: '周杰伦',
          albumName: '叶惠美',
          releaseDate: '2003-07-31',
          isrc: 'TWA530300403',
          artwork: { url: 'https://is1-ssl.mzstatic.com/image/{w}x{h}bb.jpg' },
          url: 'https://music.apple.com/cn/song/123456'
        }
      });
      expect(amTrack?.artworkUrl).toBe('https://is1-ssl.mzstatic.com/image/300x300bb.jpg');

      // Spotify album.images 封面提取（优先接近 300px，缺省 null）
      const spotifyTrack = mapSpotifyTrackToCatalogTrack({
        id: 'sp-1',
        name: '晴天',
        artists: [{ name: '周杰伦' }],
        album: {
          name: '叶惠美',
          release_date: '2003-07-31',
          images: [
            { url: 'https://i.scdn.co/image/640.jpg', width: 640, height: 640 },
            { url: 'https://i.scdn.co/image/300.jpg', width: 300, height: 300 }
          ]
        },
        external_ids: { isrc: 'TWA530300403' },
        external_urls: { spotify: 'https://open.spotify.com/track/sp-1' }
      });
      expect(spotifyTrack?.artworkUrl).toBe('https://i.scdn.co/image/300.jpg');
      const spotifyNoCover = mapSpotifyTrackToCatalogTrack({
        id: 'sp-2',
        name: '无图曲目',
        artists: [{ name: '歌手B' }],
        album: { name: '专辑B' }
      });
      expect(spotifyNoCover?.artworkUrl).toBeNull();

      // 汽水提取封面与缺省 null
      const qishuiCreds = serializeQishuiCredentials({
        cookie: 'sessionid=test-cookie',
        sessionId: 'test-cookie',
        platformUserId: 'q1',
        device: { aid: '386088', deviceId: 'd1', installId: 'i1' }
      });
      const qishuiAdapter = new QishuiSourceAdapter({
        fetchImpl: vi.fn().mockResolvedValue(
          new Response(
            JSON.stringify({
              status_code: 0,
              mixed_collections: [
                {
                  playable: {
                    id: '100',
                    name: '有图曲目',
                    artists: [{ name: '歌手A' }],
                    album: { name: '专辑A', url_cover: { urls: ['https://cdn.example.com/a.jpg'] } }
                  }
                },
                {
                  playable: {
                    id: '101',
                    name: '无图曲目',
                    artists: [{ name: '歌手B' }]
                  }
                }
              ],
              has_more: false
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          )
        )
      });
      const page = await qishuiAdapter.fetchHistoryBatch(
        {
          id: 'acc1',
          userId: 'u1',
          platform: 'qishui',
          status: 'connected',
          credentials: qishuiCreds,
          cursor: null,
          lastVerifiedAt: null,
          createdAt: 0,
          updatedAt: 0
        },
        1,
        10
      );
      expect(page.items[0]?.artworkUrl).toBe('https://cdn.example.com/a.jpg');
      expect(page.items[1]?.artworkUrl).toBeNull();
    } finally {
      store.close();
    }
  });

  it('GET /v1/targets/:platform/search：支持别名归一化、limit 限制与未连接脱敏 409', async () => {
    const store = new SqliteVaultStore({ dbPath: ':memory:', cipher: makeTestCipher() });
    const targetAdapter = makeFakeTargetAdapter([
      {
        platform: 'apple_music',
        catalogTrackId: 'am-1',
        title: '晴天',
        artist: '周杰伦',
        album: '叶惠美',
        releaseYear: 2003,
        isrc: 'TWA530300403',
        url: 'https://music.apple.com/cn/song/1',
        artworkUrl: 'https://cdn.example.com/1.jpg',
        variantKind: 'original'
      },
      {
        platform: 'apple_music',
        catalogTrackId: 'am-2',
        title: '晴天 (Live)',
        artist: '周杰伦',
        album: '地表最强',
        releaseYear: 2019,
        isrc: null,
        url: 'https://music.apple.com/cn/song/2',
        artworkUrl: null,
        variantKind: 'live'
      }
    ]);
    const pipeline = new SyncPipeline({
      vaultStore: store,
      trackResolver: new DefaultTrackResolver({ vaultStore: store }),
      entitlementGate: new OpenSourceEntitlementGate(),
      targetAdapters: { apple_music: targetAdapter }
    });
    const app = createServer({
      vaultStore: store,
      syncPipeline: pipeline,
      targetAdapters: { apple_music: targetAdapter }
    });

    try {
      // 未连接时返回脱敏 409
      const disconnectedRes = await app.inject({
        method: 'GET',
        url: '/v1/targets/apple-music/search?q=晴天'
      });
      expect(disconnectedRes.statusCode).toBe(409);

      // 不支持平台返回 400
      const invalidPlatformRes = await app.inject({
        method: 'GET',
        url: '/v1/targets/unknown/search?q=晴天'
      });
      expect(invalidPlatformRes.statusCode).toBe(400);

      // 连接后支持 apple-music / apple_music 别名与 limit 截断
      store.saveAccount({
        userId: 'local-user',
        platform: 'apple_music',
        status: 'connected',
        plaintextCredentials: JSON.stringify({
          developerToken: 'dev-secret',
          mediaUserToken: 'user-secret',
          storefront: 'cn'
        })
      });

      const res1 = await app.inject({
        method: 'GET',
        url: '/v1/targets/apple-music/search?q=晴天&limit=1'
      });
      expect(res1.statusCode).toBe(200);
      const body1 = res1.json<{ platform: string; items: Array<{ platformTrackId: string; artworkUrl: string | null }> }>();
      expect(body1.platform).toBe('apple_music');
      expect(body1.items).toHaveLength(1);
      expect(body1.items[0]?.platformTrackId).toBe('am-1');
      expect(body1.items[0]?.artworkUrl).toBe('https://cdn.example.com/1.jpg');

      const res2 = await app.inject({
        method: 'GET',
        url: '/v1/targets/apple_music/search?q=晴天'
      });
      expect(res2.statusCode).toBe(200);
      expect(res2.json<{ items: unknown[] }>().items).toHaveLength(2);
    } finally {
      await app.close();
      store.close();
    }
  });

  it('GET/PATCH /v1/settings：真实持久化，关闭自动同步跳过调度，关闭 AI 兜底零模型调用', async () => {
    const store = new SqliteVaultStore({ dbPath: ':memory:', cipher: makeTestCipher() });
    const completeWithTools = vi.fn().mockRejectedValue(new Error('should not be called'));
    const llmMock: LlmGateway = {
      listConfiguredProfiles: () => [],
      healthCheck: () =>
        Promise.resolve({ ok: true, provider: 'mock', modelId: 'mock', latencyMs: 1 }),
      completeWithTools
    };
    const resolver = new DefaultTrackResolver({ vaultStore: store, llmGateway: llmMock });
    const targetAdapter = makeFakeTargetAdapter([]);
    const fetchLikesSince = vi.fn().mockResolvedValue({ items: [], nextCursor: null, hasMore: false });
    const sourceAdapter: SourceAdapter = {
      id: 'qishui',
      checkAuth: vi.fn().mockResolvedValue({ valid: true, accountLabel: 'q', expiresAt: null }),
      fetchLikesSince,
      fetchAllLikesPaged: vi.fn().mockResolvedValue({ items: [], nextCursor: null, hasMore: false })
    };
    const pipeline = new SyncPipeline({
      vaultStore: store,
      trackResolver: resolver,
      entitlementGate: new OpenSourceEntitlementGate(),
      targetAdapters: { apple_music: targetAdapter }
    });
    const scheduler = new SyncScheduler({
      vaultStore: store,
      syncPipeline: pipeline,
      sourceAdapters: { qishui: sourceAdapter },
      targetPlatform: 'apple_music'
    });
    const app = createServer({
      vaultStore: store,
      syncPipeline: pipeline,
      sourceAdapters: { qishui: sourceAdapter },
      targetAdapters: { apple_music: targetAdapter },
      syncScheduler: scheduler
    });

    try {
      store.saveAccount({
        userId: 'local-user',
        platform: 'qishui',
        status: 'connected',
        plaintextCredentials: 'dummy'
      });
      store.saveAccount({
        userId: 'local-user',
        platform: 'apple_music',
        status: 'connected',
        plaintextCredentials: JSON.stringify({
          developerToken: 'dev',
          mediaUserToken: 'usr',
          storefront: 'cn'
        })
      });

      const initial = await app.inject({ method: 'GET', url: '/v1/settings' });
      expect(initial.statusCode).toBe(200);
      expect(initial.json()).toMatchObject({
        autoSyncEnabled: true,
        aiFallbackEnabled: true,
        aiConfigured: true
      });

      const patched = await app.inject({
        method: 'PATCH',
        url: '/v1/settings',
        payload: { autoSyncEnabled: false, aiFallbackEnabled: false }
      });
      expect(patched.statusCode).toBe(200);
      expect(patched.json()).toMatchObject({
        autoSyncEnabled: false,
        aiFallbackEnabled: false,
        aiConfigured: true
      });

      // 自动同步关闭时，调度器跳过巡检
      const tickRes = await scheduler.tickSource('qishui');
      expect(tickRes.status).toBe('skipped_disabled');
      expect(fetchLikesSince).not.toHaveBeenCalled();

      // AI 兜底关闭时，SyncPipeline 跳过 L3，零模型调用
      const syncRes = await pipeline.ingestAndSync(
        'local-user',
        [
          {
            platform: 'qishui',
            platformTrackId: 'unmatched-1',
            title: '抖音冷门慢速翻唱',
            artist: '路人甲',
            album: null,
            isrc: null,
            durationMs: 180_000,
            url: null
          }
        ],
        { targetPlatform: 'apple_music' }
      );
      expect(syncRes.unavailable).toBe(1);
      expect(completeWithTools).not.toHaveBeenCalled();

      // 回归测试（P1 #1）：重新开启 autoSyncEnabled 但保持 aiFallbackEnabled=false，
      // SyncScheduler 后台巡检同样必须遵循持久化偏好、零模型调用
      await app.inject({
        method: 'PATCH',
        url: '/v1/settings',
        payload: { autoSyncEnabled: true, aiFallbackEnabled: false }
      });
      scheduler.resumeSource('qishui');
      fetchLikesSince.mockResolvedValueOnce({
        items: [
          {
            platform: 'qishui',
            platformTrackId: 'unmatched-sched-1',
            title: '后台巡检冷门翻唱',
            artist: '路人乙',
            album: null,
            isrc: null,
            durationMs: 180_000,
            url: null
          }
        ],
        nextCursor: 'cursor-1',
        hasMore: false
      });
      const schedRes = await scheduler.tickSource('qishui');
      expect(schedRes.status).toBe('completed');
      expect(schedRes.batches[0]?.unavailable).toBe(1);
      expect(completeWithTools).not.toHaveBeenCalled();
    } finally {
      await scheduler.stop();
      await app.close();
      store.close();
    }
  });

  it('POST /v1/connections/qishui/import-history：支持时间范围过滤与无时间戳安全兜底', async () => {
    const store = new SqliteVaultStore({ dbPath: ':memory:', cipher: makeTestCipher() });
    const now = Date.now();
    const recentTs = now - 10 * 24 * 60 * 60 * 1000;
    const oldTs = now - 400 * 24 * 60 * 60 * 1000;
    const qishuiCreds = serializeQishuiCredentials({
      cookie: 'sessionid=hist',
      sessionId: 'hist',
      platformUserId: 'q1',
      device: { aid: '386088', deviceId: 'd1', installId: 'i1' }
    });

    const targetAdapter = makeFakeTargetAdapter([]);
    let returnTimestamps = true;
    const qishuiAdapter = new QishuiSourceAdapter({
      fetchImpl: vi.fn().mockImplementation(() => {
        const items = returnTimestamps
          ? [
              {
                playable: { id: 't-new', name: '新歌', artists: [{ name: 'A' }] },
                collected_at: Math.floor(recentTs / 1000)
              },
              {
                playable: { id: 't-old', name: '老歌', artists: [{ name: 'B' }] },
                collected_at: Math.floor(oldTs / 1000)
              }
            ]
          : [
              { playable: { id: 't-1', name: '第一首', artists: [{ name: 'A' }] } },
              { playable: { id: 't-2', name: '第二首', artists: [{ name: 'B' }] } }
            ];
        return Promise.resolve(
          new Response(
            JSON.stringify({ status_code: 0, mixed_collections: items, has_more: false }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          )
        );
      })
    });
    const pipeline = new SyncPipeline({
      vaultStore: store,
      trackResolver: new DefaultTrackResolver({ vaultStore: store }),
      entitlementGate: new OpenSourceEntitlementGate(),
      targetAdapters: { apple_music: targetAdapter }
    });
    const app = createServer({
      vaultStore: store,
      syncPipeline: pipeline,
      sourceAdapters: { qishui: qishuiAdapter },
      targetAdapters: { apple_music: targetAdapter },
      qishuiSourceAdapter: qishuiAdapter
    });

    try {
      store.saveAccount({
        userId: 'local-user',
        platform: 'qishui',
        status: 'connected',
        plaintextCredentials: qishuiCreds
      });
      store.saveAccount({
        userId: 'local-user',
        platform: 'apple_music',
        status: 'connected',
        plaintextCredentials: JSON.stringify({
          developerToken: 'dev',
          mediaUserToken: 'usr',
          storefront: 'cn'
        })
      });

      const tsRes = await app.inject({
        method: 'POST',
        url: '/v1/connections/qishui/import-history',
        payload: { range: '3m', dryRun: true }
      });
      expect(tsRes.statusCode).toBe(200);
      expect(tsRes.json<{ filterMode: string; importedCount: number }>()).toMatchObject({
        filterMode: 'timestamp',
        importedCount: 1
      });

      returnTimestamps = false;
      const fbRes = await app.inject({
        method: 'POST',
        url: '/v1/connections/qishui/import-history',
        payload: { range: '3m', limit: 1, dryRun: true }
      });
      expect(fbRes.statusCode).toBe(200);
      expect(fbRes.json<{ filterMode: string; importedCount: number }>()).toMatchObject({
        filterMode: 'recent_fallback',
        importedCount: 1
      });

      const allRes = await app.inject({
        method: 'POST',
        url: '/v1/connections/qishui/import-history',
        payload: { range: 'all', dryRun: true }
      });
      expect(allRes.statusCode).toBe(200);
      expect(allRes.json<{ filterMode: string; importedCount: number }>()).toMatchObject({
        filterMode: 'all',
        importedCount: 2
      });
    } finally {
      await app.close();
      store.close();
    }
  });

  it('静态托管与 SPA fallback：开启管理员口令时静态页正常加载且 /v1/* 保持 401 保护', async () => {
    const dir = createTempDir('mp-web-dist-');
    tempDirs.push(dir);
    mkdirSync(join(dir, 'assets'), { recursive: true });
    writeFileSync(join(dir, 'index.html'), '<!doctype html><div id="root">L1-OK</div>');
    writeFileSync(join(dir, 'assets', 'app.js'), 'console.log("ok")');

    const store = new SqliteVaultStore({ dbPath: ':memory:', cipher: makeTestCipher() });
    const pipeline = new SyncPipeline({
      vaultStore: store,
      trackResolver: new DefaultTrackResolver({ vaultStore: store }),
      entitlementGate: new OpenSourceEntitlementGate()
    });
    const app = createServer({
      vaultStore: store,
      syncPipeline: pipeline,
      staticDir: dir,
      auth: { adminPassword: 'secret-password' }
    });

    try {
      const rootRes = await app.inject({ method: 'GET', url: '/' });
      expect(rootRes.statusCode).toBe(200);
      expect(rootRes.body).toContain('L1-OK');

      const spaRes = await app.inject({ method: 'GET', url: '/connections' });
      expect(spaRes.statusCode).toBe(200);
      expect(spaRes.body).toContain('L1-OK');

      const assetRes = await app.inject({ method: 'GET', url: '/assets/app.js' });
      expect(assetRes.statusCode).toBe(200);
      expect(assetRes.headers['content-type']).toContain('javascript');

      const apiRes = await app.inject({ method: 'GET', url: '/v1/vault/tracks' });
      expect(apiRes.statusCode).toBe(401);

      const healthRes = await app.inject({ method: 'GET', url: '/health' });
      expect(healthRes.statusCode).toBe(200);
    } finally {
      await app.close();
      store.close();
    }
  });
});
