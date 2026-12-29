import { describe, expect, it, vi } from 'vitest';
import {
  AesGcmSecretCipher,
  AuthExpiredError,
  DEFAULT_SCHEDULER_INTERVAL_MS,
  DefaultTrackResolver,
  OpenSourceEntitlementGate,
  RateLimitedError,
  SqliteVaultStore,
  SyncPipeline,
  SyncScheduler,
  type SourceAdapter,
  type TargetAdapter
} from '../index.js';

function setup() {
  const cipher = AesGcmSecretCipher.fromBase64Key(
    Buffer.from('0123456789abcdef0123456789abcdef').toString('base64')
  );
  const vaultStore = new SqliteVaultStore({ dbPath: ':memory:', cipher });
  const trackResolver = new DefaultTrackResolver({ vaultStore });
  const entitlementGate = new OpenSourceEntitlementGate();

  const targetAdapter: TargetAdapter = {
    id: 'apple_music',
    checkAuth: vi.fn(() => Promise.resolve({ valid: true, accountLabel: 'AM', expiresAt: null })),
    searchCatalog: vi.fn((_acc, q: string) =>
      Promise.resolve([
        {
          platform: 'apple_music' as const,
          catalogTrackId: `am-${q}`,
          title: '新歌',
          artist: '歌手',
          album: '专辑',
          releaseYear: 2024,
          isrc: null,
          url: null,
          variantKind: 'original' as const
        }
      ])
    ),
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
    plaintextCredentials: JSON.stringify({ token: 'am-tok' })
  });
  vaultStore.saveAccount({
    userId: 'local-user',
    platform: 'qishui',
    status: 'connected',
    plaintextCredentials: JSON.stringify({ sessionId: 'qs-secret' })
  });

  return { vaultStore, syncPipeline, targetAdapter };
}

