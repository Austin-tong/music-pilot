import { z } from 'zod';
import {
  platformIdSchema,
  syncStatusSchema,
  variantKindSchema
} from '../../core/src/index.js';

const nonEmptyText = z.string().trim().min(1);

const strictIsrcSchema = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^[A-Z]{2}[A-Z0-9]{3}\d{7}$/, 'ISRC 格式不合法（应为 12 位字母数字）');

export const sourceTrackCandidateSchema = z.object({
  platform: platformIdSchema,
  platformTrackId: nonEmptyText,
  title: nonEmptyText,
  artist: nonEmptyText,
  album: z.string().trim().min(1).nullable().optional().transform((v) => v ?? null),
  isrc: strictIsrcSchema.nullable().optional().transform((v) => v ?? null),
  durationMs: z.number().int().nonnegative().nullable().optional().transform((v) => v ?? null),
  url: z.string().trim().min(1).nullable().optional().transform((v) => v ?? null),
  hintVariantKind: variantKindSchema.optional()
});

export const ingestRequestSchema = z.object({
  targetPlatform: platformIdSchema,
  items: z.array(sourceTrackCandidateSchema).min(1).max(200),
  dryRun: z.boolean().optional(),
  allowAgentFallback: z.boolean().optional(),
  maxAgentTurns: z.number().int().min(1).max(10).optional()
});

export const tracksQueryParamsSchema = z.object({
  keyword: z.string().trim().optional(),
  status: syncStatusSchema.optional(),
  variantOnly: z
    .enum(['true', 'false'])
    .optional()
    .transform((v) => (v === undefined ? undefined : v === 'true')),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  offset: z.coerce.number().int().min(0).default(0)
});

export const paginationQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(50),
  offset: z.coerce.number().int().min(0).default(0)
});

export const trackIdParamsSchema = z.object({
  id: nonEmptyText
});

export const rebindRequestSchema = z.object({
  targetPlatform: platformIdSchema,
  targetCatalogId: nonEmptyText,
  rawTitle: z.string().trim().min(1).optional(),
  rawArtist: z.string().trim().min(1).optional(),
  rawAlbum: z.string().trim().min(1).nullable().optional(),
  rawUrl: z.string().trim().min(1).nullable().optional(),
  matchReason: z.string().trim().min(1).nullable().optional()
});

export const retryRequestSchema = z.object({
  targetPlatform: platformIdSchema,
  allowAgentFallback: z.boolean().optional(),
  maxAgentTurns: z.number().int().min(1).max(10).optional()
});

export const syncRunRequestSchema = z.object({
  sourcePlatform: platformIdSchema.optional(),
  targetPlatform: platformIdSchema.optional(),
  dryRun: z.boolean().optional(),
  allowAgentFallback: z.boolean().optional(),
  maxAgentTurns: z.number().int().min(1).max(10).optional()
});

export const qrSessionIdParamsSchema = z.object({
  sessionId: nonEmptyText
});

export const qishuiImportHistorySchema = z.object({
  page: z.number().int().min(1).max(500).default(1),
  pageSize: z.number().int().min(1).max(100).default(50),
  cursor: z.string().trim().min(1).nullable().optional(),
  targetPlatform: platformIdSchema.optional(),
  range: z.enum(['3m', '1y', 'all']).optional(),
  sinceTimestamp: z.number().int().nonnegative().nullable().optional(),
  limit: z.number().int().min(1).max(200).optional(),
  dryRun: z.boolean().optional(),
  allowAgentFallback: z.boolean().optional(),
  maxAgentTurns: z.number().int().min(1).max(10).optional()
});

export const targetSearchParamsSchema = z.object({
  platform: nonEmptyText
});

export const targetSearchQuerySchema = z.object({
  q: z.string().trim().min(1, '搜索关键词不能为空').max(200),
  limit: z.coerce.number().int().min(1).max(25).default(10)
});

export const patchSettingsRequestSchema = z.object({
  autoSyncEnabled: z.boolean().optional(),
  aiFallbackEnabled: z.boolean().optional()
});

const httpUrlSchema = z
  .string()
  .trim()
  .url('必须是合法的 URL')
  .refine(
    (value) => value.startsWith('https://') || value.startsWith('http://'),
    '仅支持 http 或 https 协议'
  );

export const appleMusicConnectRequestSchema = z.object({
  developerToken: nonEmptyText,
  mediaUserToken: nonEmptyText,
  storefront: z
    .string()
    .trim()
    .toLowerCase()
    .regex(/^[a-z]{2}$/, 'storefront 必须是两位字母区域码（如 cn、us、hk、jp）')
    .default('cn'),
  origin: httpUrlSchema.optional(),
  apiBaseUrl: httpUrlSchema.optional()
});

export const authLoginRequestSchema = z.object({
  password: z.string().min(1, '口令不能为空')
});
