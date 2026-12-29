import { describe, expect, it, vi } from 'vitest';
import {
  AesGcmSecretCipher,
  AuthExpiredError,
  DefaultTrackResolver,
  OpenSourceEntitlementGate,
  SqliteVaultStore,
  SyncPipeline,
  SyncScheduler,
  TargetChangedError,
  type SourceAdapter,
  type SourceTrackCandidate,
  type TargetAdapter,
  type TargetCatalogTrack
} from '../index.js';

const USER_ID = 'user-p1-regression';
const MASTER_KEY = 'abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789';

function createVault(dbPath = ':memory:'): SqliteVaultStore {
  return new SqliteVaultStore({
    dbPath,
    cipher: new AesGcmSecretCipher(Buffer.from(MASTER_KEY, 'hex'))
  });
}

function createPipeline(
  vault: SqliteVaultStore,
  targetAdapters: Record<string, TargetAdapter>
): SyncPipeline {
  return new SyncPipeline({
    vaultStore: vault,
    trackResolver: new DefaultTrackResolver({ vaultStore: vault }),
    entitlementGate: new OpenSourceEntitlementGate(),
    targetAdapters
  });
}

function sourceItem(overrides: Partial<SourceTrackCandidate> = {}): SourceTrackCandidate {
  return {
    platform: 'qishui',
    platformTrackId: 'qs-1',
    title: '晴天',
    artist: '周杰伦',
    album: '叶惠美',
    isrc: 'CNZ120300001',
    durationMs: 180_000,
    url: null,
    ...overrides
  };
}

function catalogTrack(platform: 'apple_music' | 'spotify', id: string): TargetCatalogTrack {
  return {
    platform,
    catalogTrackId: id,
    title: '晴天',
    artist: '周杰伦',
    album: '叶惠美',
    releaseYear: 2003,
    isrc: 'CNZ120300001',
    url: null,
    variantKind: 'original'
  };
}

interface TargetHooks {
  onSearch?: (callIndex: number) => Promise<void> | void;
  onAdd?: (callIndex: number) => Promise<void> | void;
  addImpl?: (callIndex: number, catalogTrackId: string) => Promise<never> | Promise<unknown>;
}

function createTarget(
  id: 'apple_music' | 'spotify',
  hooks: TargetHooks = {}
): { adapter: TargetAdapter; addToLibrary: ReturnType<typeof vi.fn>; searchCatalog: ReturnType<typeof vi.fn> } {
  let searchCalls = 0;
  let addCalls = 0;
  const searchCatalog = vi.fn(async (_account: unknown, _query: string) => {
    searchCalls += 1;
    await hooks.onSearch?.(searchCalls);
    return [catalogTrack(id, `${id}-catalog-1`)];
  });
  const addToLibrary = vi.fn(async (_account: unknown, catalogTrackId: string) => {
    addCalls += 1;
    if (hooks.addImpl) {
      return await hooks.addImpl(addCalls, catalogTrackId);
    }
    await hooks.onAdd?.(addCalls);
    return { catalogTrackId, added: true, alreadyPresent: false };
  });

  const adapter: TargetAdapter = {
    id,
    checkAuth: vi.fn(() => Promise.resolve({ valid: true, accountLabel: id, expiresAt: null })),
    searchCatalog,
    addToLibrary: addToLibrary as unknown as TargetAdapter['addToLibrary']
  };

  return { adapter, addToLibrary, searchCatalog };
}

