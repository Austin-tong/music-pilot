import {
  AuthExpiredError,
  NotFoundError,
  RateLimitedError,
  clampRetryAfterMs
} from '../domain/errors.js';
import type { PlatformId } from '../domain/types.js';
import {
  isTargetTransientError,
  sameSourceVersion,
  SourceChangedError,
  TargetChangedError,
  type BatchSyncResult,
  type SyncPipeline
} from '../pipeline/sync-pipeline.js';
import type { SourceAdapter } from '../seams/source-adapter.js';
import type { DecryptedPlatformAccount, VaultStore } from '../seams/vault-store.js';

export const DEFAULT_SCHEDULER_INTERVAL_MS = 2 * 60_000;
export const DEFAULT_MAX_BACKOFF_MS = 30 * 60_000;
export const DEFAULT_MAX_PAGES_PER_TICK = 5;

export interface SourceSchedulerState {
  platform: PlatformId;
  running: boolean;
  paused: boolean;
  pauseReason: 'auth_expired' | null;
  consecutiveRateLimits: number;
  consecutiveIdleTicks: number;
  consecutiveFailures: number;
  nextRunAt: number;
  lastRunAt: number | null;
  lastSuccessAt: number | null;
  lastErrorCode: string | null;
}

export interface SchedulerTickResult {
  platform: PlatformId;
  status:
    | 'skipped_disabled'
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
  /** 向后兼容单一目标平台配置；未指定 targetPlatforms 与 targetPlatform 时自动动态发现已连接目标。 */
  targetPlatform?: PlatformId;
  /** 可选的目标平台候选列表；每次巡检仅向其中 status === 'connected' 的目标投递。 */
  targetPlatforms?: PlatformId[];
  userId?: string;
  /** 温和增量轮询间隔，默认 2 分钟 */
  intervalMs?: number;
  /** 指数退避基数，默认等于 intervalMs */
  baseBackoffMs?: number;
  /** 指数退避上限，默认 30 分钟 */
  maxBackoffMs?: number;
  /** 轮询间隔随机抖动比例（默认 0，保持既有单测精确断言）。 */
  jitterRatio?: number;
  /** 连续空页渐进退避上限（默认 0 关闭；启用后按 2m -> 4m -> 8m -> 上限拉长）。 */
  idleBackoffMaxMs?: number;
  /** 调度器启动时各源之间的错峰偏移（毫秒，默认 0）。 */
  startupStaggerMs?: number;
  /** 可注入随机源 [0, 1)。 */
  random?: () => number;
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
 * - 写回游标/过期状态前校验账户版本快照，绝不覆盖并发重连的新凭据；
 * - 同源防重入（上一轮未结束绝不叠跑下一轮）；
 * - 只要 running && !paused，任何提前返回/异常/退避后均重新安排定时器；
 * - 定时器回调全程 try/catch，保证 0 次 unhandledRejection；
 * - 优雅 start()/stop() 清理定时器与在途状态，不泄露 handle。
 */
export class SyncScheduler {
  private readonly vaultStore: VaultStore;
  private readonly syncPipeline: SyncPipeline;
  private readonly sourceAdapters: Map<PlatformId, SourceAdapter>;
  private readonly configuredTargetPlatforms: PlatformId[] | null;
  private readonly userId: string;
  private readonly intervalMs: number;
  private readonly baseBackoffMs: number;
  private readonly maxBackoffMs: number;
  private readonly jitterRatio: number;
  private readonly idleBackoffMaxMs: number;
  private readonly startupStaggerMs: number;
  private readonly randomFn: () => number;
  private readonly allowAgentFallback: boolean | undefined;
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
    if (options.targetPlatforms !== undefined) {
      this.configuredTargetPlatforms = Array.from(new Set(options.targetPlatforms));
    } else if (options.targetPlatform !== undefined) {
      this.configuredTargetPlatforms = [options.targetPlatform];
    } else {
      this.configuredTargetPlatforms = null;
    }
    this.userId = options.userId ?? 'local-user';
    this.intervalMs = Math.max(1, options.intervalMs ?? DEFAULT_SCHEDULER_INTERVAL_MS);
    this.baseBackoffMs = Math.max(1, options.baseBackoffMs ?? this.intervalMs);
    this.maxBackoffMs = Math.max(this.baseBackoffMs, options.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS);
    this.jitterRatio = Math.max(0, Math.min(0.5, options.jitterRatio ?? 0));
    this.idleBackoffMaxMs = Math.max(0, Math.trunc(options.idleBackoffMaxMs ?? 0));
    this.startupStaggerMs = Math.max(0, Math.trunc(options.startupStaggerMs ?? 0));
    this.randomFn = options.random ?? Math.random;
    this.allowAgentFallback = options.allowAgentFallback;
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
        consecutiveIdleTicks: 0,
        consecutiveFailures: 0,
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
    state.consecutiveIdleTicks = 0;
    state.consecutiveFailures = 0;
    state.lastErrorCode = null;
    state.nextRunAt = this.now();
    if (this.running) {
      this.scheduleNext(platform, 0);
    }
  }

