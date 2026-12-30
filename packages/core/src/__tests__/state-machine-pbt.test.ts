import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  AesGcmSecretCipher,
  AuthExpiredError,
  DefaultTrackResolver,
  DomainError,
  OpenSourceEntitlementGate,
  RateLimitedError,
  SqliteVaultStore,
  SyncPipeline,
  SyncScheduler,
  clampRetryAfterMs,
  type PlatformId,
  type SourceAdapter,
  type SourceTrackCandidate,
  type TargetAdapter,
  type TargetCatalogTrack
} from '../index.js';

const USER_ID = 'local-user';
const MASTER_KEY = Buffer.from('0123456789abcdef0123456789abcdef').toString('base64');

type TargetPlatform = 'apple_music' | 'spotify';
type TargetFaultMode = 'ok' | 'rate_limit' | 'transient_503' | 'single_400';
type FaultStage = 'search' | 'write';

type SchedulerEvent =
  | { type: 'new_track'; count: number }
  | { type: 'apple_429'; retryAfterMs: number; stage: FaultStage }
  | { type: 'spotify_429'; retryAfterMs: number; stage: FaultStage }
  | { type: 'apple_503'; stage: FaultStage }
  | { type: 'spotify_503'; stage: FaultStage }
  | { type: 'apple_400' }
  | { type: 'spotify_400' }
  | { type: 'clear_faults' }
  | { type: 'manual_sync' }
  | { type: 'resume_source' }
  | { type: 'empty_page' }
  | { type: 'tick'; advanceMs: number }
  | { type: 'delete_target'; target: TargetPlatform };

function makeTrack(seq: number): SourceTrackCandidate {
  return {
    platform: 'qishui',
    platformTrackId: `qs-pbt-${seq}`,
    title: `PBT Track ${seq}`,
    artist: `PBT Artist ${seq}`,
    album: `PBT Album ${seq}`,
    isrc: null,
    durationMs: 180_000,
    url: null,
    hintVariantKind: 'original'
  };
}

function makeCatalogTrack(platform: TargetPlatform, query: string): TargetCatalogTrack {
  const match = /PBT Track (\d+)/.exec(query);
  const seq = match?.[1] ?? query;
  return {
    platform,
    catalogTrackId: `${platform}-cat-${seq}`,
    title: `PBT Track ${seq}`,
    artist: `PBT Artist ${seq}`,
    album: `PBT Album ${seq}`,
    releaseYear: 2025,
    isrc: null,
    url: null,
    variantKind: 'original'
  };
}

interface HarnessOptions {
  enableDualTargets?: boolean;
}