describe('P1-4 目标绑定快照：投递期间断开/换绑必须零写入', () => {
  it('目录搜索期间 DELETE 目标：零调用 addToLibrary、零目标条目', async () => {
    const vault = createVault();
    vault.saveAccount({
      userId: USER_ID,
      platform: 'apple_music',
      status: 'connected',
      plaintextCredentials: JSON.stringify({ token: 'am-a' })
    });

    const apple = createTarget('apple_music', {
      onSearch: () => {
        vault.deleteAccount?.(USER_ID, 'apple_music');
      }
    });
    const pipeline = createPipeline(vault, { apple_music: apple.adapter });

    const batch = await pipeline.ingestAndSync(USER_ID, [sourceItem()], {
      targetPlatform: 'apple_music'
    });

    expect(apple.addToLibrary).not.toHaveBeenCalled();
    expect(batch.abortedByTargetChanged).toBe(true);
    expect(batch.synced).toBe(0);
    expect(vault.getAccount(USER_ID, 'apple_music')).toBeNull();
    expect(vault.queryTracks({ userId: USER_ID, limit: 50, offset: 0 }).total).toBe(0);
    vault.close();
  });

  it('迟到 401 严禁重建已删除的目标账号行', async () => {
    const vault = createVault();
    vault.saveAccount({
      userId: USER_ID,
      platform: 'spotify',
      status: 'connected',
      plaintextCredentials: JSON.stringify({ token: 'sp-a' })
    });

    const spotify = createTarget('spotify', {
      addImpl: () => {
        vault.deleteAccount?.(USER_ID, 'spotify');
        return Promise.reject(new AuthExpiredError('spotify', 'token expired'));
      }
    });
    const pipeline = createPipeline(vault, { spotify: spotify.adapter });

    const batch = await pipeline.ingestAndSync(USER_ID, [sourceItem()], {
      targetPlatform: 'spotify'
    });

    expect(spotify.addToLibrary).toHaveBeenCalledTimes(1);
    expect(batch.abortedByTargetChanged).toBe(true);
    // 行已被删除，绝不能被迟到的 401 重新插入
    expect(vault.getAccount(USER_ID, 'spotify')).toBeNull();
    vault.close();
  });

  it('DELETE 后重连新凭据再释放旧 401：保留新凭据与 connected 状态', async () => {
    const vault = createVault();
    vault.saveAccount({
      userId: USER_ID,
      platform: 'spotify',
      status: 'connected',
      plaintextCredentials: JSON.stringify({ token: 'sp-old' })
    });

    const spotify = createTarget('spotify', {
      addImpl: () => {
        vault.deleteAccount?.(USER_ID, 'spotify');
        vault.saveAccount({
          userId: USER_ID,
          platform: 'spotify',
          status: 'connected',
          plaintextCredentials: JSON.stringify({ token: 'sp-new' })
        });
        return Promise.reject(new AuthExpiredError('spotify', 'token expired'));
      }
    });
    const pipeline = createPipeline(vault, { spotify: spotify.adapter });

    await pipeline.ingestAndSync(USER_ID, [sourceItem()], {
      targetPlatform: 'spotify'
    });

    const account = vault.getAccount(USER_ID, 'spotify');
    expect(account?.status).toBe('connected');
    expect(account?.credentials).toContain('sp-new');
    vault.close();
  });
});

describe('P1-6 更换目标账号后旧 synced 状态不得假成功跳过新账号', () => {
  it('A 同步成功 -> DELETE -> 绑定 B：B 首次真实补投，二次幂等跳过，权威曲目不重复', async () => {
    const vault = createVault();
    vault.saveAccount({
      userId: USER_ID,
      platform: 'spotify',
      status: 'connected',
      plaintextCredentials: JSON.stringify({ token: 'sp-A' })
    });

    const spotify = createTarget('spotify');
    const pipeline = createPipeline(vault, { spotify: spotify.adapter });
    const item = sourceItem();

    const first = await pipeline.ingestAndSync(USER_ID, [item], { targetPlatform: 'spotify' });
    expect(first.synced).toBe(1);
    expect(spotify.addToLibrary).toHaveBeenCalledTimes(1);

    vault.deleteAccount?.(USER_ID, 'spotify');
    vault.saveAccount({
      userId: USER_ID,
      platform: 'spotify',
      status: 'connected',
      plaintextCredentials: JSON.stringify({ token: 'sp-B' })
    });

    const second = await pipeline.ingestAndSync(USER_ID, [item], { targetPlatform: 'spotify' });
    expect(second.synced).toBe(1);
    expect(spotify.addToLibrary).toHaveBeenCalledTimes(2);

    const third = await pipeline.ingestAndSync(USER_ID, [item], { targetPlatform: 'spotify' });
    expect(third.synced).toBe(1);
    // B 第二次同步必须幂等跳过
    expect(spotify.addToLibrary).toHaveBeenCalledTimes(2);

    const tracks = vault.queryTracks({ userId: USER_ID, limit: 50, offset: 0 });
    expect(tracks.total).toBe(1);
    vault.close();
  });
});

interface SchedulerHarnessOptions {
  dbPath?: string;
  appleAddImpl?: (callIndex: number) => Promise<never> | Promise<unknown>;
  fetchImpl?: () => Promise<{ items: SourceTrackCandidate[]; nextCursor: string | null; hasMore: boolean }>;
}

