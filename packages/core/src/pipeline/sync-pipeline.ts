import { AuthExpiredError, DomainError, NotFoundError } from '../domain/errors.js';
import type {
  PlatformId,
  ResolutionStage,
  SyncStatus,
  UsageMetrics
} from '../domain/types.js';
import type { EntitlementGate } from '../seams/entitlement-gate.js';
import type { TargetAdapter, TargetCatalogTrack } from '../seams/target-adapter.js';
import type { SourceTrackCandidate, TrackResolver } from '../seams/track-resolver.js';
import type { DecryptedPlatformAccount, VaultStore } from '../seams/vault-store.js';

export interface SyncPipelineOptions {
  vaultStore: VaultStore;
  trackResolver: TrackResolver;
  entitlementGate: EntitlementGate;
  targetAdapters?: Record<string, TargetAdapter> | Map<PlatformId, TargetAdapter>;
}

export interface IngestAndSyncOptions {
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
  skipped: number;
  unavailable: number;
  failed: number;
  abortedByAuthExpired: boolean;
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

function zeroUsage(latencyMs = 0): UsageMetrics {
  return {
    modelProvider: null,
    modelId: null,
    inputTokens: 0,
    outputTokens: 0,
    latencyMs: Math.max(0, Math.round(latencyMs))
  };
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
 * 保障幂等只增不删、进程内串行互斥与 AuthExpiredError 熔断保护。
 */
export class SyncPipeline {
  private readonly vaultStore: VaultStore;
  private readonly trackResolver: TrackResolver;
  private readonly entitlementGate: EntitlementGate;
  private readonly targetAdapters: Map<PlatformId, TargetAdapter>;
  private readonly mutex = new KeyedMutex();

  constructor(options: SyncPipelineOptions) {
    this.vaultStore = options.vaultStore;
    this.trackResolver = options.trackResolver;
    this.entitlementGate = options.entitlementGate;
    this.targetAdapters = toAdapterMap(options.targetAdapters);
  }

  registerTargetAdapter(adapter: TargetAdapter): void {
    this.targetAdapters.set(adapter.id, adapter);
  }

  listTargetPlatforms(): PlatformId[] {
    return Array.from(this.targetAdapters.keys());
  }

  async ingestAndSync(
    userId: string,
    sourceItems: SourceTrackCandidate[],
    options: IngestAndSyncOptions
  ): Promise<BatchSyncResult> {
    const lockKey = `${userId}:${options.targetPlatform}`;
    return this.mutex.runExclusive(lockKey, async () => {
      const dryRun = options.dryRun ?? false;
      const allowance = this.entitlementGate.checkSyncAllowance(userId, sourceItems.length);
      if (!allowance.allowed) {
        throw new DomainError(
          'ENTITLEMENT_DENIED',
          allowance.reason ?? '当前账户权益不允许执行此同步批次'
        );
      }

      const summary: BatchSyncResult = {
        userId,
        targetPlatform: options.targetPlatform,
        dryRun,
        total: sourceItems.length,
        synced: 0,
        skipped: 0,
        unavailable: 0,
        failed: 0,
        abortedByAuthExpired: false,
        results: []
      };

      if (sourceItems.length === 0) {
        return summary;
      }

      const targetAdapter = this.requireTargetAdapter(options.targetPlatform);
      const targetAccount = this.requireConnectedTargetAccount(userId, options.targetPlatform);

      for (let i = 0; i < sourceItems.length; i += 1) {
        const sourceItem = sourceItems[i];
        if (!sourceItem) {
          continue;
        }
        const outcome = await this.processSingleTrack(
          userId,
          sourceItem,
          targetAdapter,
          targetAccount,
          {
            allowAgentFallback: options.allowAgentFallback ?? true,
            maxAgentTurns: options.maxAgentTurns,
            dryRun
          }
        );

        summary.results.push(outcome.result);
        if (outcome.result.status === 'synced') {
          summary.synced += 1;
          if (outcome.result.skippedWrite) {
            summary.skipped += 1;
          }
        } else if (outcome.result.status === 'unavailable') {
          summary.unavailable += 1;
        } else {
          summary.failed += 1;
        }

        if (outcome.authExpired) {
          summary.abortedByAuthExpired = true;
          break;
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
      const detail = this.vaultStore.getTrackDetail(userId, canonicalTrackId);
      if (!detail) {
        throw new NotFoundError(`权威曲目不存在: ${canonicalTrackId}`);
      }

      const targetAdapter = this.requireTargetAdapter(targetPlatform);
      const targetAccount = this.requireConnectedTargetAccount(userId, targetPlatform);
      const sourcePlatform = detail.sourceItems[0]?.platform ?? targetPlatform;
      const sourceTrackId = detail.sourceItems[0]?.platformTrackId ?? canonicalTrackId;

      const rawTitle = options?.rawTitle ?? detail.canonical.title;
      const rawArtist = options?.rawArtist ?? detail.canonical.artist;
      const rawAlbum = options?.rawAlbum !== undefined ? options.rawAlbum : detail.canonical.album;
      const rawUrl = options?.rawUrl ?? null;
      const matchReason = options?.matchReason ?? `人工换绑至 ${targetPlatform}:${targetCatalogId}`;

      try {
        const delivery = await targetAdapter.addToLibrary(targetAccount, targetCatalogId);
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
          syncStatus: 'synced'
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
        if (error instanceof AuthExpiredError) {
          this.markAccountExpired(targetAccount, error.message);
          this.vaultStore.recordSyncEvent({
            userId,
            canonicalTrackId,
            sourcePlatform,
            targetPlatform,
            resolutionStage: 'cache',
            status: 'failed',
            reason: `换绑投递失败（授权已过期）: ${error.message}`,
            latencyMs
          });
          throw error;
        }

        const message = error instanceof Error ? error.message : String(error);
        this.vaultStore.recordSyncEvent({
          userId,
          canonicalTrackId,
          sourcePlatform,
          targetPlatform,
          resolutionStage: 'cache',
          status: 'failed',
          reason: `换绑投递失败: ${message}`,
          latencyMs
        });

        return {
          platform: sourcePlatform,
          platformTrackId: sourceTrackId,
          canonicalTrackId,
          resolutionStage: 'cache',
          status: 'failed',
          targetCatalogTrackId: targetCatalogId,
          reason: message,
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
      const detail = this.vaultStore.getTrackDetail(userId, canonicalTrackId);
      if (!detail) {
        throw new NotFoundError(`权威曲目不存在: ${canonicalTrackId}`);
      }

      const sourceItem = detail.sourceItems[0];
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

      const outcome = await this.processSingleTrack(
        userId,
        candidate,
        targetAdapter,
        targetAccount,
        {
          allowAgentFallback: options?.allowAgentFallback ?? true,
          maxAgentTurns: options?.maxAgentTurns,
          dryRun: false,
          forcedCanonicalTrackId: canonicalTrackId
        }
      );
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
    }
  ): Promise<{ result: TrackSyncOutcome; authExpired: boolean }> {
    const startedAt = performance.now();

    let resolution;
    try {
      resolution = await this.trackResolver.resolve(sourceItem, targetAdapter, targetAccount, {
        userId,
        allowAgentFallback: options.allowAgentFallback,
        maxAgentTurns: options.maxAgentTurns
      });
    } catch (error) {
      const latencyMs = Math.max(0, Math.round(performance.now() - startedAt));
      if (error instanceof AuthExpiredError) {
        this.markAccountExpired(targetAccount, error.message);
        this.vaultStore.recordSyncEvent({
          userId,
          canonicalTrackId: options.forcedCanonicalTrackId ?? null,
          sourcePlatform: sourceItem.platform,
          targetPlatform: targetAdapter.id,
          resolutionStage: 'deterministic',
          status: 'failed',
          reason: `目标平台授权过期，中止后续写入: ${error.message}`,
          latencyMs
        });
        return {
          authExpired: true,
          result: {
            platform: sourceItem.platform,
            platformTrackId: sourceItem.platformTrackId,
            canonicalTrackId: options.forcedCanonicalTrackId ?? null,
            resolutionStage: 'deterministic',
            status: 'failed',
            targetCatalogTrackId: null,
            reason: error.message,
            skippedWrite: true,
            usage: zeroUsage(latencyMs)
          }
        };
      }

      const message = error instanceof Error ? error.message : String(error);
      this.vaultStore.recordSyncEvent({
        userId,
        canonicalTrackId: options.forcedCanonicalTrackId ?? null,
        sourcePlatform: sourceItem.platform,
        targetPlatform: targetAdapter.id,
        resolutionStage: 'deterministic',
        status: 'failed',
        reason: `解析异常: ${message}`,
        latencyMs
      });
      return {
        authExpired: false,
        result: {
          platform: sourceItem.platform,
          platformTrackId: sourceItem.platformTrackId,
          canonicalTrackId: options.forcedCanonicalTrackId ?? null,
          resolutionStage: 'deterministic',
          status: 'failed',
          targetCatalogTrackId: null,
          reason: message,
          skippedWrite: false,
          usage: zeroUsage(latencyMs)
        }
      };
    }

    if (resolution.kind === 'unavailable') {
      const canonical = options.dryRun
        ? null
        : this.vaultStore.upsertCanonicalTrack({
            id: options.forcedCanonicalTrackId,
            userId,
            isrc: sourceItem.isrc,
            title: sourceItem.title,
            artist: sourceItem.artist,
            album: sourceItem.album,
            variantKind: resolution.sourceVariantKind
          });

      if (canonical) {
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
          syncStatus: 'unavailable',
          matchReason: resolution.reason
        });

        this.vaultStore.recordSyncEvent({
          userId,
          canonicalTrackId: canonical.id,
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
        result: {
          platform: sourceItem.platform,
          platformTrackId: sourceItem.platformTrackId,
          canonicalTrackId: canonical?.id ?? options.forcedCanonicalTrackId ?? null,
          resolutionStage: resolution.resolutionStage,
          status: 'unavailable',
          targetCatalogTrackId: null,
          reason: resolution.reason,
          skippedWrite: true,
          usage: resolution.usage
        }
      };
    }

    // dryRun 仅执行解析预览，不写入 Vault 或目标库
    if (options.dryRun) {
      return {
        authExpired: false,
        result: {
          platform: sourceItem.platform,
          platformTrackId: sourceItem.platformTrackId,
          canonicalTrackId: options.forcedCanonicalTrackId ?? null,
          resolutionStage: resolution.resolutionStage,
          status: 'pending',
          targetCatalogTrackId: resolution.targetTrack.catalogTrackId,
          reason: `[dryRun] ${resolution.reason}`,
          skippedWrite: true,
          usage: resolution.usage
        }
      };
    }

    const canonical = this.vaultStore.upsertCanonicalTrack({
      id: options.forcedCanonicalTrackId,
      userId,
      isrc: resolution.canonical.isrc,
      title: resolution.canonical.title,
      artist: resolution.canonical.artist,
      album: resolution.canonical.album,
      releaseYear: resolution.canonical.releaseYear,
      variantKind: resolution.canonical.variantKind
    });

    const detail = this.vaultStore.getTrackDetail(userId, canonical.id);
    const alreadySyncedTarget = detail?.targetItems.find(
      (item) => item.platform === targetAdapter.id && item.syncStatus === 'synced'
    );

    if (alreadySyncedTarget) {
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

    // 写入目标库（只增不删、幂等）
    const targetTrack: TargetCatalogTrack = resolution.targetTrack;
    try {
      const addResult = await targetAdapter.addToLibrary(targetAccount, targetTrack.catalogTrackId);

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
        matchReason: resolution.reason
      });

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
      if (error instanceof AuthExpiredError) {
        this.markAccountExpired(targetAccount, error.message);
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
          matchReason: `目标平台授权过期: ${error.message}`
        });
        this.vaultStore.recordSyncEvent({
          userId,
          canonicalTrackId: canonical.id,
          sourcePlatform: sourceItem.platform,
          targetPlatform: targetAdapter.id,
          resolutionStage: resolution.resolutionStage,
          status: 'failed',
          reason: `目标平台授权过期，中止后续写入: ${error.message}`,
          modelProvider: resolution.usage.modelProvider,
          modelId: resolution.usage.modelId,
          inputTokens: resolution.usage.inputTokens,
          outputTokens: resolution.usage.outputTokens,
          latencyMs: resolution.usage.latencyMs
        });
        return {
          authExpired: true,
          result: {
            platform: sourceItem.platform,
            platformTrackId: sourceItem.platformTrackId,
            canonicalTrackId: canonical.id,
            resolutionStage: resolution.resolutionStage,
            status: 'failed',
            targetCatalogTrackId: targetTrack.catalogTrackId,
            reason: error.message,
            skippedWrite: false,
            usage: resolution.usage
          }
        };
      }

      const message = error instanceof Error ? error.message : String(error);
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
        matchReason: `写入目标平台失败: ${message}`
      });
      this.vaultStore.recordSyncEvent({
        userId,
        canonicalTrackId: canonical.id,
        sourcePlatform: sourceItem.platform,
        targetPlatform: targetAdapter.id,
        resolutionStage: resolution.resolutionStage,
        status: 'failed',
        reason: `写入目标平台失败: ${message}`,
        modelProvider: resolution.usage.modelProvider,
        modelId: resolution.usage.modelId,
        inputTokens: resolution.usage.inputTokens,
        outputTokens: resolution.usage.outputTokens,
        latencyMs: resolution.usage.latencyMs
      });
      return {
        authExpired: false,
        result: {
          platform: sourceItem.platform,
          platformTrackId: sourceItem.platformTrackId,
          canonicalTrackId: canonical.id,
          resolutionStage: resolution.resolutionStage,
          status: 'failed',
          targetCatalogTrackId: targetTrack.catalogTrackId,
          reason: message,
          skippedWrite: false,
          usage: resolution.usage
        }
      };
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
      throw new AuthExpiredError(platform, `目标平台账号已过期，请重新连接: ${platform}`);
    }
    return account;
  }

  private markAccountExpired(account: DecryptedPlatformAccount, _reason: string): void {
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