function createHarness(options: HarnessOptions = {}) {
  let nowMs = 1_000_000;
  let randomIdx = 0;
  const randomSeq = [0.15, 0.42, 0.73, 0.05, 0.88];
  const random = () => {
    const val = randomSeq[randomIdx % randomSeq.length] ?? 0.5;
    randomIdx += 1;
    return val;
  };

  const cipher = AesGcmSecretCipher.fromBase64Key(MASTER_KEY);
  const vaultStore = new SqliteVaultStore({ dbPath: ':memory:', cipher });
  const trackResolver = new DefaultTrackResolver({ vaultStore });
  const entitlementGate = new OpenSourceEntitlementGate();

  const searchFaultModes: Record<TargetPlatform, TargetFaultMode> = {
    apple_music: 'ok',
    spotify: 'ok'
  };
  const writeFaultModes: Record<TargetPlatform, TargetFaultMode> = {
    apple_music: 'ok',
    spotify: 'ok'
  };
  let searchFaultHits = 0;
  let writeFaultHits = 0;
  const retryAfterMs: Record<TargetPlatform, number> = {
    apple_music: 60_000,
    spotify: 60_000
  };
  const badTrackSeq: Record<TargetPlatform, string | null> = {
    apple_music: null,
    spotify: null
  };
  const writeCounts: Record<TargetPlatform, Map<string, number>> = {
    apple_music: new Map(),
    spotify: new Map()
  };

  const makeTargetAdapter = (platform: TargetPlatform): TargetAdapter => ({
    id: platform,
    checkAuth: () => Promise.resolve({ valid: true, accountLabel: platform, expiresAt: null }),
    searchCatalog: (_acc, query) => {
      const mode = searchFaultModes[platform];
      if (mode === 'rate_limit') {
        searchFaultHits += 1;
        return Promise.reject(new RateLimitedError(retryAfterMs[platform], `${platform} search 429`));
      }
      if (mode === 'transient_503') {
        searchFaultHits += 1;
        return Promise.reject(new DomainError('UPSTREAM_ERROR', `HTTP 503 ${platform} search unavailable`));
      }
      return Promise.resolve([makeCatalogTrack(platform, query)]);
    },
    addToLibrary: (_acc, catalogTrackId) => {
      const mode = writeFaultModes[platform];
      if (mode === 'rate_limit') {
        writeFaultHits += 1;
        return Promise.reject(new RateLimitedError(retryAfterMs[platform], `${platform} write 429`));
      }
      if (mode === 'transient_503') {
        writeFaultHits += 1;
        return Promise.reject(new DomainError('UPSTREAM_ERROR', `HTTP 503 ${platform} write unavailable`));
      }
      if (mode === 'single_400' && badTrackSeq[platform] === catalogTrackId) {
        writeFaultHits += 1;
        return Promise.reject(new DomainError('UPSTREAM_ERROR', `HTTP 400 invalid track`));
      }
      const map = writeCounts[platform];
      const prev = map.get(catalogTrackId) ?? 0;
      map.set(catalogTrackId, prev + 1);
      return Promise.resolve({
        catalogTrackId,
        added: prev === 0,
        alreadyPresent: prev > 0
      });
    }
  });

  const appleAdapter = makeTargetAdapter('apple_music');
  const spotifyAdapter = makeTargetAdapter('spotify');
  const targetAdapters: Record<string, TargetAdapter> = options.enableDualTargets
    ? { apple_music: appleAdapter, spotify: spotifyAdapter }
    : { apple_music: appleAdapter };

  const syncPipeline = new SyncPipeline({
    vaultStore,
    trackResolver,
    entitlementGate,
    targetAdapters,
    now: () => nowMs,
    random,
    sleep: () => Promise.resolve()
  });

  vaultStore.saveAccount({
    userId: USER_ID,
    platform: 'qishui',
    status: 'connected',
    plaintextCredentials: JSON.stringify({ sessionId: 'qs-pbt' }),
    cursor: 'c-0'
  });
  vaultStore.saveAccount({
    userId: USER_ID,
    platform: 'apple_music',
    status: 'connected',
    plaintextCredentials: JSON.stringify({ token: 'am-pbt' })
  });
  if (options.enableDualTargets) {
    vaultStore.saveAccount({
      userId: USER_ID,
      platform: 'spotify',
      status: 'connected',
      plaintextCredentials: JSON.stringify({ accessToken: 'sp-pbt' })
    });
  }

  const sourceFeed: SourceTrackCandidate[] = [];
  let sourceCursorSeq = 0;
  let forceEmptyNext = false;

  const sourceAdapter: SourceAdapter = {
    id: 'qishui',
    checkAuth: () => Promise.resolve({ valid: true, accountLabel: 'QS', expiresAt: null }),
    fetchLikesSince: (_acc, cursor) => {
      if (forceEmptyNext) {
        forceEmptyNext = false;
        return Promise.resolve({ items: [], nextCursor: cursor, hasMore: false });
      }
      const cursorNum = Number((cursor ?? 'c-0').replace(/^c-/, '')) || 0;
      const pending = sourceFeed.slice(cursorNum);
      if (pending.length === 0) {
        return Promise.resolve({ items: [], nextCursor: cursor, hasMore: false });
      }
      const nextCursor = `c-${sourceFeed.length}`;
      return Promise.resolve({ items: pending, nextCursor, hasMore: false });
    },
    fetchAllLikesPaged: () => Promise.resolve({ items: [], nextCursor: null, hasMore: false })
  };

  const targetPlatforms: PlatformId[] = options.enableDualTargets
    ? ['apple_music', 'spotify']
    : ['apple_music'];

  const scheduler = new SyncScheduler({
    vaultStore,
    syncPipeline,
    sourceAdapters: { qishui: sourceAdapter },
    targetPlatforms,
    userId: USER_ID,
    intervalMs: 60_000,
    baseBackoffMs: 60_000,
    maxBackoffMs: 600_000,
    jitterRatio: 0.1,
    random,
    now: () => nowMs
  });

  return {
    vaultStore,
    syncPipeline,
    scheduler,
    searchFaultModes,
    writeFaultModes,
    getSearchFaultHits: () => searchFaultHits,
    getWriteFaultHits: () => writeFaultHits,
    retryAfterMs,
    badTrackSeq,
    writeCounts,
    getNow: () => nowMs,
    advanceTime: (ms: number) => {
      nowMs += Math.max(0, ms);
    },
    pushTracks: (count: number) => {
      for (let i = 0; i < count; i += 1) {
        sourceCursorSeq += 1;
        sourceFeed.push(makeTrack(sourceCursorSeq));
      }
    },
    getSourceFeed: () => sourceFeed,
    setForceEmptyNext: (flag: boolean) => {
      forceEmptyNext = flag;
    },
    clearFaults: () => {
      searchFaultModes.apple_music = 'ok';
      searchFaultModes.spotify = 'ok';
      writeFaultModes.apple_music = 'ok';
      writeFaultModes.spotify = 'ok';
      badTrackSeq.apple_music = null;
      badTrackSeq.spotify = null;
    },
    close: () => {
      vaultStore.close();
    }
  };
}