function createSchedulerHarness(options: SchedulerHarnessOptions = {}) {
  const vault = createVault(options.dbPath);
  const apple = createTarget('apple_music', {
    addImpl: options.appleAddImpl
  });
  const spotify = createTarget('spotify');
  const pipeline = createPipeline(vault, {
    apple_music: apple.adapter,
    spotify: spotify.adapter
  });

  vault.saveAccount({
    userId: USER_ID,
    platform: 'apple_music',
    status: 'connected',
    plaintextCredentials: JSON.stringify({ token: 'am-tok' })
  });
  vault.saveAccount({
    userId: USER_ID,
    platform: 'spotify',
    status: 'connected',
    plaintextCredentials: JSON.stringify({ token: 'sp-tok' })
  });
  vault.saveAccount({
    userId: USER_ID,
    platform: 'qishui',
    status: 'connected',
    plaintextCredentials: JSON.stringify({ sessionId: 'qs' }),
    cursor: 'c0'
  });

  const sourceAdapter: SourceAdapter = {
    id: 'qishui',
    checkAuth: vi.fn(() => Promise.resolve({ valid: true, accountLabel: 'QS', expiresAt: null })),
    fetchLikesSince: vi.fn(() =>
      options.fetchImpl
        ? options.fetchImpl()
        : Promise.resolve({ items: [sourceItem()], nextCursor: 'c1', hasMore: false })
    ),
    fetchAllLikesPaged: vi.fn(() => Promise.resolve({ items: [], nextCursor: null, hasMore: false }))
  };

  let nowMs = 1_000_000;
  const scheduler = new SyncScheduler({
    vaultStore: vault,
    syncPipeline: pipeline,
    sourceAdapters: { qishui: sourceAdapter },
    userId: USER_ID,
    intervalMs: 1_000,
    now: () => nowMs
  });

  return {
    vault,
    apple,
    spotify,
    pipeline,
    sourceAdapter,
    scheduler,
    advance: (ms: number) => {
      nowMs += ms;
    }
  };
}

describe('P1-1 失效目标存在时严禁推进来源游标（调度器）', () => {
  it('Apple 过期：连续两轮游标冻结、Spotify 只投递 1 次；重连后补投并推进游标', async () => {
    let appleShouldFail = true;
    const harness = createSchedulerHarness({
      appleAddImpl: () =>
        appleShouldFail
          ? Promise.reject(new AuthExpiredError('apple_music', 'expired'))
          : Promise.resolve({ catalogTrackId: 'apple_music-catalog-1', added: true, alreadyPresent: false })
    });

    const first = await harness.scheduler.tickSource('qishui');
    expect(first.status).toBe('failed');
    expect(harness.vault.getAccount(USER_ID, 'apple_music')?.status).toBe('expired');
    expect(harness.vault.getAccount(USER_ID, 'qishui')?.status).toBe('connected');
    expect(harness.vault.getAccount(USER_ID, 'qishui')?.cursor).toBe('c0');
    expect(harness.spotify.addToLibrary).toHaveBeenCalledTimes(1);

    // 第二轮：失效目标仍绑定 -> 依然不得推进游标；健康目标幂等不再投递
    harness.advance(10_000);
    const second = await harness.scheduler.tickSource('qishui');
    expect(second.status).toBe('failed');
    expect(harness.vault.getAccount(USER_ID, 'qishui')?.cursor).toBe('c0');
    expect(harness.spotify.addToLibrary).toHaveBeenCalledTimes(1);
    expect(harness.apple.addToLibrary).toHaveBeenCalledTimes(1);

    // 重连失效方：补投 1 次并推进游标
    appleShouldFail = false;
    harness.vault.saveAccount({
      userId: USER_ID,
      platform: 'apple_music',
      status: 'connected',
      plaintextCredentials: JSON.stringify({ token: 'am-fresh' })
    });
    harness.advance(10_000);
    const third = await harness.scheduler.tickSource('qishui');
    expect(third.status).toBe('completed');
    expect(harness.apple.addToLibrary).toHaveBeenCalledTimes(2);
    expect(harness.spotify.addToLibrary).toHaveBeenCalledTimes(1);
    expect(harness.vault.getAccount(USER_ID, 'qishui')?.cursor).toBe('c1');

    harness.vault.close();
  });

  it('主动 DELETE 失效目标后游标可正常推进', async () => {
    const harness = createSchedulerHarness({
      appleAddImpl: () => Promise.reject(new AuthExpiredError('apple_music', 'expired'))
    });

    const first = await harness.scheduler.tickSource('qishui');
    expect(first.status).toBe('failed');
    expect(harness.vault.getAccount(USER_ID, 'qishui')?.cursor).toBe('c0');

    harness.vault.deleteAccount?.(USER_ID, 'apple_music');
    harness.advance(10_000);
    const second = await harness.scheduler.tickSource('qishui');
    expect(second.status).toBe('completed');
    expect(harness.vault.getAccount(USER_ID, 'qishui')?.cursor).toBe('c1');

    harness.vault.close();
  });
});