  /**
   * 手动同步完成后调用：重置对应源的空闲/失败退避，并将下次后台轮询推迟一个基础间隔，
   * 避免用户刚点击同步下一秒后台又重复扫源。
   */
  notifyManualSync(sourcePlatform?: PlatformId): void {
    const targets = sourcePlatform
      ? [sourcePlatform]
      : Array.from(this.sourceAdapters.keys());
    const nowMs = this.now();
    for (const platform of targets) {
      const state = this.states.get(platform);
      if (!state) {
        continue;
      }
      const delayMs = this.applyJitter(this.intervalMs);
      const nextCandidate = nowMs + delayMs;
      // 活跃 429 退避期内绝不清空退避状态，也不缩短已排定的较晚 nextRunAt（只推迟不提前）
      if (state.consecutiveRateLimits > 0 && state.nextRunAt > nowMs) {
        if (nextCandidate > state.nextRunAt) {
          state.nextRunAt = nextCandidate;
          if (this.running && !state.paused && !state.running) {
            this.scheduleNext(platform, nextCandidate - nowMs);
          }
        }
        continue;
      }
      state.consecutiveIdleTicks = 0;
      state.consecutiveFailures = 0;
      state.nextRunAt = nextCandidate;
      if (this.running && !state.paused && !state.running) {
        this.scheduleNext(platform, delayMs);
      }
    }
  }

  start(): void {
    if (this.running) {
      return;
    }
    this.running = true;
    const nowMs = this.now();
    let index = 0;
    for (const platform of this.sourceAdapters.keys()) {
      const state = this.states.get(platform);
      if (state && !state.paused) {
        const baseDelay =
          state.nextRunAt > nowMs
            ? state.nextRunAt - nowMs
            : this.applyJitter(this.intervalMs) + index * this.startupStaggerMs;
        this.scheduleNext(platform, baseDelay);
        index += 1;
      }
    }
  }

  private applyJitter(delayMs: number): number {
    if (this.jitterRatio <= 0) {
      return delayMs;
    }
    const factor = 1 + (this.randomFn() * 2 - 1) * this.jitterRatio;
    return Math.max(1, Math.round(delayMs * factor));
  }

  private applyPositiveJitter(delayMs: number): number {
    if (this.jitterRatio <= 0) {
      return delayMs;
    }
    const factor = 1 + this.randomFn() * this.jitterRatio;
    return Math.max(1, Math.round(delayMs * factor));
  }

  private computeIdleDelayMs(state: SourceSchedulerState): number {
    if (this.idleBackoffMaxMs <= 0) {
      return this.applyJitter(this.intervalMs);
    }
    const cap = Math.max(this.intervalMs, this.idleBackoffMaxMs);
    const exponent = Math.min(state.consecutiveIdleTicks, 10);
    const baseDelay = Math.min(cap, this.intervalMs * 2 ** exponent);
    return this.applyJitter(baseDelay);
  }