const faultStageArb: fc.Arbitrary<FaultStage> = fc.constantFrom<FaultStage>('search', 'write');

const schedulerEventArb: fc.Arbitrary<SchedulerEvent> = fc.oneof(
  { weight: 3, arbitrary: fc.record({ type: fc.constant('new_track' as const), count: fc.integer({ min: 1, max: 3 }) }) },
  { weight: 2, arbitrary: fc.record({ type: fc.constant('apple_429' as const), retryAfterMs: fc.integer({ min: 5_000, max: 300_000 }), stage: faultStageArb }) },
  { weight: 2, arbitrary: fc.record({ type: fc.constant('spotify_429' as const), retryAfterMs: fc.integer({ min: 5_000, max: 300_000 }), stage: faultStageArb }) },
  { weight: 2, arbitrary: fc.record({ type: fc.constant('apple_503' as const), stage: faultStageArb }) },
  { weight: 2, arbitrary: fc.record({ type: fc.constant('spotify_503' as const), stage: faultStageArb }) },
  { weight: 1, arbitrary: fc.constant({ type: 'apple_400' as const }) },
  { weight: 1, arbitrary: fc.constant({ type: 'spotify_400' as const }) },
  { weight: 2, arbitrary: fc.constant({ type: 'clear_faults' as const }) },
  { weight: 2, arbitrary: fc.constant({ type: 'manual_sync' as const }) },
  { weight: 1, arbitrary: fc.constant({ type: 'resume_source' as const }) },
  { weight: 1, arbitrary: fc.constant({ type: 'empty_page' as const }) },
  { weight: 3, arbitrary: fc.record({ type: fc.constant('tick' as const), advanceMs: fc.integer({ min: 0, max: 180_000 }) }) },
  { weight: 1, arbitrary: fc.record({ type: fc.constant('delete_target' as const), target: fc.constantFrom<TargetPlatform>('apple_music', 'spotify') }) }
);

