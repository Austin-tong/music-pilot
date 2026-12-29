import { sql } from 'drizzle-orm';
import {
  foreignKey,
  index,
  integer,
  sqliteTable,
  text,
  uniqueIndex
} from 'drizzle-orm/sqlite-core';

/**
 * SQLite 存储 Schema（仅限 packages/core/src/storage/sqlite/ 内部使用）。
 * 全表携带 user_id，主键采用应用层 UUID 文本，时间戳采用整数毫秒。
 */

export const canonicalTracks = sqliteTable(
  'canonical_tracks',
  {
    id: text('id').primaryKey(),
    userId: text('user_id').notNull(),
    isrc: text('isrc'),
    title: text('title').notNull(),
    artist: text('artist').notNull(),
    album: text('album'),
    releaseYear: integer('release_year'),
    artworkUrl: text('artwork_url'),
    variantKind: text('variant_kind').notNull(),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
    deletedAt: integer('deleted_at')
  },
  (table) => [
    uniqueIndex('idx_canonical_tracks_user_isrc')
      .on(table.userId, table.isrc)
      .where(sql`${table.isrc} IS NOT NULL`),
    index('idx_canonical_tracks_user_updated').on(table.userId, table.updatedAt),
    index('idx_canonical_tracks_user_title').on(table.userId, table.title),
    index('idx_canonical_tracks_user_artist').on(table.userId, table.artist)
  ]
);

export const platformItems = sqliteTable(
  'platform_items',
  {
    id: text('id').primaryKey(),
    userId: text('user_id').notNull(),
    canonicalTrackId: text('canonical_track_id').notNull(),
    platform: text('platform').notNull(),
    role: text('role').notNull(),
    platformTrackId: text('platform_track_id').notNull(),
    rawTitle: text('raw_title').notNull(),
    rawArtist: text('raw_artist').notNull(),
    rawAlbum: text('raw_album'),
    rawUrl: text('raw_url'),
    variantKind: text('variant_kind').notNull(),
    syncStatus: text('sync_status').notNull(),
    matchReason: text('match_reason'),
    /** 目标条目投递完成时绑定的目标账号行主键（nullable，历史数据与来源条目为 NULL）。 */
    targetAccountId: text('target_account_id'),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull()
  },
  (table) => [
    foreignKey({
      columns: [table.canonicalTrackId],
      foreignColumns: [canonicalTracks.id],
      name: 'fk_platform_items_canonical_track'
    }),
    uniqueIndex('idx_platform_items_unique').on(
      table.userId,
      table.platform,
      table.role,
      table.platformTrackId
    ),
    index('idx_platform_items_user_canonical').on(
      table.userId,
      table.canonicalTrackId,
      table.role,
      table.syncStatus
    ),
    index('idx_platform_items_user_role_status').on(
      table.userId,
      table.role,
      table.syncStatus
    )
  ]
);

export const syncEvents = sqliteTable(
  'sync_events',
  {
    id: text('id').primaryKey(),
    userId: text('user_id').notNull(),
    canonicalTrackId: text('canonical_track_id'),
    sourcePlatform: text('source_platform').notNull(),
    targetPlatform: text('target_platform'),
    resolutionStage: text('resolution_stage').notNull(),
    status: text('status').notNull(),
    reason: text('reason'),
    modelProvider: text('model_provider'),
    modelId: text('model_id'),
    inputTokens: integer('input_tokens').notNull().default(0),
    outputTokens: integer('output_tokens').notNull().default(0),
    latencyMs: integer('latency_ms').notNull().default(0),
    createdAt: integer('created_at').notNull()
  },
  (table) => [
    foreignKey({
      columns: [table.canonicalTrackId],
      foreignColumns: [canonicalTracks.id],
      name: 'fk_sync_events_canonical_track'
    }),
    index('idx_sync_events_user_created').on(table.userId, table.createdAt),
    index('idx_sync_events_user_canonical').on(
      table.userId,
      table.canonicalTrackId,
      table.createdAt
    )
  ]
);

export const platformAccounts = sqliteTable(
  'platform_accounts',
  {
    id: text('id').primaryKey(),
    userId: text('user_id').notNull(),
    platform: text('platform').notNull(),
    status: text('status').notNull(),
    encryptedCredentials: text('encrypted_credentials').notNull(),
    cursor: text('cursor'),
    lastVerifiedAt: integer('last_verified_at'),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull()
  },
  (table) => [
    uniqueIndex('idx_platform_accounts_user_platform').on(
      table.userId,
      table.platform
    )
  ]
);

export const entitlements = sqliteTable('entitlements', {
  userId: text('user_id').primaryKey(),
  tier: text('tier').notNull(),
  monthlySyncLimit: integer('monthly_sync_limit'),
  updatedAt: integer('updated_at').notNull()
});

export const userSettings = sqliteTable('user_settings', {
  userId: text('user_id').primaryKey(),
  autoSyncEnabled: integer('auto_sync_enabled').notNull().default(1),
  aiFallbackEnabled: integer('ai_fallback_enabled').notNull().default(1),
  llmProvider: text('llm_provider'),
  llmBaseUrl: text('llm_base_url'),
  llmModelId: text('llm_model_id'),
  llmEncryptedApiKey: text('llm_encrypted_api_key'),
  spotifyClientId: text('spotify_client_id'),
  neteaseBridgeUrl: text('netease_bridge_url'),
  updatedAt: integer('updated_at').notNull()
});
