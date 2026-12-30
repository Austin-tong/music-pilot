import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AesGcmSecretCipher,
  DefaultTrackResolver,
  DomainError,
  OpenSourceEntitlementGate,
  RateLimitedError,
  SqliteVaultStore,
  SyncPipeline,
  type SourceAdapter,
  type TargetAdapter
} from '../../../core/src/index.js';
import { createServer } from '../server.js';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

function createHarness(options: {
  sourceAdapter?: SourceAdapter;
  targetAdapters: Record<string, TargetAdapter>;
}) {
  const dir = mkdtempSync(join(tmpdir(), 'mp-anti-ban-srv-'));
  tempDirs.push(dir);
  const cipher = AesGcmSecretCipher.fromBase64Key(Buffer.alloc(32, 9).toString('base64'));
  const vaultStore = new SqliteVaultStore({ dbPath: join(dir, 'vault.db'), cipher });
  const syncPipeline = new SyncPipeline({
    vaultStore,
    trackResolver: new DefaultTrackResolver({ vaultStore }),
    entitlementGate: new OpenSourceEntitlementGate(),
    targetAdapters: options.targetAdapters
  });
  const server = createServer({
    vaultStore,
    syncPipeline,
    sourceAdapters: options.sourceAdapter ? { qishui: options.sourceAdapter } : {},
    targetAdapters: options.targetAdapters,
    logger: false
  });
  return { vaultStore, syncPipeline, server };
}