describe('SyncPipeline + SyncScheduler 属性测试（fast-check）', () => {
  it('不变量 1/2/3/4：乱序交错事件下 429/5xx 不推进游标、不标过期、幂等无重复、manualSync 不提前退避', async () => {
    const seed = 20261231;
    let totalSearchFaultHits = 0;
    let totalWriteFaultHits = 0;
    await fc.assert(
      fc.asyncProperty(
        fc.array(schedulerEventArb, { minLength: 4, maxLength: 18 }),
        async (events) => {
          const h = createHarness({ enableDualTargets: true });
          const deletedTargets = new Set<TargetPlatform>();
          try {
            for (const event of events) {
              switch (event.type) {
                case 'new_track':
                  h.pushTracks(event.count);
                  break;
                case 'apple_429':
                  if (event.stage === 'search') {
                    h.searchFaultModes.apple_music = 'rate_limit';
                  } else {
                    h.writeFaultModes.apple_music = 'rate_limit';
                  }
                  h.retryAfterMs.apple_music = event.retryAfterMs;
                  break;
                case 'spotify_429':
                  if (event.stage === 'search') {
                    h.searchFaultModes.spotify = 'rate_limit';
                  } else {
                    h.writeFaultModes.spotify = 'rate_limit';
                  }
                  h.retryAfterMs.spotify = event.retryAfterMs;
                  break;
                case 'apple_503':
                  if (event.stage === 'search') {
                    h.searchFaultModes.apple_music = 'transient_503';
                  } else {
                    h.writeFaultModes.apple_music = 'transient_503';
                  }
                  break;
                case 'spotify_503':
                  if (event.stage === 'search') {
                    h.searchFaultModes.spotify = 'transient_503';
                  } else {
                    h.writeFaultModes.spotify = 'transient_503';
                  }
                  break;
                case 'apple_400': {
                  const feed = h.getSourceFeed();
                  if (feed.length > 0) {
                    h.writeFaultModes.apple_music = 'single_400';
                    h.badTrackSeq.apple_music = `apple_music-cat-${feed.length}`;
                  }
                  break;
                }
                case 'spotify_400': {
                  const feed = h.getSourceFeed();
                  if (feed.length > 0) {
                    h.writeFaultModes.spotify = 'single_400';
                    h.badTrackSeq.spotify = `spotify-cat-${feed.length}`;
                  }
                  break;
                }
                case 'clear_faults':
                  h.clearFaults();
                  break;
                case 'resume_source':
                  h.scheduler.resumeSource('qishui');
                  break;
                case 'empty_page':
                  h.setForceEmptyNext(true);
                  break;
                case 'delete_target': {
                  const acc = h.vaultStore.getAccount(USER_ID, event.target);
                  if (acc) {
                    h.vaultStore.deleteAccount(USER_ID, event.target);
                    deletedTargets.add(event.target);
                  }
                  break;
                }
                case 'manual_sync': {
                  const before = h.scheduler.getState('qishui');
                  const nowBefore = h.getNow();
                  h.scheduler.notifyManualSync('qishui');
                  const after = h.scheduler.getState('qishui');
                  // 不变量 4：活跃 429 退避期内调用 notifyManualSync 绝不提前 nextRunAt
                  if (before && after && before.consecutiveRateLimits > 0 && before.nextRunAt > nowBefore) {
                    expect(after.nextRunAt).toBeGreaterThanOrEqual(before.nextRunAt);
                  }
                  break;
                }
                case 'tick': {
                  h.advanceTime(event.advanceMs);
                  const cursorBefore = h.vaultStore.getAccount(USER_ID, 'qishui')?.cursor ?? null;
                  const tickRes = await h.scheduler.tickSource('qishui');

                  // 不变量 1：遇 429 或瞬态 5xx 失败时源游标绝不提前推进
                  if (tickRes.status === 'rate_limited' || tickRes.status === 'failed') {
                    const cursorAfter = h.vaultStore.getAccount(USER_ID, 'qishui')?.cursor ?? null;
                    expect(tickRes.cursorUpdated).toBe(false);
                    expect(cursorAfter).toBe(cursorBefore);
                  }

                  // 不变量 2：瞬态错误 / 429 绝不将 DB 中目标账号标为 expired
                  for (const target of ['apple_music', 'spotify'] as const) {
                    if (!deletedTargets.has(target)) {
                      const targetAcc = h.vaultStore.getAccount(USER_ID, target);
                      expect(targetAcc?.status).toBe('connected');
                    }
                  }
                  break;
                }
              }
            }

            // 故障恢复并推进足够时间越过冷却期，验证 0 漏歌与幂等性
            h.clearFaults();
            h.setForceEmptyNext(false);
            h.advanceTime(clampRetryAfterMs(900_000) + 120_000);
            h.scheduler.resumeSource('qishui');
            await h.scheduler.tickSource('qishui');

            const healthyTargets = (['apple_music', 'spotify'] as const).filter(
              (target) => !deletedTargets.has(target)
            );
            const expectedCount = h.getSourceFeed().length;

            if (healthyTargets.length > 0 && expectedCount > 0) {
              const tracksPage = h.vaultStore.queryTracks({ userId: USER_ID, limit: 200 });
              // 不变量 3：无重复 canonical_tracks
              expect(tracksPage.total).toBe(expectedCount);

              for (const target of healthyTargets) {
                for (let seq = 1; seq <= expectedCount; seq += 1) {
                  const catId = `${target}-cat-${seq}`;
                  const writes = h.writeCounts[target].get(catId) ?? 0;
                  // 不变量 1：恢复后每首源曲目都能在健康目标上落盘 synced（精确写入 1 次）
                  expect(writes).toBe(1);
                }
              }

              // 再重复跑两轮，验证幂等跳过（无重复写入、无重复 canonical_tracks）
              h.advanceTime(120_000);
              await h.scheduler.tickSource('qishui');
              await h.syncPipeline.ingestAndSync(USER_ID, h.getSourceFeed(), {
                targetPlatform: healthyTargets[0]!
              });

              const tracksAfterRerun = h.vaultStore.queryTracks({ userId: USER_ID, limit: 200 });
              expect(tracksAfterRerun.total).toBe(expectedCount);
              for (const target of healthyTargets) {
                for (let seq = 1; seq <= expectedCount; seq += 1) {
                  const catId = `${target}-cat-${seq}`;
                  expect(h.writeCounts[target].get(catId)).toBe(1);
                }
              }
            }
          } finally {
            totalSearchFaultHits += h.getSearchFaultHits();
            totalWriteFaultHits += h.getWriteFaultHits();
            h.close();
          }
        }
      ),
      { seed, numRuns: 100 }
    );

    // 强制防空命中：确保搜索阶段与写入阶段的 429/503/400 故障注入均真实命中
    expect(totalSearchFaultHits).toBeGreaterThan(0);
    expect(totalWriteFaultHits).toBeGreaterThan(0);
  });

  it('不变量 5：批内任意位置出现单曲 400 绝不阻塞后续健康曲目入库与同步', async () => {
    const seed = 20261232;
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 2, max: 8 }),
        fc.integer({ min: 0, max: 7 }),
        async (batchSize, rawBadIndex) => {
          const badIndex = rawBadIndex % batchSize;
          const h = createHarness({ enableDualTargets: false });
          try {
            h.pushTracks(batchSize);
            const badSeq = badIndex + 1;
            h.writeFaultModes.apple_music = 'single_400';
            h.badTrackSeq.apple_music = `apple_music-cat-${badSeq}`;

            const result = await h.syncPipeline.ingestAndSync(USER_ID, h.getSourceFeed(), {
              targetPlatform: 'apple_music'
            });

            expect(result.abortedByAuthExpired).toBe(false);
            expect(result.abortedByTargetChanged).toBe(false);
            expect(result.synced).toBe(batchSize - 1);
            expect(result.failed).toBe(1);

            // 目标账号仍为 connected，绝未被 400 标为 expired
            expect(h.vaultStore.getAccount(USER_ID, 'apple_music')?.status).toBe('connected');

            // 其他所有健康曲目（包括坏曲目之后的）都已成功写入
            for (let seq = 1; seq <= batchSize; seq += 1) {
              const catId = `apple_music-cat-${seq}`;
              expect(h.writeCounts.apple_music.get(catId) ?? 0).toBe(seq === badSeq ? 0 : 1);
            }
          } finally {
            h.close();
          }
        }
      ),
      { seed, numRuns: 60 }
    );
  });
});

