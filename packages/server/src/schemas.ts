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

export const qishuiRecoveryStrategySchema = z.enum(['reset_baseline', 'keep_progress']);

export const qishuiConnectRequestSchema = z
  .object({
    cookie: z
      .string()
      .refine(
        (raw) => !/[\r\n\0]/.test(raw),
        '凭证包含非法控制字符，请重新复制单行 Cookie 或 sessionid'
      )
      .transform((raw) => raw.trim().replace(/^cookie:\s*/i, '').trim())
      .refine((value) => value.length > 0, '请粘贴汽水音乐 Cookie 或 sessionid')
      .optional(),
    recoveryToken: z.string().trim().min(1, '确认令牌不能为空').optional(),
    recoveryStrategy: qishuiRecoveryStrategySchema.optional()
  })
  .refine(
    (data) => {
      const hasCookie = typeof data.cookie === 'string' && data.cookie.length > 0;
      const hasToken = typeof data.recoveryToken === 'string' && data.recoveryToken.length > 0;
      return hasCookie !== hasToken;
    },
    '请提供汽水音乐 Cookie/sessionid，或提供扫码确认令牌'
  )
  .refine(
    (data) => !data.recoveryToken || Boolean(data.recoveryStrategy),
    '使用确认令牌恢复时必须指定恢复策略'
  );

function isValidRealPastOrTodayDate(dateStr: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr);
  if (!match) {
    return false;
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (
    !Number.isInteger(year) ||
    !Number.isInteger(month) ||
    !Number.isInteger(day) ||
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > 31
  ) {
    return false;
  }
  const dt = new Date(Date.UTC(year, month - 1, day));
  if (
    dt.getUTCFullYear() !== year ||
    dt.getUTCMonth() + 1 !== month ||
    dt.getUTCDate() !== day
  ) {
    return false;
  }
  const todayUtc = new Date().toISOString().slice(0, 10);
  return dateStr <= todayUtc;
}

export const qishuiImportHistorySchema = z
  .object({
    page: z.number().int().min(1).max(500).default(1),
    pageSize: z.number().int().min(1).max(100).default(50),
    cursor: z.string().trim().min(1).nullable().optional(),
    importSessionId: z.string().trim().min(1).max(128).nullable().optional(),
    targetPlatform: platformIdSchema.optional(),
    range: z.enum(['3m', '1y', 'all', 'since']).optional(),
    since: z
      .string()
      .trim()
      .refine(
        (val) => /^\d{4}-\d{2}-\d{2}$/.test(val),
        '起始日期格式应为 YYYY-MM-DD'
      )
      .refine(
        (val) => isValidRealPastOrTodayDate(val),
        '起始日期不存在或晚于今天，请重新选择'
      )
      .optional(),
    sinceTimestamp: z.number().int().nonnegative().nullable().optional(),
    limit: z.number().int().min(1).max(200).optional(),
    dryRun: z.boolean().optional(),
    allowAgentFallback: z.boolean().optional(),
    maxAgentTurns: z.number().int().min(1).max(10).optional()
  })
  .refine(
    (data) =>
      data.range !== 'since' ||
      Boolean(data.since) ||
      (data.sinceTimestamp !== undefined && data.sinceTimestamp !== null),
    {
      message: '选择从指定日期起时必须提供起始日期',
      path: ['since']
    }
  );

export const targetSearchParamsSchema = z.object({
  platform: nonEmptyText
});

export const targetSearchQuerySchema = z.object({
  q: z.string().trim().min(1, '搜索关键词不能为空').max(200),
  limit: z.coerce.number().int().min(1).max(25).default(10)
});

export const patchSettingsRequestSchema = z.object({
  autoSyncEnabled: z.boolean().optional(),
  aiFallbackEnabled: z.boolean().optional(),
  spotifyClientId: z.string().trim().nullable().optional(),
  neteaseBridgeUrl: z
    .string()
    .trim()
    .refine(
      (value) => value === '' || /^https?:\/\/.+/.test(value),
      '网易云桥接地址必须以 http:// 或 https:// 开头'
    )
    .nullable()
    .optional()
});

export const patchLlmSettingsRequestSchema = z.object({
  provider: z.string().trim().min(1, '请选择服务类型'),
  baseUrl: z
    .string()
    .trim()
    .refine(
      (value) => value === '' || /^https?:\/\/.+/.test(value),
      '接口地址必须以 http:// 或 https:// 开头'
    )
    .nullable()
    .optional(),
  modelId: z.string().trim().min(1, '模型名称不能为空'),
  apiKey: z.string().optional(),
  clearApiKey: z.boolean().optional()
});

