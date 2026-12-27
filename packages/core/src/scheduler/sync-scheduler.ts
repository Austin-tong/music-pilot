import { AuthExpiredError, RateLimitedError } from '../domain/errors.js';
import type { PlatformId } from '../domain/types.js';
import type { BatchSyncResult, SyncPipeline } from '../pipeline/sync-pipeline.js';
import type { SourceAdapter } from '../seams/source-adapter.js';
import type { VaultStore } from '../seams/vault-store.js';

export const DEFAULT_SCHEDULER_INTERVAL_MS = 2 * 60_000;
export const DEFAULT_MAX_BACKOFF_MS = 30 * 60_000;
export const DEFAULT_MAX_PAGES_PER_TICK = 5;

export interface SourceSchedulerState {
  platform: PlatformId;
  running: boolean;
  paused: boolean;
  pauseReason: 'auth_expired' | null;
  consecutiveRateLimits: number;
  nextRunAt: number;
  lastRunAt: number | null;
  lastSuccessAt: number | null;
  lastErrorCode: string | null;
}

export interface SchedulerTickResult {
  platform: PlatformId;
  status:
    | 'skipped_not_connected'
    | 'skipped_in_flight'
    | 'skipped_paused'
    | 'skipped_backoff'
    | 'completed'
    | 'rate_limited'
    | 'auth_expired'
    | 'failed';
  fetchedCount: number;
  batches: BatchSyncResult[];
  cursorUpdated: boolean;
  nextRunAt: number | null;
}

export interface SyncSchedulerOptions {
  vaultStore: VaultStore;
  syncPipeline: SyncPipeline;
  sourceAdapters: Record<string, SourceAdapter> | Map<PlatformId, SourceAdapter>;
  targetPlatform: PlatformId;
  userId?: string;
  /** 温和增量轮询间隔，默认 2 分钟 */
  intervalMs?: number;
  /** 指数退避基数，默认等于 intervalMs */
  baseBackoffMs?: number;
  /** 指数退避上限，默认 30 分钟 */
  maxBackoffMs?: number;
  allowAgentFallback?: boolean;
  maxAgentTurns?: number;
  maxPagesPerTick?: number;
  now?: () => number;
  onTick?: (result: SchedulerTickResult) => void;
}

function toAdapterMap(
  adapters: Record<string, SourceAdapter> | Map<PlatformId, SourceAdapter>
): Map<PlatformId, SourceAdapter> {
  if (adapters instanceof Map) {
    return new Map(adapters);
  }
  const map = new Map<PlatformId, SourceAdapter>();
  for (const adapter of Object.values(adapters)) {
    map.set(adapter.id, adapter);
  }
  return map;
}

/**
 * 温和增量退避调度器：
 * - 默认每 2 分钟对已连接的源平台执行增量拉取并送入 SyncPipeline.ingestAndSync；
 * - 遇 RateLimitedError 自动指数退避（尊重 retryAfterMs 与上限）；
 * - 遇 AuthExpiredError 标记账号为 expired 并暂停该源调度直至重新连接；
 * - 同源防重入（上一轮未结束绝不叠跑下一轮）；
 * - 优雅 start()/stop() 清理定时器与在途状态，不泄露 handle。
 */
export class SyncScheduler {
  private readonly vaultStore: VaultStore;
  private readonly syncPipeline: SyncPipeline;
  private readonly sourceAdapters: Map<PlatformId, SourceAdapter>;
  private readonly targetPlatform: PlatformId;
  private readonly userId: string;
  private readonly intervalMs: number;
  private readonly baseBackoffMs: number;
  private readonly maxBackoffMs: number;
  private readonly allowAgentFallback: boolean;
  private readonly maxAgentTurns: number | undefined;
  private readonly maxPagesPerTick: number;
  private readonly now: () => number;
  private readonly onTick: ((result: SchedulerTickResult) => void) | undefined;

  private readonly states = new Map<PlatformId, SourceSchedulerState>();
  private readonly inFlightPromises = new Map<PlatformId, Promise<SchedulerTickResult>>();
  private readonly timers = new Map<PlatformId, ReturnType<typeof setTimeout>>();
  private running = false;