describe('Stryker 高危幸存变异体定向补强（sync-scheduler）', () => {
  it('notifyManualSync 在活跃 429 退避期内只推迟不提前；非退避期重置失败/空闲计数', async () => {
    const h = createHarness({ enableDualTargets: false });
    try {
      h.pushTracks(1);
      h.searchFaultModes.apple_music = 'rate_limit';
      h.retryAfterMs.apple_music = 300_000;

      const res = await h.scheduler.tickSource('qishui');
      expect(res.status).toBe('rate_limited');
      expect(res.cursorUpdated).toBe(false);

      const duringBackoff = h.scheduler.getState('qishui')!;
      expect(duringBackoff.consecutiveRateLimits).toBe(1);
      const originalNextRunAt = duringBackoff.nextRunAt;

      // 剩余退避 > intervalMs：绝不提前 nextRunAt，也不清零 consecutiveRateLimits
      h.scheduler.notifyManualSync('qishui');
      const afterEarlyManual = h.scheduler.getState('qishui')!;
      expect(afterEarlyManual.nextRunAt).toBe(originalNextRunAt);
      expect(afterEarlyManual.consecutiveRateLimits).toBe(1);

      // 推进时间至剩余退避 < intervalMs：只推迟到更晚的 nextCandidate
      h.advanceTime(originalNextRunAt - h.getNow() - 10_000);
      const beforeExtend = h.scheduler.getState('qishui')!.nextRunAt;
      h.scheduler.notifyManualSync('qishui');
      const afterExtend = h.scheduler.getState('qishui')!;
      expect(afterExtend.nextRunAt).toBeGreaterThan(beforeExtend);
      expect(afterExtend.consecutiveRateLimits).toBe(1);

      // 退避过期并恢复后，notifyManualSync 正常将 nextRunAt 重置为 now + jittered intervalMs
      h.clearFaults();
      h.advanceTime(afterExtend.nextRunAt - h.getNow() + 1_000);
      await h.scheduler.tickSource('qishui');
      const afterRecover = h.scheduler.getState('qishui')!;
      expect(afterRecover.consecutiveRateLimits).toBe(0);
      expect(afterRecover.consecutiveFailures).toBe(0);
    } finally {
      h.close();
    }
  });

  it('单目标 503 瞬态错误冻结源游标并标记 TARGET_TEMPORARILY_UNAVAILABLE，绝不标 expired', async () => {
    const h = createHarness({ enableDualTargets: true });
    try {
      h.pushTracks(1);
      h.searchFaultModes.apple_music = 'transient_503';

      const res = await h.scheduler.tickSource('qishui');
      expect(res.status).toBe('failed');
      expect(res.cursorUpdated).toBe(false);
      expect(h.vaultStore.getAccount(USER_ID, 'qishui')?.cursor).toBe('c-0');
      expect(h.vaultStore.getAccount(USER_ID, 'apple_music')?.status).toBe('connected');
      expect(h.vaultStore.getAccount(USER_ID, 'spotify')?.status).toBe('connected');
      // 健康目标 Spotify 仍收到该曲目
      expect(h.writeCounts.spotify.get('spotify-cat-1')).toBe(1);
      // 状态码必须明确区分瞬态不可用与授权过期
      const state = h.scheduler.getState('qishui')!;
      expect(state.lastErrorCode).toBe('TARGET_TEMPORARILY_UNAVAILABLE');
      expect(state.consecutiveFailures).toBe(1);
    } finally {
      h.close();
    }
  });

  it('双目标部分 429 时健康目标照常落盘，游标冻结且记录 RATE_LIMITED', async () => {
    const h = createHarness({ enableDualTargets: true });
    try {
      h.pushTracks(1);
      h.searchFaultModes.apple_music = 'rate_limit';
      h.retryAfterMs.apple_music = 120_000;

      const res = await h.scheduler.tickSource('qishui');
      expect(res.status).toBe('rate_limited');
      expect(res.cursorUpdated).toBe(false);
      expect(h.vaultStore.getAccount(USER_ID, 'qishui')?.cursor).toBe('c-0');
      expect(h.writeCounts.spotify.get('spotify-cat-1')).toBe(1);
      expect(h.writeCounts.apple_music.get('apple_music-cat-1') ?? 0).toBe(0);
      expect(h.vaultStore.getAccount(USER_ID, 'apple_music')?.status).toBe('connected');
      const state = h.scheduler.getState('qishui')!;
      expect(state.lastErrorCode).toBe('RATE_LIMITED');
      expect(state.consecutiveRateLimits).toBe(1);
    } finally {
      h.close();
    }
  });

  it('自动同步关闭与未连接时返回 cursorUpdated=false 且 nextRunAt 为未来时间', async () => {
    const h = createHarness({ enableDualTargets: false });
    try {
      h.vaultStore.updateUserSettings({ userId: USER_ID, autoSyncEnabled: false });
      const nowBefore = h.getNow();
      const disabledRes = await h.scheduler.tickSource('qishui');
      expect(disabledRes.status).toBe('skipped_disabled');
      expect(disabledRes.cursorUpdated).toBe(false);
      expect(disabledRes.nextRunAt).toBe(nowBefore + 60_000);

      h.vaultStore.updateUserSettings({ userId: USER_ID, autoSyncEnabled: true });
      h.vaultStore.deleteAccount(USER_ID, 'qishui');
      const notConnectedRes = await h.scheduler.tickSource('qishui');
      expect(notConnectedRes.status).toBe('skipped_not_connected');
      expect(notConnectedRes.cursorUpdated).toBe(false);
      expect(notConnectedRes.nextRunAt).toBe(nowBefore + 60_000);
    } finally {
      h.close();
    }
  });

  it('ingestAndSync 直接抛出 AuthExpiredError 时仅条件标记目标 expired，来源保持 connected 并冻结游标', async () => {
    const cipher = AesGcmSecretCipher.fromBase64Key(MASTER_KEY);
    const vaultStore = new SqliteVaultStore({ dbPath: ':memory:', cipher });
    try {
      vaultStore.saveAccount({
        userId: USER_ID,
        platform: 'qishui',
        status: 'connected',
        plaintextCredentials: JSON.stringify({ sessionId: 'qs-auth' }),
        cursor: 'c-0'
      });
      vaultStore.saveAccount({
        userId: USER_ID,
        platform: 'apple_music',
        status: 'connected',
        plaintextCredentials: JSON.stringify({ token: 'am-auth' })
      });
      const sourceAdapter: SourceAdapter = {
        id: 'qishui',
        checkAuth: () => Promise.resolve({ valid: true, accountLabel: 'QS', expiresAt: null }),
        fetchLikesSince: () =>
          Promise.resolve({ items: [makeTrack(1)], nextCursor: 'c-1', hasMore: false }),
        fetchAllLikesPaged: () => Promise.resolve({ items: [], nextCursor: null, hasMore: false })
      };
      const fakePipeline = {
        listTargetPlatforms: () => ['apple_music' as const],
        ingestAndSync: () => Promise.reject(new AuthExpiredError('apple_music', 'expired'))
      } as unknown as SyncPipeline;

      const scheduler = new SyncScheduler({
        vaultStore,
        syncPipeline: fakePipeline,
        sourceAdapters: { qishui: sourceAdapter },
        targetPlatforms: ['apple_music'],
        userId: USER_ID,
        intervalMs: 60_000,
        now: () => 500_000
      });

      const res = await scheduler.tickSource('qishui');
      expect(res.status).toBe('failed');
      expect(res.cursorUpdated).toBe(false);
      expect(vaultStore.getAccount(USER_ID, 'apple_music')?.status).toBe('expired');
      expect(vaultStore.getAccount(USER_ID, 'qishui')?.status).toBe('connected');
      expect(vaultStore.getAccount(USER_ID, 'qishui')?.cursor).toBe('c-0');
      expect(scheduler.getState('qishui')?.lastErrorCode).toBe('TARGET_AUTH_EXPIRED');
    } finally {
      vaultStore.close();
    }
  });
});

