import { z } from 'zod';
import { DomainError } from '../../../core/src/index.js';

/**
 * 兼容用：旧版本默认网易云本地 api-enhanced 桥地址。
 * v2 起默认使用进程内内置传输层直连官方接口，普通用户无需任何外部桥；
 * 该常量仅在「显式配置了自定义桥地址但未给出值」或「测试注入 fetchImpl」时作为回退。
 */
export const DEFAULT_NETEASE_BRIDGE_URL = 'http://127.0.0.1:3000';

/** 滚动锚点窗口大小：保留最近 Top 20 首曲目 ID，取消最新首曲仍可命中后续锚点而不倒灌历史 */
export const DEFAULT_ANCHOR_WINDOW_SIZE = 20;

/** 单次 HTTP 请求（含响应体完整读取）默认超时毫秒数 */
export const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;

/** 触发 429 / 风控限流时的默认退避冷却毫秒数 */
export const DEFAULT_RATE_LIMIT_COOLDOWN_MS = 60_000;

/** 网易云 unikey 格式：兼容标准 UUID（含连字符与下划线） */
const NETEASE_UNIKEY_PATTERN = /^[A-Za-z0-9_-]{8,128}$/;

let lastFreshTimestamp = 0;

/**
 * 校验网易云桥地址：仅允许 http:// 或 https:// 协议，去除末尾多余斜杠。
 */
export const neteaseBridgeBaseUrlSchema = z
  .string()
  .trim()
  .url('网易云桥地址必须是合法的 URL')
  .refine(
    (value) => value.startsWith('http://') || value.startsWith('https://'),
    '网易云桥地址仅支持 http:// 或 https:// 协议'
  )
  .transform((value) => normalizeBridgeBaseUrl(value));

/**
 * 网易云持久化凭据结构（经 SecretCipher 加密后写入 platform_accounts.encrypted_credentials）。
 * 严禁将 cookie 原文写入日志、异常消息或 HTTP 响应。
 */
export const neteaseCredentialsSchema = z.object({
  cookie: z.string().trim().min(1),
  uid: z.string().trim().min(1),
  /**
   * 显式配置的自定义外部连接桥地址；缺省 / null 表示使用进程内内置直连（默认路径）。
   * 历史落库数据仍可能携带旧默认地址，按「显式自定义桥」向后兼容处理。
   */
  bridgeBaseUrl: neteaseBridgeBaseUrlSchema.nullish(),
  likedPlaylistId: z.string().trim().min(1).nullable().optional(),
  nickname: z.string().trim().optional(),
  expiresAt: z.number().int().positive().nullable().optional()
});

export type NeteaseCredentials = z.infer<typeof neteaseCredentialsSchema>;

export const neteaseBaselineCursorSchema = z.object({
  mode: z.literal('baseline'),
  /** 兼容单锚点字段：最新一条喜爱曲目 ID */
  anchorTrackId: z.string().nullable(),
  /** 滚动锚点窗口：最近 Top N 首曲目 ID */
  anchorTrackIds: z.array(z.string().min(1)).optional(),
  establishedAt: z.number().int().nonnegative()
});

export type NeteaseBaselineCursor = z.infer<typeof neteaseBaselineCursorSchema>;

/**
 * 规范化桥地址（去除末尾斜杠），并再次校验协议白名单。
 */
export function normalizeBridgeBaseUrl(raw: string): string {
  const trimmed = raw.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new DomainError('VALIDATION_ERROR', '网易云桥地址格式不合法');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new DomainError('VALIDATION_ERROR', '网易云桥地址仅支持 http:// 或 https:// 协议');
  }
  // 严禁 URL 内嵌凭据，防止口令原文落库并由 GET /v1/settings 回显
  if (parsed.username.length > 0 || parsed.password.length > 0) {
    throw new DomainError('VALIDATION_ERROR', '网易云桥地址不得包含用户名或密码');
  }
  // 严禁携带无用查询参数与片段，避免敏感参数原文落库回显
  if (parsed.search.length > 0 || parsed.hash.length > 0) {
    throw new DomainError('VALIDATION_ERROR', '网易云桥地址不得包含查询参数或片段');
  }
  return parsed.toString().replace(/\/+$/, '');
}

