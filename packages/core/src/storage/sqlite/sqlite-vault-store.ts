import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import { and, desc, eq, inArray, isNull, sql, type SQL } from 'drizzle-orm';
import { drizzle, type BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import type { ZodError } from 'zod';
import { ConflictError, NotFoundError, ValidationError } from '../../domain/errors.js';
import {
  linkPlatformItemInputSchema,
  listSyncEventsInputSchema,
  rebindTargetItemInputSchema,
  recordSyncEventInputSchema,
  saveAccountInputSchema,
  trackQuerySchema,
  updateUserSettingsInputSchema,
  upsertCanonicalTrackInputSchema
} from '../../domain/schemas.js';
import type {
  AccountStatus,
  CanonicalTrack,
  DecryptedLlmSettings,
  PagedResult,
  PlatformAccount,
  PlatformId,
  PlatformItem,
  PlatformItemRole,
  ResolutionStage,
  SyncEvent,
  SyncStatus,
  TrackDetail,
  TrackQuery,
  TrackSummary,
  UserSettings,
  VariantKind
} from '../../domain/types.js';
import type { SecretCipher } from '../../seams/secret-cipher.js';
import type {
  DecryptedPlatformAccount,
  LinkPlatformItemInput,
  ListSyncEventsInput,
  RebindTargetItemInput,
  RecordSyncEventInput,
  SaveAccountInput,
  UpdateUserSettingsInput,
  UpsertCanonicalTrackInput,
  VaultStore
} from '../../seams/vault-store.js';
import { openSqliteConnection, runSqliteMigrations } from './migrate.js';
import {
  canonicalTracks,
  platformAccounts,
  platformItems,
  syncEvents,
  userSettings
} from './schema.js';

function parseOrThrow<T>(
  result: { success: true; data: T } | { success: false; error: ZodError }
): T {
  if (!result.success) {
    const detail = result.error.issues
      .map((issue) => `${issue.path.join('.') || 'input'}: ${issue.message}`)
      .join('; ');
    throw new ValidationError(`参数校验失败: ${detail}`);
  }
  return result.data;
}

function toCanonicalTrack(row: typeof canonicalTracks.$inferSelect): CanonicalTrack {
  return {
    id: row.id,
    userId: row.userId,
    isrc: row.isrc,
    title: row.title,
    artist: row.artist,
    album: row.album,
    releaseYear: row.releaseYear,
    artworkUrl: row.artworkUrl ?? null,
    variantKind: row.variantKind as VariantKind,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    deletedAt: row.deletedAt
  };
}

function toPlatformItem(row: typeof platformItems.$inferSelect): PlatformItem {
  return {
    id: row.id,
    userId: row.userId,
    canonicalTrackId: row.canonicalTrackId,
    platform: row.platform as PlatformId,
    role: row.role as PlatformItemRole,
    platformTrackId: row.platformTrackId,
    rawTitle: row.rawTitle,
    rawArtist: row.rawArtist,
    rawAlbum: row.rawAlbum,
    rawUrl: row.rawUrl,
    variantKind: row.variantKind as VariantKind,
    syncStatus: row.syncStatus as SyncStatus,
    matchReason: row.matchReason,
    targetAccountId: row.targetAccountId ?? null,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt
  };
}

function toSyncEvent(
  row: typeof syncEvents.$inferSelect,
  trackMeta?: { title: string | null; artist: string | null }
): SyncEvent {
  return {
    id: row.id,
    userId: row.userId,
    canonicalTrackId: row.canonicalTrackId,
    trackTitle: trackMeta?.title ?? null,
    trackArtist: trackMeta?.artist ?? null,
    sourcePlatform: row.sourcePlatform as PlatformId,
    targetPlatform: (row.targetPlatform as PlatformId | null) ?? null,
    resolutionStage: row.resolutionStage as ResolutionStage,
    status: row.status as SyncStatus,
    reason: row.reason,
    modelProvider: row.modelProvider,
    modelId: row.modelId,
    inputTokens: row.inputTokens,
    outputTokens: row.outputTokens,
    latencyMs: row.latencyMs,
    createdAt: row.createdAt
  };
}

function toPlatformAccount(row: typeof platformAccounts.$inferSelect): PlatformAccount {
  return {
    id: row.id,
    userId: row.userId,
    platform: row.platform as PlatformId,
    status: row.status as AccountStatus,
    encryptedCredentials: row.encryptedCredentials,
    cursor: row.cursor,
    lastVerifiedAt: row.lastVerifiedAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt
  };
}

function computeAggregateStatus(
  targetItems: PlatformItem[],
  sourceItems: PlatformItem[]
): SyncStatus {
  if (targetItems.some((item) => item.syncStatus === 'synced')) {
    return 'synced';
  }
  if (targetItems.some((item) => item.syncStatus === 'failed')) {
    return 'failed';
  }
  if (targetItems.some((item) => item.syncStatus === 'unavailable')) {
    return 'unavailable';
  }
  if (sourceItems.some((item) => item.syncStatus === 'unavailable')) {
    return 'unavailable';
  }
  if (sourceItems.some((item) => item.syncStatus === 'failed')) {
    return 'failed';
  }
  if (sourceItems.some((item) => item.syncStatus === 'suppressed')) {
    return 'suppressed';
  }
  return 'pending';
}

function formatApiKeyHint(apiKey: string | null): string | null {
  if (!apiKey) {
    return null;
  }
  const trimmed = apiKey.trim();
  if (trimmed.length === 0) {
    return null;
  }
  if (trimmed.length >= 10) {
    return `${trimmed.slice(0, 3)}...${trimmed.slice(-4)}`;
  }
  if (trimmed.length >= 5) {
    return `...${trimmed.slice(-3)}`;
  }
  return '****';
}

function normalizeNullableSetting(value: string | null | undefined): string | null {
  if (value === null || value === undefined) {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function escapeLikeAsciiLower(keyword: string): string {
  // SQLite 内置 LOWER() 仅折叠 ASCII A-Z；先折叠 ASCII 再转义 LIKE 通配符
  return keyword
    .replace(/[A-Z]/g, (ch) => ch.toLowerCase())
    .replace(/[\\%_]/g, '\\$&');
}

function buildStatusCondition(status: SyncStatus): SQL {
  const hasTargetSynced = sql`EXISTS (
    SELECT 1 FROM platform_items pi INDEXED BY idx_platform_items_user_canonical
    WHERE pi.user_id = ${canonicalTracks.userId}
      AND pi.canonical_track_id = ${canonicalTracks.id}
      AND pi.role = 'target'
      AND pi.sync_status = 'synced'
  )`;
  const hasTargetFailed = sql`EXISTS (
    SELECT 1 FROM platform_items pi INDEXED BY idx_platform_items_user_canonical
    WHERE pi.user_id = ${canonicalTracks.userId}
      AND pi.canonical_track_id = ${canonicalTracks.id}
      AND pi.role = 'target'
      AND pi.sync_status = 'failed'
  )`;
  const hasTargetUnavailable = sql`EXISTS (
    SELECT 1 FROM platform_items pi INDEXED BY idx_platform_items_user_canonical
    WHERE pi.user_id = ${canonicalTracks.userId}
      AND pi.canonical_track_id = ${canonicalTracks.id}
      AND pi.role = 'target'
      AND pi.sync_status = 'unavailable'
  )`;
  const hasSourceUnavailable = sql`EXISTS (
    SELECT 1 FROM platform_items pi INDEXED BY idx_platform_items_user_canonical
    WHERE pi.user_id = ${canonicalTracks.userId}
      AND pi.canonical_track_id = ${canonicalTracks.id}
      AND pi.role = 'source'
      AND pi.sync_status = 'unavailable'
  )`;
  const hasSourceFailed = sql`EXISTS (
    SELECT 1 FROM platform_items pi INDEXED BY idx_platform_items_user_canonical
    WHERE pi.user_id = ${canonicalTracks.userId}
      AND pi.canonical_track_id = ${canonicalTracks.id}
      AND pi.role = 'source'
      AND pi.sync_status = 'failed'
  )`;
  const hasSourceSuppressed = sql`EXISTS (
    SELECT 1 FROM platform_items pi INDEXED BY idx_platform_items_user_canonical
    WHERE pi.user_id = ${canonicalTracks.userId}
      AND pi.canonical_track_id = ${canonicalTracks.id}
      AND pi.role = 'source'
      AND pi.sync_status = 'suppressed'
  )`;
  const hasUnresolvedTargetFailedEvent = sql`EXISTS (
    SELECT 1 FROM sync_events se
    WHERE se.user_id = ${canonicalTracks.userId}
      AND se.canonical_track_id = ${canonicalTracks.id}
      AND se.target_platform IS NOT NULL
      AND se.status = 'failed'
      AND NOT EXISTS (
        SELECT 1 FROM platform_items pi_ok INDEXED BY idx_platform_items_user_canonical
        WHERE pi_ok.user_id = ${canonicalTracks.userId}
          AND pi_ok.canonical_track_id = ${canonicalTracks.id}
          AND pi_ok.role = 'target'
          AND pi_ok.platform = se.target_platform
          AND pi_ok.sync_status = 'synced'
      )
  )`;
  const hasUnresolvedTargetUnavailableEvent = sql`EXISTS (
    SELECT 1 FROM sync_events se
    WHERE se.user_id = ${canonicalTracks.userId}
      AND se.canonical_track_id = ${canonicalTracks.id}
      AND se.target_platform IS NOT NULL
      AND se.status = 'unavailable'
      AND NOT EXISTS (
        SELECT 1 FROM platform_items pi_ok INDEXED BY idx_platform_items_user_canonical
        WHERE pi_ok.user_id = ${canonicalTracks.userId}
          AND pi_ok.canonical_track_id = ${canonicalTracks.id}
          AND pi_ok.role = 'target'
          AND pi_ok.platform = se.target_platform
          AND pi_ok.sync_status = 'synced'
      )
  )`;
  const isFailed = sql`(${hasTargetFailed} OR ${hasUnresolvedTargetFailedEvent} OR (NOT ${hasTargetSynced} AND NOT ${hasTargetUnavailable} AND NOT ${hasSourceUnavailable} AND ${hasSourceFailed}))`;

  // 多目标语义：只要任意目标条目或未完成目标事件仍处于 failed / unavailable，
  // 即使另一目标已 synced 也必须继续留在对应筛选与「需留意」计数中；
  // failed 优先于 unavailable，保证 failed + unavailable 计数互斥不重复。
  if (status === 'synced') {
    return hasTargetSynced;
  }
  if (status === 'failed') {
    return isFailed;
  }
  if (status === 'unavailable') {
    return sql`(NOT ${isFailed} AND (${hasTargetUnavailable} OR ${hasUnresolvedTargetUnavailableEvent} OR (NOT ${hasTargetSynced} AND NOT ${hasTargetFailed} AND ${hasSourceUnavailable})))`;
  }
  if (status === 'suppressed') {
    return sql`(NOT ${hasTargetSynced} AND NOT ${hasTargetFailed} AND NOT ${hasTargetUnavailable} AND NOT ${hasSourceUnavailable} AND NOT ${hasSourceFailed} AND ${hasSourceSuppressed})`;
  }
  return sql`(NOT ${hasTargetSynced} AND NOT ${hasTargetFailed} AND NOT ${hasTargetUnavailable} AND NOT ${hasSourceUnavailable} AND NOT ${hasSourceFailed} AND NOT ${hasSourceSuppressed})`;
}

export interface SqliteVaultStoreOptions {
  dbPath: string;
  cipher: SecretCipher;
  autoMigrate?: boolean;
}

/**
 * 基于 Drizzle ORM + better-sqlite3 (WAL) 的 VaultStore 实现。
 * 所有 Drizzle 表对象与 SQL 方言细节严格封装在当前模块目录内。
 */
export class SqliteVaultStore implements VaultStore {
  private readonly sqlite: Database.Database;
  private readonly db: BetterSQLite3Database;
  private readonly cipher: SecretCipher;

  constructor(options: SqliteVaultStoreOptions) {
    this.cipher = options.cipher;
    this.sqlite = openSqliteConnection(options.dbPath);
    if (options.autoMigrate !== false) {
      runSqliteMigrations(this.sqlite);
    }
    this.db = drizzle(this.sqlite);
  }

  upsertCanonicalTrack(input: UpsertCanonicalTrackInput): CanonicalTrack {
    const parsed = parseOrThrow(upsertCanonicalTrackInputSchema.safeParse(input));
    const now = parsed.now ?? Date.now();

    const tx = this.sqlite.transaction(() => {
      // 若显式传入 id，最先校验是否被其他用户占用，避免命中 ISRC 分支跳过冲突检查
      const existingById = parsed.id
        ? this.db
            .select()
            .from(canonicalTracks)
            .where(eq(canonicalTracks.id, parsed.id))
            .get()
        : undefined;

      if (existingById && existingById.userId !== parsed.userId) {
        throw new ConflictError(`曲目主键已被占用: ${parsed.id}`);
      }

      if (parsed.isrc) {
        const existingByIsrc = this.db
          .select()
          .from(canonicalTracks)
          .where(
            and(
              eq(canonicalTracks.userId, parsed.userId),
              eq(canonicalTracks.isrc, parsed.isrc)
            )
          )
          .get();

        if (existingByIsrc) {
          this.db
            .update(canonicalTracks)
            .set({
              title: parsed.title,
              artist: parsed.artist,
              album: parsed.album ?? existingByIsrc.album,
              releaseYear: parsed.releaseYear ?? existingByIsrc.releaseYear,
              artworkUrl: parsed.artworkUrl ?? existingByIsrc.artworkUrl,
              variantKind: parsed.variantKind ?? existingByIsrc.variantKind,
              updatedAt: now
            })
            .where(
              and(
                eq(canonicalTracks.id, existingByIsrc.id),
                eq(canonicalTracks.userId, parsed.userId)
              )
            )
            .run();

          const refreshed = this.db
            .select()
            .from(canonicalTracks)
            .where(
              and(
                eq(canonicalTracks.id, existingByIsrc.id),
                eq(canonicalTracks.userId, parsed.userId)
              )
            )
            .get();
          if (!refreshed) {
            throw new NotFoundError(`权威曲目更新后未找到: ${existingByIsrc.id}`);
          }
          return toCanonicalTrack(refreshed);
        }
      }

      if (existingById) {
        this.db
          .update(canonicalTracks)
          .set({
            isrc: parsed.isrc ?? existingById.isrc,
            title: parsed.title,
            artist: parsed.artist,
            album: parsed.album ?? existingById.album,
            releaseYear: parsed.releaseYear ?? existingById.releaseYear,
            artworkUrl: parsed.artworkUrl ?? existingById.artworkUrl,
            variantKind: parsed.variantKind ?? existingById.variantKind,
            updatedAt: now
          })
          .where(
            and(
              eq(canonicalTracks.id, existingById.id),
              eq(canonicalTracks.userId, parsed.userId)
            )
          )
          .run();

        const refreshed = this.db
          .select()
          .from(canonicalTracks)
          .where(
            and(
              eq(canonicalTracks.id, existingById.id),
              eq(canonicalTracks.userId, parsed.userId)
            )
          )
          .get();
        if (!refreshed) {
          throw new NotFoundError(`权威曲目更新后未找到: ${existingById.id}`);
        }
        return toCanonicalTrack(refreshed);
      }

      const id = parsed.id ?? randomUUID();
      this.db
        .insert(canonicalTracks)
        .values({
          id,
          userId: parsed.userId,
          isrc: parsed.isrc,
          title: parsed.title,
          artist: parsed.artist,
          album: parsed.album,
          releaseYear: parsed.releaseYear,
          artworkUrl: parsed.artworkUrl,
          variantKind: parsed.variantKind ?? 'original',
          createdAt: now,
          updatedAt: now,
          deletedAt: null
        })
        .run();

      const created = this.db
        .select()
        .from(canonicalTracks)
        .where(
          and(
            eq(canonicalTracks.id, id),
            eq(canonicalTracks.userId, parsed.userId)
          )
        )
        .get();
      if (!created) {
        throw new NotFoundError(`权威曲目创建失败: ${id}`);
      }
      return toCanonicalTrack(created);
    });

    return tx.immediate();
  }

  linkPlatformItem(input: LinkPlatformItemInput): PlatformItem {
    const parsed = parseOrThrow(linkPlatformItemInputSchema.safeParse(input));
    const now = parsed.now ?? Date.now();

    const tx = this.sqlite.transaction(() => {
      const ownerTrack = this.db
        .select({ id: canonicalTracks.id })
        .from(canonicalTracks)
        .where(
          and(
            eq(canonicalTracks.id, parsed.canonicalTrackId),
            eq(canonicalTracks.userId, parsed.userId)
          )
        )
        .get();
      if (!ownerTrack) {
        throw new NotFoundError(
          `目标权威曲目不存在或无权访问: ${parsed.canonicalTrackId}`
        );
      }

      const existing = this.db
        .select()
        .from(platformItems)
        .where(
          and(
            eq(platformItems.userId, parsed.userId),
            eq(platformItems.platform, parsed.platform),
            eq(platformItems.role, parsed.role),
            eq(platformItems.platformTrackId, parsed.platformTrackId)
          )
        )
        .get();

      if (existing) {
        this.db
          .update(platformItems)
          .set({
            canonicalTrackId: parsed.canonicalTrackId,
            rawTitle: parsed.rawTitle,
            rawArtist: parsed.rawArtist,
            rawAlbum: parsed.rawAlbum ?? existing.rawAlbum,
            rawUrl: parsed.rawUrl ?? existing.rawUrl,
            variantKind: parsed.variantKind,
            syncStatus: parsed.syncStatus,
            matchReason: parsed.matchReason ?? existing.matchReason,
            targetAccountId: parsed.targetAccountId ?? existing.targetAccountId,
            updatedAt: now
          })
          .where(
            and(
              eq(platformItems.id, existing.id),
              eq(platformItems.userId, parsed.userId)
            )
          )
          .run();

        const updated = this.db
          .select()
          .from(platformItems)
          .where(
            and(
              eq(platformItems.id, existing.id),
              eq(platformItems.userId, parsed.userId)
            )
          )
          .get();
        if (!updated) {
          throw new NotFoundError(`平台条目更新失败: ${existing.id}`);
        }
        return toPlatformItem(updated);
      }

      const id = parsed.id ?? randomUUID();
      if (parsed.id) {
        const collision = this.db
          .select({ userId: platformItems.userId })
          .from(platformItems)
          .where(eq(platformItems.id, parsed.id))
          .get();
        if (collision && collision.userId !== parsed.userId) {
          throw new ConflictError(`平台条目主键已被占用: ${parsed.id}`);
        }
      }

      this.db
        .insert(platformItems)
        .values({
          id,
          userId: parsed.userId,
          canonicalTrackId: parsed.canonicalTrackId,
          platform: parsed.platform,
          role: parsed.role,
          platformTrackId: parsed.platformTrackId,
          rawTitle: parsed.rawTitle,
          rawArtist: parsed.rawArtist,
          rawAlbum: parsed.rawAlbum,
          rawUrl: parsed.rawUrl,
          variantKind: parsed.variantKind,
          syncStatus: parsed.syncStatus,
          matchReason: parsed.matchReason,
          targetAccountId: parsed.targetAccountId ?? null,
          createdAt: now,
          updatedAt: now
        })
        .run();

      const created = this.db
        .select()
        .from(platformItems)
        .where(
          and(
            eq(platformItems.id, id),
            eq(platformItems.userId, parsed.userId)
          )
        )
        .get();
      if (!created) {
        throw new NotFoundError(`平台条目创建失败: ${id}`);
      }
      return toPlatformItem(created);
    });

    return tx.immediate();
  }

  findBySourceId(
    userId: string,
    platform: PlatformId,
    platformTrackId: string
  ): { canonical: CanonicalTrack; item: PlatformItem } | null {
    const item = this.db
      .select()
      .from(platformItems)
      .where(
        and(
          eq(platformItems.userId, userId),
          eq(platformItems.platform, platform),
          eq(platformItems.role, 'source'),
          eq(platformItems.platformTrackId, platformTrackId)
        )
      )
      .get();
    if (!item) {
      return null;
    }
    const canonical = this.db
      .select()
      .from(canonicalTracks)
      .where(
        and(
          eq(canonicalTracks.id, item.canonicalTrackId),
          eq(canonicalTracks.userId, userId)
        )
      )
      .get();
    if (!canonical) {
      return null;
    }
    return {
      canonical: toCanonicalTrack(canonical),
      item: toPlatformItem(item)
    };
  }

  findByTargetId(
    userId: string,
    platform: PlatformId,
    platformTrackId: string
  ): { canonical: CanonicalTrack; item: PlatformItem } | null {
    const item = this.db
      .select()
      .from(platformItems)
      .where(
        and(
          eq(platformItems.userId, userId),
          eq(platformItems.platform, platform),
          eq(platformItems.role, 'target'),
          eq(platformItems.platformTrackId, platformTrackId)
        )
      )
      .get();
    if (!item) {
      return null;
    }
    const canonical = this.db
      .select()
      .from(canonicalTracks)
      .where(
        and(
          eq(canonicalTracks.id, item.canonicalTrackId),
          eq(canonicalTracks.userId, userId)
        )
      )
      .get();
    if (!canonical) {
      return null;
    }
    return {
      canonical: toCanonicalTrack(canonical),
      item: toPlatformItem(item)
    };
  }

  findByIsrc(userId: string, isrc: string): CanonicalTrack | null {
    const normalized = isrc.trim().toUpperCase();
    const row = this.db
      .select()
      .from(canonicalTracks)
      .where(
        and(
          eq(canonicalTracks.userId, userId),
          eq(canonicalTracks.isrc, normalized),
          isNull(canonicalTracks.deletedAt)
        )
      )
      .get();
    return row ? toCanonicalTrack(row) : null;
  }

  queryTracks(query: TrackQuery): PagedResult<TrackSummary> {
    const parsed = parseOrThrow(trackQuerySchema.safeParse(query));
    const conditions: SQL[] = [
      eq(canonicalTracks.userId, parsed.userId),
      isNull(canonicalTracks.deletedAt)
    ];

    if (parsed.keyword && parsed.keyword.length > 0) {
      const pattern = `%${escapeLikeAsciiLower(parsed.keyword)}%`;
      conditions.push(
        sql`(
          LOWER(${canonicalTracks.title}) LIKE ${pattern} ESCAPE '\\'
          OR LOWER(${canonicalTracks.artist}) LIKE ${pattern} ESCAPE '\\'
          OR LOWER(COALESCE(${canonicalTracks.album}, '')) LIKE ${pattern} ESCAPE '\\'
          OR LOWER(COALESCE(${canonicalTracks.isrc}, '')) LIKE ${pattern} ESCAPE '\\'
        )`
      );
    }

    if (parsed.variantOnly) {
      conditions.push(
        sql`EXISTS (
          SELECT 1 FROM platform_items pi
          WHERE pi.user_id = ${canonicalTracks.userId}
            AND pi.canonical_track_id = ${canonicalTracks.id}
            AND pi.role = 'source'
            AND pi.variant_kind != 'original'
        )`
      );
    }

    if (parsed.status) {
      conditions.push(buildStatusCondition(parsed.status));
    }

    const whereClause = and(...conditions);

    // 同一 DEFERRED 只读事务共享 WAL 快照，确保 total、rows 与关联 platform_items 严格一致
    const readSnapshot = this.sqlite.transaction(() => {
      const countRow = this.db
        .select({ count: sql<number>`COUNT(*)` })
        .from(canonicalTracks)
        .where(whereClause)
        .get();
      const total = Number(countRow?.count ?? 0);

      if (total === 0) {
        return { total: 0, rows: [] as Array<typeof canonicalTracks.$inferSelect>, relatedItems: [] as Array<typeof platformItems.$inferSelect> };
      }

      const rows = this.db
        .select()
        .from(canonicalTracks)
        .where(whereClause)
        .orderBy(desc(canonicalTracks.createdAt), desc(canonicalTracks.id))
        .limit(parsed.limit)
        .offset(parsed.offset)
        .all();

      const trackIds = rows.map((row) => row.id);
      const relatedItems =
        trackIds.length > 0
          ? this.db
              .select()
              .from(platformItems)
              .where(
                and(
                  eq(platformItems.userId, parsed.userId),
                  inArray(platformItems.canonicalTrackId, trackIds)
                )
              )
              .all()
          : [];

      return { total, rows, relatedItems };
    });

    const { total, rows, relatedItems } = readSnapshot.deferred();
    if (total === 0) {
      return {
        items: [],
        total: 0,
        limit: parsed.limit,
        offset: parsed.offset
      };
    }

    const itemsByTrack = new Map<string, PlatformItem[]>();
    for (const row of relatedItems) {
      const converted = toPlatformItem(row);
      const bucket = itemsByTrack.get(converted.canonicalTrackId);
      if (bucket) {
        bucket.push(converted);
      } else {
        itemsByTrack.set(converted.canonicalTrackId, [converted]);
      }
    }

    const items: TrackSummary[] = rows.map((row) => {
      const canonical = toCanonicalTrack(row);
      const linked = itemsByTrack.get(canonical.id) ?? [];
      const sourceItems = linked.filter((item) => item.role === 'source');
      const targetItems = linked.filter((item) => item.role === 'target');
      return {
        canonical,
        sourceItems,
        targetItems,
        aggregateStatus: computeAggregateStatus(targetItems, sourceItems),
        hasVariantSource: sourceItems.some(
          (item) => item.variantKind !== 'original'
        )
      };
    });

    return {
      items,
      total,
      limit: parsed.limit,
      offset: parsed.offset
    };
  }

  getTrackDetail(userId: string, canonicalTrackId: string): TrackDetail | null {
    const row = this.db
      .select()
      .from(canonicalTracks)
      .where(
        and(
          eq(canonicalTracks.id, canonicalTrackId),
          eq(canonicalTracks.userId, userId),
          isNull(canonicalTracks.deletedAt)
        )
      )
      .get();
    if (!row) {
      return null;
    }

    const linked = this.db
      .select()
      .from(platformItems)
      .where(
        and(
          eq(platformItems.userId, userId),
          eq(platformItems.canonicalTrackId, canonicalTrackId)
        )
      )
      .all()
      .map(toPlatformItem);

    const events = this.db
      .select()
      .from(syncEvents)
      .where(
        and(
          eq(syncEvents.userId, userId),
          eq(syncEvents.canonicalTrackId, canonicalTrackId)
        )
      )
      .orderBy(desc(syncEvents.createdAt), syncEvents.id)
      .limit(50)
      .all()
      .map((eventRow) =>
        toSyncEvent(eventRow, { title: row.title, artist: row.artist })
      );

    return {
      canonical: toCanonicalTrack(row),
      sourceItems: linked.filter((item) => item.role === 'source'),
      targetItems: linked.filter((item) => item.role === 'target'),
      recentEvents: events
    };
  }

  rebindTargetItem(input: RebindTargetItemInput): PlatformItem {
    const parsed = parseOrThrow(rebindTargetItemInputSchema.safeParse(input));
    const now = parsed.now ?? Date.now();

    const tx = this.sqlite.transaction(() => {
      const ownerTrack = this.db
        .select({ id: canonicalTracks.id })
        .from(canonicalTracks)
        .where(
          and(
            eq(canonicalTracks.id, parsed.canonicalTrackId),
            eq(canonicalTracks.userId, parsed.userId)
          )
        )
        .get();
      if (!ownerTrack) {
        throw new NotFoundError(
          `目标权威曲目不存在或无权访问: ${parsed.canonicalTrackId}`
        );
      }

      const existingByTargetId = this.db
        .select()
        .from(platformItems)
        .where(
          and(
            eq(platformItems.userId, parsed.userId),
            eq(platformItems.platform, parsed.platform),
            eq(platformItems.role, 'target'),
            eq(platformItems.platformTrackId, parsed.newPlatformTrackId)
          )
        )
        .get();

      if (
        existingByTargetId &&
        existingByTargetId.canonicalTrackId !== parsed.canonicalTrackId
      ) {
        throw new ConflictError(
          `目标条目 ${parsed.platform}:${parsed.newPlatformTrackId} 已被其他权威曲目占用`
        );
      }

      const existingTarget =
        existingByTargetId ??
        this.db
          .select()
          .from(platformItems)
          .where(
            and(
              eq(platformItems.userId, parsed.userId),
              eq(platformItems.canonicalTrackId, parsed.canonicalTrackId),
              eq(platformItems.platform, parsed.platform),
              eq(platformItems.role, 'target')
            )
          )
          .get();

      let savedId: string;
      if (existingTarget) {
        savedId = existingTarget.id;
        this.db
          .update(platformItems)
          .set({
            platformTrackId: parsed.newPlatformTrackId,
            rawTitle: parsed.rawTitle,
            rawArtist: parsed.rawArtist,
            rawAlbum: parsed.rawAlbum,
            rawUrl: parsed.rawUrl,
            variantKind: parsed.variantKind ?? existingTarget.variantKind,
            syncStatus: parsed.syncStatus,
            matchReason: parsed.matchReason ?? '手动换绑目标曲目',
            targetAccountId: parsed.targetAccountId ?? existingTarget.targetAccountId,
            updatedAt: now
          })
          .where(
            and(
              eq(platformItems.id, existingTarget.id),
              eq(platformItems.userId, parsed.userId)
            )
          )
          .run();
      } else {
        savedId = randomUUID();
        this.db
          .insert(platformItems)
          .values({
            id: savedId,
            userId: parsed.userId,
            canonicalTrackId: parsed.canonicalTrackId,
            platform: parsed.platform,
            role: 'target',
            platformTrackId: parsed.newPlatformTrackId,
            rawTitle: parsed.rawTitle,
            rawArtist: parsed.rawArtist,
            rawAlbum: parsed.rawAlbum,
            rawUrl: parsed.rawUrl,
            variantKind: parsed.variantKind ?? 'original',
            syncStatus: parsed.syncStatus,
            matchReason: parsed.matchReason ?? '手动换绑目标曲目',
            targetAccountId: parsed.targetAccountId ?? null,
            createdAt: now,
            updatedAt: now
          })
          .run();
      }

      this.db
        .update(canonicalTracks)
        .set({ updatedAt: now })
        .where(
          and(
            eq(canonicalTracks.id, parsed.canonicalTrackId),
            eq(canonicalTracks.userId, parsed.userId)
          )
        )
        .run();

      const updated = this.db
        .select()
        .from(platformItems)
        .where(
          and(
            eq(platformItems.id, savedId),
            eq(platformItems.userId, parsed.userId)
          )
        )
        .get();
      if (!updated) {
        throw new NotFoundError(`换绑后未找到目标条目: ${savedId}`);
      }
      return toPlatformItem(updated);
    });

    return tx.immediate();
  }

  recordSyncEvent(input: RecordSyncEventInput): SyncEvent {
    const parsed = parseOrThrow(recordSyncEventInputSchema.safeParse(input));
    const createdAt = parsed.createdAt ?? Date.now();
    const id = parsed.id ?? randomUUID();

    const tx = this.sqlite.transaction(() => {
      if (parsed.canonicalTrackId !== null) {
        const ownerTrack = this.db
          .select({ id: canonicalTracks.id })
          .from(canonicalTracks)
          .where(
            and(
              eq(canonicalTracks.id, parsed.canonicalTrackId),
              eq(canonicalTracks.userId, parsed.userId)
            )
          )
          .get();
        if (!ownerTrack) {
          throw new NotFoundError(
            `关联权威曲目不存在或无权访问: ${parsed.canonicalTrackId}`
          );
        }
      }

      this.db
        .insert(syncEvents)
        .values({
          id,
          userId: parsed.userId,
          canonicalTrackId: parsed.canonicalTrackId,
          sourcePlatform: parsed.sourcePlatform,
          targetPlatform: parsed.targetPlatform,
          resolutionStage: parsed.resolutionStage,
          status: parsed.status,
          reason: parsed.reason,
          modelProvider: parsed.modelProvider,
          modelId: parsed.modelId,
          inputTokens: parsed.inputTokens,
          outputTokens: parsed.outputTokens,
          latencyMs: parsed.latencyMs,
          createdAt
        })
        .run();

      const created = this.db
        .select()
        .from(syncEvents)
        .where(and(eq(syncEvents.id, id), eq(syncEvents.userId, parsed.userId)))
        .get();
      if (!created) {
        throw new NotFoundError(`同步事件记录失败: ${id}`);
      }
      return toSyncEvent(created);
    });

    return tx.immediate();
  }

  listSyncEvents(input: ListSyncEventsInput): PagedResult<SyncEvent> {
    const parsed = parseOrThrow(listSyncEventsInputSchema.safeParse(input));
    const whereClause = eq(syncEvents.userId, parsed.userId);

    const readSnapshot = this.sqlite.transaction(() => {
      const countRow = this.db
        .select({ count: sql<number>`COUNT(*)` })
        .from(syncEvents)
        .where(whereClause)
        .get();
      const total = Number(countRow?.count ?? 0);

      const joinedRows = this.db
        .select({
          event: syncEvents,
          trackTitle: canonicalTracks.title,
          trackArtist: canonicalTracks.artist
        })
        .from(syncEvents)
        .leftJoin(
          canonicalTracks,
          and(
            eq(syncEvents.canonicalTrackId, canonicalTracks.id),
            eq(canonicalTracks.userId, parsed.userId)
          )
        )
        .where(whereClause)
        .orderBy(desc(syncEvents.createdAt), syncEvents.id)
        .limit(parsed.limit)
        .offset(parsed.offset)
        .all();

      const missingTrackIds = Array.from(
        new Set(
          joinedRows
            .filter((r) => (!r.trackTitle || !r.trackArtist) && r.event.canonicalTrackId !== null)
            .map((r) => r.event.canonicalTrackId as string)
        )
      );

      const fallbackByTrackId = new Map<string, { title: string | null; artist: string | null }>();
      if (missingTrackIds.length > 0) {
        const sourceItems = this.db
          .select({
            canonicalTrackId: platformItems.canonicalTrackId,
            rawTitle: platformItems.rawTitle,
            rawArtist: platformItems.rawArtist
          })
          .from(platformItems)
          .where(
            and(
              eq(platformItems.userId, parsed.userId),
              eq(platformItems.role, 'source'),
              inArray(platformItems.canonicalTrackId, missingTrackIds)
            )
          )
          .all();

        for (const item of sourceItems) {
          if (!fallbackByTrackId.has(item.canonicalTrackId)) {
            fallbackByTrackId.set(item.canonicalTrackId, {
              title: item.rawTitle,
              artist: item.rawArtist
            });
          }
        }
      }

      return { total, joinedRows, fallbackByTrackId };
    });

    const { total, joinedRows, fallbackByTrackId } = readSnapshot.deferred();
    const rows = joinedRows.map(({ event, trackTitle, trackArtist }) => {
      const fallback = event.canonicalTrackId
        ? fallbackByTrackId.get(event.canonicalTrackId)
        : undefined;
      return toSyncEvent(event, {
        title: trackTitle ?? fallback?.title ?? null,
        artist: trackArtist ?? fallback?.artist ?? null
      });
    });

    return {
      items: rows,
      total,
      limit: parsed.limit,
      offset: parsed.offset
    };
  }

  saveAccount(input: SaveAccountInput): PlatformAccount {
    const parsed = parseOrThrow(saveAccountInputSchema.safeParse(input));
    const now = parsed.now ?? Date.now();
    const encryptedCredentials = this.cipher.encrypt(parsed.plaintextCredentials);

    const tx = this.sqlite.transaction(() => {
      const existing = this.db
        .select()
        .from(platformAccounts)
        .where(
          and(
            eq(platformAccounts.userId, parsed.userId),
            eq(platformAccounts.platform, parsed.platform)
          )
        )
        .get();

      let savedId: string;
      if (existing) {
        savedId = existing.id;
        this.db
          .update(platformAccounts)
          .set({
            status: parsed.status,
            encryptedCredentials,
            cursor: parsed.cursor ?? existing.cursor,
            lastVerifiedAt: parsed.lastVerifiedAt ?? existing.lastVerifiedAt,
            updatedAt: now
          })
          .where(
            and(
              eq(platformAccounts.id, existing.id),
              eq(platformAccounts.userId, parsed.userId)
            )
          )
          .run();
      } else {
        savedId = parsed.id ?? randomUUID();
        if (parsed.id) {
          const collision = this.db
            .select({ userId: platformAccounts.userId })
            .from(platformAccounts)
            .where(eq(platformAccounts.id, parsed.id))
            .get();
          if (collision && collision.userId !== parsed.userId) {
            throw new ConflictError(`账户主键已被占用: ${parsed.id}`);
          }
        }
        this.db
          .insert(platformAccounts)
          .values({
            id: savedId,
            userId: parsed.userId,
            platform: parsed.platform,
            status: parsed.status,
            encryptedCredentials,
            cursor: parsed.cursor,
            lastVerifiedAt: parsed.lastVerifiedAt,
            createdAt: now,
            updatedAt: now
          })
          .run();
      }

      const row = this.db
        .select()
        .from(platformAccounts)
        .where(
          and(
            eq(platformAccounts.id, savedId),
            eq(platformAccounts.userId, parsed.userId)
          )
        )
        .get();
      if (!row) {
        throw new NotFoundError(`平台账户保存失败: ${savedId}`);
      }
      return toPlatformAccount(row);
    });

    return tx.immediate();
  }

  /**
   * 换绑到不同账号身份时轮换绑定行主键：事务内删除旧 platform_accounts 行并以全新主键写入。
   * 保留游标与最近校验时间，绝不删除任何 canonical_tracks / 平台条目 / 目录映射；
   * 仅让 platform_items.target_account_id 的投递完成态与新账号对齐，避免旧 synced 假成功。
   */
  rebindAccountWithNewId(input: SaveAccountInput): PlatformAccount {
    const parsed = parseOrThrow(saveAccountInputSchema.safeParse(input));
    const now = parsed.now ?? Date.now();
    const encryptedCredentials = this.cipher.encrypt(parsed.plaintextCredentials);

    const tx = this.sqlite.transaction(() => {
      const existing = this.db
        .select()
        .from(platformAccounts)
        .where(
          and(
            eq(platformAccounts.userId, parsed.userId),
            eq(platformAccounts.platform, parsed.platform)
          )
        )
        .get();

      if (existing) {
        this.db
          .delete(platformAccounts)
          .where(
            and(
              eq(platformAccounts.id, existing.id),
              eq(platformAccounts.userId, parsed.userId)
            )
          )
          .run();
      }

      const savedId = randomUUID();
      this.db
        .insert(platformAccounts)
        .values({
          id: savedId,
          userId: parsed.userId,
          platform: parsed.platform,
          status: parsed.status,
          encryptedCredentials,
          cursor: parsed.cursor ?? existing?.cursor ?? null,
          lastVerifiedAt: parsed.lastVerifiedAt ?? existing?.lastVerifiedAt ?? null,
          createdAt: now,
          updatedAt: now
        })
        .run();

      const row = this.db
        .select()
        .from(platformAccounts)
        .where(
          and(
            eq(platformAccounts.id, savedId),
            eq(platformAccounts.userId, parsed.userId)
          )
        )
        .get();
      if (!row) {
        throw new NotFoundError(`平台账户保存失败: ${savedId}`);
      }
      return toPlatformAccount(row);
    });

    return tx.immediate();
  }

  /**
   * 条件过期标记：仅当账号行仍存在且与快照（id / updatedAt / 凭据）完全一致时才置为 expired。
   * 严禁重新插入已删除行，也严禁用旧凭据覆盖重连后的新凭据。
   */
  markAccountExpiredIfUnchanged(snapshot: DecryptedPlatformAccount): boolean {
    const now = Date.now();
    const tx = this.sqlite.transaction(() => {
      const row = this.db
        .select()
        .from(platformAccounts)
        .where(
          and(
            eq(platformAccounts.id, snapshot.id),
            eq(platformAccounts.userId, snapshot.userId),
            eq(platformAccounts.platform, snapshot.platform)
          )
        )
        .get();
      if (!row) {
        return false;
      }
      if (row.updatedAt !== snapshot.updatedAt) {
        return false;
      }
      let currentCredentials: string;
      try {
        currentCredentials = this.cipher.decrypt(row.encryptedCredentials);
      } catch {
        return false;
      }
      if (currentCredentials !== snapshot.credentials) {
        return false;
      }
      if (row.status === 'expired') {
        return true;
      }
      const updated = this.db
        .update(platformAccounts)
        .set({ status: 'expired', updatedAt: now })
        .where(
          and(
            eq(platformAccounts.id, snapshot.id),
            eq(platformAccounts.userId, snapshot.userId),
            eq(platformAccounts.platform, snapshot.platform),
            eq(platformAccounts.updatedAt, snapshot.updatedAt)
          )
        )
        .run();
      return updated.changes > 0;
    });
    return tx.immediate();
  }

  getAccount(userId: string, platform: PlatformId): DecryptedPlatformAccount | null {
    const row = this.db
      .select()
      .from(platformAccounts)
      .where(
        and(
          eq(platformAccounts.userId, userId),
          eq(platformAccounts.platform, platform)
        )
      )
      .get();
    if (!row) {
      return null;
    }
    const account = toPlatformAccount(row);
    const credentials = this.cipher.decrypt(account.encryptedCredentials);
    return {
      id: account.id,
      userId: account.userId,
      platform: account.platform,
      status: account.status,
      cursor: account.cursor,
      lastVerifiedAt: account.lastVerifiedAt,
      createdAt: account.createdAt,
      updatedAt: account.updatedAt,
      credentials
    };
  }

  listAccounts(userId: string): PlatformAccount[] {
    return this.db
      .select()
      .from(platformAccounts)
      .where(eq(platformAccounts.userId, userId))
      .all()
      .map(toPlatformAccount);
  }

  deleteAccount(userId: string, platform: PlatformId): boolean {
    const tx = this.sqlite.transaction(() => {
      const deleted = this.db
        .delete(platformAccounts)
        .where(
          and(
            eq(platformAccounts.userId, userId),
            eq(platformAccounts.platform, platform)
          )
        )
        .run();
      return deleted.changes > 0;
    });
    return tx.immediate();
  }

  getUserSettings(userId: string): UserSettings {
    const row = this.db
      .select()
      .from(userSettings)
      .where(eq(userSettings.userId, userId))
      .get();
    if (!row) {
      return {
        userId,
        autoSyncEnabled: true,
        aiFallbackEnabled: true,
        llmProvider: null,
        llmBaseUrl: null,
        llmModelId: null,
        hasLlmApiKey: false,
        llmApiKeyHint: null,
        spotifyClientId: null,
        neteaseBridgeUrl: null,
        updatedAt: 0
      };
    }
    let apiKeyHint: string | null = null;
    if (row.llmEncryptedApiKey) {
      try {
        apiKeyHint = formatApiKeyHint(this.cipher.decrypt(row.llmEncryptedApiKey));
      } catch {
        apiKeyHint = null;
      }
    }
    return {
      userId: row.userId,
      autoSyncEnabled: row.autoSyncEnabled !== 0,
      aiFallbackEnabled: row.aiFallbackEnabled !== 0,
      llmProvider: row.llmProvider ?? null,
      llmBaseUrl: row.llmBaseUrl ?? null,
      llmModelId: row.llmModelId ?? null,
      hasLlmApiKey: Boolean(row.llmEncryptedApiKey),
      llmApiKeyHint: apiKeyHint,
      spotifyClientId: row.spotifyClientId ?? null,
      neteaseBridgeUrl: row.neteaseBridgeUrl ?? null,
      updatedAt: row.updatedAt
    };
  }

  getDecryptedLlmSettings(userId: string): DecryptedLlmSettings {
    const row = this.db
      .select()
      .from(userSettings)
      .where(eq(userSettings.userId, userId))
      .get();
    if (!row) {
      return {
        provider: null,
        baseUrl: null,
        modelId: null,
        apiKey: null,
        hasApiKey: false,
        apiKeyHint: null,
        updatedAt: 0
      };
    }
    let apiKey: string | null = null;
    if (row.llmEncryptedApiKey) {
      try {
        apiKey = this.cipher.decrypt(row.llmEncryptedApiKey);
      } catch {
        apiKey = null;
      }
    }
    return {
      provider: row.llmProvider ?? null,
      baseUrl: row.llmBaseUrl ?? null,
      modelId: row.llmModelId ?? null,
      apiKey,
      hasApiKey: Boolean(apiKey),
      apiKeyHint: formatApiKeyHint(apiKey),
      updatedAt: row.updatedAt
    };
  }

  updateUserSettings(input: UpdateUserSettingsInput): UserSettings {
    const parsed = parseOrThrow(updateUserSettingsInputSchema.safeParse(input));
    const now = parsed.now ?? Date.now();

    const tx = this.sqlite.transaction(() => {
      const existing = this.db
        .select()
        .from(userSettings)
        .where(eq(userSettings.userId, parsed.userId))
        .get();

      const autoSyncEnabled =
        parsed.autoSyncEnabled !== undefined
          ? parsed.autoSyncEnabled
          : existing
            ? existing.autoSyncEnabled !== 0
            : true;
      const aiFallbackEnabled =
        parsed.aiFallbackEnabled !== undefined
          ? parsed.aiFallbackEnabled
          : existing
            ? existing.aiFallbackEnabled !== 0
            : true;
      const llmProvider =
        parsed.llmProvider !== undefined
          ? normalizeNullableSetting(parsed.llmProvider)
          : (existing?.llmProvider ?? null);
      const llmBaseUrl =
        parsed.llmBaseUrl !== undefined
          ? normalizeNullableSetting(parsed.llmBaseUrl)
          : (existing?.llmBaseUrl ?? null);
      const llmModelId =
        parsed.llmModelId !== undefined
          ? normalizeNullableSetting(parsed.llmModelId)
          : (existing?.llmModelId ?? null);
      const spotifyClientId =
        parsed.spotifyClientId !== undefined
          ? normalizeNullableSetting(parsed.spotifyClientId)
          : (existing?.spotifyClientId ?? null);
      const neteaseBridgeUrl =
        parsed.neteaseBridgeUrl !== undefined
          ? normalizeNullableSetting(parsed.neteaseBridgeUrl)
          : (existing?.neteaseBridgeUrl ?? null);

      let llmEncryptedApiKey: string | null = existing?.llmEncryptedApiKey ?? null;
      let plaintextKeyForHint: string | null = null;
      if (parsed.clearLlmApiKey === true || parsed.llmApiKey === null) {
        llmEncryptedApiKey = null;
      } else if (typeof parsed.llmApiKey === 'string' && parsed.llmApiKey.trim().length > 0) {
        const trimmedKey = parsed.llmApiKey.trim();
        llmEncryptedApiKey = this.cipher.encrypt(trimmedKey);
        plaintextKeyForHint = trimmedKey;
      } else if (llmEncryptedApiKey) {
        try {
          plaintextKeyForHint = this.cipher.decrypt(llmEncryptedApiKey);
        } catch {
          plaintextKeyForHint = null;
        }
      }

      if (existing) {
        this.db
          .update(userSettings)
          .set({
            autoSyncEnabled: autoSyncEnabled ? 1 : 0,
            aiFallbackEnabled: aiFallbackEnabled ? 1 : 0,
            llmProvider,
            llmBaseUrl,
            llmModelId,
            llmEncryptedApiKey,
            spotifyClientId,
            neteaseBridgeUrl,
            updatedAt: now
          })
          .where(eq(userSettings.userId, parsed.userId))
          .run();
      } else {
        this.db
          .insert(userSettings)
          .values({
            userId: parsed.userId,
            autoSyncEnabled: autoSyncEnabled ? 1 : 0,
            aiFallbackEnabled: aiFallbackEnabled ? 1 : 0,
            llmProvider,
            llmBaseUrl,
            llmModelId,
            llmEncryptedApiKey,
            spotifyClientId,
            neteaseBridgeUrl,
            updatedAt: now
          })
          .run();
      }

      return {
        userId: parsed.userId,
        autoSyncEnabled,
        aiFallbackEnabled,
        llmProvider,
        llmBaseUrl,
        llmModelId,
        hasLlmApiKey: Boolean(llmEncryptedApiKey),
        llmApiKeyHint: formatApiKeyHint(plaintextKeyForHint),
        spotifyClientId,
        neteaseBridgeUrl,
        updatedAt: now
      };
    });

    return tx.immediate();
  }

  close(): void {
    this.sqlite.close();
  }
}