  constructor(options: SyncSchedulerOptions) {
    this.vaultStore = options.vaultStore;
    this.syncPipeline = options.syncPipeline;
    this.sourceAdapters = toAdapterMap(options.sourceAdapters);
    this.targetPlatform = options.targetPlatform;
    this.userId = options.userId ?? 'local-user';
    this.intervalMs = Math.max(1, options.intervalMs ?? DEFAULT_SCHEDULER_INTERVAL_MS);
    this.baseBackoffMs = Math.max(1, options.baseBackoffMs ?? this.intervalMs);
    this.maxBackoffMs = Math.max(this.baseBackoffMs, options.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS);
    this.allowAgentFallback = options.allowAgentFallback ?? true;
    this.maxAgentTurns = options.maxAgentTurns;
    this.maxPagesPerTick = Math.max(1, options.maxPagesPerTick ?? DEFAULT_MAX_PAGES_PER_TICK);
    this.now = options.now ?? (() => Date.now());
    this.onTick = options.onTick;

    for (const platform of this.sourceAdapters.keys()) {
      this.states.set(platform, {
        platform,
        running: false,
        paused: false,
        pauseReason: null,
        consecutiveRateLimits: 0,
        nextRunAt: 0,
        lastRunAt: null,
        lastSuccessAt: null,
        lastErrorCode: null
      });
    }
  }

  isRunning(): boolean {
    return this.running;
  }

  getActiveTimerCount(): number {
    return this.timers.size;
  }

  getState(platform: PlatformId): SourceSchedulerState | null {
    const state = this.states.get(platform);
    return state ? { ...state } : null;
  }

  listStates(): SourceSchedulerState[] {
    return Array.from(this.states.values()).map((s) => ({ ...s }));
  }

  /**
   * 账号重新连接成功后调用，解除因 AuthExpiredError 触发的暂停并重置退避状态。
   */
  resumeSource(platform: PlatformId): void {
    const state = this.states.get(platform);
    if (!state) {
      return;
    }
    state.paused = false;
    state.pauseReason = null;
    state.consecutiveRateLimits = 0;
    state.lastErrorCode = null;
    state.nextRunAt = this.now();
    if (this.running) {
      this.scheduleNext(platform, 0);
    }
  }

  start(): void {
    if (this.running) {
      return;
    }
    this.running = true;
    for (const platform of this.sourceAdapters.keys()) {
      const state = this.states.get(platform);
      if (state && !state.paused) {
        this.scheduleNext(platform, this.intervalMs);
      }
    }
  }

  async stop(): Promise<void> {
    this.running = false;
    for (const timer of this.timers.values()) {
      clearTimeout(timer);
    }
    this.timers.clear();

    const pending = Array.from(this.inFlightPromises.values());
    if (pending.length > 0) {
      await Promise.allSettled(pending);
    }
    this.inFlightPromises.clear();
  }

  async tick(): Promise<SchedulerTickResult[]> {
    const results: SchedulerTickResult[] = [];
    for (const platform of this.sourceAdapters.keys()) {
      results.push(await this.tickSource(platform));
    }
    return results;
  }

  async tickSource(platform: PlatformId): Promise<SchedulerTickResult> {
    const adapter = this.sourceAdapters.get(platform);
    const state = this.states.get(platform);
    if (!adapter || !state) {
      return {
        platform,
        status: 'skipped_not_connected',
        fetchedCount: 0,
        batches: [],
        cursorUpdated: false,
        nextRunAt: null
      };
    }

    // 同源防重入
    if (state.running) {
      return this.emitTick({
        platform,
        status: 'skipped_in_flight',
        fetchedCount: 0,
        batches: [],
        cursorUpdated: false,
        nextRunAt: state.nextRunAt || null
      });
    }

    const account = this.vaultStore.getAccount(this.userId, platform);
    if (!account || account.status !== 'connected') {
      return this.emitTick({
        platform,
        status: 'skipped_not_connected',
        fetchedCount: 0,
        batches: [],
        cursorUpdated: false,
        nextRunAt: null
      });
    }

    if (state.paused) {
      return this.emitTick({
        platform,
        status: 'skipped_paused',
        fetchedCount: 0,
        batches: [],
        cursorUpdated: false,
        nextRunAt: null
      });
    }

    const nowMs = this.now();
    if (state.nextRunAt > nowMs) {
      return this.emitTick({
        platform,
        status: 'skipped_backoff',
        fetchedCount: 0,
        batches: [],
        cursorUpdated: false,
        nextRunAt: state.nextRunAt
      });
    }

    state.running = true;
    state.lastRunAt = nowMs;

    const runPromise = this.executeSourceTick(adapter, state, account.cursor).finally(() => {
      state.running = false;
      this.inFlightPromises.delete(platform);
      if (this.running && !state.paused) {
        const delay = Math.max(0, state.nextRunAt - this.now());
        this.scheduleNext(platform, delay);
      }
    });

    this.inFlightPromises.set(platform, runPromise);
    return runPromise;
  }

