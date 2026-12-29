import { z } from 'zod';
import { ValidationError } from '../../../core/src/index.js';

export const DEFAULT_SPOTIFY_API_BASE_URL = 'https://api.spotify.com';
export const DEFAULT_SPOTIFY_ACCOUNTS_BASE_URL = 'https://accounts.spotify.com';
export const DEFAULT_SPOTIFY_SCOPE = 'user-library-modify user-library-read';
export const DEFAULT_SPOTIFY_REFRESH_LEEWAY_MS = 60_000;

const httpUrlSchema = z
  .string()
  .trim()
  .url('必须是合法的 URL')
  .refine(
    (value) => value.startsWith('https://') || value.startsWith('http://'),
    '仅支持 http 或 https 协议'
  );

/**
 * Spotify 市场代码校验：合法的两字母 ISO 国家/地区码（统一转为大写）。
 */
export const spotifyMarketSchema = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^[A-Z]{2}$/, 'market 必须是两位字母国家/地区码（如 US、HK、JP）');

/**
 * Spotify OAuth2 凭据结构（经 SecretCipher 加密后存于 platform_accounts）。
 * 支持 PKCE 公开客户端（无 clientSecret）与机密客户端（含 clientSecret）。
 */
export const spotifyCredentialsSchema = z.object({
  clientId: z.string().trim().min(1, 'clientId 不能为空'),
  clientSecret: z.string().trim().min(1, 'clientSecret 不能为空').optional(),
  accessToken: z.string().trim().min(1, 'accessToken 不能为空'),
  refreshToken: z.string().trim().min(1, 'refreshToken 不能为空'),
  expiresAt: z.number().int().nonnegative('expiresAt 必须为非负整数毫秒时间戳'),
  market: spotifyMarketSchema.optional(),
  apiBaseUrl: httpUrlSchema.optional(),
  accountsBaseUrl: httpUrlSchema.optional(),
  /**
   * 去敏后的目标账号身份摘要（由服务端写入）。
   * 用于识别「同平台换绑到不同账号」并在事务内轮换绑定行主键，避免旧 synced 状态假成功跳过新账号。
   * 同账号刷新 accessToken/refreshToken 时该摘要保持不变。
   */
  platformAccountIdentity: z.string().trim().min(1).optional()
});

export type SpotifyCredentials = z.infer<typeof spotifyCredentialsSchema>;

/**
 * Spotify 适配器运行时请求上下文。
 */
export interface SpotifyRequestContext {
  clientId: string;
  clientSecret?: string;
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
  market?: string;
  apiBaseUrl: string;
  accountsBaseUrl: string;
  /** 去敏后的目标账号身份摘要（透传保留，保证令牌轮换后仍能识别同账号）。 */
  platformAccountIdentity?: string;
}

function stripTrailingSlash(url: string): string {
  return url.replace(/\/+$/, '');
}

/**
 * 将 Spotify 凭据序列化为可加密落盘的 JSON 字符串。
 */
export function serializeSpotifyCredentials(credentials: SpotifyCredentials): string {
  const payload: Record<string, string | number> = {
    clientId: credentials.clientId,
    accessToken: credentials.accessToken,
    refreshToken: credentials.refreshToken,
    expiresAt: credentials.expiresAt
  };
  if (credentials.clientSecret !== undefined) {
    payload['clientSecret'] = credentials.clientSecret;
  }
  if (credentials.market !== undefined) {
    payload['market'] = credentials.market;
  }
  if (credentials.apiBaseUrl !== undefined) {
    payload['apiBaseUrl'] = stripTrailingSlash(credentials.apiBaseUrl);
  }
  if (credentials.accountsBaseUrl !== undefined) {
    payload['accountsBaseUrl'] = stripTrailingSlash(credentials.accountsBaseUrl);
  }
  if (credentials.platformAccountIdentity !== undefined) {
    payload['platformAccountIdentity'] = credentials.platformAccountIdentity;
  }
  return JSON.stringify(payload);
}

/**
 * 从 platform_accounts.credentials JSON 字符串安全解析 Spotify OAuth2 凭据。
 * 错误消息严格脱敏，绝不包含原始凭据文本或任何 token/secret。
 */
export function parseSpotifyCredentials(
  rawCredentials: string,
  defaults?: {
    apiBaseUrl?: string;
    accountsBaseUrl?: string;
  }
): SpotifyRequestContext {
  let decoded: unknown;
  try {
    decoded = JSON.parse(rawCredentials);
  } catch {
    throw new ValidationError('Spotify 凭据格式无效（无法解析 JSON）');
  }

  const parsed = spotifyCredentialsSchema.safeParse(decoded);
  if (!parsed.success) {
    const fields = parsed.error.issues
      .map((issue) => issue.path.join('.') || 'credentials')
      .join(', ');
    throw new ValidationError(`Spotify 凭据字段校验失败: ${fields}`);
  }

  const ctx: SpotifyRequestContext = {
    clientId: parsed.data.clientId,
    accessToken: parsed.data.accessToken,
    refreshToken: parsed.data.refreshToken,
    expiresAt: parsed.data.expiresAt,
    apiBaseUrl: stripTrailingSlash(
      parsed.data.apiBaseUrl ?? defaults?.apiBaseUrl ?? DEFAULT_SPOTIFY_API_BASE_URL
    ),
    accountsBaseUrl: stripTrailingSlash(
      parsed.data.accountsBaseUrl ??
        defaults?.accountsBaseUrl ??
        DEFAULT_SPOTIFY_ACCOUNTS_BASE_URL
    )
  };
  if (parsed.data.clientSecret !== undefined) {
    ctx.clientSecret = parsed.data.clientSecret;
  }
  if (parsed.data.market !== undefined) {
    ctx.market = parsed.data.market;
  }
  if (parsed.data.platformAccountIdentity !== undefined) {
    ctx.platformAccountIdentity = parsed.data.platformAccountIdentity;
  }
  return ctx;
}