describe('Server 防封号回归', () => {
  it('P1③: GET /v1/targets/:platform/search 写入并尊重目标级 429 冷却表', async () => {
    const searchCatalog = vi.fn().mockRejectedValue(new RateLimitedError(120_000, '429'));
    const { vaultStore, server } = createHarness({
      targetAdapters: {
        spotify: {
          id: 'spotify',
          checkAuth: vi.fn(),
          searchCatalog,
          addToLibrary: vi.fn()
        }
      }
    });
    vaultStore.saveAccount({
      userId: 'local-user',
      platform: 'spotify',
      status: 'connected',
      plaintextCredentials: '{}'
    });

    const first = await server.inject({
      method: 'GET',
      url: '/v1/targets/spotify/search?q=hello'
    });
    expect(first.statusCode).toBe(429);
    expect(searchCatalog).toHaveBeenCalledTimes(1);

    // 冷却期内再次直接搜索：直接返回 429，不发外部请求
    const second = await server.inject({
      method: 'GET',
      url: '/v1/targets/spotify/search?q=hello'
    });
    expect(second.statusCode).toBe(429);
    expect(searchCatalog).toHaveBeenCalledTimes(1);

    await server.close();
    vaultStore.close();
  });

  it('P1① & P1④: POST /v1/sync/run 在 Apple 429 时继续写入健康 Spotify 并冻结源游标；瞬态错误亦冻结源游标', async () => {
    const spotifyAdded: string[] = [];
    const sourceAdapter: SourceAdapter = {
      id: 'qishui',
      checkAuth: vi.fn(),
      fetchLikesSince: vi.fn(() =>
        Promise.resolve({
          items: [
            {
              platform: 'qishui' as const,
              platformTrackId: 'qs-1',
              title: 'Track One',
              artist: 'Artist One',
              album: 'Album One',
              isrc: null,
              durationMs: 180_000,
              url: 'https://qishui.test/qs-1'
            }
          ],
          nextCursor: 'cursor-after',
          hasMore: false
        })
      ),
      fetchAllLikesPaged: vi.fn(() =>
        Promise.resolve({ items: [], nextCursor: null, hasMore: false })
      )
    };
    const appleAdapter: TargetAdapter = {
      id: 'apple_music',
      checkAuth: vi.fn(),
      searchCatalog: vi.fn().mockRejectedValue(new RateLimitedError(120_000, 'apple 429')),
      addToLibrary: vi.fn()
    };
    const spotifyAdapter: TargetAdapter = {
      id: 'spotify',
      checkAuth: vi.fn(),
      searchCatalog: vi.fn(() =>
        Promise.resolve([
          {
            platform: 'spotify' as const,
            catalogTrackId: 'sp-1',
            title: 'Track One',
            artist: 'Artist One',
            album: 'Album One',
            releaseYear: 2024,
            isrc: null,
            url: null,
            variantKind: 'original' as const
          }
        ])
      ),
      addToLibrary: vi.fn((_acc, id: string) => {
        spotifyAdded.push(id);
        return Promise.resolve({ added: true, alreadyPresent: false, catalogTrackId: id });
      })
    };

    const { vaultStore, server } = createHarness({
      sourceAdapter,
      targetAdapters: { apple_music: appleAdapter, spotify: spotifyAdapter }
    });
    vaultStore.saveAccount({
      userId: 'local-user',
      platform: 'qishui',
      status: 'connected',
      plaintextCredentials: '{}',
      cursor: 'cursor-before'
    });
    vaultStore.saveAccount({
      userId: 'local-user',
      platform: 'apple_music',
      status: 'connected',
      plaintextCredentials: '{}'
    });
    vaultStore.saveAccount({
      userId: 'local-user',
      platform: 'spotify',
      status: 'connected',
      plaintextCredentials: '{}'
    });

    const res = await server.inject({
      method: 'POST',
      url: '/v1/sync/run',
      payload: {}
    });
    expect(res.statusCode).toBe(200);
    const body = res.json<{
      status: string;
      aborted: boolean;
      rateLimitedTargets?: string[];
    }>();
    expect(body.status).toBe('aborted');
    expect(body.aborted).toBe(true);
    expect(body.rateLimitedTargets).toEqual(['apple_music']);
    expect(spotifyAdded).toEqual(['sp-1']);
    expect(vaultStore.getAccount('local-user', 'qishui')?.cursor).toBe('cursor-before');

    // 瞬态错误验证：换一首未缓存的新歌 qs-2，Spotify 单目标 UPSTREAM_TIMEOUT 时同样冻结源游标且不标 expired
    (sourceAdapter.fetchLikesSince as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      items: [
        {
          platform: 'qishui' as const,
          platformTrackId: 'qs-2',
          title: 'Track Two',
          artist: 'Artist Two',
          album: 'Album Two',
          isrc: null,
          durationMs: 180_000,
          url: 'https://qishui.test/qs-2'
        }
      ],
      nextCursor: 'cursor-after',
      hasMore: false
    });
    (spotifyAdapter.searchCatalog as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
      new DomainError('UPSTREAM_TIMEOUT', 'timeout')
    );
    const res2 = await server.inject({
      method: 'POST',
      url: '/v1/sync/run',
      payload: { targetPlatform: 'spotify' }
    });
    expect(res2.statusCode).toBe(200);
    expect(res2.json<{ status: string; aborted: boolean; transientFailedTargets?: string[] }>()).toMatchObject({
      status: 'aborted',
      aborted: true,
      transientFailedTargets: ['spotify']
    });
    expect(vaultStore.getAccount('local-user', 'spotify')?.status).toBe('connected');
    expect(vaultStore.getAccount('local-user', 'qishui')?.cursor).toBe('cursor-before');

    await server.close();
    vaultStore.close();
  });

  it('回归2: 汽水历史导入全目标 503 返回 HTTP 503；双目标 Apple 429 显式上报 rateLimitedTargets 且 importedCount 如实反映', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mp-anti-ban-hist-'));
    tempDirs.push(dir);
    const cipher = AesGcmSecretCipher.fromBase64Key(Buffer.alloc(32, 11).toString('base64'));
    const vaultStore = new SqliteVaultStore({ dbPath: join(dir, 'vault.db'), cipher });
    const items = [
      {
        platform: 'qishui' as const,
        platformTrackId: 'h-1',
        title: 'Hist One',
        artist: 'Artist H',
        album: 'Album H',
        isrc: null,
        durationMs: 180_000,
        url: 'https://qishui.test/h-1'
      },
      {
        platform: 'qishui' as const,
        platformTrackId: 'h-2',
        title: 'Hist Two',
        artist: 'Artist H',
        album: 'Album H',
        isrc: null,
        durationMs: 180_000,
        url: 'https://qishui.test/h-2'
      }
    ];
    const qishuiSourceAdapter = {
      id: 'qishui' as const,
      checkAuth: vi.fn(),
      fetchLikesSince: vi.fn(),
      fetchAllLikesPaged: vi.fn(() =>
        Promise.resolve({ items, nextCursor: null, hasMore: false })
      ),
      fetchHistoryBatch: vi.fn(() =>
        Promise.resolve({ items, nextCursor: null, hasMore: false, total: items.length })
      )
    };
    const appleAdapter: TargetAdapter = {
      id: 'apple_music',
      checkAuth: vi.fn(),
      searchCatalog: vi.fn().mockRejectedValue(
        new DomainError('UPSTREAM_ERROR', 'Apple Music 上游请求失败 (HTTP 503)')
      ),
      addToLibrary: vi.fn()
    };
    const spotifyAdapter: TargetAdapter = {
      id: 'spotify',
      checkAuth: vi.fn(),
      searchCatalog: vi.fn((_acc, query: string) =>
        Promise.resolve([
          {
            platform: 'spotify' as const,
            catalogTrackId: `sp-${query}`,
            title: query.replace(' Artist H', ''),
            artist: 'Artist H',
            album: 'Album H',
            releaseYear: 2024,
            isrc: null,
            url: null,
            variantKind: 'original' as const
          }
        ])
      ),
      addToLibrary: vi.fn((_acc, id: string) =>
        Promise.resolve({ added: true, alreadyPresent: false, catalogTrackId: id })
      )
    };

    const targetAdapters = { apple_music: appleAdapter, spotify: spotifyAdapter };
    const syncPipeline = new SyncPipeline({
      vaultStore,
      trackResolver: new DefaultTrackResolver({ vaultStore }),
      entitlementGate: new OpenSourceEntitlementGate(),
      targetAdapters
    });
    const server = createServer({
      vaultStore,
      syncPipeline,
      sourceAdapters: { qishui: qishuiSourceAdapter },
      qishuiSourceAdapter: qishuiSourceAdapter as unknown as Parameters<typeof createServer>[0]['qishuiSourceAdapter'],
      targetAdapters,
      logger: false
    });

    vaultStore.saveAccount({
      userId: 'local-user',
      platform: 'qishui',
      status: 'connected',
      plaintextCredentials: '{}'
    });
    vaultStore.saveAccount({
      userId: 'local-user',
      platform: 'apple_music',
      status: 'connected',
      plaintextCredentials: '{}'
    });

    // 仅 Apple 连接且 503：绝不能返回 HTTP 200 + importedCount=2
    const res503 = await server.inject({
      method: 'POST',
      url: '/v1/connections/qishui/import-history',
      payload: { range: 'all', page: 1, pageSize: 10 }
    });
    expect(res503.statusCode).toBe(503);
    expect(res503.json<{ error: { code: string } }>().error.code).toBe('UPSTREAM_UNAVAILABLE');

    // 双目标连接且 Apple 429、Spotify 正常：显式上报 rateLimitedTargets，importedCount 如实为 2
    vaultStore.saveAccount({
      userId: 'local-user',
      platform: 'spotify',
      status: 'connected',
      plaintextCredentials: '{}'
    });
    (appleAdapter.searchCatalog as ReturnType<typeof vi.fn>).mockRejectedValue(
      new RateLimitedError(120_000, 'apple 429')
    );

    const resPartial = await server.inject({
      method: 'POST',
      url: '/v1/connections/qishui/import-history',
      payload: { range: 'all', page: 1, pageSize: 10 }
    });
    expect(resPartial.statusCode).toBe(200);
    const body = resPartial.json<{
      importedCount: number;
      rateLimitedTargets?: string[];
      batches: Array<{ targetPlatform: string; synced: number }>;
    }>();
    expect(body.rateLimitedTargets).toEqual(['apple_music']);
    expect(body.importedCount).toBe(2);
    expect(body.batches.map((b) => b.targetPlatform)).toEqual(['spotify']);

    await server.close();
    vaultStore.close();
  });
});