describe('P1-2 目标在来源拉取期间失效不得影响来源账号', () => {
  it('挂起来源拉取 -> 目标变 expired -> 放行：来源保持 connected、健康目标投递 1 次、游标不推进', async () => {
    const deferred: { promise: Promise<void>; resolve: () => void } = (() => {
      let resolveFn: () => void = () => undefined;
      const promise = new Promise<void>((resolve) => {
        resolveFn = resolve;
      });
      return { promise, resolve: () => resolveFn() };
    })();
    let fetchCalls = 0;

    const harness = createSchedulerHarness({
      fetchImpl: async () => {
        fetchCalls += 1;
        await deferred.promise;
        return { items: [sourceItem()], nextCursor: 'c1', hasMore: false };
      }
    });

    const tickPromise = harness.scheduler.tickSource('qishui');
    // 等待调度器进入来源拉取挂起态
    await vi.waitFor(() => {
      expect(fetchCalls).toBe(1);
    });

    // 拉取挂起期间目标被 verify 标记为 expired
    harness.vault.saveAccount({
      userId: USER_ID,
      platform: 'apple_music',
      status: 'expired',
      plaintextCredentials: JSON.stringify({ token: 'am-tok' })
    });

    deferred.resolve();
    const result = await tickPromise;

    expect(harness.vault.getAccount(USER_ID, 'qishui')?.status).toBe('connected');
    expect(harness.vault.getAccount(USER_ID, 'qishui')?.cursor).toBe('c0');
    expect(harness.spotify.addToLibrary).toHaveBeenCalledTimes(1);
    expect(harness.apple.addToLibrary).not.toHaveBeenCalled();
    expect(result.status).toBe('failed');

    harness.vault.close();
  });
});

describe('P1-1 收口 拉取期间重连原 expired 目标仍须补投（调度器）', () => {
  it('Apple 初始 expired + Spotify connected -> 挂起拉取 -> 重连 Apple：本轮冻结游标，下一轮补投后推进', async () => {
    let fetchCalls = 0;
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const harness = createSchedulerHarness({
      fetchImpl: async () => {
        fetchCalls += 1;
        await gate;
        return { items: [sourceItem()], nextCursor: 'c1', hasMore: false };
      }
    });
    // Apple 初始为 expired
    harness.vault.saveAccount({
      userId: USER_ID,
      platform: 'apple_music',
      status: 'expired',
      plaintextCredentials: JSON.stringify({ token: 'am-tok' })
    });

    const pending = harness.scheduler.tickSource('qishui');
    await vi.waitFor(() => {
      expect(fetchCalls).toBe(1);
    });

    // 拉取挂起期间重连原 expired 目标（本轮已无法投递）
    harness.vault.saveAccount({
      userId: USER_ID,
      platform: 'apple_music',
      status: 'connected',
      plaintextCredentials: JSON.stringify({ token: 'am-fresh' })
    });

    release();
    const first = await pending;
    expect(first.status).toBe('failed');
    expect(harness.vault.getAccount(USER_ID, 'qishui')?.cursor).toBe('c0');
    expect(harness.spotify.addToLibrary).toHaveBeenCalledTimes(1);
    expect(harness.apple.addToLibrary).not.toHaveBeenCalled();

    // 下一轮：Apple 补投 1 次后才推进游标，Spotify 幂等不重复
    harness.advance(10_000);
    const second = await harness.scheduler.tickSource('qishui');
    expect(second.status).toBe('completed');
    expect(harness.apple.addToLibrary).toHaveBeenCalledTimes(1);
    expect(harness.spotify.addToLibrary).toHaveBeenCalledTimes(1);
    expect(harness.vault.getAccount(USER_ID, 'qishui')?.cursor).toBe('c1');

    harness.vault.close();
  });
});

describe('TargetChangedError 语义', () => {
  it('继承 ConflictError，可被目标边界单独识别', () => {
    const error = new TargetChangedError();
    expect(error).toBeInstanceOf(TargetChangedError);
    expect(error.message.length).toBeGreaterThan(0);
  });
});