describe('跨目标并发建档与迟到 429/503 回归（sync-pipeline）', () => {
  for (const faultKind of ['429', '503'] as const) {
    it(`无 ISRC 新歌挂起 Spotify addToLibrary -> Apple 成功 -> Spotify 延迟抛 ${faultKind}：仅存 1 条 canonical_tracks 且源关联与 Apple synced 指向同一档案`, async () => {
      const cipher = AesGcmSecretCipher.fromBase64Key(MASTER_KEY);
      const vaultStore = new SqliteVaultStore({ dbPath: ':memory:', cipher });
      try {
        vaultStore.saveAccount({
          userId: USER_ID,
          platform: 'qishui',
          status: 'connected',
          plaintextCredentials: JSON.stringify({ sessionId: 'qs-race' }),
          cursor: 'c-0'
        });
        vaultStore.saveAccount({
          userId: USER_ID,
          platform: 'apple_music',
          status: 'connected',
          plaintextCredentials: JSON.stringify({ token: 'am-race' })
        });
        vaultStore.saveAccount({
          userId: USER_ID,
          platform: 'spotify',
          status: 'connected',
          plaintextCredentials: JSON.stringify({ accessToken: 'sp-race' })
        });

        let markSpotifyInWrite!: () => void;
        let releaseSpotifyWrite!: () => void;
        const spotifyInWrite = new Promise<void>((resolve) => {
          markSpotifyInWrite = resolve;
        });
        const spotifyGate = new Promise<void>((resolve) => {
          releaseSpotifyWrite = resolve;
        });

        const appleAdapter: TargetAdapter = {
          id: 'apple_music',
          checkAuth: () => Promise.resolve({ valid: true, accountLabel: 'AM', expiresAt: null }),
          searchCatalog: (_acc, q) => Promise.resolve([makeCatalogTrack('apple_music', q)]),
          addToLibrary: (_acc, catalogTrackId) =>
            Promise.resolve({ catalogTrackId, added: true, alreadyPresent: false })
        };

        const spotifyAdapter: TargetAdapter = {
          id: 'spotify',
          checkAuth: () => Promise.resolve({ valid: true, accountLabel: 'SP', expiresAt: null }),
          searchCatalog: (_acc, q) => Promise.resolve([makeCatalogTrack('spotify', q)]),
          addToLibrary: async () => {
            markSpotifyInWrite();
            await spotifyGate;
            if (faultKind === '429') {
              throw new RateLimitedError(60_000, 'spotify 429');
            }
            throw new DomainError('UPSTREAM_ERROR', 'HTTP 503 spotify unavailable');
          }
        };

        const pipeline = new SyncPipeline({
          vaultStore,
          trackResolver: new DefaultTrackResolver({ vaultStore }),
          entitlementGate: new OpenSourceEntitlementGate(),
          targetAdapters: { apple_music: appleAdapter, spotify: spotifyAdapter },
          sleep: () => Promise.resolve()
        });

        const track: SourceTrackCandidate = {
          platform: 'qishui',
          platformTrackId: `qs-race-${faultKind}`,
          title: 'PBT Track 99',
          artist: 'PBT Artist 99',
          album: 'PBT Album 99',
          isrc: null,
          durationMs: 180_000,
          url: null,
          hintVariantKind: 'original'
        };

        // 先发起 Spotify 并等待它挂起在 addToLibrary
        const spotifyPromise = pipeline.ingestAndSync(USER_ID, [track], {
          targetPlatform: 'spotify'
        });
        await spotifyInWrite;

        // 并发发起 Apple 并让其先成功落盘
        const appleResult = await pipeline.ingestAndSync(USER_ID, [track], {
          targetPlatform: 'apple_music'
        });
        expect(appleResult.synced).toBe(1);

        // 最后放行 Spotify 抛出迟到 429 / 503
        releaseSpotifyWrite();
        await expect(spotifyPromise).rejects.toBeInstanceOf(
          faultKind === '429' ? RateLimitedError : DomainError
        );

        // 严格断言：仅 1 条 canonical_tracks，源关联与 Apple synced 均指向该唯一档案
        const allTracks = vaultStore.queryTracks({ userId: USER_ID, limit: 20 });
        expect(allTracks.total).toBe(1);
        const onlyCanonicalId = allTracks.items[0]!.canonical.id;

        const bySource = vaultStore.findBySourceId(USER_ID, 'qishui', track.platformTrackId);
        expect(bySource).not.toBeNull();
        expect(bySource!.canonical.id).toBe(onlyCanonicalId);

        const detail = vaultStore.getTrackDetail(USER_ID, onlyCanonicalId);
        expect(detail).not.toBeNull();
        const appleTargetItem = detail!.targetItems.find(
          (item) => item.platform === 'apple_music'
        );
        expect(appleTargetItem).toBeDefined();
        expect(appleTargetItem!.syncStatus).toBe('synced');
        expect(appleTargetItem!.canonicalTrackId).toBe(onlyCanonicalId);
      } finally {
        vaultStore.close();
      }
    });
  }
});
