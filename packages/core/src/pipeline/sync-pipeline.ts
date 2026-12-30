import { z } from 'zod';
import {
  AuthExpiredError,
  ConflictError,
  DomainError,
  EntitlementDeniedError,
  NotFoundError,
  RateLimitedError,
  ValidationError,
  clampRetryAfterMs
} from '../domain/errors.js';
import { platformIdSchema, variantKindSchema } from '../domain/schemas.js';
import type {
  PlatformId,
  PlatformItem,
  ResolutionStage,
  SyncStatus,
  UsageMetrics
} from '../domain/types.js';
import { ResolverAuthExpiredError } from '../resolver/default-track-resolver.js';
import { normalizeIsrc, normalizeText } from '../resolver/normalize.js';
import type { EntitlementGate } from '../seams/entitlement-gate.js';
import type { TargetAdapter, TargetCatalogTrack } from '../seams/target-adapter.js';
import type { SourceTrackCandidate, TrackResolver } from '../seams/track-resolver.js';
import type { DecryptedPlatformAccount, VaultStore } from '../seams/vault-store.js';

export interface SyncPipelineOptions {
  vaultStore: VaultStore;
  trackResolver: TrackResolver;
  entitlementGate: EntitlementGate;
  targetAdapters?: Record<string, TargetAdapter> | Map<PlatformId, TargetAdapter>;
  /** 批内曲目间人性化节流下限（毫秒，默认 0 保持既有单测毫秒级运行）。 */
  trackPacingMinMs?: number;
  /** 批内曲目间人性化节流上限（毫秒，默认等于 trackPacingMinMs）。 */
  trackPacingMaxMs?: number;
  /** RateLimitedError 冷却时间额外正随机抖动比例（默认 0.2）。 */
  rateLimitJitterRatio?: number;
  /** 可注入休眠函数（便于 fake timers 单测）。 */
  sleep?: (ms: number) => Promise<void>;
  /** 可注入随机源 [0, 1)。 */
  random?: () => number;
  /** 可注入时钟函数（毫秒）。 */
  now?: () => number;
}

export class SourceChangedError extends Error {}

/** 同步期间目标账号绑定发生变化（断开 / 换绑 / 重新授权）时抛出，用于阻断一切后续写入。 */
export class TargetChangedError extends ConflictError {
  constructor(message = '目标平台账号绑定已变更，本次同步已中止') {
    super(message);
  }
}

export function sameSourceVersion(
  snapshot: DecryptedPlatformAccount,
  current: DecryptedPlatformAccount | null
): boolean {
  return current !== null &&
    current.id === snapshot.id &&
    current.status === snapshot.status &&
    current.updatedAt === snapshot.updatedAt &&
    current.credentials === snapshot.credentials &&
    current.cursor === snapshot.cursor;
}

/**
 * 目标绑定实例版本比对：仅比较行主键与状态。
 * 行主键即「绑定实例」（DELETE 断开后重新绑定必定生成新主键），
 * 因此在途请求可以安全容忍同一绑定实例内的 Token 自动轮换，
 * 但绝不能向已断开或已换绑的目标继续写入。
 */
export function sameTargetVersion(
  snapshot: DecryptedPlatformAccount,
  current: DecryptedPlatformAccount | null
): boolean {
  return current !== null &&
    current.id === snapshot.id &&
    current.status === snapshot.status;
}

export interface IngestAndSyncOptions {
  /** 增量同步持有的源账号快照，手工录入无此约束。 */
  sourceSnapshot?: DecryptedPlatformAccount;
  targetPlatform: PlatformId;
  allowAgentFallback?: boolean;
  maxAgentTurns?: number;
  dryRun?: boolean;
}

export interface TrackSyncOutcome {
  platform: PlatformId;
  platformTrackId: string;
  canonicalTrackId: string | null;
  resolutionStage: ResolutionStage;
  status: SyncStatus;
  targetCatalogTrackId: string | null;
  reason: string;
  skippedWrite: boolean;
  usage: UsageMetrics;
}

export interface BatchSyncResult {
  userId: string;
  targetPlatform: PlatformId;
  dryRun: boolean;
  total: number;
  synced: number;
  previewed: number;
  skipped: number;
  unavailable: number;
  failed: number;
  abortedByAuthExpired: boolean;
  /** 同步期间目标账号绑定发生变化（断开 / 换绑）导致整批零写入中止。 */
  abortedByTargetChanged: boolean;
  results: TrackSyncOutcome[];
}

export interface RebindAndDeliverOptions {
  rawTitle?: string;
  rawArtist?: string;
  rawAlbum?: string | null;
  rawUrl?: string | null;
  matchReason?: string | null;
}

export interface RetryUnavailableOptions {
  allowAgentFallback?: boolean;
  maxAgentTurns?: number;
}

const strictIsrcSchema = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^[A-Z]{2}[A-Z0-9]{3}\d{7}$/, 'ISRC 格式不合法（应为 12 位字母数字）');

const sourceCandidateInputSchema = z.object({
  platform: platformIdSchema,
  platformTrackId: z.string().trim().min(1),
  title: z.string().trim().min(1),
  artist: z.string().trim().min(1),
  album: z.string().trim().min(1).nullable().optional().transform((v) => v ?? null),
  isrc: strictIsrcSchema.nullable().optional().transform((v) => v ?? null),
  durationMs: z.number().int().nonnegative().nullable().optional().transform((v) => v ?? null),
  url: z.string().trim().min(1).nullable().optional().transform((v) => v ?? null),
  artworkUrl: z.string().trim().min(1).nullable().optional().transform((v) => v ?? null),
  collectedAt: z.number().int().nonnegative().nullable().optional().transform((v) => v ?? null),
  hintVariantKind: variantKindSchema.optional()
});

const SAFE_AUTH_EXPIRED_MESSAGE = '目标平台授权已过期，请重新连接';
const SAFE_RESOLVE_ERROR_MESSAGE = '曲目解析失败，请稍后重试';
const SAFE_WRITE_ERROR_MESSAGE = '目标平台写入失败，请稍后重试';
const SAFE_PERSIST_ERROR_MESSAGE = '曲目入库校验失败，已跳过当前曲目';
const SAFE_NOT_FOUND_MESSAGE = '目标平台未找到对应资源';
const SAFE_CONFLICT_MESSAGE = '目标平台资源冲突，请检查后重试';
const SAFE_RATE_LIMITED_MESSAGE = '平台请求触发限流，请稍后重试';
const SAFE_ENTITLEMENT_DENIED_MESSAGE = '当前账户权益不允许执行此同步操作';
export const SAFE_TARGET_UNAVAILABLE_MESSAGE = '目标平台暂时不可用，请稍后重试';

const TARGET_TRANSIENT_ERROR_CODES = new Set([
  'UPSTREAM_TIMEOUT',
  'UPSTREAM_UNAVAILABLE',
  'BROWSER_UNAVAILABLE'
]);

const SERVER_5XX_OR_NETWORK_UPSTREAM_RE = /\bHTTP\s*5\d\d\b|网络|连接中断|无头浏览器启动失败|暂时不可用|暂时失败/i;
const CLIENT_4XX_UPSTREAM_RE = /\bHTTP\s*4\d\d\b/i;