describe('SyncScheduler', () => {
  it('默认间隔为 2 分钟；start/stop 干净管理定时器', async () => {
    expect(DEFAULT_SCHEDULER_INTERVAL_MS).toBe(120_000);
    const { vaultStore, syncPipeline } = setup();
    const sourceAdapter: SourceAdapter = {
      id: 'qishui',
      checkAuth: vi.fn(() => Promise.resolve({ valid: true, accountLabel: 'QS', expiresAt: null })),
      fetchLikesSince: vi.fn(() =>
        Promise.resolve({ items: [], nextCursor: 'c-1', hasMore: false })
      ),
      fetchAllLikesPaged: vi.fn(() =>
        Promise.resolve({ items: [], nextCursor: null, hasMore: false })
      )
    };

    const scheduler = new SyncScheduler({
      vaultStore,
      syncPipeline,
      sourceAdapters: { qishui: sourceAdapter }
    , targetPlatform: 'apple_music'
    });

    scheduler.start();
    expect(scheduler.isRunning()).toBe(true);
    expect(scheduler.getActiveTimerCount()).toBe(1);

    await scheduler.stop();
    expect(scheduler.isRunning()).toBe(false);
    expect(scheduler.getActiveTimerCount()).toBe(0);
    vaultStore.close();
  });

  it('同源防重入且基线空页也会持久化 cursor', async () => {
    const { vaultStore, syncPipeline } = setup();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });

    const fetchLikesSinceMock = vi.fn(async () => {
      await gate;
      return { items: [], nextCursor: 'baseline-anchor-1', hasMore: false };
    });
    const sourceAdapter: SourceAdapter = {
      id: 'qishui',
      checkAuth: vi.fn(() => Promise.resolve({ valid: true, accountLabel: 'QS', expiresAt: null })),
      fetchLikesSince: fetchLikesSinceMock,
      fetchAllLikesPaged: vi.fn(() =>
        Promise.resolve({ items: [], nextCursor: null, hasMore: false })
      )
    };

    const scheduler = new SyncScheduler({
      vaultStore,
      syncPipeline,
      sourceAdapters: { qishui: sourceAdapter },
      targetPlatform: 'apple_music'
    });

    const first = scheduler.tickSource('qishui');
    const second = await scheduler.tickSource('qishui');
    expect(second.status).toBe('skipped_in_flight');

    release();
    const firstResult = await first;
    expect(firstResult.status).toBe('completed');
    expect(firstResult.cursorUpdated).toBe(true);
    expect(vaultStore.getAccount('local-user', 'qishui')?.cursor).toBe('baseline-anchor-1');
    expect(fetchLikesSinceMock).toHaveBeenCalledTimes(1);

    await scheduler.stop();
    vaultStore.close();
  });

  it('遇到 RateLimitedError 自动指数退避并尊重 retryAfterMs', async () => {
    let nowMs = 1_000_000;
    const { vaultStore, syncPipeline } = setup();
    const sourceAdapter: SourceAdapter = {
      id: 'qishui',
      checkAuth: vi.fn(() => Promise.resolve({ valid: true, accountLabel: 'QS', expiresAt: null })),
      fetchLikesSince: vi
        .fn()
        .mockRejectedValueOnce(new RateLimitedError(5_000))
        .mockRejectedValueOnce(new RateLimitedError(5_000))
        .mockResolvedValueOnce({ items: [], nextCursor: 'c-ok', hasMore: false }),
      fetchAllLikesPaged: vi.fn(() =>
        Promise.resolve({ items: [], nextCursor: null, hasMore: false })
      )
    };

    const scheduler = new SyncScheduler({
      vaultStore,
      syncPipeline,
      sourceAdapters: { qishui: sourceAdapter },
      targetPlatform: 'apple_music',
      intervalMs: 1_000,
      baseBackoffMs: 1_000,
      maxBackoffMs: 10_000,
      now: () => nowMs
    });

    const r1 = await scheduler.tickSource('qishui');
    expect(r1.status).toBe('rate_limited');
    expect(r1.nextRunAt).toBe(nowMs + 5_000); // max(1000, 5000)

    const skipped = await scheduler.tickSource('qishui');
    expect(skipped.status).toBe('skipped_backoff');

    nowMs += 5_000;
    const r2 = await scheduler.tickSource('qishui');
    expect(r2.status).toBe('rate_limited');
    expect(r2.nextRunAt).toBe(nowMs + 5_000); // max(2000, 5000)

    nowMs += 5_000;
    const r3 = await scheduler.tickSource('qishui');
    expect(r3.status).toBe('completed');
    expect(scheduler.getState('qishui')?.consecutiveRateLimits).toBe(0);

    await scheduler.stop();
    vaultStore.close();
  });

  it('遇到 AuthExpiredError 标记账号 expired 并暂停调度，直到 resumeSource 恢复', async () => {
    const { vaultStore, syncPipeline } = setup();
    const sourceAdapter: SourceAdapter = {
      id: 'qishui',
      checkAuth: vi.fn(() => Promise.resolve({ valid: true, accountLabel: 'QS', expiresAt: null })),
      fetchLikesSince: vi
        .fn()
        .mockRejectedValueOnce(new AuthExpiredError('qishui', 'expired'))
        .mockResolvedValueOnce({ items: [], nextCursor: 'c-after', hasMore: false }),
      fetchAllLikesPaged: vi.fn(() =>
        Promise.resolve({ items: [], nextCursor: null, hasMore: false })
      )
    };

    const scheduler = new SyncScheduler({
      vaultStore,
      syncPipeline,
      sourceAdapters: { qishui: sourceAdapter },
      targetPlatform: 'apple_music'
    });

    const r1 = await scheduler.tickSource('qishui');
    expect(r1.status).toBe('auth_expired');
    expect(vaultStore.getAccount('local-user', 'qishui')?.status).toBe('expired');
    expect(scheduler.getState('qishui')?.paused).toBe(true);
    expect(scheduler.getActiveTimerCount()).toBe(0);

    const skipped = await scheduler.tickSource('qishui');
    expect(skipped.status).toBe('skipped_not_connected');

    // 重新连接并恢复调度
    vaultStore.saveAccount({
      userId: 'local-user',
      platform: 'qishui',
      status: 'connected',
      plaintextCredentials: JSON.stringify({ sessionId: 'new-session' })
    });
    scheduler.resumeSource('qishui');
    expect(scheduler.getState('qishui')?.paused).toBe(false);

    const resumed = await scheduler.tickSource('qishui');
    expect(resumed.status).toBe('completed');

    await scheduler.stop();
    vaultStore.close();
  });

  it('回归 #5：旧 tick 遇 AuthExpiredError 时若账户已并发重连，不覆盖新凭据也不暂停调度', async () => {
    const { vaultStore, syncPipeline } = setup();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });

    const sourceAdapter: SourceAdapter = {
      id: 'qishui',
      checkAuth: vi.fn(() => Promise.resolve({ valid: true, accountLabel: 'QS', expiresAt: null })),
      fetchLikesSince: vi.fn(async () => {
        await gate;
        throw new AuthExpiredError('qishui', 'old session expired');
      }),
      fetchAllLikesPaged: vi.fn(() =>
        Promise.resolve({ items: [], nextCursor: null, hasMore: false })
      )
    };

    const scheduler = new SyncScheduler({
      vaultStore,
      syncPipeline,
      sourceAdapters: { qishui: sourceAdapter },
      targetPlatform: 'apple_music'
    });

    const tickPromise = scheduler.tickSource('qishui');

    // 并发重连写入新凭据与新时间戳
    vaultStore.saveAccount({
      userId: 'local-user',
      platform: 'qishui',
      status: 'connected',
      plaintextCredentials: JSON.stringify({ sessionId: 'fresh-new-session' }),
      cursor: 'fresh-cursor',
      now: Date.now() + 100
    });

    release();
    const res = await tickPromise;
    expect(res.status).toBe('completed');
    const latest = vaultStore.getAccount('local-user', 'qishui');
    expect(latest?.status).toBe('connected');
    expect(latest?.credentials).toContain('fresh-new-session');
    expect(latest?.cursor).toBe('fresh-cursor');
    expect(scheduler.getState('qishui')?.paused).toBe(false);

    await scheduler.stop();
    vaultStore.close();
  });

  it('回归 #6：未连接启动延迟连上或退避后，仍持续安排定时器不永久停摆', async () => {
    const { vaultStore, syncPipeline } = setup();
    // 先置为未连接
    vaultStore.saveAccount({
      userId: 'local-user',
      platform: 'qishui',
      status: 'disconnected',
      plaintextCredentials: JSON.stringify({ sessionId: 'none' })
    });

    const sourceAdapter: SourceAdapter = {
      id: 'qishui',
      checkAuth: vi.fn(() => Promise.resolve({ valid: true, accountLabel: 'QS', expiresAt: null })),
      fetchLikesSince: vi.fn(() =>
        Promise.resolve({ items: [], nextCursor: 'c-late', hasMore: false })
      ),
      fetchAllLikesPaged: vi.fn(() =>
        Promise.resolve({ items: [], nextCursor: null, hasMore: false })
      )
    };

    const scheduler = new SyncScheduler({
      vaultStore,
      syncPipeline,
      sourceAdapters: { qishui: sourceAdapter },
      targetPlatform: 'apple_music',
      intervalMs: 60_000
    });

    scheduler.start();
    const skipped = await scheduler.tickSource('qishui');
    expect(skipped.status).toBe('skipped_not_connected');
    // 仍处于 running，定时器必须继续存在而非永久停摆
    expect(scheduler.isRunning()).toBe(true);
    expect(scheduler.getActiveTimerCount()).toBe(1);

    await scheduler.stop();
    expect(scheduler.getActiveTimerCount()).toBe(0);
    vaultStore.close();
  });

  it('回归 #7：存储 getAccount 抛错时 0 次 unhandledRejection 且继续安排下次重试', async () => {
    const { vaultStore, syncPipeline } = setup();
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);

    const spy = vi.spyOn(vaultStore, 'getAccount').mockImplementation(() => {
      throw new Error('simulated sqlite busy');
    });

    const sourceAdapter: SourceAdapter = {
      id: 'qishui',
      checkAuth: vi.fn(() => Promise.resolve({ valid: true, accountLabel: 'QS', expiresAt: null })),
      fetchLikesSince: vi.fn(() => Promise.resolve({ items: [], nextCursor: null, hasMore: false })),
      fetchAllLikesPaged: vi.fn(() => Promise.resolve({ items: [], nextCursor: null, hasMore: false }))
    };

    const scheduler = new SyncScheduler({
      vaultStore,
      syncPipeline,
      sourceAdapters: { qishui: sourceAdapter },
      targetPlatform: 'apple_music',
      intervalMs: 60_000
    });

    try {
      scheduler.start();
      const res = await scheduler.tickSource('qishui');
      expect(res.status).toBe('failed');
      expect(scheduler.getActiveTimerCount()).toBe(1);
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(unhandled).toHaveLength(0);
    } finally {
      spy.mockRestore();
      process.off('unhandledRejection', onUnhandled);
      await scheduler.stop();
      vaultStore.close();
    }
  });

  it('多目标动态发现：仅 Spotify、双目标与单目标 401 隔离、无目标跳过', async () => {
    const cipher = AesGcmSecretCipher.fromBase64Key(
      Buffer.from('0123456789abcdef0123456789abcdef').toString('base64')
    );
    const vaultStore = new SqliteVaultStore({ dbPath: ':memory:', cipher });
    const trackResolver = new DefaultTrackResolver({ vaultStore });
    const entitlementGate = new OpenSourceEntitlementGate();

    const makeTarget = (id: 'apple_music' | 'spotify', failAuth = false) => {
      let searchSeq = 0;
      const addToLibrary = vi.fn((_acc: unknown, catalogId: string) => {
        if (failAuth) {
          return Promise.reject(new AuthExpiredError(id, 'expired'));
        }
        return Promise.resolve({ catalogTrackId: catalogId, added: true, alreadyPresent: false });
      });
      const adapter: TargetAdapter = {
        id,
        checkAuth: vi.fn(() => Promise.resolve({ valid: true, accountLabel: id, expiresAt: null })),
        searchCatalog: vi.fn((_acc, q: string) => {
          searchSeq += 1;
          return Promise.resolve([
            {
              platform: id,
              catalogTrackId: `${id}-${String(searchSeq)}`,
              title: '新歌',
              artist: '歌手',
              album: '专辑',
              releaseYear: 2024,
              isrc: q.startsWith('CN') ? q : null,
              url: null,
              variantKind: 'original' as const
            }
          ]);
        }),
        addToLibrary
      };
      return { adapter, addToLibrary };
    };

    const apple = makeTarget('apple_music', true);
    const spotify = makeTarget('spotify', false);
    const syncPipeline = new SyncPipeline({
      vaultStore,
      trackResolver,
      entitlementGate,
      targetAdapters: { apple_music: apple.adapter, spotify: spotify.adapter }
    });

    vaultStore.saveAccount({
      userId: 'local-user',
      platform: 'qishui',
      status: 'connected',
      plaintextCredentials: JSON.stringify({ sessionId: 'qs-secret' }),
      cursor: 'c-0'
    });

    let trackSeq = 1;
    const fetchLikesSince = vi.fn(() => {
      const seq = trackSeq++;
      return Promise.resolve({
        items: [
          {
            platform: 'qishui' as const,
            platformTrackId: `qs-${String(seq)}`,
            title: '新歌',
            artist: '歌手',
            album: '专辑',
            isrc: `CNABC240000${String(seq)}`,
            durationMs: 180_000,
            url: null
          }
        ],
        nextCursor: `c-${String(seq)}`,
        hasMore: false
      });
    });
    const sourceAdapter: SourceAdapter = {
      id: 'qishui',
      checkAuth: vi.fn(() => Promise.resolve({ valid: true, accountLabel: 'QS', expiresAt: null })),
      fetchLikesSince,
      fetchAllLikesPaged: vi.fn(() => Promise.resolve({ items: [], nextCursor: null, hasMore: false }))
    };

    let nowMs = 1_000;
    const scheduler = new SyncScheduler({
      vaultStore,
      syncPipeline,
      sourceAdapters: { qishui: sourceAdapter },
      intervalMs: 100,
      now: () => nowMs
    });

    // 1. 无目标连接 -> 跳过且不拉取来源
    const skipped = await scheduler.tickSource('qishui');
    expect(skipped.status).toBe('skipped_not_connected');
    expect(fetchLikesSince).not.toHaveBeenCalled();

    // 2. 仅连 Spotify -> 只向 Spotify 投递并推进游标
    nowMs += 200;
    vaultStore.saveAccount({
      userId: 'local-user',
      platform: 'spotify',
      status: 'connected',
      plaintextCredentials: JSON.stringify({ token: 'sp-tok' })
    });
    const onlySp = await scheduler.tickSource('qishui');
    expect(onlySp.status).toBe('completed');
    expect(onlySp.cursorUpdated).toBe(true);
    expect(onlySp.batches).toHaveLength(1);
    expect(onlySp.batches[0]?.targetPlatform).toBe('spotify');
    expect(spotify.addToLibrary).toHaveBeenCalledTimes(1);
    expect(apple.addToLibrary).not.toHaveBeenCalled();

    // 3. 双目标并发且 Apple Music 401 -> 标 Apple expired，仍向 Spotify 投递，冻结源游标
    nowMs += 200;
    vaultStore.saveAccount({
      userId: 'local-user',
      platform: 'apple_music',
      status: 'connected',
      plaintextCredentials: JSON.stringify({ token: 'am-exp' })
    });
    const dual = await scheduler.tickSource('qishui');
    expect(dual.status).toBe('failed');
    expect(dual.cursorUpdated).toBe(false);
    expect(dual.batches).toHaveLength(2);
    expect(vaultStore.getAccount('local-user', 'apple_music')?.status).toBe('expired');
    expect(vaultStore.getAccount('local-user', 'spotify')?.status).toBe('connected');
    expect(spotify.addToLibrary).toHaveBeenCalledTimes(2);
    expect(vaultStore.getAccount('local-user', 'qishui')?.cursor).toBe('c-1');

    await scheduler.stop();
    vaultStore.close();
  });
});
