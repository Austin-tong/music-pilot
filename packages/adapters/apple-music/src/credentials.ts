import { z } from 'zod';
import { ValidationError } from '../../../core/src/index.js';

export const DEFAULT_APPLE_MUSIC_STOREFRONT = 'cn';
export const DEFAULT_APPLE_MUSIC_ORIGIN = 'https://music.apple.com';
export const DEFAULT_APPLE_MUSIC_API_BASE_URL = 'https://amp-api.music.apple.com';

const httpUrlSchema = z
  .string()
  .trim()
  .url('必须是合法的 URL')
  .refine(
    (value) => value.startsWith('https://') || value.startsWith('http://'),
    '仅支持 http 或 https 协议'
  );

/**
 * Apple Music 区域码校验：合法的两字母 ISO 区域码（统一转为小写）。
 */
export const appleMusicStorefrontSchema = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^[a-z]{2}$/, 'storefront 必须是两位字母区域码（如 cn、us、hk、jp）')
  .default(DEFAULT_APPLE_MUSIC_STOREFRONT);

/**
 * Apple Music Web 凭据结构（经 SecretCipher 加密后存于 platform_accounts）。
 */
export const appleMusicWebCredentialsSchema = z.object({
  developerToken: z.string().trim().min(1, 'developerToken 不能为空'),
  mediaUserToken: z.string().trim().min(1, 'mediaUserToken 不能为空'),
  storefront: appleMusicStorefrontSchema,
  origin: httpUrlSchema.optional(),
  apiBaseUrl: httpUrlSchema.optional(),
  /**
   * 去敏后的目标账号身份摘要（由服务端写入）。
   * Apple Music 无稳定平台用户 ID，因此摘要基于账号主体凭据计算；
   * 仅用于识别「同平台换绑到不同账号」，绝不回显任何 Token。
   */
  platformAccountIdentity: z.string().trim().min(1).optional()
});

export type AppleMusicWebCredentials = z.infer<typeof appleMusicWebCredentialsSchema>;

/**
 * 仅用于解析与入库的共享协议上下文（不含敏感 token）。
 */
export interface AppleMusicRequestContext {
  developerToken: string;
  mediaUserToken: string;
  storefront: string;
  origin: string;
  apiBaseUrl: string;
}

function stripTrailingSlash(url: string): string {
  return url.replace(/\/+$/, '');
}

/**
 * 从 platform_accounts.credentials JSON 字符串安全解析 Web 凭据。
 * 错误消息严格脱敏，绝不包含原始凭据文本或任何 token。
 */
export function parseAppleMusicWebCredentials(
  rawCredentials: string,
  defaults?: {
    origin?: string;
    apiBaseUrl?: string;
  }
): AppleMusicRequestContext {
  let decoded: unknown;
  try {
    decoded = JSON.parse(rawCredentials);
  } catch {
    throw new ValidationError('Apple Music 凭据格式无效（无法解析 JSON）');
  }

  const parsed = appleMusicWebCredentialsSchema.safeParse(decoded);
  if (!parsed.success) {
    const fields = parsed.error.issues
      .map((issue) => issue.path.join('.') || 'credentials')
      .join(', ');
    throw new ValidationError(`Apple Music 凭据字段校验失败: ${fields}`);
  }

  return {
    developerToken: parsed.data.developerToken,
    mediaUserToken: parsed.data.mediaUserToken,
    storefront: parsed.data.storefront,
    origin: stripTrailingSlash(
      parsed.data.origin ?? defaults?.origin ?? DEFAULT_APPLE_MUSIC_ORIGIN
    ),
    apiBaseUrl: stripTrailingSlash(
      parsed.data.apiBaseUrl ?? defaults?.apiBaseUrl ?? DEFAULT_APPLE_MUSIC_API_BASE_URL
    )
  };
}