/**
 * 判定是否为目标平台级瞬态不可用错误（非单曲业务失败、非授权过期、非限流）。
 * 发生时绝不能标为 expired，也不能吞成普通 failed 后推进源游标导致丢歌。
 * 对 UPSTREAM_ERROR 仅匹配 5xx 或网络级瞬态，明确排除 HTTP 400/404 等单曲 4xx 错误。
 */
export function isTargetTransientError(error: unknown): error is DomainError {
  if (error instanceof AuthExpiredError || error instanceof RateLimitedError) {
    return false;
  }
  if (!(error instanceof DomainError)) {
    return false;
  }
  if (TARGET_TRANSIENT_ERROR_CODES.has(error.code)) {
    return true;
  }
  if (error.code === 'UPSTREAM_ERROR') {
    if (CLIENT_4XX_UPSTREAM_RE.test(error.message)) {
      return false;
    }
    return SERVER_5XX_OR_NETWORK_UPSTREAM_RE.test(error.message);
  }
  return false;
}

/**
 * 保留适配器抛出的领域错误类型与状态码，但强制替换为安全固定文案，
 * 避免原始错误消息中的 token / 凭据透传到 HTTP 响应或事件日志。
 */
function sanitizeDomainError(error: unknown): DomainError | null {
  if (error instanceof AuthExpiredError) {
    return new AuthExpiredError(error.platform, SAFE_AUTH_EXPIRED_MESSAGE);
  }
  if (error instanceof RateLimitedError) {
    return new RateLimitedError(
      clampRetryAfterMs(error.retryAfterMs),
      SAFE_RATE_LIMITED_MESSAGE
    );
  }
  if (isTargetTransientError(error)) {
    return new DomainError(error.code, SAFE_TARGET_UNAVAILABLE_MESSAGE);
  }
  if (error instanceof ConflictError) {
    return new ConflictError(SAFE_CONFLICT_MESSAGE);
  }
  if (error instanceof NotFoundError) {
    return new NotFoundError(SAFE_NOT_FOUND_MESSAGE);
  }
  if (error instanceof EntitlementDeniedError) {
    return new EntitlementDeniedError(SAFE_ENTITLEMENT_DENIED_MESSAGE);
  }
  return null;
}

function zeroUsage(latencyMs = 0): UsageMetrics {
  return {
    modelProvider: null,
    modelId: null,
    inputTokens: 0,
    outputTokens: 0,
    latencyMs: Math.max(0, Math.round(latencyMs))
  };
}

function sanitizeReleaseYear(value: number | null | undefined): number | null {
  if (value === null || value === undefined) {
    return null;
  }
  if (!Number.isInteger(value) || value < 1900 || value > 2100) {
    return null;
  }
  return value;
}

function isCompatibleTrack(
  aTitle: string,
  aArtist: string,
  bTitle: string,
  bArtist: string
): boolean {
  const at = normalizeText(aTitle);
  const bt = normalizeText(bTitle);
  const aa = normalizeText(aArtist);
  const ba = normalizeText(bArtist);
  if (!at || !bt || !aa || !ba) {
    return false;
  }
  const titleMatch = at === bt || at.includes(bt) || bt.includes(at);
  const artistMatch = aa === ba || aa.includes(ba) || ba.includes(aa);
  return titleMatch && artistMatch;
}

function toAdapterMap(
  adapters?: Record<string, TargetAdapter> | Map<PlatformId, TargetAdapter>
): Map<PlatformId, TargetAdapter> {
  if (!adapters) {
    return new Map();
  }
  if (adapters instanceof Map) {
    return new Map(adapters);
  }
  const map = new Map<PlatformId, TargetAdapter>();
  for (const adapter of Object.values(adapters)) {
    map.set(adapter.id, adapter);
  }
  return map;
}

function validateSourceItems(items: SourceTrackCandidate[]): SourceTrackCandidate[] {
  const validated: SourceTrackCandidate[] = [];
  for (let i = 0; i < items.length; i += 1) {
    const parsed = sourceCandidateInputSchema.safeParse(items[i]);
    if (!parsed.success) {
      const detail = parsed.error.issues
        .map((issue) => `${issue.path.join('.') || 'item'}: ${issue.message}`)
        .join('; ');
      throw new ValidationError(`第 ${i + 1} 首曲目参数校验失败: ${detail}`);
    }
    validated.push(parsed.data);
  }
  return validated;
}

/**
 * 进程内按 (userId, targetPlatform) 串行互斥的异步队列锁，
 * 防止并发同步触发导致重复解析或重复写入目标库。
 */
class KeyedMutex {
  private readonly chains = new Map<string, Promise<void>>();

  async runExclusive<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.chains.get(key) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const nextChain = previous.then(() => current);
    this.chains.set(key, nextChain);

    await previous;
    try {
      return await fn();
    } finally {
      release();
      if (this.chains.get(key) === nextChain) {
        this.chains.delete(key);
      }
    }
  }
}

/**
 * 核心同步编排管线：
 * 串联 EntitlementGate、VaultStore、TrackResolver 与 TargetAdapter，
 * 保障幂等只增不删、进程内串行互斥、异常脱敏与 AuthExpiredError 熔断保护。
 */
export class SyncPipeline {
  private readonly vaultStore: VaultStore;
  private readonly trackResolver: TrackResolver;
  private readonly entitlementGate: EntitlementGate;
  private readonly targetAdapters: Map<PlatformId, TargetAdapter>;
  private readonly mutex = new KeyedMutex();
  /** 源曲目级互斥锁：序列化非 dryRun 的 canonical 建档与源关联，杜绝跨目标并发产生孤儿或重复档案。 */
  private readonly sourceCanonicalMutex = new KeyedMutex();
  /** 目标级 429 冷却截止时间戳（内存态，跨源/批量/手动同步共享熔断）。 */
  private readonly targetCooldownUntil = new Map<PlatformId, number>();
  private readonly trackPacingMinMs: number;
  private readonly trackPacingMaxMs: number;
  private readonly rateLimitJitterRatio: number;
  private readonly sleepFn: (ms: number) => Promise<void>;
  private readonly randomFn: () => number;
  private readonly nowFn: () => number;