  private async executeSourceTick(
    adapter: SourceAdapter,
    state: SourceSchedulerState,
    initialCursor: string | null
  ): Promise<SchedulerTickResult> {
    const platform = adapter.id;
    const batches: BatchSyncResult[] = [];
    let fetchedCount = 0;
    let cursorUpdated = false;
    let cursor = initialCursor;

    try {
      const account = this.vaultStore.getAccount(this.userId, platform);
      if (!account || account.status !== 'connected') {
        return this.emitTick({
          platform,
          status: 'skipped_not_connected',
          fetchedCount: 0,
          batches: [],
          cursorUpdated: false,
          nextRunAt: null
        });
      }

      for (let pageIndex = 0; pageIndex < this.maxPagesPerTick; pageIndex += 1) {
        const page = await adapter.fetchLikesSince(account, cursor);
        fetchedCount += page.items.length;

        if (page.items.length > 0) {
          const batch = await this.syncPipeline.ingestAndSync(this.userId, page.items, {
            targetPlatform: this.targetPlatform,
            allowAgentFallback: this.allowAgentFallback,
            maxAgentTurns: this.maxAgentTurns
          });
          batches.push(batch);

          // 目标平台 AuthExpired 熔断时保留源游标，避免丢歌
          if (batch.abortedByAuthExpired) {
            state.lastErrorCode = 'TARGET_AUTH_EXPIRED';
            state.nextRunAt = this.now() + this.intervalMs;
            return this.emitTick({
              platform,
              status: 'failed',
              fetchedCount,
              batches,
              cursorUpdated,
              nextRunAt: state.nextRunAt
            });
          }
        }

        if (page.nextCursor !== null && page.nextCursor !== cursor) {
          this.vaultStore.saveAccount({
            id: account.id,
            userId: account.userId,
            platform: account.platform,
            status: account.status,
            plaintextCredentials: account.credentials,
            cursor: page.nextCursor,
            lastVerifiedAt: this.now()
          });
          cursor = page.nextCursor;
          cursorUpdated = true;
        }

        if (!page.hasMore || page.nextCursor === null) {
          break;
        }
      }

      state.consecutiveRateLimits = 0;
      state.lastErrorCode = null;
      state.lastSuccessAt = this.now();
      state.nextRunAt = state.lastSuccessAt + this.intervalMs;

      return this.emitTick({
        platform,
        status: 'completed',
        fetchedCount,
        batches,
        cursorUpdated,
        nextRunAt: state.nextRunAt
      });
    } catch (error) {
      if (error instanceof RateLimitedError) {
        state.consecutiveRateLimits += 1;
        state.lastErrorCode = error.code;
        const expDelay = Math.min(
          this.maxBackoffMs,
          this.baseBackoffMs * 2 ** (state.consecutiveRateLimits - 1)
        );
        const boundedRetryAfter = Math.min(this.maxBackoffMs, Math.max(0, error.retryAfterMs));
        const delayMs = Math.max(expDelay, boundedRetryAfter);
        state.nextRunAt = this.now() + delayMs;
        return this.emitTick({
          platform,
          status: 'rate_limited',
          fetchedCount,
          batches,
          cursorUpdated,
          nextRunAt: state.nextRunAt
        });
      }

      if (error instanceof AuthExpiredError) {
        state.paused = true;
        state.pauseReason = 'auth_expired';
        state.lastErrorCode = error.code;
        state.nextRunAt = 0;
        const timer = this.timers.get(platform);
        if (timer) {
          clearTimeout(timer);
          this.timers.delete(platform);
        }
        const latestAccount = this.vaultStore.getAccount(this.userId, platform);
        if (latestAccount) {
          this.vaultStore.saveAccount({
            id: latestAccount.id,
            userId: latestAccount.userId,
            platform: latestAccount.platform,
            status: 'expired',
            plaintextCredentials: latestAccount.credentials,
            cursor: latestAccount.cursor,
            lastVerifiedAt: latestAccount.lastVerifiedAt
          });
        }
        return this.emitTick({
          platform,
          status: 'auth_expired',
          fetchedCount,
          batches,
          cursorUpdated,
          nextRunAt: null
        });
      }

      state.lastErrorCode = 'SYNC_TICK_FAILED';
      state.nextRunAt = this.now() + this.intervalMs;
      return this.emitTick({
        platform,
        status: 'failed',
        fetchedCount,
        batches,
        cursorUpdated,
        nextRunAt: state.nextRunAt
      });
    }
  }

  private scheduleNext(platform: PlatformId, delayMs: number): void {
    const existing = this.timers.get(platform);
    if (existing) {
      clearTimeout(existing);
    }
    const timer = setTimeout(() => {
      this.timers.delete(platform);
      if (!this.running) {
        return;
      }
      void this.tickSource(platform);
    }, Math.max(0, delayMs));
    this.timers.set(platform, timer);
  }

  private emitTick(result: SchedulerTickResult): SchedulerTickResult {
    this.onTick?.(result);
    return result;
  }
}
