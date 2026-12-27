import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AesGcmSecretCipher,
  AuthExpiredError,
  ConflictError,
  DefaultTrackResolver,
  DomainError,
  EntitlementDeniedError,
  NotFoundError,
  OpenSourceEntitlementGate,
  ResolverAuthExpiredError,
  SqliteVaultStore,
  SyncPipeline,
  ValidationError,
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

  it('回归：整批前置校验非法 ISRC 零副作用，且异常消息不泄露凭据', async () => {
    const searchSpy = vi.fn(() => Promise.resolve([] as TargetCatalogTrack[]));
    const targetAdapter: TargetAdapter = {
      id: 'apple_music',
      checkAuth: () => Promise.resolve({ valid: true, accountLabel: 'ok', expiresAt: null }),
      searchCatalog: searchSpy,
      addToLibrary: (_acc, id) =>
        Promise.reject(new Error(`write failed token=SECRET-${id}`))
    };

    const pipeline = new SyncPipeline({
      vaultStore: vault,
      trackResolver: new DefaultTrackResolver({ vaultStore: vault }),
      entitlementGate: new OpenSourceEntitlementGate(),
      targetAdapters: { apple_music: targetAdapter }
    });

    await expect(
      pipeline.ingestAndSync(
        USER_ID,
        [
          trackCandidate('qs-ok', '晴天', '周杰伦', 'CNZ120300001'),
          trackCandidate('qs-bad', '坏曲目', '周杰伦', 'INVALID-ISRC')
        ],
        { targetPlatform: 'apple_music', allowAgentFallback: false }
      )
    ).rejects.toThrow(ValidationError);
    expect(searchSpy).not.toHaveBeenCalled();

    // 写入异常脱敏
    searchSpy.mockResolvedValueOnce([
      {
        platform: 'apple_music',
        catalogTrackId: 'am-leak',
        title: '晴天',
        artist: '周杰伦',
        album: null,
        releaseYear: 1899, // 同时覆盖脏年份清洗不中断批次
        isrc: 'CNZ120300001',
        url: null,
        variantKind: 'original'
      }
    ]);
    const res = await pipeline.ingestAndSync(
      USER_ID,
      [trackCandidate('qs-ok', '晴天', '周杰伦', 'CNZ120300001')],
      { targetPlatform: 'apple_music', allowAgentFallback: false }
    );
    expect(res.failed).toBe(1);
    expect(res.results[0]?.reason).not.toContain('SECRET');
    const events = vault.listSyncEvents({ userId: USER_ID });
    expect(events.items[0]?.reason).not.toContain('SECRET');
  });

  it('回归：非 connected 账户拒同步、EntitlementGate 覆盖三大入口', async () => {
    const searchSpy = vi.fn(() => Promise.resolve([] as TargetCatalogTrack[]));
    const targetAdapter: TargetAdapter = {
      id: 'apple_music',
      checkAuth: () => Promise.resolve({ valid: true, accountLabel: 'ok', expiresAt: null }),
      searchCatalog: searchSpy,
      addToLibrary: (_acc, id) =>
        Promise.resolve({ added: true, alreadyPresent: false, catalogTrackId: id })
    };

    vault.saveAccount({
      userId: USER_ID,
      platform: 'apple_music',
      status: 'disconnected',
      plaintextCredentials: JSON.stringify({ token: 'disc' })
    });

    const pipeline = new SyncPipeline({
      vaultStore: vault,
      trackResolver: new DefaultTrackResolver({ vaultStore: vault }),
      entitlementGate: new OpenSourceEntitlementGate(),
      targetAdapters: { apple_music: targetAdapter }
    });
    await expect(
      pipeline.ingestAndSync(USER_ID, [trackCandidate('qs-1', '晴天', '周杰伦')], {
        targetPlatform: 'apple_music',
        allowAgentFallback: false
      })
    ).rejects.toThrow(DomainError);
    expect(searchSpy).not.toHaveBeenCalled();

    // EntitlementGate 拒绝三大写入口
    const deniedPipeline = new SyncPipeline({
      vaultStore: vault,
      trackResolver: new DefaultTrackResolver({ vaultStore: vault }),
      entitlementGate: {
        checkSyncAllowance: () => ({ allowed: false, tier: 'free', remaining: 0, reason: 'quota exceeded' })
      },
      targetAdapters: { apple_music: targetAdapter }
    });
    await expect(
      deniedPipeline.ingestAndSync(USER_ID, [trackCandidate('qs-1', '晴天', '周杰伦')], {
        targetPlatform: 'apple_music'
      })
    ).rejects.toThrow(EntitlementDeniedError);
    await expect(
      deniedPipeline.rebindAndDeliver(USER_ID, 'non-existent', 'apple_music', 'am-1')
    ).rejects.toThrow(EntitlementDeniedError);
    await expect(
      deniedPipeline.retryUnavailable(USER_ID, 'non-existent', 'apple_music')
    ).rejects.toThrow(EntitlementDeniedError);
  });

  it('回归：无 ISRC 重复 unavailable 不产生孤儿档案、无来源重试不伪造 source item', async () => {
    const targetAdapter: TargetAdapter = {
      id: 'apple_music',
      checkAuth: () => Promise.resolve({ valid: true, accountLabel: 'ok', expiresAt: null }),
      searchCatalog: () => Promise.resolve([]),
      addToLibrary: (_acc, id) =>
        Promise.resolve({ added: true, alreadyPresent: false, catalogTrackId: id })
    };
    const pipeline = new SyncPipeline({
      vaultStore: vault,
      trackResolver: new DefaultTrackResolver({ vaultStore: vault }),
      entitlementGate: new OpenSourceEntitlementGate(),
      targetAdapters: { apple_music: targetAdapter }
    });

    const item = trackCandidate('qs-no-isrc', '无ISRC测试歌', '独立艺人');
    const r1 = await pipeline.ingestAndSync(USER_ID, [item], {
      targetPlatform: 'apple_music',
      allowAgentFallback: false
    });
    const r2 = await pipeline.ingestAndSync(USER_ID, [item], {
      targetPlatform: 'apple_music',
      allowAgentFallback: false
    });
    expect(r1.results[0]?.canonicalTrackId).toBe(r2.results[0]?.canonicalTrackId);
    expect(vault.queryTracks({ userId: USER_ID }).total).toBe(1);

    // 无来源权威档案重试
    const orphan = vault.upsertCanonicalTrack({
      userId: USER_ID,
      title: '纯权威曲目',
      artist: '某歌手'
    });
    await pipeline.retryUnavailable(USER_ID, orphan.id, 'apple_music', {
      allowAgentFallback: false
    });
    expect(vault.getTrackDetail(USER_ID, orphan.id)?.sourceItems).toHaveLength(0);
  });

  it('回归：rebind 冲突写前拦截 409、同目标幂等跳过、dryRun 零副作用', async () => {
    const addSpy = vi.fn((_acc, id: string) =>
      Promise.resolve({ added: true, alreadyPresent: false, catalogTrackId: id })
    );
    const targetAdapter: TargetAdapter = {
      id: 'apple_music',
      checkAuth: () => Promise.resolve({ valid: true, accountLabel: 'ok', expiresAt: null }),
      searchCatalog: (_acc, query) =>
        Promise.resolve([
          {
            platform: 'apple_music',
            catalogTrackId: query.includes('A') ? 'am-A' : 'am-B',
            title: query.includes('A') ? '歌A' : '歌B',
            artist: '歌手',
            album: null,
            releaseYear: 2020,
            isrc: null,
            url: null,
            variantKind: 'original'
          }
        ]),
      addToLibrary: addSpy
    };
    const pipeline = new SyncPipeline({
      vaultStore: vault,
      trackResolver: new DefaultTrackResolver({ vaultStore: vault }),
      entitlementGate: new OpenSourceEntitlementGate(),
      targetAdapters: { apple_music: targetAdapter }
    });

    // dryRun 零副作用 + previewed 计数
    const dry = await pipeline.ingestAndSync(
      USER_ID,
      [trackCandidate('qs-A', '歌A', '歌手')],
      { targetPlatform: 'apple_music', dryRun: true, allowAgentFallback: false }
    );
    expect(dry.previewed).toBe(1);
    expect(dry.failed).toBe(0);
    expect(addSpy).not.toHaveBeenCalled();
    expect(vault.queryTracks({ userId: USER_ID }).total).toBe(0);
    expect(vault.listSyncEvents({ userId: USER_ID }).total).toBe(0);

    // 真实入库 A 与 B
    const batch = await pipeline.ingestAndSync(
      USER_ID,
      [trackCandidate('qs-A', '歌A', '歌手'), trackCandidate('qs-B', '歌B', '歌手')],
      { targetPlatform: 'apple_music', allowAgentFallback: false }
    );
    const idA = batch.results[0]?.canonicalTrackId ?? '';
    expect(addSpy).toHaveBeenCalledTimes(2);

    // 幂等 rebind 到同一目标跳过写入
    const sameRebind = await pipeline.rebindAndDeliver(USER_ID, idA, 'apple_music', 'am-A');
    expect(sameRebind.skippedWrite).toBe(true);
    expect(addSpy).toHaveBeenCalledTimes(2);

    // 冲突 rebind 到 B 的目标，写前抛 ConflictError 且不调 addToLibrary
    await expect(
      pipeline.rebindAndDeliver(USER_ID, idA, 'apple_music', 'am-B')
    ).rejects.toThrow(ConflictError);
    expect(addSpy).toHaveBeenCalledTimes(2);
  });

  it('回归：L3 ResolverAuthExpiredError 落库真实 agent 阶段与累计 token', async () => {
    const pipeline = new SyncPipeline({
      vaultStore: vault,
      trackResolver: {
        resolve: () =>
          Promise.reject(
            new ResolverAuthExpiredError(
              'apple_music',
              'agent',
              {
                modelProvider: 'openai',
                modelId: 'gpt-4o-mini',
                inputTokens: 150,
                outputTokens: 45,
                latencyMs: 320
              },
              'expired'
            )
          )
      },
      entitlementGate: new OpenSourceEntitlementGate(),
      targetAdapters: {
        apple_music: {
          id: 'apple_music',
          checkAuth: () => Promise.resolve({ valid: false, accountLabel: null, expiresAt: null }),
          searchCatalog: () => Promise.resolve([]),
          addToLibrary: (_acc, id) =>
            Promise.resolve({ added: true, alreadyPresent: false, catalogTrackId: id })
        }
      }
    });

    const res = await pipeline.ingestAndSync(
      USER_ID,
      [trackCandidate('qs-l3-auth', '过期曲目', '歌手')],
      { targetPlatform: 'apple_music', allowAgentFallback: true }
    );
    expect(res.abortedByAuthExpired).toBe(true);
    const events = vault.listSyncEvents({ userId: USER_ID });
    expect(events.items[0]).toMatchObject({
      resolutionStage: 'agent',
      modelProvider: 'openai',
      modelId: 'gpt-4o-mini',
      inputTokens: 150,
      outputTokens: 45
    });
  });

  it('二轮回归：ingestAndSync 多来源命中同目标复用权威档案、不中断批次', async () => {
    const addSpy = vi.fn((_acc, id: string) =>
      Promise.resolve({ added: true, alreadyPresent: false, catalogTrackId: id })
    );
    const targetAdapter: TargetAdapter = {
      id: 'apple_music',
      checkAuth: () => Promise.resolve({ valid: true, accountLabel: 'ok', expiresAt: null }),
      searchCatalog: (_acc, query) => {
        if (query.includes('歌B')) {
          return Promise.resolve([
            {
              platform: 'apple_music',
              catalogTrackId: 'am-b',
              title: '歌B',
              artist: '艺人B',
              album: null,
              releaseYear: 2024,
              isrc: null,
              url: null,
              variantKind: 'original'
            }
          ]);
        }
        return Promise.resolve([
          {
            platform: 'apple_music',
            catalogTrackId: 'am-shared-a',
            title: '歌A',
            artist: '艺人A',
            album: null,
            releaseYear: 2020,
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

    const first = await pipeline.ingestAndSync(
      USER_ID,
      [trackCandidate('qs-a-1', '歌A', '艺人A')],
      { targetPlatform: 'apple_music', allowAgentFallback: false }
    );
    const sharedId = first.results[0]?.canonicalTrackId ?? '';
    expect(addSpy).toHaveBeenCalledTimes(1);

    const second = await pipeline.ingestAndSync(
      USER_ID,
      [trackCandidate('qs-a-2', '歌A', '艺人A'), trackCandidate('qs-b', '歌B', '艺人B')],
      { targetPlatform: 'apple_music', allowAgentFallback: false }
    );
    expect(second.synced).toBe(2);
    expect(second.results[0]?.canonicalTrackId).toBe(sharedId);
    expect(second.results[0]?.skippedWrite).toBe(true);
    expect(addSpy).toHaveBeenCalledTimes(2);
    expect(vault.queryTracks({ userId: USER_ID }).total).toBe(2);
    expect(vault.getTrackDetail(USER_ID, sharedId)?.sourceItems).toHaveLength(2);
  });

  it('二轮回归：retryUnavailable 冲突 409 零写入、unavailable 不覆盖原版、领域错误脱敏透传', async () => {
    const owned = vault.upsertCanonicalTrack({
      userId: USER_ID,
      isrc: 'CNZ120300099',
      title: '已占曲目',
      artist: '艺人',
      releaseYear: 2020,
      variantKind: 'original'
    });
    vault.linkPlatformItem({
      userId: USER_ID,
      canonicalTrackId: owned.id,
      platform: 'apple_music',
      role: 'target',
      platformTrackId: 'am-taken',
      rawTitle: '已占曲目',
      rawArtist: '艺人',
      syncStatus: 'synced'
    });

    const studio = vault.upsertCanonicalTrack({
      userId: USER_ID,
      title: 'Studio',
      artist: 'Band',
      releaseYear: 2015,
      variantKind: 'original'
    });
    vault.linkPlatformItem({
      userId: USER_ID,
      canonicalTrackId: studio.id,
      platform: 'qishui',
      role: 'source',
      platformTrackId: 'qs-studio-live',
      rawTitle: 'Studio (Live)',
      rawArtist: 'Band',
      variantKind: 'live',
      syncStatus: 'unavailable'
    });

    let mode: 'unavailable' | 'conflict' | 'not_found' = 'unavailable';
    const addSpy = vi.fn((_acc, id: string) =>
      Promise.resolve({ added: true, alreadyPresent: false, catalogTrackId: id })
    );
    const targetAdapter: TargetAdapter = {
      id: 'apple_music',
      checkAuth: () => Promise.resolve({ valid: true, accountLabel: 'ok', expiresAt: null }),
      searchCatalog: () => {
        if (mode === 'not_found') {
          return Promise.reject(new NotFoundError('upstream token=DUMMY_ONLY'));
        }
        if (mode === 'conflict') {
          return Promise.resolve([
            {
              platform: 'apple_music',
              catalogTrackId: 'am-taken',
              title: 'Studio (Live)',
              artist: 'Band',
              album: null,
              releaseYear: 2024,
              isrc: 'CNZ120300099',
              url: null,
              variantKind: 'live'
            }
          ]);
        }
        return Promise.resolve([]);
      },
      addToLibrary: addSpy
    };

    const pipeline = new SyncPipeline({
      vaultStore: vault,
      trackResolver: {
        resolve: async (source, target, account) => {
          const items = await target.searchCatalog(account, source.title);
          if (items.length === 0) {
            return {
              kind: 'unavailable',
              resolutionStage: 'deterministic',
              sourceVariantKind: 'live',
              reason: '暂无正版',
              triedQueries: [source.title],
              usage: { modelProvider: null, modelId: null, inputTokens: 0, outputTokens: 0, latencyMs: 1 }
            };
          }
          return {
            kind: 'matched',
            resolutionStage: 'deterministic',
            canonical: {
              isrc: items[0]?.isrc ?? null,
              title: items[0]?.title ?? source.title,
              artist: items[0]?.artist ?? source.artist,
              album: null,
              releaseYear: items[0]?.releaseYear ?? null,
              variantKind: 'live'
            },
            sourceVariantKind: 'live',
            targetTrack: items[0]!,
            reason: 'matched',
            usage: { modelProvider: null, modelId: null, inputTokens: 0, outputTokens: 0, latencyMs: 1 }
          };
        }
      },
      entitlementGate: new OpenSourceEntitlementGate(),
      targetAdapters: { apple_music: targetAdapter }
    });

    // 1) unavailable 不得覆盖原版 Studio 元数据
    const unavailRes = await pipeline.retryUnavailable(USER_ID, studio.id, 'apple_music', {
      allowAgentFallback: false
    });
    expect(unavailRes.status).toBe('unavailable');
    const studioAfter = vault.getTrackDetail(USER_ID, studio.id)?.canonical;
    expect(studioAfter?.title).toBe('Studio');
    expect(studioAfter?.variantKind).toBe('original');

    // 2) 冲突 409 零写入、零修改原曲目 releaseYear、零新增事件
    const eventCountBefore = vault.listSyncEvents({ userId: USER_ID }).total;
    mode = 'conflict';
    await expect(
      pipeline.retryUnavailable(USER_ID, studio.id, 'apple_music', { allowAgentFallback: false })
    ).rejects.toThrow(ConflictError);
    expect(addSpy).not.toHaveBeenCalled();
    expect(vault.getTrackDetail(USER_ID, studio.id)?.canonical.releaseYear).toBe(2015);
    expect(vault.listSyncEvents({ userId: USER_ID }).total).toBe(eventCountBefore);

    // 3) 领域错误脱敏透传（不泄露 DUMMY_ONLY）
    mode = 'not_found';
    try {
      await pipeline.retryUnavailable(USER_ID, studio.id, 'apple_music', { allowAgentFallback: false });
      throw new Error('expected NotFoundError');
    } catch (error) {
      expect(error).toBeInstanceOf(NotFoundError);
      expect((error as Error).message).not.toContain('DUMMY_ONLY');
    }
  });

  it('二轮回归：rebindAndDeliver 在同目标幂等快捷返回前先校验目标账户 connected', async () => {
    const t = vault.upsertCanonicalTrack({ userId: USER_ID, title: 'T', artist: 'A' });
    vault.linkPlatformItem({
      userId: USER_ID,
      canonicalTrackId: t.id,
      platform: 'apple_music',
      role: 'target',
      platformTrackId: 'am-same',
      rawTitle: 'T',
      rawArtist: 'A',
      syncStatus: 'synced'
    });
    vault.saveAccount({
      userId: USER_ID,
      platform: 'apple_music',
      status: 'disconnected',
      plaintextCredentials: JSON.stringify({ token: 'disc' })
    });

    const pipeline = new SyncPipeline({
      vaultStore: vault,
      trackResolver: new DefaultTrackResolver({ vaultStore: vault }),
      entitlementGate: new OpenSourceEntitlementGate(),
      targetAdapters: {
        apple_music: {
          id: 'apple_music',
          checkAuth: () => Promise.resolve({ valid: false, accountLabel: null, expiresAt: null }),
          searchCatalog: () => Promise.resolve([]),
          addToLibrary: (_acc, id) =>
            Promise.resolve({ added: true, alreadyPresent: false, catalogTrackId: id })
        }
      }
    });

    await expect(
      pipeline.rebindAndDeliver(USER_ID, t.id, 'apple_music', 'am-same')
    ).rejects.toThrow(DomainError);
  });
});
