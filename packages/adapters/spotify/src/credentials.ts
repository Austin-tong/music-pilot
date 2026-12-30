import { z } from 'zod';
import { ValidationError } from '../../../core/src/index.js';

export const DEFAULT_SPOTIFY_API_BASE_URL = 'https://api.spotify.com';
export const DEFAULT_SPOTIFY_ACCOUNTS_BASE_URL = 'https://accounts.spotify.com';
export const DEFAULT_SPOTIFY_SCOPE = 'user-library-modify user-library-read';
export const DEFAULT_SPOTIFY_REFRESH_LEEWAY_MS = 60_000;

/** Spotify 凭据鉴权模式：oauth 为开发者应用 OAuth2 PKCE；web_session 为一键网页登录捕获的官方 Web Player 会话。 */
export const SPOTIFY_AUTH_MODE_OAUTH = 'oauth';
export const SPOTIFY_AUTH_MODE_WEB_SESSION = 'web_session';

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
 *
 * `authMode` 为可选字段且恒为 "oauth"：旧版本加密落盘的数据不含该键，
 * 解析时默认按 OAuth2 处理，100% 向后兼容。
 */
export const spotifyCredentialsSchema = z.object({
  authMode: z.literal(SPOTIFY_AUTH_MODE_OAUTH).optional(),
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
 * Spotify 网页登录会话凭据结构（「一键打开网页登录」主路径）。
 *
 * 由官方 Web Player（open.spotify.com）在真实浏览器中签发：
 * - `accessToken`：Web Player 使用的 Bearer 令牌（等价于 OAuth2 的 user-library-* 作用域能力）。
 * - `expiresAt`：毫秒时间戳；到期后由无头持久化浏览器自动续期（免疫 TOTP 密钥轮换）。
 * - `clientToken`：Web Player 附带的应用级令牌，可选。
 * - `spDc`：已登录 Cookie（可选，加密保存，仅用于无头续期时判定登录态是否仍在）。
 * - `platformAccountIdentity`：来自 GET /v1/me 的去敏账号摘要。
 *
 * 全部字段随 platform_accounts.credentials 一起经 SecretCipher 加密落盘，
 * 解析与错误消息严格脱敏，绝不进入日志或异常文本。
 */
export const spotifyWebSessionCredentialsSchema = z.object({
  authMode: z.literal(SPOTIFY_AUTH_MODE_WEB_SESSION),
  accessToken: z.string().trim().min(1, 'accessToken 不能为空'),
  expiresAt: z.number().int().nonnegative('expiresAt 必须为非负整数毫秒时间戳'),
  clientToken: z.string().trim().min(1, 'clientToken 不能为空').optional(),
  spDc: z.string().trim().min(1, 'spDc 不能为空').optional(),
  market: spotifyMarketSchema.optional(),
  apiBaseUrl: httpUrlSchema.optional(),
  /** Web Player 请求头元数据（非密钥），用于 Pathfinder 通道保持与官方网页一致。 */
  appPlatform: z.string().trim().min(1).optional(),
  /** Web Player 版本元数据（非密钥）。 */
  spotifyAppVersion: z.string().trim().min(1).optional(),
  /** 动态捕获的 Pathfinder persistedQuery 哈希映射（抗哈希轮换）。 */
  pathfinderHashes: z.record(z.string(), z.string().trim().min(1)).optional(),
  /**
   * 去敏后的目标账号身份摘要（由服务端写入）。
   */
  platformAccountIdentity: z.string().trim().min(1).optional()
});

export type SpotifyWebSessionCredentials = z.infer<
  typeof spotifyWebSessionCredentialsSchema
>;

/** 双模式凭据联合：解析时按 `authMode` 字段判别，缺省一律视为 OAuth2。 */
export type SpotifyAnyCredentials = SpotifyCredentials | SpotifyWebSessionCredentials;

/**
 * Spotify 适配器运行时请求上下文（OAuth2 模式）。
 */
export interface SpotifyRequestContext {
  authMode?: typeof SPOTIFY_AUTH_MODE_OAUTH;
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

/**
 * Spotify 适配器运行时请求上下文（网页登录会话模式）。
 */
export interface SpotifyWebSessionRequestContext {
  authMode: typeof SPOTIFY_AUTH_MODE_WEB_SESSION;
  accessToken: string;
  expiresAt: number;
  /** Web Player 应用级令牌：存在时请求附带 client-token 头。 */
  clientToken?: string;
  /** 已登录 Cookie（仅用于无头续期判定登录态，不随请求发送）。 */
  spDc?: string;
  market?: string;
  apiBaseUrl: string;
  /** Web Player 请求头元数据（非密钥）。 */
  appPlatform?: string;
  /** Web Player 版本元数据（非密钥）。 */
  spotifyAppVersion?: string;
  /** 动态捕获的 Pathfinder persistedQuery 哈希映射。 */
  pathfinderHashes?: Record<string, string>;
  /** 去敏后的目标账号身份摘要（透传保留，保证令牌轮换后仍能识别同账号）。 */
  platformAccountIdentity?: string;
}

/** 协议层与适配器层统一接受的上下文联合。 */
export type SpotifyAnyRequestContext =
  | SpotifyRequestContext
  | SpotifyWebSessionRequestContext;

export function isSpotifyWebSessionContext(
  ctx: SpotifyAnyRequestContext
): ctx is SpotifyWebSessionRequestContext {
  return ctx.authMode === SPOTIFY_AUTH_MODE_WEB_SESSION;
}

export function isSpotifyWebSessionCredentials(
  credentials: SpotifyAnyCredentials
): credentials is SpotifyWebSessionCredentials {
  return credentials.authMode === SPOTIFY_AUTH_MODE_WEB_SESSION;
}

function stripTrailingSlash(url: string): string {
  return url.replace(/\/+$/, '');
}

function serializeWebSessionCredentials(
  credentials: SpotifyWebSessionCredentials
): string {
  const payload: Record<string, string | number | Record<string, string>> = {
    authMode: SPOTIFY_AUTH_MODE_WEB_SESSION,
    accessToken: credentials.accessToken,
    expiresAt: credentials.expiresAt
  };
  if (credentials.clientToken !== undefined) {
    payload['clientToken'] = credentials.clientToken;
  }
  if (credentials.spDc !== undefined) {
    payload['spDc'] = credentials.spDc;
  }
  if (credentials.market !== undefined) {
    payload['market'] = credentials.market;
  }
  if (credentials.apiBaseUrl !== undefined) {
    payload['apiBaseUrl'] = stripTrailingSlash(credentials.apiBaseUrl);
  }
  if (credentials.appPlatform !== undefined) {
    payload['appPlatform'] = credentials.appPlatform;
  }
  if (credentials.spotifyAppVersion !== undefined) {
    payload['spotifyAppVersion'] = credentials.spotifyAppVersion;
  }
  if (
    credentials.pathfinderHashes !== undefined &&
    Object.keys(credentials.pathfinderHashes).length > 0
  ) {
    payload['pathfinderHashes'] = credentials.pathfinderHashes;
  }
  if (credentials.platformAccountIdentity !== undefined) {
    payload['platformAccountIdentity'] = credentials.platformAccountIdentity;
  }
  return JSON.stringify(payload);
}

/**
 * 将 Spotify 凭据序列化为可加密落盘的 JSON 字符串。
 * 按 `authMode` 分派；OAuth2 落盘内容与旧版本完全一致（不写入 authMode 键）。
 */
export function serializeSpotifyCredentials(credentials: SpotifyAnyCredentials): string {
  if (isSpotifyWebSessionCredentials(credentials)) {
    return serializeWebSessionCredentials(credentials);
  }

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

function describeSchemaIssues(error: z.ZodError): string {
  const fields = error.issues
    .map((issue) => issue.path.join('.') || 'credentials')
    .join(', ');
  return `Spotify 凭据字段校验失败: ${fields}`;
}

/**
 * 从 platform_accounts.credentials JSON 字符串安全解析 Spotify 凭据。
 *
 * - `authMode === "web_session"` → 走网页登录会话结构。
 * - 其余（含旧版本无 authMode 的数据）→ 一律按 OAuth2 结构解析，100% 向后兼容。
 *
 * 错误消息严格脱敏：只包含字段名，绝不包含原始凭据文本或任何 token/secret/cookie。
 */
export function parseSpotifyCredentials(
  rawCredentials: string,
  defaults?: {
    apiBaseUrl?: string;
    accountsBaseUrl?: string;
  }
): SpotifyAnyRequestContext {
  let decoded: unknown;
  try {
    decoded = JSON.parse(rawCredentials);
  } catch {
    throw new ValidationError('Spotify 凭据格式无效（无法解析 JSON）');
  }

  const isWebSession =
    typeof decoded === 'object' &&
    decoded !== null &&
    !Array.isArray(decoded) &&
    (decoded as Record<string, unknown>)['authMode'] === SPOTIFY_AUTH_MODE_WEB_SESSION;

  if (isWebSession) {
    const parsedWeb = spotifyWebSessionCredentialsSchema.safeParse(decoded);
    if (!parsedWeb.success) {
      throw new ValidationError(describeSchemaIssues(parsedWeb.error));
    }
    const webCtx: SpotifyWebSessionRequestContext = {
      authMode: SPOTIFY_AUTH_MODE_WEB_SESSION,
      accessToken: parsedWeb.data.accessToken,
      expiresAt: parsedWeb.data.expiresAt,
      apiBaseUrl: stripTrailingSlash(
        parsedWeb.data.apiBaseUrl ?? defaults?.apiBaseUrl ?? DEFAULT_SPOTIFY_API_BASE_URL
      )
    };
    if (parsedWeb.data.clientToken !== undefined) {
      webCtx.clientToken = parsedWeb.data.clientToken;
    }
    if (parsedWeb.data.spDc !== undefined) {
      webCtx.spDc = parsedWeb.data.spDc;
    }
    if (parsedWeb.data.market !== undefined) {
      webCtx.market = parsedWeb.data.market;
    }
    if (parsedWeb.data.appPlatform !== undefined) {
      webCtx.appPlatform = parsedWeb.data.appPlatform;
    }
    if (parsedWeb.data.spotifyAppVersion !== undefined) {
      webCtx.spotifyAppVersion = parsedWeb.data.spotifyAppVersion;
    }
    if (parsedWeb.data.pathfinderHashes !== undefined) {
      webCtx.pathfinderHashes = parsedWeb.data.pathfinderHashes;
    }
    if (parsedWeb.data.platformAccountIdentity !== undefined) {
      webCtx.platformAccountIdentity = parsedWeb.data.platformAccountIdentity;
    }
    return webCtx;
  }

  const parsed = spotifyCredentialsSchema.safeParse(decoded);
  if (!parsed.success) {
    throw new ValidationError(describeSchemaIssues(parsed.error));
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
