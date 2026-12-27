import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AesGcmSecretCipher,
  AuthExpiredError,
  DefaultTrackResolver,
  OpenSourceEntitlementGate,
  SqliteVaultStore,
  SyncPipeline,
  type SourceTrackCandidate,
  type TargetAdapter,
  type TargetCatalogTrack
} from '../index.js';

const USER_ID = 'user-pipeline-test';
const MASTER_KEY = 'abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789';

function trackCandidate(id: string, title: string, artist: string, isrc: string | null = null): SourceTrackCandidate {
  return {
    platform: 'qishui',
    platformTrackId: id,
    title,
    artist,
    album: null,
    isrc,
    durationMs: null,
    url: null
  };
}

describe('SyncPipeline 编排与不变量', () => {
  let vault: SqliteVaultStore;

  beforeEach(() => {
    vault = new SqliteVaultStore({
      dbPath: ':memory:',
      cipher: new AesGcmSecretCipher(Buffer.from(MASTER_KEY, 'hex'))
    });
    vault.saveAccount({
      userId: USER_ID,
      platform: 'apple_music',
      status: 'connected',
      plaintextCredentials: JSON.stringify({ devToken: 'd', userToken: 'u' })
    });
  });

  afterEach(() => {
    vault.close();
  });

  it('幂等重跑不重复调用 addToLibrary，且记录 sync_events', async () => {
    const catalog: Record<string, TargetCatalogTrack[]> = {
      '晴天 周杰伦': [
        {
          platform: 'apple_music',
          catalogTrackId: 'am-1',
          title: '晴天',
          artist: '周杰伦',
          album: '叶惠美',
          releaseYear: 2003,
          isrc: 'CNZ120300001',
          url: null,
          variantKind: 'original'
        }
      ]
    };

    const addSpy = vi.fn((_acc, catalogTrackId: string) =>
      Promise.resolve({ added: true, alreadyPresent: false, catalogTrackId })
    );
    const targetAdapter: TargetAdapter = {
      id: 'apple_music',
      checkAuth: () => Promise.resolve({ valid: true, accountLabel: 'ok', expiresAt: null }),
      searchCatalog: (_acc, query) => Promise.resolve(catalog[query] ?? []),
      addToLibrary: addSpy
    };

    const pipeline = new SyncPipeline({
      vaultStore: vault,
      trackResolver: new DefaultTrackResolver({ vaultStore: vault }),
      entitlementGate: new OpenSourceEntitlementGate(),
      targetAdapters: { apple_music: targetAdapter }
    });

    const item = trackCandidate('qs-1', '晴天', '周杰伦', 'CNZ120300001');
    const first = await pipeline.ingestAndSync(USER_ID, [item], {
      targetPlatform: 'apple_music',
      allowAgentFallback: false
    });
    expect(first.synced).toBe(1);
    expect(first.skipped).toBe(0);
    expect(addSpy).toHaveBeenCalledTimes(1);

    const second = await pipeline.ingestAndSync(USER_ID, [item], {
      targetPlatform: 'apple_music',
      allowAgentFallback: false
    });
    expect(second.synced).toBe(1);
    expect(second.skipped).toBe(1);
    expect(second.results[0]?.resolutionStage).toBe('cache');
    expect(addSpy).toHaveBeenCalledTimes(1);

    const events = vault.listSyncEvents({ userId: USER_ID });
    expect(events.total).toBe(2);
  });

  it('同 (userId, targetPlatform) 并发触发串行互斥执行', async () => {
    let active = 0;
    let maxActive = 0;

    const targetAdapter: TargetAdapter = {
      id: 'apple_music',
      checkAuth: () => Promise.resolve({ valid: true, accountLabel: 'ok', expiresAt: null }),
      searchCatalog: async (_acc, query) => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        await new Promise((r) => setTimeout(r, 25));
        active -= 1;
        return [
          {
            platform: 'apple_music',
            catalogTrackId: `am-${query}`,
            title: query.split(' ')[0] ?? query,
            artist: '周杰伦',
            album: null,
            releaseYear: null,
            isrc: null,
            url: null,
            variantKind: 'original'
          }
        ];
      },
      addToLibrary: async (_acc, catalogTrackId) => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        await new Promise((r) => setTimeout(r, 15));
        active -= 1;
        return { added: true, alreadyPresent: false, catalogTrackId };
      }
    };

    const pipeline = new SyncPipeline({
      vaultStore: vault,
      trackResolver: new DefaultTrackResolver({ vaultStore: vault }),
      entitlementGate: new OpenSourceEntitlementGate(),
      targetAdapters: { apple_music: targetAdapter }
    });

    const [a, b] = await Promise.all([
      pipeline.ingestAndSync(USER_ID, [trackCandidate('qs-a', '稻香', '周杰伦')], {
        targetPlatform: 'apple_music',
        allowAgentFallback: false
      }),
      pipeline.ingestAndSync(USER_ID, [trackCandidate('qs-b', '花海', '周杰伦')], {
        targetPlatform: 'apple_music',
        allowAgentFallback: false
      })
    ]);

    expect(a.synced).toBe(1);
    expect(b.synced).toBe(1);
    expect(maxActive).toBe(1);
  });

  it('遇到 AuthExpiredError 标记账号 expired 并熔断批次后续写入', async () => {
    const addSpy = vi.fn((_acc, catalogTrackId: string) => {
      if (catalogTrackId === 'am-1') {
        return Promise.reject(new AuthExpiredError('apple_music', 'Music-User-Token expired'));
      }
      return Promise.resolve({ added: true, alreadyPresent: false, catalogTrackId });
    });

    const targetAdapter: TargetAdapter = {
      id: 'apple_music',
      checkAuth: () => Promise.resolve({ valid: false, accountLabel: null, expiresAt: null }),
      searchCatalog: (_acc, query) => {
        const idx = query.includes('第一首') ? '1' : '2';
        return Promise.resolve([
          {
            platform: 'apple_music',
            catalogTrackId: `am-${idx}`,
            title: idx === '1' ? '第一首' : '第二首',
            artist: '艺人',
            album: null,
            releaseYear: null,
            isrc: null,
            url: null,
            variantKind: 'original'
          }
        ]);
      },
      addToLibrary: addSpy
    };

    const pipeline = new SyncPipeline({
      vaultStore: vault,
      trackResolver: new DefaultTrackResolver({ vaultStore: vault }),
      entitlementGate: new OpenSourceEntitlementGate(),
      targetAdapters: { apple_music: targetAdapter }
    });

    const res = await pipeline.ingestAndSync(
      USER_ID,
      [
        trackCandidate('qs-1', '第一首', '艺人'),
        trackCandidate('qs-2', '第二首', '艺人')
      ],
      { targetPlatform: 'apple_music', allowAgentFallback: false }
    );

    expect(res.abortedByAuthExpired).toBe(true);
    expect(res.results).toHaveLength(1);
    expect(res.failed).toBe(1);
    expect(addSpy).toHaveBeenCalledTimes(1);

    const acc = vault.getAccount(USER_ID, 'apple_music');
    expect(acc?.status).toBe('expired');
  });

  it('支持 rebindAndDeliver 与 retryUnavailable', async () => {
    let available = false;
    const addSpy = vi.fn((_acc, catalogTrackId: string) =>
      Promise.resolve({ added: true, alreadyPresent: false, catalogTrackId })
    );
    const targetAdapter: TargetAdapter = {
      id: 'apple_music',
      checkAuth: () => Promise.resolve({ valid: true, accountLabel: 'ok', expiresAt: null }),
      searchCatalog: () =>
        Promise.resolve(
          available
            ? [
                {
                  platform: 'apple_music',
                  catalogTrackId: 'am-retried',
                  title: '冷门好歌',
                  artist: '独立乐队',
                  album: '首专',
                  releaseYear: 2024,
                  isrc: null,
                  url: null,
                  variantKind: 'original'
                }
              ]
            : []
        ),
      addToLibrary: addSpy
    };

    const pipeline = new SyncPipeline({
      vaultStore: vault,
      trackResolver: new DefaultTrackResolver({ vaultStore: vault }),
      entitlementGate: new OpenSourceEntitlementGate(),
      targetAdapters: { apple_music: targetAdapter }
    });

    const initial = await pipeline.ingestAndSync(
      USER_ID,
      [trackCandidate('qs-cold', '冷门好歌', '独立乐队')],
      { targetPlatform: 'apple_music', allowAgentFallback: false }
    );
    expect(initial.unavailable).toBe(1);
    const canonicalId = initial.results[0]?.canonicalTrackId;
    if (!canonicalId) {
      throw new Error('canonicalTrackId missing');
    }

    // 重试恢复
    available = true;
    const retried = await pipeline.retryUnavailable(USER_ID, canonicalId, 'apple_music', {
      allowAgentFallback: false
    });
    expect(retried.status).toBe('synced');
    expect(retried.targetCatalogTrackId).toBe('am-retried');

    // 手动换绑
    const rebound = await pipeline.rebindAndDeliver(
      USER_ID,
      canonicalId,
      'apple_music',
      'am-manual-999',
      { matchReason: '手动选择母带重制版' }
    );
    expect(rebound.status).toBe('synced');
    expect(rebound.targetCatalogTrackId).toBe('am-manual-999');

    const detail = vault.getTrackDetail(USER_ID, canonicalId);
    expect(detail?.targetItems[0]?.platformTrackId).toBe('am-manual-999');
    expect(addSpy).toHaveBeenCalledTimes(2);
  });
});