  private computeFailureBackoffMs(state: SourceSchedulerState): number {
    const exponent = Math.max(0, Math.min(state.consecutiveFailures - 1, 10));
    const baseDelay = Math.min(this.maxBackoffMs, this.baseBackoffMs * 2 ** exponent);
    return this.applyJitter(baseDelay);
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

    state.running = true;
    const runPromise = this.runGuardedTick(adapter, state).finally(() => {
      state.running = false;
      this.inFlightPromises.delete(platform);
      // 只要调度器处于 running 且未被 AuthExpiredError 显式暂停，一律重新安排定时器
      if (this.running && !state.paused) {
        const nowMs = this.now();
        const delay = state.nextRunAt > nowMs ? state.nextRunAt - nowMs : this.intervalMs;
        this.scheduleNext(platform, delay);
      }
    });

    this.inFlightPromises.set(platform, runPromise);
    return runPromise;
  }

  private async runGuardedTick(
    adapter: SourceAdapter,
    state: SourceSchedulerState
  ): Promise<SchedulerTickResult> {
    const platform = adapter.id;
    let account: DecryptedPlatformAccount | null;
    try {
      const settings = this.vaultStore.getUserSettings(this.userId);
      if (!settings.autoSyncEnabled) {
        state.nextRunAt = this.now() + this.intervalMs;
        return this.emitTick({
          platform,
          status: 'skipped_disabled',
          fetchedCount: 0,
          batches: [],
          cursorUpdated: false,
          nextRunAt: state.nextRunAt
        });
      }
      account = this.vaultStore.getAccount(this.userId, platform);
    } catch {
      state.lastErrorCode = 'STORE_READ_FAILED';
      state.nextRunAt = this.now() + this.intervalMs;
      return this.emitTick({
        platform,
        status: 'failed',
        fetchedCount: 0,
        batches: [],
        cursorUpdated: false,
        nextRunAt: state.nextRunAt
      });
    }

    if (!account || account.status !== 'connected') {
      state.nextRunAt = this.now() + this.intervalMs;
      return this.emitTick({
        platform,
        status: 'skipped_not_connected',
        fetchedCount: 0,
        batches: [],
        cursorUpdated: false,
        nextRunAt: state.nextRunAt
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

    state.lastRunAt = nowMs;
    return this.executeSourceTick(adapter, state, account);
  }

  private resolveConnectedTargetPlatforms(): PlatformId[] {
    const registered = this.syncPipeline.listTargetPlatforms();
    const candidates =
      this.configuredTargetPlatforms !== null
        ? this.configuredTargetPlatforms.filter((platform) => registered.includes(platform))
        : registered;

    return candidates.filter((platform) => {
      const targetAccount = this.vaultStore.getAccount(this.userId, platform);
      return targetAccount !== null && targetAccount.status === 'connected';
    });
  }

  /**
   * 仍绑定（未断开）但已 expired 的目标平台。
   * 只要存在这样的目标，来源游标就严禁推进，直到用户重新授权并补投完成或主动 DELETE 断开。
   */
  private resolveBoundExpiredTargetPlatforms(): PlatformId[] {
    const registered = this.syncPipeline.listTargetPlatforms();
    const candidates =
      this.configuredTargetPlatforms !== null
        ? this.configuredTargetPlatforms.filter((platform) => registered.includes(platform))
        : registered;

    return candidates.filter((platform) => {
      const targetAccount = this.vaultStore.getAccount(this.userId, platform);
      return targetAccount !== null && targetAccount.status === 'expired';
    });
  }

  /**
   * 目标边界单独标记目标过期（条件更新），绝不触碰来源账号状态。
   */
  private markTargetExpiredConditionally(targetPlatform: PlatformId): void {
    try {
      const current = this.vaultStore.getAccount(this.userId, targetPlatform);
      if (!current || current.status === 'expired') {
        return;
      }
      if (typeof this.vaultStore.markAccountExpiredIfUnchanged === 'function') {
        this.vaultStore.markAccountExpiredIfUnchanged(current);
      }
    } catch {
      // 目标状态标记失败不得影响来源账号与本轮投递
    }
  }

  private async executeSourceTick(
    adapter: SourceAdapter,
    state: SourceSchedulerState,
    initialAccount: DecryptedPlatformAccount
  ): Promise<SchedulerTickResult> {
    const platform = adapter.id;
    const batches: BatchSyncResult[] = [];
    let fetchedCount = 0;
    let cursorUpdated = false;
    let account = initialAccount;
    let cursor = initialAccount.cursor;
    const discardStaleBatch = () => {
      state.lastErrorCode = 'ACCOUNT_CHANGED_CONCURRENTLY';
      state.nextRunAt = this.now() + this.intervalMs;
      return this.emitTick({
        platform,
        status: 'completed',
        fetchedCount,
        batches,
        cursorUpdated,
        nextRunAt: state.nextRunAt
      });
    };

    try {
      const initialTargets = this.resolveConnectedTargetPlatforms();
      const shouldSkipNoTarget =
        initialTargets.length === 0 &&
        (this.configuredTargetPlatforms === null || this.syncPipeline.listTargetPlatforms().length > 0);
      if (shouldSkipNoTarget) {
        state.nextRunAt = this.now() + this.intervalMs;
        return this.emitTick({
          platform,
          status: 'skipped_not_connected',
          fetchedCount: 0,
          batches: [],
          cursorUpdated: false,
          nextRunAt: state.nextRunAt
        });
      }

      for (let pageIndex = 0; pageIndex < this.maxPagesPerTick; pageIndex += 1) {
        const connectedTargets =
          pageIndex === 0 ? initialTargets : this.resolveConnectedTargetPlatforms();
        if (connectedTargets.length === 0 && this.syncPipeline.listTargetPlatforms().length > 0) {
          break;
        }

        // 拉取前记录本页起始已有的 expired 目标与计划投递集合：
        // 拉取期间重连的目标本轮无法投递，必须冻结游标留待下一轮补投
        const expiredTargetsBeforeFetch = this.resolveBoundExpiredTargetPlatforms();
        const hadExpiredTargetBeforeFetch = expiredTargetsBeforeFetch.length > 0;
        const targetsToDeliver =
          connectedTargets.length > 0 ? connectedTargets : this.configuredTargetPlatforms ?? [];
        const plannedTargetPlatforms = Array.from(
          new Set<PlatformId>([...targetsToDeliver, ...expiredTargetsBeforeFetch])
        );

        const page = await adapter.fetchLikesSince(account, cursor);
        // 等待上游期间可能发生换绑或同步，先丢弃过期批次，再考虑入库和投递。
        if (!sameSourceVersion(account, this.vaultStore.getAccount(this.userId, platform))) {
          return discardStaleBatch();
        }
        fetchedCount += page.items.length;

        let anyTargetBlocked = false;
        let hasAuthExpiredTarget = false;
        let firstRateLimitedError: RateLimitedError | null = null;
        let rateLimitedTargetCount = 0;
        let transientTargetCount = 0;
        const deliveredTargetPlatforms = new Set<PlatformId>();
        const deliveryAttempted = page.items.length > 0;
        if (page.items.length > 0) {
          for (const targetPlatform of targetsToDeliver) {
            try {
              const batch = await this.syncPipeline.ingestAndSync(this.userId, page.items, {
                sourceSnapshot: account,
                targetPlatform,
                allowAgentFallback: this.allowAgentFallback,
                maxAgentTurns: this.maxAgentTurns
              });
              batches.push(batch);
              if (batch.abortedByAuthExpired || batch.abortedByTargetChanged) {
                // 单目标授权失效/绑定变更仅冻结源游标，仍继续向其他已连接目标投递
                anyTargetBlocked = true;
                if (batch.abortedByAuthExpired) {
                  hasAuthExpiredTarget = true;
                }
              } else {
                deliveredTargetPlatforms.add(targetPlatform);
              }
            } catch (error) {
              if (error instanceof SourceChangedError) {
                throw error;
              }
              if (error instanceof AuthExpiredError) {
                // 目标边界单独处理：仅标记该目标 expired，绝不影响来源账号状态
                this.markTargetExpiredConditionally(targetPlatform);
                anyTargetBlocked = true;
                hasAuthExpiredTarget = true;
                continue;
              }
              if (error instanceof RateLimitedError) {
                // 单目标限流：跳过当前目标继续向其他健康目标投递，全部处理完后再冻结源游标并退避
                anyTargetBlocked = true;
                rateLimitedTargetCount += 1;
                const clamped = clampRetryAfterMs(error.retryAfterMs);
                if (!firstRateLimitedError || clamped > firstRateLimitedError.retryAfterMs) {
                  firstRateLimitedError = new RateLimitedError(clamped, error.message);
                }
                continue;
              }
              if (isTargetTransientError(error)) {
                // 单目标瞬态不可用：绝不标 expired，跳过并继续向其他健康目标投递，随后冻结源游标
                anyTargetBlocked = true;
                transientTargetCount += 1;
                continue;
              }
              if (error instanceof TargetChangedError || error instanceof NotFoundError) {
                // 目标在投递期间被断开或换绑：零写入丢弃，冻结源游标
                anyTargetBlocked = true;
                continue;
              }
              throw error;
            }
          }
        }

        // 若本页所有目标均因限流失败且零健康目标成功，直接抛出 RateLimitedError 走统一限流退避
        if (
          deliveryAttempted &&
          deliveredTargetPlatforms.size === 0 &&
          targetsToDeliver.length > 0 &&
          rateLimitedTargetCount === targetsToDeliver.length &&
          firstRateLimitedError !== null
        ) {
          throw firstRateLimitedError;
        }

        // 起始已有 expired 目标（拉取期间可能已重连但本轮未投递）、本页计划目标未全部投递、
        // 仍绑定的 expired 目标、或任一目标本轮熔断/限流/瞬态失败时，严禁推进来源游标，避免漏歌
        const undeliveredTargetPlatforms = deliveryAttempted
          ? plannedTargetPlatforms.filter((targetPlatform) => !deliveredTargetPlatforms.has(targetPlatform))
          : [];
        if (
          anyTargetBlocked ||
          hadExpiredTargetBeforeFetch ||
          undeliveredTargetPlatforms.length > 0 ||
          this.resolveBoundExpiredTargetPlatforms().length > 0
        ) {
          if (rateLimitedTargetCount > 0 && firstRateLimitedError !== null) {
            state.consecutiveRateLimits += 1;
            state.lastErrorCode = 'RATE_LIMITED';
            const expDelay = Math.min(
              this.maxBackoffMs,
              this.baseBackoffMs * 2 ** (state.consecutiveRateLimits - 1)
            );
            const boundedRetryAfter = Math.min(
              this.maxBackoffMs,
              clampRetryAfterMs(firstRateLimitedError.retryAfterMs)
            );
            const delayMs = this.applyPositiveJitter(Math.max(expDelay, boundedRetryAfter));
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
          state.consecutiveFailures += 1;
          state.lastErrorCode =
            transientTargetCount > 0 && !hasAuthExpiredTarget
              ? 'TARGET_TEMPORARILY_UNAVAILABLE'
              : 'TARGET_AUTH_EXPIRED';
          state.nextRunAt = this.now() + this.computeFailureBackoffMs(state);
          return this.emitTick({
            platform,
            status: 'failed',
            fetchedCount,
            batches,
            cursorUpdated,
            nextRunAt: state.nextRunAt
          });
        }

        if (page.nextCursor !== null && (page.nextCursor !== cursor || page.credentialsForStorage)) {
          // 写回前重读账户版本，防止旧 tick 覆盖并发重连的新凭据或新游标
          const current = this.vaultStore.getAccount(this.userId, platform);
          if (!sameSourceVersion(account, current) || !current) {
            return discardStaleBatch();
          }

          const credentials = page.credentialsForStorage?.() ?? current.credentials;
          const saved = this.vaultStore.saveAccount({
            id: current.id,
            userId: current.userId,
            platform: current.platform,
            status: current.status,
            plaintextCredentials: credentials,
            cursor: page.nextCursor,
            lastVerifiedAt: this.now()
          });
          account = { ...current, credentials, cursor: saved.cursor, updatedAt: saved.updatedAt };
          cursorUpdated ||= cursor !== page.nextCursor;
          cursor = page.nextCursor;
        }

        if (!page.hasMore || page.nextCursor === null) {
          break;
        }
      }

      state.consecutiveRateLimits = 0;
      state.consecutiveFailures = 0;
      if (fetchedCount > 0) {
        state.consecutiveIdleTicks = 0;
      } else if (this.idleBackoffMaxMs > 0) {
        state.consecutiveIdleTicks += 1;
      }
      state.lastErrorCode = null;
      state.lastSuccessAt = this.now();
      state.nextRunAt = state.lastSuccessAt + this.computeIdleDelayMs(state);

      return this.emitTick({
        platform,
        status: 'completed',
        fetchedCount,
        batches,
        cursorUpdated,
        nextRunAt: state.nextRunAt
      });
    } catch (error) {
      if (error instanceof SourceChangedError) return discardStaleBatch();
      if (error instanceof RateLimitedError) {
        state.consecutiveRateLimits += 1;
        state.lastErrorCode = error.code;
        const expDelay = Math.min(
          this.maxBackoffMs,
          this.baseBackoffMs * 2 ** (state.consecutiveRateLimits - 1)
        );
        const boundedRetryAfter = Math.min(
          this.maxBackoffMs,
          clampRetryAfterMs(error.retryAfterMs)
        );
        const delayMs = this.applyPositiveJitter(Math.max(expDelay, boundedRetryAfter));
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
        // 写回 expired 与暂停前重读账户版本，若已并发重连则丢弃旧 tick 过期状态
        let latestAccount: DecryptedPlatformAccount | null = null;
        try {
          latestAccount = this.vaultStore.getAccount(this.userId, platform);
        } catch {
          state.lastErrorCode = 'STORE_READ_FAILED';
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

        if (!sameSourceVersion(account, latestAccount) || !latestAccount) {
          state.paused = false;
          state.pauseReason = null;
          state.consecutiveRateLimits = 0;
          state.lastErrorCode = 'STALE_AUTH_EXPIRED_IGNORED';
          state.nextRunAt = this.now() + this.intervalMs;
          return this.emitTick({
            platform,
            status: 'completed',
            fetchedCount,
            batches,
            cursorUpdated,
            nextRunAt: state.nextRunAt
          });
        }

        state.paused = true;
        state.pauseReason = 'auth_expired';
        state.lastErrorCode = error.code;
        state.nextRunAt = 0;
        const timer = this.timers.get(platform);
        if (timer) {
          clearTimeout(timer);
          this.timers.delete(platform);
        }

        try {
          this.vaultStore.saveAccount({
            id: latestAccount.id,
            userId: latestAccount.userId,
            platform: latestAccount.platform,
            status: 'expired',
            plaintextCredentials: latestAccount.credentials,
            cursor: latestAccount.cursor,
            lastVerifiedAt: latestAccount.lastVerifiedAt
          });
        } catch {
          state.lastErrorCode = 'STORE_WRITE_FAILED';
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

      state.consecutiveFailures += 1;
      state.lastErrorCode = 'SYNC_TICK_FAILED';
      state.nextRunAt = this.now() + this.computeFailureBackoffMs(state);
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
      void this.tickSource(platform).catch(() => {
        const state = this.states.get(platform);
        if (state) {
          state.lastErrorCode = 'SCHEDULER_INTERNAL_ERROR';
          state.nextRunAt = this.now() + this.intervalMs;
          if (this.running && !state.paused) {
            this.scheduleNext(platform, this.intervalMs);
          }
        }
      });
    }, Math.max(0, delayMs));
    this.timers.set(platform, timer);
  }

  private emitTick(result: SchedulerTickResult): SchedulerTickResult {
    try {
      this.onTick?.(result);
    } catch {
      // 回调函数异常不得导致 unhandledRejection 或中断调度
    }
    return result;
  }
}