  constructor(options: SyncPipelineOptions) {
    this.vaultStore = options.vaultStore;
    this.trackResolver = options.trackResolver;
    this.entitlementGate = options.entitlementGate;
    this.targetAdapters = toAdapterMap(options.targetAdapters);
    this.trackPacingMinMs = Math.max(0, Math.trunc(options.trackPacingMinMs ?? 0));
    this.trackPacingMaxMs = Math.max(
      this.trackPacingMinMs,
      Math.trunc(options.trackPacingMaxMs ?? this.trackPacingMinMs)
    );
    this.rateLimitJitterRatio = Math.max(0, Math.min(1, options.rateLimitJitterRatio ?? 0.2));
    this.sleepFn =
      options.sleep ??
      ((ms) =>
        new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, ms);
          timer.unref?.();
        }));
    this.randomFn = options.random ?? Math.random;
    this.nowFn = options.now ?? (() => Date.now());
  }

  getTargetCooldownUntil(platform: PlatformId): number | null {
    const until = this.targetCooldownUntil.get(platform);
    if (until === undefined || until <= this.nowFn()) {
      if (until !== undefined) {
        this.targetCooldownUntil.delete(platform);
      }
      return null;
    }
    return until;
  }

  assertTargetNotCoolingDown(platform: PlatformId): void {
    const until = this.getTargetCooldownUntil(platform);
    if (until !== null) {
      throw new RateLimitedError(
        clampRetryAfterMs(until - this.nowFn()),
        SAFE_RATE_LIMITED_MESSAGE
      );
    }
  }

  recordTargetRateLimit(platform: PlatformId, error: RateLimitedError): void {
    const baseMs = clampRetryAfterMs(error.retryAfterMs);
    const jitterMs = Math.round(baseMs * this.rateLimitJitterRatio * this.randomFn());
    const nextDurationMs = clampRetryAfterMs(baseMs + jitterMs);
    const nextUntil = this.nowFn() + nextDurationMs;
    const prev = this.targetCooldownUntil.get(platform) ?? 0;
    this.targetCooldownUntil.set(platform, Math.max(prev, nextUntil));
  }

  private computeTrackPacingDelayMs(): number {
    if (this.trackPacingMaxMs <= 0) {
      return 0;
    }
    const span = this.trackPacingMaxMs - this.trackPacingMinMs;
    return this.trackPacingMinMs + Math.round(span * this.randomFn());
  }

  registerTargetAdapter(adapter: TargetAdapter): void {
    this.targetAdapters.set(adapter.id, adapter);
  }

  listTargetPlatforms(): PlatformId[] {
    return Array.from(this.targetAdapters.keys());
  }

  hasLlmGateway(): boolean {
    const resolver = this.trackResolver as { hasLlmGateway?: () => boolean };
    return typeof resolver.hasLlmGateway === 'function' ? resolver.hasLlmGateway() : false;
  }

  async ingestAndSync(
    userId: string,
    sourceItems: SourceTrackCandidate[],
    options: IngestAndSyncOptions
  ): Promise<BatchSyncResult> {
    // 整批前置 Zod 校验（含严格 ISRC 格式），失败零副作用
    const validatedItems = validateSourceItems(sourceItems);

    const lockKey = `${userId}:${options.targetPlatform}`;
    return this.mutex.runExclusive(lockKey, async () => {
      const snapshot = options.sourceSnapshot;
      const checkSource = () => {
        if (snapshot && !sameSourceVersion(snapshot, this.vaultStore.getAccount(userId, snapshot.platform))) {
          throw new SourceChangedError();
        }
      };
      checkSource();
      const dryRun = options.dryRun ?? false;
      this.requireAllowance(userId, validatedItems.length);

      const summary: BatchSyncResult = {
        userId,
        targetPlatform: options.targetPlatform,
        dryRun,
        total: validatedItems.length,
        synced: 0,
        previewed: 0,
        skipped: 0,
        unavailable: 0,
        failed: 0,
        abortedByAuthExpired: false,
        abortedByTargetChanged: false,
        results: []
      };

      if (validatedItems.length === 0) {
        return summary;
      }

      const targetAdapter = this.requireTargetAdapter(options.targetPlatform);
      const targetAccount = this.requireConnectedTargetAccount(userId, options.targetPlatform);
      this.assertTargetNotCoolingDown(options.targetPlatform);
      // 目标绑定快照：整个批次内任何写入前都必须复核，失配即零写入中止
      const targetSnapshot = targetAccount;
      const checkTarget = () => {
        if (
          !sameTargetVersion(
            targetSnapshot,
            this.vaultStore.getAccount(userId, options.targetPlatform)
          )
        ) {
          throw new TargetChangedError();
        }
      };
      const effectiveAllowAgentFallback =
        options.allowAgentFallback ?? this.vaultStore.getUserSettings(userId).aiFallbackEnabled;

      for (let i = 0; i < validatedItems.length; i += 1) {
        const sourceItem = validatedItems[i];
        if (!sourceItem) {
          continue;
        }
        if (i > 0) {
          checkSource();
          checkTarget();
          this.assertTargetNotCoolingDown(options.targetPlatform);
        }
        let outcome: {
          result: TrackSyncOutcome;
          authExpired: boolean;
          didExternalTargetCall: boolean;
        };
        try {
          outcome = await this.processSingleTrack(
            userId,
            sourceItem,
            targetAdapter,
            targetAccount,
            {
              allowAgentFallback: effectiveAllowAgentFallback,
              maxAgentTurns: options.maxAgentTurns,
              dryRun,
              checkSource,
              checkTarget,
              persistSourceItem: true
            }
          );
        } catch (error) {
          if (error instanceof TargetChangedError) {
            summary.abortedByTargetChanged = true;
            break;
          }
          throw error;
        }

        summary.results.push(outcome.result);
        if (outcome.result.status === 'synced') {
          summary.synced += 1;
          if (outcome.result.skippedWrite) {
            summary.skipped += 1;
          }
        } else if (dryRun && outcome.result.status === 'pending') {
          summary.previewed += 1;
        } else if (outcome.result.status === 'unavailable') {
          summary.unavailable += 1;
        } else {
          summary.failed += 1;
        }

        if (outcome.authExpired) {
          summary.abortedByAuthExpired = true;
          break;
        }

        if (!dryRun && outcome.didExternalTargetCall && i < validatedItems.length - 1) {
          const delayMs = this.computeTrackPacingDelayMs();
          if (delayMs > 0) {
            await this.sleepFn(delayMs);
          }
        }
      }

      return summary;
    });
  }

  async rebindAndDeliver(
    userId: string,
    canonicalTrackId: string,
    targetPlatform: PlatformId,
    targetCatalogId: string,
    options?: RebindAndDeliverOptions
  ): Promise<TrackSyncOutcome> {
    const lockKey = `${userId}:${targetPlatform}`;
    return this.mutex.runExclusive(lockKey, async () => {
      const startedAt = performance.now();
      this.requireAllowance(userId, 1);

      const detail = this.vaultStore.getTrackDetail(userId, canonicalTrackId);
      if (!detail) {
        throw new NotFoundError(`权威曲目不存在: ${canonicalTrackId}`);
      }

      // 账户连接状态校验提前到一切幂等快捷返回与目标写入之前
      const targetAdapter = this.requireTargetAdapter(targetPlatform);
      const targetAccount = this.requireConnectedTargetAccount(userId, targetPlatform);
      this.assertTargetNotCoolingDown(targetPlatform);
      const targetSnapshot = targetAccount;
      const checkTarget = () => {
        if (
          !sameTargetVersion(targetSnapshot, this.vaultStore.getAccount(userId, targetPlatform))
        ) {
          throw new TargetChangedError();
        }
      };

      // 写前冲突校验：严禁抢占同用户另一首曲目的目标条目，且在调用 addToLibrary 前拦截
      this.assertTargetNotOwnedByAnotherTrack(userId, targetPlatform, targetCatalogId, canonicalTrackId);

      const sourcePlatform = detail.sourceItems[0]?.platform ?? targetPlatform;
      const sourceTrackId = detail.sourceItems[0]?.platformTrackId ?? canonicalTrackId;
      const matchReason = options?.matchReason ?? `人工换绑至 ${targetPlatform}:${targetCatalogId}`;

      // 幂等校验：当前曲目已由「当前目标绑定实例」synced 到同一 targetCatalogId 时跳过重复写入
      const alreadySyncedSameTarget = detail.targetItems.find(
        (item) =>
          item.platform === targetPlatform &&
          item.platformTrackId === targetCatalogId &&
          this.isDeliveredToCurrentTarget(item, targetAccount)
      );
      if (alreadySyncedSameTarget) {
        const latencyMs = Math.max(0, Math.round(performance.now() - startedAt));
        this.vaultStore.recordSyncEvent({
          userId,
          canonicalTrackId,
          sourcePlatform,
          targetPlatform,
          resolutionStage: 'cache',
          status: 'synced',
          reason: `${matchReason}（已绑定同一目标曲目，幂等跳过写入）`,
          latencyMs
        });
        return {
          platform: sourcePlatform,
          platformTrackId: sourceTrackId,
          canonicalTrackId,
          resolutionStage: 'cache',
          status: 'synced',
          targetCatalogTrackId: targetCatalogId,
          reason: `${matchReason}（幂等跳过写入）`,
          skippedWrite: true,
          usage: zeroUsage(latencyMs)
        };
      }

      const rawTitle = options?.rawTitle ?? detail.canonical.title;
      const rawArtist = options?.rawArtist ?? detail.canonical.artist;
      const rawAlbum = options?.rawAlbum !== undefined ? options.rawAlbum : detail.canonical.album;
      const rawUrl = options?.rawUrl ?? null;

      try {
        checkTarget();
        this.assertTargetNotCoolingDown(targetPlatform);
        const delivery = await targetAdapter.addToLibrary(targetAccount, targetCatalogId);
        checkTarget();
        const latencyMs = Math.max(0, Math.round(performance.now() - startedAt));

        this.vaultStore.rebindTargetItem({
          userId,
          canonicalTrackId,
          platform: targetPlatform,
          newPlatformTrackId: targetCatalogId,
          rawTitle,
          rawArtist,
          rawAlbum,
          rawUrl,
          matchReason,
          syncStatus: 'synced',
          targetAccountId: targetAccount.id
        });

        this.vaultStore.recordSyncEvent({
          userId,
          canonicalTrackId,
          sourcePlatform,
          targetPlatform,
          resolutionStage: 'cache',
          status: 'synced',
          reason: delivery.alreadyPresent
            ? `${matchReason}（目标库已存在，跳过重复写入）`
            : matchReason,
          latencyMs
        });

        return {
          platform: sourcePlatform,
          platformTrackId: sourceTrackId,
          canonicalTrackId,
          resolutionStage: 'cache',
          status: 'synced',
          targetCatalogTrackId: targetCatalogId,
          reason: matchReason,
          skippedWrite: delivery.alreadyPresent,
          usage: zeroUsage(latencyMs)
        };
      } catch (error) {
        const latencyMs = Math.max(0, Math.round(performance.now() - startedAt));
        if (error instanceof TargetChangedError) {
          throw error;
        }
        if (error instanceof AuthExpiredError) {
          this.markAccountExpired(targetAccount);
          this.vaultStore.recordSyncEvent({
            userId,
            canonicalTrackId,
            sourcePlatform,
            targetPlatform,
            resolutionStage: 'cache',
            status: 'failed',
            reason: `换绑投递失败：${SAFE_AUTH_EXPIRED_MESSAGE}`,
            latencyMs
          });
          throw new AuthExpiredError(error.platform, SAFE_AUTH_EXPIRED_MESSAGE);
        }

        // 领域冲突/不存在/权益/限流错误经脱敏后直接透传，不吞成 200 failed
        const sanitized = sanitizeDomainError(error);
        if (sanitized) {
          if (sanitized instanceof RateLimitedError) {
            this.recordTargetRateLimit(targetPlatform, sanitized);
          }
          throw sanitized;
        }

        this.vaultStore.recordSyncEvent({
          userId,
          canonicalTrackId,
          sourcePlatform,
          targetPlatform,
          resolutionStage: 'cache',
          status: 'failed',
          reason: `换绑投递失败：${SAFE_WRITE_ERROR_MESSAGE}`,
          latencyMs
        });

        return {
          platform: sourcePlatform,
          platformTrackId: sourceTrackId,
          canonicalTrackId,
          resolutionStage: 'cache',
          status: 'failed',
          targetCatalogTrackId: targetCatalogId,
          reason: SAFE_WRITE_ERROR_MESSAGE,
          skippedWrite: false,
          usage: zeroUsage(latencyMs)
        };
      }
    });
  }

  async retryUnavailable(
    userId: string,
    canonicalTrackId: string,
    targetPlatform: PlatformId,
    options?: RetryUnavailableOptions
  ): Promise<TrackSyncOutcome> {
    const lockKey = `${userId}:${targetPlatform}`;
    return this.mutex.runExclusive(lockKey, async () => {
      this.requireAllowance(userId, 1);

      const detail = this.vaultStore.getTrackDetail(userId, canonicalTrackId);
      if (!detail) {
        throw new NotFoundError(`权威曲目不存在: ${canonicalTrackId}`);
      }

      const sourceItem = detail.sourceItems[0];
      const hasSourceItem = Boolean(sourceItem);
      const candidate: SourceTrackCandidate = sourceItem
        ? {
            platform: sourceItem.platform,
            platformTrackId: sourceItem.platformTrackId,
            title: sourceItem.rawTitle,
            artist: sourceItem.rawArtist,
            album: sourceItem.rawAlbum,
            isrc: detail.canonical.isrc,
            durationMs: null,
            url: sourceItem.rawUrl,
            hintVariantKind: sourceItem.variantKind
          }
        : {
            platform: targetPlatform,
            platformTrackId: canonicalTrackId,
            title: detail.canonical.title,
            artist: detail.canonical.artist,
            album: detail.canonical.album,
            isrc: detail.canonical.isrc,
            durationMs: null,
            url: null,
            hintVariantKind: detail.canonical.variantKind
          };

      const targetAdapter = this.requireTargetAdapter(targetPlatform);
      const targetAccount = this.requireConnectedTargetAccount(userId, targetPlatform);
      this.assertTargetNotCoolingDown(targetPlatform);
      const targetSnapshot = targetAccount;
      const checkTarget = () => {
        if (
          !sameTargetVersion(targetSnapshot, this.vaultStore.getAccount(userId, targetPlatform))
        ) {
          throw new TargetChangedError();
        }
      };
      const effectiveAllowAgentFallback =
        options?.allowAgentFallback ?? this.vaultStore.getUserSettings(userId).aiFallbackEnabled;

      const outcome = await this.processSingleTrack(
        userId,
        candidate,
        targetAdapter,
        targetAccount,
        {
          allowAgentFallback: effectiveAllowAgentFallback,
          maxAgentTurns: options?.maxAgentTurns,
          dryRun: false,
          forcedCanonicalTrackId: canonicalTrackId,
          checkTarget,
          persistSourceItem: hasSourceItem
        }
      );

      if (outcome.authExpired) {
        throw new AuthExpiredError(targetPlatform, SAFE_AUTH_EXPIRED_MESSAGE);
      }

      return outcome.result;
    });
  }

  private async processSingleTrack(
    userId: string,
    sourceItem: SourceTrackCandidate,
    targetAdapter: TargetAdapter,
    targetAccount: DecryptedPlatformAccount,
    options: {
      allowAgentFallback: boolean;
      maxAgentTurns?: number;
      dryRun: boolean;
      forcedCanonicalTrackId?: string;
      checkSource?: () => void;
      checkTarget?: () => void;
      persistSourceItem: boolean;
    }
  ): Promise<{ result: TrackSyncOutcome; authExpired: boolean; didExternalTargetCall: boolean }> {
    const startedAt = performance.now();

    // 若来源已入库，沿用已有权威 ID，避免无 ISRC 重跑/多次 unavailable 产生孤儿档案
    const existingBySource =
      !options.forcedCanonicalTrackId && options.persistSourceItem
        ? this.vaultStore.findBySourceId(userId, sourceItem.platform, sourceItem.platformTrackId)
        : null;
    const knownCanonicalId = options.forcedCanonicalTrackId ?? existingBySource?.canonical.id;

    this.assertTargetNotCoolingDown(targetAdapter.id);

    let resolution;
    try {
      resolution = await this.trackResolver.resolve(sourceItem, targetAdapter, targetAccount, {
        userId,
        allowAgentFallback: options.allowAgentFallback,
        maxAgentTurns: options.maxAgentTurns
      });
    } catch (error) {
      options.checkSource?.();
      options.checkTarget?.();
      const latencyMs = Math.max(0, Math.round(performance.now() - startedAt));
      if (error instanceof ResolverAuthExpiredError) {
        if (!options.dryRun) {
          this.markAccountExpired(targetAccount);
          this.vaultStore.recordSyncEvent({
            userId,
            canonicalTrackId: knownCanonicalId ?? null,
            sourcePlatform: sourceItem.platform,
            targetPlatform: targetAdapter.id,
            resolutionStage: error.resolutionStage,
            status: 'failed',
            reason: SAFE_AUTH_EXPIRED_MESSAGE,
            modelProvider: error.usage.modelProvider,
            modelId: error.usage.modelId,
            inputTokens: error.usage.inputTokens,
            outputTokens: error.usage.outputTokens,
            latencyMs: error.usage.latencyMs
          });
        }
        return {
          authExpired: true,
          didExternalTargetCall: true,
          result: {
            platform: sourceItem.platform,
            platformTrackId: sourceItem.platformTrackId,
            canonicalTrackId: knownCanonicalId ?? null,
            resolutionStage: error.resolutionStage,
            status: 'failed',
            targetCatalogTrackId: null,
            reason: SAFE_AUTH_EXPIRED_MESSAGE,
            skippedWrite: true,
            usage: error.usage
          }
        };
      }

      if (error instanceof AuthExpiredError) {
        if (!options.dryRun) {
          this.markAccountExpired(targetAccount);
          this.vaultStore.recordSyncEvent({
            userId,
            canonicalTrackId: knownCanonicalId ?? null,
            sourcePlatform: sourceItem.platform,
            targetPlatform: targetAdapter.id,
            resolutionStage: 'deterministic',
            status: 'failed',
            reason: SAFE_AUTH_EXPIRED_MESSAGE,
            latencyMs
          });
        }
        return {
          authExpired: true,
          didExternalTargetCall: true,
          result: {
            platform: sourceItem.platform,
            platformTrackId: sourceItem.platformTrackId,
            canonicalTrackId: knownCanonicalId ?? null,
            resolutionStage: 'deterministic',
            status: 'failed',
            targetCatalogTrackId: null,
            reason: SAFE_AUTH_EXPIRED_MESSAGE,
            skippedWrite: true,
            usage: zeroUsage(latencyMs)
          }
        };
      }

      // 检索期间若适配器抛出领域错误（NotFound/Conflict/Entitlement/RateLimit），脱敏后直接透传
      const sanitizedDomainErr = sanitizeDomainError(error);
      if (sanitizedDomainErr) {
        if (sanitizedDomainErr instanceof RateLimitedError) {
          this.recordTargetRateLimit(targetAdapter.id, sanitizedDomainErr);
        }
        throw sanitizedDomainErr;
      }

      if (!options.dryRun) {
        this.vaultStore.recordSyncEvent({
          userId,
          canonicalTrackId: knownCanonicalId ?? null,
          sourcePlatform: sourceItem.platform,
          targetPlatform: targetAdapter.id,
          resolutionStage: 'deterministic',
          status: 'failed',
          reason: SAFE_RESOLVE_ERROR_MESSAGE,
          latencyMs
        });
      }
      return {
        authExpired: false,
        didExternalTargetCall: true,
        result: {
          platform: sourceItem.platform,
          platformTrackId: sourceItem.platformTrackId,
          canonicalTrackId: knownCanonicalId ?? null,
          resolutionStage: 'deterministic',
          status: 'failed',
          targetCatalogTrackId: null,
          reason: SAFE_RESOLVE_ERROR_MESSAGE,
          skippedWrite: false,
          usage: zeroUsage(latencyMs)
        }
      };
    }

    const resolvedViaExternalCall = resolution.resolutionStage !== 'cache';

    // 解析可能长时间等待。成功与失败都必须在第一笔写入之前复核。
    options.checkSource?.();
    options.checkTarget?.();
    if (resolution.kind === 'unavailable') {
      let canonicalId = knownCanonicalId ?? null;
      if (!options.dryRun) {
        // retryUnavailable 命中 unavailable 时严禁覆盖权威曲目已有元数据（如 original -> live）
        if (!options.forcedCanonicalTrackId) {
          const canonical = this.vaultStore.upsertCanonicalTrack({
            id: knownCanonicalId,
            userId,
            isrc: normalizeIsrc(sourceItem.isrc),
            title: existingBySource?.canonical.title ?? sourceItem.title,
            artist: existingBySource?.canonical.artist ?? sourceItem.artist,
            album: existingBySource?.canonical.album ?? sourceItem.album,
            artworkUrl: existingBySource?.canonical.artworkUrl ?? sourceItem.artworkUrl ?? null,
            variantKind: existingBySource?.canonical.variantKind ?? resolution.sourceVariantKind
          });
          canonicalId = canonical.id;
        }

        if (canonicalId && options.persistSourceItem) {
          this.vaultStore.linkPlatformItem({
            userId,
            canonicalTrackId: canonicalId,
            platform: sourceItem.platform,
            role: 'source',
            platformTrackId: sourceItem.platformTrackId,
            rawTitle: sourceItem.title,
            rawArtist: sourceItem.artist,
            rawAlbum: sourceItem.album,
            rawUrl: sourceItem.url,
            variantKind: resolution.sourceVariantKind,
            syncStatus: 'unavailable',
            matchReason: resolution.reason
          });
        }

        this.vaultStore.recordSyncEvent({
          userId,
          canonicalTrackId: canonicalId,
          sourcePlatform: sourceItem.platform,
          targetPlatform: targetAdapter.id,
          resolutionStage: resolution.resolutionStage,
          status: 'unavailable',
          reason: resolution.reason,
          modelProvider: resolution.usage.modelProvider,
          modelId: resolution.usage.modelId,
          inputTokens: resolution.usage.inputTokens,
          outputTokens: resolution.usage.outputTokens,
          latencyMs: resolution.usage.latencyMs
        });
      }

      return {
        authExpired: false,
        didExternalTargetCall: resolvedViaExternalCall,
        result: {
          platform: sourceItem.platform,
          platformTrackId: sourceItem.platformTrackId,
          canonicalTrackId: canonicalId,
          resolutionStage: resolution.resolutionStage,
          status: 'unavailable',
          targetCatalogTrackId: null,
          reason: resolution.reason,
          skippedWrite: true,
          usage: resolution.usage
        }
      };
    }

    // dryRun 仅执行解析预览，不写入 Vault、不写 sync_events、不调目标库写入
    if (options.dryRun) {
      return {
        authExpired: false,
        didExternalTargetCall: false,
        result: {
          platform: sourceItem.platform,
          platformTrackId: sourceItem.platformTrackId,
          canonicalTrackId: knownCanonicalId ?? null,
          resolutionStage: resolution.resolutionStage,
          status: 'pending',
          targetCatalogTrackId: resolution.targetTrack.catalogTrackId,
          reason: `[dryRun] ${resolution.reason}`,
          skippedWrite: true,
          usage: resolution.usage
        }
      };
    }

    // 写前归属与冲突判定 + 持久化单曲权威资产 + 挂载源关联：
    // 在 (userId, sourcePlatform, sourceTrackId) 互斥锁内原子完成，且必须在 addToLibrary 之前落盘源关联，
    // 防止跨目标并发（如 Spotify 挂起 429/503 + Apple 成功）产生重复 canonical_tracks 或迟到失败覆盖源指向。
    const sourceLockKey = `${userId}:${sourceItem.platform}:${sourceItem.platformTrackId}`;
    const safeIsrc = normalizeIsrc(resolution.canonical.isrc);
    const canonicalSetup = await this.sourceCanonicalMutex.runExclusive(sourceLockKey, async () => {
      options.checkSource?.();
      options.checkTarget?.();

      const freshBySource =
        !options.forcedCanonicalTrackId && options.persistSourceItem
          ? this.vaultStore.findBySourceId(userId, sourceItem.platform, sourceItem.platformTrackId)
          : null;
      const latestKnownCanonicalId =
        options.forcedCanonicalTrackId ?? freshBySource?.canonical.id ?? knownCanonicalId;

      const existingTargetOwner = this.vaultStore.findByTargetId?.(
        userId,
        targetAdapter.id,
        resolution.targetTrack.catalogTrackId
      );
      const existingIsrcOwner = safeIsrc ? this.vaultStore.findByIsrc(userId, safeIsrc) : null;

      let effectiveCanonicalId = latestKnownCanonicalId;
      let reusingExistingCanonical = false;
      let reusedCanonical = existingTargetOwner?.canonical ?? existingIsrcOwner;

      if (options.forcedCanonicalTrackId) {
        if (existingTargetOwner && existingTargetOwner.canonical.id !== options.forcedCanonicalTrackId) {
          throw new ConflictError(
            `目标条目 ${targetAdapter.id}:${resolution.targetTrack.catalogTrackId} 已被其他权威曲目占用`
          );
        }
        if (existingIsrcOwner && existingIsrcOwner.id !== options.forcedCanonicalTrackId) {
          throw new ConflictError('目标 ISRC 已被其他权威曲目占用');
        }
      } else if (freshBySource) {
        effectiveCanonicalId = freshBySource.canonical.id;
        reusingExistingCanonical = true;
        reusedCanonical = freshBySource.canonical;
      } else if (existingTargetOwner) {
        effectiveCanonicalId = existingTargetOwner.canonical.id;
        reusingExistingCanonical = true;
      } else if (existingIsrcOwner) {
        if (
          latestKnownCanonicalId &&
          existingIsrcOwner.id !== latestKnownCanonicalId &&
          !isCompatibleTrack(
            existingIsrcOwner.title,
            existingIsrcOwner.artist,
            resolution.canonical.title,
            resolution.canonical.artist
          )
        ) {
          const conflictReason = 'ISRC 与库中其他无关曲目冲突，已拒绝覆盖';
          this.vaultStore.recordSyncEvent({
            userId,
            canonicalTrackId: latestKnownCanonicalId,
            sourcePlatform: sourceItem.platform,
            targetPlatform: targetAdapter.id,
            resolutionStage: resolution.resolutionStage,
            status: 'failed',
            reason: conflictReason,
            modelProvider: resolution.usage.modelProvider,
            modelId: resolution.usage.modelId,
            inputTokens: resolution.usage.inputTokens,
            outputTokens: resolution.usage.outputTokens,
            latencyMs: resolution.usage.latencyMs
          });
          return {
            earlyReturn: {
              authExpired: false,
              didExternalTargetCall: resolvedViaExternalCall,
              result: {
                platform: sourceItem.platform,
                platformTrackId: sourceItem.platformTrackId,
                canonicalTrackId: latestKnownCanonicalId,
                resolutionStage: resolution.resolutionStage,
                status: 'failed' as const,
                targetCatalogTrackId: resolution.targetTrack.catalogTrackId,
                reason: conflictReason,
                skippedWrite: true,
                usage: resolution.usage
              }
            }
          };
        }
        effectiveCanonicalId = existingIsrcOwner.id;
        reusingExistingCanonical = true;
      }

      let resolvedCanonical;
      try {
        const resolvedArtworkUrl =
          resolution.canonical.artworkUrl ??
          resolution.targetTrack.artworkUrl ??
          sourceItem.artworkUrl ??
          null;
        resolvedCanonical =
          reusingExistingCanonical && reusedCanonical
            ? !reusedCanonical.artworkUrl && resolvedArtworkUrl
              ? this.vaultStore.upsertCanonicalTrack({
                  id: reusedCanonical.id,
                  userId,
                  isrc: reusedCanonical.isrc,
                  title: reusedCanonical.title,
                  artist: reusedCanonical.artist,
                  album: reusedCanonical.album,
                  releaseYear: reusedCanonical.releaseYear,
                  artworkUrl: resolvedArtworkUrl,
                  variantKind: reusedCanonical.variantKind
                })
              : reusedCanonical
            : this.vaultStore.upsertCanonicalTrack({
                id: effectiveCanonicalId,
                userId,
                isrc: safeIsrc,
                title: resolution.canonical.title,
                artist: resolution.canonical.artist,
                album: resolution.canonical.album,
                releaseYear: sanitizeReleaseYear(resolution.canonical.releaseYear),
                artworkUrl: resolvedArtworkUrl,
                variantKind: resolution.canonical.variantKind
              });

        // 仅在源关联尚不存在时预关联为 pending，确保 addToLibrary 失败（429/503）不留孤儿，
        // 且绝不覆盖其他并发目标已经写下的源关联或 synced 状态。
        if (options.persistSourceItem && !freshBySource) {
          this.vaultStore.linkPlatformItem({
            userId,
            canonicalTrackId: resolvedCanonical.id,
            platform: sourceItem.platform,
            role: 'source',
            platformTrackId: sourceItem.platformTrackId,
            rawTitle: sourceItem.title,
            rawArtist: sourceItem.artist,
            rawAlbum: sourceItem.album,
            rawUrl: sourceItem.url,
            variantKind: resolution.sourceVariantKind,
            syncStatus: 'pending',
            matchReason: resolution.reason
          });
        }
      } catch {
        this.vaultStore.recordSyncEvent({
          userId,
          canonicalTrackId: effectiveCanonicalId ?? null,
          sourcePlatform: sourceItem.platform,
          targetPlatform: targetAdapter.id,
          resolutionStage: resolution.resolutionStage,
          status: 'failed',
          reason: SAFE_PERSIST_ERROR_MESSAGE,
          modelProvider: resolution.usage.modelProvider,
          modelId: resolution.usage.modelId,
          inputTokens: resolution.usage.inputTokens,
          outputTokens: resolution.usage.outputTokens,
          latencyMs: resolution.usage.latencyMs
        });
        return {
          earlyReturn: {
            authExpired: false,
            didExternalTargetCall: resolvedViaExternalCall,
            result: {
              platform: sourceItem.platform,
              platformTrackId: sourceItem.platformTrackId,
              canonicalTrackId: effectiveCanonicalId ?? null,
              resolutionStage: resolution.resolutionStage,
              status: 'failed' as const,
              targetCatalogTrackId: resolution.targetTrack.catalogTrackId,
              reason: SAFE_PERSIST_ERROR_MESSAGE,
              skippedWrite: true,
              usage: resolution.usage
            }
          }
        };
      }

      return Promise.resolve({ canonical: resolvedCanonical, earlyReturn: null });
    });

    if (canonicalSetup.earlyReturn) {
      return canonicalSetup.earlyReturn;
    }
    const canonical = canonicalSetup.canonical;

    const detail = this.vaultStore.getTrackDetail(userId, canonical.id);
    const targetItemsForPlatform =
      detail?.targetItems.filter((item) => item.platform === targetAdapter.id) ?? [];
    const alreadySyncedTarget = targetItemsForPlatform.find((item) =>
      this.isDeliveredToCurrentTarget(item, targetAccount)
    );
    // 旧目标绑定实例遗留的 synced 条目：必须向当前账号实际补投一次，不得假成功跳过
    const staleTargetRow = alreadySyncedTarget
      ? null
      : (targetItemsForPlatform.find((item) => item.syncStatus === 'synced') ?? null);

    if (alreadySyncedTarget) {
      if (options.persistSourceItem) {
        this.vaultStore.linkPlatformItem({
          userId,
          canonicalTrackId: canonical.id,
          platform: sourceItem.platform,
          role: 'source',
          platformTrackId: sourceItem.platformTrackId,
          rawTitle: sourceItem.title,
          rawArtist: sourceItem.artist,
          rawAlbum: sourceItem.album,
          rawUrl: sourceItem.url,
          variantKind: resolution.sourceVariantKind,
          syncStatus: 'synced',
          matchReason: resolution.reason
        });
      }

      this.vaultStore.recordSyncEvent({
        userId,
        canonicalTrackId: canonical.id,
        sourcePlatform: sourceItem.platform,
        targetPlatform: targetAdapter.id,
        resolutionStage: resolution.resolutionStage,
        status: 'synced',
        reason: `${resolution.reason}（已存在 synced 目标条目，跳过写入）`,
        modelProvider: resolution.usage.modelProvider,
        modelId: resolution.usage.modelId,
        inputTokens: resolution.usage.inputTokens,
        outputTokens: resolution.usage.outputTokens,
        latencyMs: resolution.usage.latencyMs
      });

      return {
        authExpired: false,
        didExternalTargetCall: resolvedViaExternalCall,
        result: {
          platform: sourceItem.platform,
          platformTrackId: sourceItem.platformTrackId,
          canonicalTrackId: canonical.id,
          resolutionStage: resolution.resolutionStage,
          status: 'synced',
          targetCatalogTrackId: alreadySyncedTarget.platformTrackId,
          reason: `${resolution.reason}（幂等跳过写入）`,
          skippedWrite: true,
          usage: resolution.usage
        }
      };
    }

    // 写前冲突校验：目标目录 ID 若已归属另一首曲目，抛出 ConflictError 不调 addToLibrary
    const targetTrack: TargetCatalogTrack = resolution.targetTrack;
    this.assertTargetNotOwnedByAnotherTrack(
      userId,
      targetAdapter.id,
      targetTrack.catalogTrackId,
      canonical.id
    );

    options.checkSource?.();
    options.checkTarget?.();
    this.assertTargetNotCoolingDown(targetAdapter.id);
    // 写入目标库（只增不删、幂等）
    try {
      const addResult = await targetAdapter.addToLibrary(targetAccount, targetTrack.catalogTrackId);
      options.checkSource?.();
      options.checkTarget?.();

      if (options.persistSourceItem) {
        this.vaultStore.linkPlatformItem({
          userId,
          canonicalTrackId: canonical.id,
          platform: sourceItem.platform,
          role: 'source',
          platformTrackId: sourceItem.platformTrackId,
          rawTitle: sourceItem.title,
          rawArtist: sourceItem.artist,
          rawAlbum: sourceItem.album,
          rawUrl: sourceItem.url,
          variantKind: resolution.sourceVariantKind,
          syncStatus: 'synced',
          matchReason: resolution.reason
        });
      }

      if (staleTargetRow && staleTargetRow.platformTrackId !== targetTrack.catalogTrackId) {
        // 复用已有目标条目行（保留目录映射），避免同一权威曲目堆积多条目标条目
        this.vaultStore.rebindTargetItem({
          userId,
          canonicalTrackId: canonical.id,
          platform: targetAdapter.id,
          newPlatformTrackId: targetTrack.catalogTrackId,
          rawTitle: targetTrack.title || staleTargetRow.rawTitle,
          rawArtist: targetTrack.artist || staleTargetRow.rawArtist,
          rawAlbum: targetTrack.album ?? staleTargetRow.rawAlbum,
          rawUrl: targetTrack.url ?? staleTargetRow.rawUrl,
          variantKind: targetTrack.variantKind,
          matchReason: resolution.reason,
          syncStatus: 'synced',
          targetAccountId: targetAccount.id
        });
      } else {
        this.vaultStore.linkPlatformItem({
          userId,
          canonicalTrackId: canonical.id,
          platform: targetAdapter.id,
          role: 'target',
          platformTrackId: targetTrack.catalogTrackId,
          rawTitle: targetTrack.title,
          rawArtist: targetTrack.artist,
          rawAlbum: targetTrack.album,
          rawUrl: targetTrack.url,
          variantKind: targetTrack.variantKind,
          syncStatus: 'synced',
          matchReason: resolution.reason,
          targetAccountId: targetAccount.id
        });
      }

      this.vaultStore.recordSyncEvent({
        userId,
        canonicalTrackId: canonical.id,
        sourcePlatform: sourceItem.platform,
        targetPlatform: targetAdapter.id,
        resolutionStage: resolution.resolutionStage,
        status: 'synced',
        reason: addResult.alreadyPresent
          ? `${resolution.reason}（目标库已存在）`
          : resolution.reason,
        modelProvider: resolution.usage.modelProvider,
        modelId: resolution.usage.modelId,
        inputTokens: resolution.usage.inputTokens,
        outputTokens: resolution.usage.outputTokens,
        latencyMs: resolution.usage.latencyMs
      });

      return {
        authExpired: false,
        didExternalTargetCall: true,
        result: {
          platform: sourceItem.platform,
          platformTrackId: sourceItem.platformTrackId,
          canonicalTrackId: canonical.id,
          resolutionStage: resolution.resolutionStage,
          status: 'synced',
          targetCatalogTrackId: targetTrack.catalogTrackId,
          reason: resolution.reason,
          skippedWrite: addResult.alreadyPresent,
          usage: resolution.usage
        }
      };
    } catch (error) {
      if (error instanceof SourceChangedError) throw error;
      if (error instanceof TargetChangedError) throw error;
      options.checkSource?.();
      options.checkTarget?.();
      if (error instanceof AuthExpiredError) {
        this.markAccountExpired(targetAccount);
        if (options.persistSourceItem) {
          this.vaultStore.linkPlatformItem({
            userId,
            canonicalTrackId: canonical.id,
            platform: sourceItem.platform,
            role: 'source',
            platformTrackId: sourceItem.platformTrackId,
            rawTitle: sourceItem.title,
            rawArtist: sourceItem.artist,
            rawAlbum: sourceItem.album,
            rawUrl: sourceItem.url,
            variantKind: resolution.sourceVariantKind,
            syncStatus: 'failed',
            matchReason: SAFE_AUTH_EXPIRED_MESSAGE
          });
        }
        this.vaultStore.recordSyncEvent({
          userId,
          canonicalTrackId: canonical.id,
          sourcePlatform: sourceItem.platform,
          targetPlatform: targetAdapter.id,
          resolutionStage: resolution.resolutionStage,
          status: 'failed',
          reason: SAFE_AUTH_EXPIRED_MESSAGE,
          modelProvider: resolution.usage.modelProvider,
          modelId: resolution.usage.modelId,
          inputTokens: resolution.usage.inputTokens,
          outputTokens: resolution.usage.outputTokens,
          latencyMs: resolution.usage.latencyMs
        });
        return {
          authExpired: true,
          didExternalTargetCall: true,
          result: {
            platform: sourceItem.platform,
            platformTrackId: sourceItem.platformTrackId,
            canonicalTrackId: canonical.id,
            resolutionStage: resolution.resolutionStage,
            status: 'failed',
            targetCatalogTrackId: targetTrack.catalogTrackId,
            reason: SAFE_AUTH_EXPIRED_MESSAGE,
            skippedWrite: false,
            usage: resolution.usage
          }
        };
      }

      const sanitized = sanitizeDomainError(error);
      if (sanitized) {
        if (sanitized instanceof RateLimitedError) {
          this.recordTargetRateLimit(targetAdapter.id, sanitized);
        }
        // 源关联已在 sourceCanonicalMutex 内于 addToLibrary 前完成，
        // 迟到 429/503 绝不回写覆盖源关联，避免改指其他并发成功目标的档案。
        throw sanitized;
      }

      if (options.persistSourceItem) {
        this.vaultStore.linkPlatformItem({
          userId,
          canonicalTrackId: canonical.id,
          platform: sourceItem.platform,
          role: 'source',
          platformTrackId: sourceItem.platformTrackId,
          rawTitle: sourceItem.title,
          rawArtist: sourceItem.artist,
          rawAlbum: sourceItem.album,
          rawUrl: sourceItem.url,
          variantKind: resolution.sourceVariantKind,
          syncStatus: 'failed',
          matchReason: SAFE_WRITE_ERROR_MESSAGE
        });
      }
      this.vaultStore.recordSyncEvent({
        userId,
        canonicalTrackId: canonical.id,
        sourcePlatform: sourceItem.platform,
        targetPlatform: targetAdapter.id,
        resolutionStage: resolution.resolutionStage,
        status: 'failed',
        reason: SAFE_WRITE_ERROR_MESSAGE,
        modelProvider: resolution.usage.modelProvider,
        modelId: resolution.usage.modelId,
        inputTokens: resolution.usage.inputTokens,
        outputTokens: resolution.usage.outputTokens,
        latencyMs: resolution.usage.latencyMs
      });
      return {
        authExpired: false,
        didExternalTargetCall: true,
        result: {
          platform: sourceItem.platform,
          platformTrackId: sourceItem.platformTrackId,
          canonicalTrackId: canonical.id,
          resolutionStage: resolution.resolutionStage,
          status: 'failed',
          targetCatalogTrackId: targetTrack.catalogTrackId,
          reason: SAFE_WRITE_ERROR_MESSAGE,
          skippedWrite: false,
          usage: resolution.usage
        }
      };
    }
  }

  /**
   * 投递完成态是否属于「当前目标绑定实例」。
   * - 新数据：target_account_id 必须等于当前目标账号行主键；
   * - 历史数据（target_account_id 为 NULL）：仅当该条目写入时间不早于当前绑定行创建时间才视为已投递，
   *   即删除后重新绑定的新账号不会被旧 synced 状态假成功跳过。
   */
  private isDeliveredToCurrentTarget(
    item: PlatformItem,
    targetAccount: DecryptedPlatformAccount
  ): boolean {
    if (item.syncStatus !== 'synced') {
      return false;
    }
    if (item.targetAccountId !== null) {
      return item.targetAccountId === targetAccount.id;
    }
    return item.updatedAt >= targetAccount.createdAt;
  }

  private assertTargetNotOwnedByAnotherTrack(
    userId: string,
    platform: PlatformId,
    targetCatalogId: string,
    canonicalTrackId: string
  ): void {
    const owner = this.vaultStore.findByTargetId?.(userId, platform, targetCatalogId);
    if (owner && owner.canonical.id !== canonicalTrackId) {
      throw new ConflictError(
        `目标条目 ${platform}:${targetCatalogId} 已被其他权威曲目占用`
      );
    }
  }

  private requireAllowance(userId: string, count: number): void {
    const allowance = this.entitlementGate.checkSyncAllowance(userId, count);
    if (!allowance.allowed) {
      throw new EntitlementDeniedError(
        allowance.reason ?? '当前账户权益不允许执行此同步操作'
      );
    }
  }

  private requireTargetAdapter(platform: PlatformId): TargetAdapter {
    const adapter = this.targetAdapters.get(platform);
    if (!adapter) {
      throw new NotFoundError(`未注册目标平台适配器: ${platform}`);
    }
    return adapter;
  }

  private requireConnectedTargetAccount(
    userId: string,
    platform: PlatformId
  ): DecryptedPlatformAccount {
    const account = this.vaultStore.getAccount(userId, platform);
    if (!account) {
      throw new NotFoundError(`目标平台账号未连接: ${platform}`);
    }
    if (account.status === 'expired') {
      throw new AuthExpiredError(platform, SAFE_AUTH_EXPIRED_MESSAGE);
    }
    if (account.status !== 'connected') {
      throw new DomainError(
        'ACCOUNT_NOT_CONNECTED',
        `目标平台账号当前状态为 ${account.status}，请先完成连接验证`
      );
    }
    return account;
  }

  private markAccountExpired(account: DecryptedPlatformAccount): void {
    // 优先走条件更新：仅当该行仍存在且与快照完全一致时才置 expired，
    // 严禁重新插入已删除行或用旧凭据覆盖重连后的新凭据。
    if (typeof this.vaultStore.markAccountExpiredIfUnchanged === 'function') {
      try {
        this.vaultStore.markAccountExpiredIfUnchanged(account);
        return;
      } catch {
        // 条件更新异常时宁可保留原状态，也不允许回退到会复活/覆盖的写入路径
        return;
      }
    }

    const current = this.vaultStore.getAccount(account.userId, account.platform);
    if (
      !current ||
      current.id !== account.id ||
      current.updatedAt !== account.updatedAt ||
      current.credentials !== account.credentials
    ) {
      return;
    }
    this.vaultStore.saveAccount({
      id: account.id,
      userId: account.userId,
      platform: account.platform,
      status: 'expired',
      plaintextCredentials: account.credentials,
      cursor: account.cursor,
      lastVerifiedAt: account.lastVerifiedAt
    });
  }
}
