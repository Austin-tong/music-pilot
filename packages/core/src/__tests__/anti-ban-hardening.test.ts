import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AesGcmSecretCipher,
  DefaultTrackResolver,
  OpenSourceEntitlementGate,
  RateLimitedError,
  SqliteVaultStore,
  SyncPipeline,
  SyncScheduler,
  type LlmGateway,
  type SourceAdapter,
  type SourceTrackCandidate,
  type TargetAdapter
} from '../index.js';

const tempDirs: string[] = [];

function createTestStore(): SqliteVaultStore {
  const dir = mkdtempSync(join(tmpdir(), 'mp-anti-ban-core-'));
  tempDirs.push(dir);
  const cipher = AesGcmSecretCipher.fromBase64Key(Buffer.alloc(32, 7).toString('base64'));
  return new SqliteVaultStore({ dbPath: join(dir, 'vault.db'), cipher });
}

function makeTrack(id: string, title = `Song ${id}`): SourceTrackCandidate {
  return {
    platform: 'qishui',
    platformTrackId: id,
    title,
    artist: 'Artist A',
    album: 'Album A',
    isrc: null,
    durationMs: 180_000,
    url: `https://qishui.test/${id}`
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('L3 DefaultTrackResolver 遇 RateLimitedError 立即重抛', () => {
  it('runAgentLoop 中 searchCatalog 抛 RateLimitedError 时不吞回 LLM', async () => {
    const vaultStore = createTestStore();
    let llmCalls = 0;
    const llmGateway: LlmGateway = {
      isConfiguredForUser: () => true,
      listConfiguredProfiles: () => [],
      healthCheck: () => Promise.resolve({ ok: true, provider: 'test', modelId: 'test-model', latencyMs: 1 }),
      completeWithTools: () => {
        llmCalls += 1;
        return Promise.resolve({
          text: '',
          stopReason: 'tool_use',
          toolCalls: [
            { id: 'tc-1', name: 'search_target_catalog', arguments: { query: 'retry query' } }
          ],
          usage: {
            modelProvider: 'test',
            modelId: 'test-model',
            inputTokens: 10,
            outputTokens: 5,
            latencyMs: 1
          }
        });
      }
    };

    const searchCatalog = vi
      .fn()
      .mockResolvedValueOnce([])
      .mockRejectedValueOnce(new RateLimitedError(5_000, 'Spotify 429'));

    const targetAdapter: TargetAdapter = {
      id: 'spotify',
      checkAuth: vi.fn(),
      searchCatalog,
      addToLibrary: vi.fn()
    };

    const resolver = new DefaultTrackResolver({ vaultStore, llmGateway });
    await expect(
      resolver.resolve(
        makeTrack('t1', 'Mystery Track'),
        targetAdapter,
        {
          id: 'acc-sp',
          userId: 'u1',
          platform: 'spotify',
          status: 'connected',
          credentials: '{}',
          cursor: null,
          lastVerifiedAt: null,
          createdAt: 1,
          updatedAt: 1
        },
        { userId: 'u1', allowAgentFallback: true, maxAgentTurns: 3 }
      )
    ).rejects.toBeInstanceOf(RateLimitedError);

    expect(llmCalls).toBe(1);
    expect(searchCatalog).toHaveBeenCalledTimes(2);
    vaultStore.close();
  });
});

describe('SyncPipeline 目标级 429 冷却熔断与批内人性化节流', () => {
  it('任一来源触发 429 后冷却期内跨源请求直接熔断不追打目标平台', async () => {
    const vaultStore = createTestStore();
    vaultStore.saveAccount({
      userId: 'u1',
      platform: 'spotify',
      status: 'connected',
      plaintextCredentials: '{}'
    });

    let nowMs = 10_000;
    const searchCatalog = vi.fn().mockRejectedValue(new RateLimitedError(4_000, '429'));
    const targetAdapter: TargetAdapter = {
      id: 'spotify',
      checkAuth: vi.fn(),
      searchCatalog,
      addToLibrary: vi.fn()
    };

    const pipeline = new SyncPipeline({
      vaultStore,
      trackResolver: new DefaultTrackResolver({ vaultStore }),
      entitlementGate: new OpenSourceEntitlementGate(),
      targetAdapters: { spotify: targetAdapter },
      now: () => nowMs,
      random: () => 0.5,
      rateLimitJitterRatio: 0.2
    });

    // 第一次触发真实 429：冷却截止时间 = 10_000 + 4_000 + 4_000 * 0.2 * 0.5 = 14_400
    await expect(
      pipeline.ingestAndSync('u1', [makeTrack('t1')], { targetPlatform: 'spotify' })
    ).rejects.toBeInstanceOf(RateLimitedError);
    expect(pipeline.getTargetCooldownUntil('spotify')).toBe(14_400);
    expect(searchCatalog).toHaveBeenCalledTimes(1);

    // 冷却期内来自另一来源（qq）的同步直接熔断，不再触达目标平台
    nowMs = 12_000;
    await expect(
      pipeline.ingestAndSync(
        'u1',
        [{ ...makeTrack('t2'), platform: 'qq' }],
        { targetPlatform: 'spotify' }
      )
    ).rejects.toBeInstanceOf(RateLimitedError);
    expect(searchCatalog).toHaveBeenCalledTimes(1);

    // 冷却期结束后恢复允许请求
    nowMs = 14_401;
    searchCatalog.mockResolvedValueOnce([]);
    const res = await pipeline.ingestAndSync('u1', [makeTrack('t3')], {
      targetPlatform: 'spotify'
    });
    expect(res.unavailable).toBe(1);
    expect(searchCatalog).toHaveBeenCalledTimes(2);
    vaultStore.close();
  });

  it('曲目间人性化节流仅在 !dryRun、实际触发外部网络调用且后续仍有曲目时等待', async () => {
    const vaultStore = createTestStore();
    vaultStore.saveAccount({
      userId: 'u1',
      platform: 'apple_music',
      status: 'connected',
      plaintextCredentials: '{}'
    });

    const sleeps: number[] = [];
    const targetAdapter: TargetAdapter = {
      id: 'apple_music',
      checkAuth: vi.fn(),
      searchCatalog: vi.fn((_acc, query: string) =>
        Promise.resolve([
          {
            platform: 'apple_music' as const,
            catalogTrackId: `am-${query}`,
            title: query.replace(' Artist A', ''),
            artist: 'Artist A',
            album: 'Album A',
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

    const pipeline = new SyncPipeline({
      vaultStore,
      trackResolver: new DefaultTrackResolver({ vaultStore }),
      entitlementGate: new OpenSourceEntitlementGate(),
      targetAdapters: { apple_music: targetAdapter },
      trackPacingMinMs: 1_500,
      trackPacingMaxMs: 3_200,
      random: () => 0.5,
      sleep: (ms) => {
        sleeps.push(ms);
        return Promise.resolve();
      }
    });

    // dryRun 不等待
    await pipeline.ingestAndSync('u1', [makeTrack('p1'), makeTrack('p2')], {
      targetPlatform: 'apple_music',
      dryRun: true
    });
    expect(sleeps).toEqual([]);

    // 正常 2 首：第 1 首后等待 1 次，第 2 首（末尾）不等待
    await pipeline.ingestAndSync('u1', [makeTrack('p1'), makeTrack('p2')], {
      targetPlatform: 'apple_music'
    });
    expect(sleeps).toEqual([2_350]);

    // 再次同步已缓存的 2 首（L1 cache 命中，零外部调用）：不等待
    sleeps.length = 0;
    await pipeline.ingestAndSync('u1', [makeTrack('p1'), makeTrack('p2')], {
      targetPlatform: 'apple_music'
    });
    expect(sleeps).toEqual([]);
    vaultStore.close();
  });
});

describe('SyncScheduler 自适应抖动、空闲渐进退避与手动同步协同', () => {
  it('连续空页按 2m -> 4m -> 8m -> 12m 退避，有新歌与 notifyManualSync 后立即恢复', async () => {
    const vaultStore = createTestStore();
    vaultStore.saveAccount({
      userId: 'u1',
      platform: 'qishui',
      status: 'connected',
      plaintextCredentials: '{}'
    });
    vaultStore.saveAccount({
      userId: 'u1',
      platform: 'apple_music',
      status: 'connected',
      plaintextCredentials: '{}'
    });

    let nowMs = 1_000_000;
    let itemsToReturn: SourceTrackCandidate[] = [];
    const sourceAdapter: SourceAdapter = {
      id: 'qishui',
      checkAuth: vi.fn(),
      fetchLikesSince: vi.fn(() =>
        Promise.resolve({ items: itemsToReturn, nextCursor: null, hasMore: false })
      ),
      fetchAllLikesPaged: vi.fn(() =>
        Promise.resolve({ items: [], nextCursor: null, hasMore: false })
      )
    };
    const targetAdapter: TargetAdapter = {
      id: 'apple_music',
      checkAuth: vi.fn(),
      searchCatalog: vi.fn(() => Promise.resolve([])),
      addToLibrary: vi.fn()
    };

    const scheduler = new SyncScheduler({
      vaultStore,
      syncPipeline: new SyncPipeline({
        vaultStore,
        trackResolver: new DefaultTrackResolver({ vaultStore }),
        entitlementGate: new OpenSourceEntitlementGate(),
        targetAdapters: { apple_music: targetAdapter }
      }),
      sourceAdapters: { qishui: sourceAdapter },
      userId: 'u1',
      intervalMs: 120_000,
      idleBackoffMaxMs: 12 * 60_000,
      jitterRatio: 0,
      now: () => nowMs
    });

    const expectedDelays = [240_000, 480_000, 720_000, 720_000];
    for (const expected of expectedDelays) {
      const tick = await scheduler.tickSource('qishui');
      expect(tick.status).toBe('completed');
      expect(tick.nextRunAt).toBe(nowMs + expected);
      nowMs += expected;
    }

    // 拉到新歌后恢复 2m 基础间隔
    itemsToReturn = [makeTrack('new-1')];
    const withNew = await scheduler.tickSource('qishui');
    expect(withNew.status).toBe('completed');
    expect(withNew.nextRunAt).toBe(nowMs + 120_000);

    // 再次空页触发退避，再由 notifyManualSync 重置并推迟基础间隔
    nowMs += 120_000;
    itemsToReturn = [];
    const emptyAgain = await scheduler.tickSource('qishui');
    expect(emptyAgain.nextRunAt).toBe(nowMs + 240_000);

    nowMs += 1_000;
    scheduler.notifyManualSync('qishui');
    const state = scheduler.getState('qishui');
    expect(state?.consecutiveIdleTicks).toBe(0);
    expect(state?.nextRunAt).toBe(nowMs + 120_000);
    vaultStore.close();
  });

  it('RateLimitedError 退避增加严格正随机抖动，上游失败做温和退避', async () => {
    const vaultStore = createTestStore();
    vaultStore.saveAccount({
      userId: 'u1',
      platform: 'qq',
      status: 'connected',
      plaintextCredentials: '{}'
    });
    vaultStore.saveAccount({
      userId: 'u1',
      platform: 'apple_music',
      status: 'connected',
      plaintextCredentials: '{}'
    });

    let nowMs = 5_000_000;
    const fetchLikesSince = vi
      .fn()
      .mockRejectedValueOnce(new RateLimitedError(100_000, '429'))
      .mockRejectedValueOnce(new Error('network blip'))
      .mockRejectedValueOnce(new Error('network blip again'));

    const scheduler = new SyncScheduler({
      vaultStore,
      syncPipeline: new SyncPipeline({
        vaultStore,
        trackResolver: new DefaultTrackResolver({ vaultStore }),
        entitlementGate: new OpenSourceEntitlementGate(),
        targetAdapters: {
          apple_music: {
            id: 'apple_music',
            checkAuth: vi.fn(),
            searchCatalog: vi.fn(),
            addToLibrary: vi.fn()
          }
        }
      }),
      sourceAdapters: {
        qq: {
          id: 'qq',
          checkAuth: vi.fn(),
          fetchLikesSince,
          fetchAllLikesPaged: vi.fn(() =>
            Promise.resolve({ items: [], nextCursor: null, hasMore: false })
          )
        }
      },
      userId: 'u1',
      intervalMs: 120_000,
      jitterRatio: 0.2,
      random: () => 0.5,
      now: () => nowMs
    });

    // RateLimitedError: expDelay=120_000 > retryAfter=100_000, positive jitter 0.2 * 0.5 = +10% => 132_000
    const r1 = await scheduler.tickSource('qq');
    expect(r1.status).toBe('rate_limited');
    expect(r1.nextRunAt).toBe(nowMs + 132_000);

    // 连续非限流失败：第 1 次 120_000, 第 2 次 240_000 (random=0.5 => jitter factor=1)
    nowMs = r1.nextRunAt ?? nowMs;
    const r2 = await scheduler.tickSource('qq');
    expect(r2.status).toBe('failed');
    expect(r2.nextRunAt).toBe(nowMs + 120_000);

    nowMs = r2.nextRunAt ?? nowMs;
    const r3 = await scheduler.tickSource('qq');
    expect(r3.status).toBe('failed');
    expect(r3.nextRunAt).toBe(nowMs + 240_000);
    vaultStore.close();
  });
});