/**
 * 生成严格递增且并发唯一的防缓存 timestamp 参数。
 */
export function freshTimestamp(now: () => number = () => Date.now()): number {
  lastFreshTimestamp = Math.max(now(), lastFreshTimestamp + 1);
  return lastFreshTimestamp;
}

/**
 * 校验网易云 QR 登录 unikey（兼容带连字符的标准 UUID）。
 */
export function isNeteaseUnikey(value: unknown): value is string {
  return typeof value === 'string' && NETEASE_UNIKEY_PATTERN.test(value.trim());
}

/**
 * 判断 Cookie 头中是否包含有效的 MUSIC_U 会话令牌。
 */
export function hasMusicUCookie(cookieHeader: string): boolean {
  const parts = cookieHeader.split(';');
  for (const rawPart of parts) {
    const part = rawPart.trim();
    const eqIndex = part.indexOf('=');
    if (eqIndex <= 0) {
      continue;
    }
    const name = part.slice(0, eqIndex).trim();
    const value = part.slice(eqIndex + 1).trim();
    if (name === 'MUSIC_U' && value.length > 0) {
      return true;
    }
  }
  return false;
}

/**
 * 从响应头中提取 Set-Cookie 键值对并合并为单行 Cookie 头。
 */
export function readSetCookieHeaders(headers: Headers): string[] {
  const maybeGetSetCookie = headers as Headers & { getSetCookie?: () => string[] };
  if (typeof maybeGetSetCookie.getSetCookie === 'function') {
    return maybeGetSetCookie.getSetCookie();
  }
  const single = headers.get('set-cookie');
  return single ? [single] : [];
}

export function extractCookieFromSetCookieHeaders(setCookies: string[]): string {
  const jar = new Map<string, string>();
  for (const header of setCookies) {
    const firstSegment = header.split(';')[0]?.trim();
    if (!firstSegment) {
      continue;
    }
    const eqIndex = firstSegment.indexOf('=');
    if (eqIndex <= 0) {
      continue;
    }
    const name = firstSegment.slice(0, eqIndex).trim();
    const value = firstSegment.slice(eqIndex + 1).trim();
    if (name.length > 0 && value.length > 0) {
      jar.set(name, value);
    }
  }
  const pairs: string[] = [];
  for (const [k, v] of jar.entries()) {
    pairs.push(`${k}=${v}`);
  }
  return pairs.join('; ');
}

/**
 * 将持久化 JSON 字符串解析为强类型网易云凭据；失败时仅返回 null，不泄露原文。
 */
export function parseNeteaseCredentials(raw: string): NeteaseCredentials | null {
  try {
    const parsedJson: unknown = JSON.parse(raw);
    const result = neteaseCredentialsSchema.safeParse(parsedJson);
    return result.success ? result.data : null;
  } catch {
    return null;
  }
}

/**
 * 序列化网易云凭据，供 VaultStore 加密落盘。
 */
export function serializeNeteaseCredentials(credentials: NeteaseCredentials): string {
  return JSON.stringify(neteaseCredentialsSchema.parse(credentials));
}

/**
 * 解析游标：
 * - JSON 对象且符合 Schema 时按基线游标解析；
 * - 纯文本 ID 兼容视为单锚点游标。
 */
