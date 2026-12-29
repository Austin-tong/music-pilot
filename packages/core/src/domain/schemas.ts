import { z } from 'zod';

/**
 * 统一边界校验 Schema（对外写操作必须经由 Zod 校验）。
 */

export const platformIdSchema = z.enum([
  'qishui',
  'netease',
  'qq',
  'apple_music',
  'spotify'
]);

export const platformItemRoleSchema = z.enum(['source', 'target']);

export const variantKindSchema = z.enum([
  'original',
  'cover',
  'live',
  'instrumental',
  'remix',
  'unofficial_clip'
]);

export const syncStatusSchema = z.enum([
  'pending',
  'synced',
  'unavailable',
  'failed',
  'suppressed'
]);

export const resolutionStageSchema = z.enum([
  'cache',
  'deterministic',
  'agent'
]);

export const accountStatusSchema = z.enum([
  'connected',
  'expired',
  'error',
  'disconnected'
]);

const nonEmptyText = z.string().trim().min(1);
const nullableText = z
  .string()
  .trim()
  .min(1)
  .nullable()
  .optional()
  .transform((value) => value ?? null);

export const upsertCanonicalTrackInputSchema = z.object({
  id: z.string().uuid().optional(),
  userId: nonEmptyText,
  isrc: z
    .string()
    .trim()
    .toUpperCase()
    .regex(/^[A-Z]{2}[A-Z0-9]{3}\d{7}$/, 'ISRC 格式不合法（应为 12 位字母数字）')
    .nullable()
    .optional()
    .transform((value) => value ?? null),
  title: nonEmptyText,
  artist: nonEmptyText,
  album: nullableText,
  releaseYear: z.number().int().min(1900).max(2100).nullable().optional().transform((value) => value ?? null),
  artworkUrl: nullableText,
  variantKind: variantKindSchema.optional(),
  now: z.number().int().nonnegative().optional()
});

export const linkPlatformItemInputSchema = z.object({
  id: z.string().uuid().optional(),
  userId: nonEmptyText,
  canonicalTrackId: nonEmptyText,
  platform: platformIdSchema,
  role: platformItemRoleSchema,
  platformTrackId: nonEmptyText,
  rawTitle: nonEmptyText,
  rawArtist: nonEmptyText,
  rawAlbum: nullableText,
  rawUrl: nullableText,
  variantKind: variantKindSchema.default('original'),
  syncStatus: syncStatusSchema.default('pending'),
  matchReason: nullableText,
  /** 目标条目投递时绑定的目标账号行主键；来源条目与历史数据为 null。 */
  targetAccountId: nullableText,
  now: z.number().int().nonnegative().optional()
});

export const rebindTargetItemInputSchema = z.object({
  userId: nonEmptyText,
  canonicalTrackId: nonEmptyText,
  platform: platformIdSchema,
  newPlatformTrackId: nonEmptyText,
  rawTitle: nonEmptyText,
  rawArtist: nonEmptyText,
  rawAlbum: nullableText,
  rawUrl: nullableText,
  matchReason: nullableText,
  variantKind: variantKindSchema.optional(),
  /** 换绑投递时绑定的目标账号行主键；缺省表示保留原值。 */
  targetAccountId: nullableText,
  syncStatus: syncStatusSchema.default('synced'),
  now: z.number().int().nonnegative().optional()
});

export const recordSyncEventInputSchema = z.object({
  id: z.string().uuid().optional(),
  userId: nonEmptyText,
  canonicalTrackId: nonEmptyText.nullable().optional().transform((value) => value ?? null),
  sourcePlatform: platformIdSchema,
  targetPlatform: platformIdSchema.nullable().optional().transform((value) => value ?? null),
  resolutionStage: resolutionStageSchema,
  status: syncStatusSchema,
  reason: nullableText,
  modelProvider: nullableText,
  modelId: nullableText,
  inputTokens: z.number().int().nonnegative().default(0),
  outputTokens: z.number().int().nonnegative().default(0),
  latencyMs: z.number().int().nonnegative().default(0),
  createdAt: z.number().int().nonnegative().optional()
});

export const saveAccountInputSchema = z.object({
  id: z.string().uuid().optional(),
  userId: nonEmptyText,
  platform: platformIdSchema,
  status: accountStatusSchema,
  plaintextCredentials: z.string().min(1),
  cursor: nullableText,
  lastVerifiedAt: z.number().int().nonnegative().nullable().optional().transform((value) => value ?? null),
  now: z.number().int().nonnegative().optional()
});

export const trackQuerySchema = z.object({
  userId: nonEmptyText,
  keyword: z.string().trim().optional(),
  status: syncStatusSchema.optional(),
  variantOnly: z.boolean().optional(),
  limit: z.number().int().min(1).max(200).default(50),
  offset: z.number().int().min(0).default(0)
});

export const listSyncEventsInputSchema = z.object({
  userId: nonEmptyText,
  limit: z.number().int().min(1).max(200).default(50),
  offset: z.number().int().min(0).default(0)
});

export const updateUserSettingsInputSchema = z.object({
  userId: nonEmptyText,
  autoSyncEnabled: z.boolean().optional(),
  aiFallbackEnabled: z.boolean().optional(),
  llmProvider: z.string().trim().nullable().optional(),
  llmBaseUrl: z.string().trim().nullable().optional(),
  llmModelId: z.string().trim().nullable().optional(),
  llmApiKey: z.string().nullable().optional(),
  clearLlmApiKey: z.boolean().optional(),
  spotifyClientId: z.string().trim().nullable().optional(),
  neteaseBridgeUrl: z.string().trim().nullable().optional(),
  now: z.number().int().nonnegative().optional()
});