export const testLlmSettingsRequestSchema = z.object({
  provider: z.string().trim().min(1).optional(),
  baseUrl: z
    .string()
    .trim()
    .refine(
      (value) => value === '' || /^https?:\/\/.+/.test(value),
      '接口地址必须以 http:// 或 https:// 开头'
    )
    .nullable()
    .optional(),
  modelId: z.string().trim().min(1).optional(),
  apiKey: z.string().optional()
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

export const qqConnectRequestSchema = z
  .object({
    cookie: z.string().trim().min(1).optional(),
    uin: z.string().trim().min(1).optional(),
    qmKeyst: z.string().trim().min(1).optional(),
    nickname: z.string().trim().min(1).optional()
  })
  .refine(
    (data) =>
      (typeof data.cookie === 'string' && data.cookie.length > 0) ||
      (typeof data.uin === 'string' &&
        data.uin.length > 0 &&
        typeof data.qmKeyst === 'string' &&
        data.qmKeyst.length > 0),
    '必须提供 cookie，或同时提供 uin 与 qmKeyst'
  );

export const qqImportHistorySchema = z.object({
  offset: z.number().int().min(0).optional(),
  limit: z.number().int().min(1).max(200).optional(),
  page: z.number().int().min(1).max(500).default(1),
  pageSize: z.number().int().min(1).max(100).default(50),
  cursor: z.string().trim().min(1).nullable().optional(),
  importSessionId: z.string().trim().min(1).max(128).nullable().optional(),
  range: z.enum(['3m', '1y', 'all', 'since']).optional(),
  since: z
    .string()
    .trim()
    .refine(
      (val) => /^\d{4}-\d{2}-\d{2}$/.test(val),
      '起始日期格式应为 YYYY-MM-DD'
    )
    .refine(
      (val) => isValidRealPastOrTodayDate(val),
      '起始日期不存在或晚于今天，请重新选择'
    )
    .optional(),
  sinceTimestamp: z.number().int().nonnegative().nullable().optional(),
  targetPlatform: platformIdSchema.optional(),
  dryRun: z.boolean().optional(),
  allowAgentFallback: z.boolean().optional(),
  maxAgentTurns: z.number().int().min(1).max(10).optional()
});

export const neteaseQrStartRequestSchema = z.object({
  bridgeBaseUrl: z
    .string()
    .trim()
    .refine(
      (value) => value === '' || /^https?:\/\/.+/.test(value),
      '网易云桥接地址必须以 http:// 或 https:// 开头'
    )
    .nullable()
    .optional()
});

export const neteaseConnectRequestSchema = z.object({
  cookie: nonEmptyText,
  bridgeBaseUrl: z
    .string()
    .trim()
    .refine(
      (value) => value === '' || /^https?:\/\/.+/.test(value),
      '网易云桥接地址必须以 http:// 或 https:// 开头'
    )
    .nullable()
    .optional(),
  likedPlaylistId: z.string().trim().min(1).nullable().optional()
});

export const neteaseImportHistorySchema = z.object({
  page: z.number().int().min(1).max(500).default(1),
  pageSize: z.number().int().min(1).max(100).default(50),
  cursor: z.string().trim().min(1).nullable().optional(),
  importSessionId: z.string().trim().min(1).max(128).nullable().optional(),
  range: z.enum(['3m', '1y', 'all', 'since']).optional(),
  since: z
    .string()
    .trim()
    .refine(
      (val) => /^\d{4}-\d{2}-\d{2}$/.test(val),
      '起始日期格式应为 YYYY-MM-DD'
    )
    .refine(
      (val) => isValidRealPastOrTodayDate(val),
      '起始日期不存在或晚于今天，请重新选择'
    )
    .optional(),
  sinceTimestamp: z.number().int().nonnegative().nullable().optional(),
  limit: z.number().int().min(1).max(200).optional(),
  targetPlatform: platformIdSchema.optional(),
  dryRun: z.boolean().optional(),
  allowAgentFallback: z.boolean().optional(),
  maxAgentTurns: z.number().int().min(1).max(10).optional()
});

const spotifyMarketSchema = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^[A-Z]{2}$/, 'market 必须是两位字母国家/地区码（如 US、HK、JP）');

export const spotifyOauthStartRequestSchema = z.object({
  clientId: nonEmptyText.optional(),
  clientSecret: nonEmptyText.optional(),
  redirectUri: httpUrlSchema.optional(),
  market: spotifyMarketSchema.optional(),
  scope: z.string().trim().min(1).optional(),
  showDialog: z.boolean().optional(),
  apiBaseUrl: httpUrlSchema.optional(),
  accountsBaseUrl: httpUrlSchema.optional()
});

export const spotifyOauthCallbackRequestSchema = z.object({
  state: nonEmptyText,
  code: nonEmptyText
});

export const spotifyConnectRequestSchema = z.object({
  clientId: nonEmptyText,
  clientSecret: nonEmptyText.optional(),
  accessToken: nonEmptyText,
  refreshToken: nonEmptyText,
  expiresAt: z.number().int().nonnegative('expiresAt 必须为非负整数毫秒时间戳'),
  market: spotifyMarketSchema.optional(),
  apiBaseUrl: httpUrlSchema.optional(),
  accountsBaseUrl: httpUrlSchema.optional()
});

export const authLoginRequestSchema = z.object({
  password: z.string().min(1, '口令不能为空')
});