export function parseBaselineCursor(cursor: string | null): NeteaseBaselineCursor | null {
  if (!cursor || cursor.trim().length === 0) {
    return null;
  }
  const trimmed = cursor.trim();
  try {
    const parsedJson: unknown = JSON.parse(trimmed);
    if (parsedJson !== null && typeof parsedJson === 'object' && !Array.isArray(parsedJson)) {
      const result = neteaseBaselineCursorSchema.safeParse(parsedJson);
      return result.success ? result.data : null;
    }
  } catch {
    // 非 JSON 字符串按旧纯文本锚点兼容处理
  }
  return {
    mode: 'baseline',
    anchorTrackId: trimmed,
    anchorTrackIds: [trimmed],
    establishedAt: 0
  };
}

/**
 * 提取游标中的锚点 ID 集合。
 */
export function getBaselineAnchorSet(baseline: NeteaseBaselineCursor): Set<string> {
  const set = new Set<string>();
  if (baseline.anchorTrackIds) {
    for (const id of baseline.anchorTrackIds) {
      const trimmed = id.trim();
      if (trimmed.length > 0) {
        set.add(trimmed);
      }
    }
  }
  if (baseline.anchorTrackId && baseline.anchorTrackId.trim().length > 0) {
    set.add(baseline.anchorTrackId.trim());
  }
  return set;
}

/**
 * 序列化滚动锚点窗口游标。
 */
export function serializeBaselineCursor(
  anchorTrackId: string | null,
  now: number = Date.now(),
  anchorTrackIds?: string[]
): string {
  const normalizedIds: string[] = [];
  const seen = new Set<string>();
  if (anchorTrackIds) {
    for (const id of anchorTrackIds) {
      const trimmed = id.trim();
      if (trimmed.length > 0 && !seen.has(trimmed)) {
        seen.add(trimmed);
        normalizedIds.push(trimmed);
        if (normalizedIds.length >= DEFAULT_ANCHOR_WINDOW_SIZE) {
          break;
        }
      }
    }
  }
  if (anchorTrackId && anchorTrackId.trim().length > 0 && !seen.has(anchorTrackId.trim())) {
    normalizedIds.unshift(anchorTrackId.trim());
    if (normalizedIds.length > DEFAULT_ANCHOR_WINDOW_SIZE) {
      normalizedIds.length = DEFAULT_ANCHOR_WINDOW_SIZE;
    }
  }
  const payload: NeteaseBaselineCursor = {
    mode: 'baseline',
    anchorTrackId: normalizedIds[0] ?? anchorTrackId ?? null,
    anchorTrackIds: normalizedIds.length > 0 ? normalizedIds : undefined,
    establishedAt: now
  };
  return JSON.stringify(payload);
}

export function parseRetryAfterMs(headerValue: string | null, defaultMs: number): number {
  if (!headerValue) {
    return defaultMs;
  }
  const trimmed = headerValue.trim();
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.max(1_000, Math.round(seconds * 1_000));
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    return Math.max(1_000, dateMs - Date.now());
  }
  return defaultMs;
}

export interface TimedJsonResponse {
  response: Response;
  json: unknown;
}

/**
 * 发起带完整超时控制（覆盖响应头 + 响应体读取）的 HTTP 请求并读取 JSON。
 * 超时统一抛出脱敏 UPSTREAM_TIMEOUT 错误，绝不泄露 Cookie 或上游原文。
 */
export async function fetchWithBodyTimeout(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit,
  timeoutMs: number,
  timeoutMessage = '网易云桥请求超时'
): Promise<{ response: Response; bodyText: string }> {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort();
  }, Math.max(1, timeoutMs));

  try {
    const response = await fetchImpl(url, {
      ...init,
      signal: controller.signal
    });
    const bodyText = await response.text();
    return { response, bodyText };
  } catch (error) {
    if (controller.signal.aborted || isAbortError(error)) {
      throw new DomainError('UPSTREAM_TIMEOUT', timeoutMessage);
    }
    throw new DomainError('UPSTREAM_ERROR', '网易云桥网络请求失败');
  } finally {
    clearTimeout(timer);
  }
}

function isAbortError(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.name === 'AbortError' || error.name === 'TimeoutError')
  );
}
