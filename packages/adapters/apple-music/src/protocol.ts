import {
  AuthExpiredError,
  DomainError,
  NotFoundError,
  RateLimitedError,
  ValidationError,
  detectVariantKind,
  normalizeIsrc,
  type AddToLibraryResult,
  type AuthCheckResult,
  type TargetCatalogTrack
} from '../../../core/src/index.js';
import type { AppleMusicRequestContext } from './credentials.js';

export type AppleMusicFetch = typeof globalThis.fetch;

export interface AppleMusicProtocolOptions {
  fetchImpl?: AppleMusicFetch;
  timeoutMs?: number;
  searchLimit?: number;
}

export const DEFAULT_APPLE_MUSIC_TIMEOUT_MS = 10_000;
export const DEFAULT_APPLE_MUSIC_SEARCH_LIMIT = 10;
const DEFAULT_RETRY_AFTER_MS = 1_000;

interface AppleMusicSongAttributes {
  name?: unknown;
  artistName?: unknown;
  albumName?: unknown;
  releaseDate?: unknown;
  isrc?: unknown;
  url?: unknown;
  contentRating?: unknown;
}

interface AppleMusicSongResource {
  id?: unknown;
  attributes?: AppleMusicSongAttributes;
}

interface AppleMusicSearchResponse {
  results?: {
    songs?: {
      data?: AppleMusicSongResource[];
    };
  };
}

interface AppleMusicStorefrontResponse {
  data?: Array<{
    id?: unknown;
  }>;
}

function buildHeaders(ctx: AppleMusicRequestContext): Record<string, string> {
  return {
    Authorization: `Bearer ${ctx.developerToken}`,
    'Music-User-Token': ctx.mediaUserToken,
    Origin: ctx.origin,
    Referer: `${ctx.origin}/`,
    Accept: 'application/json'
  };
}

function parseRetryAfterMs(headerValue: string | null): number {
  if (!headerValue) {
    return DEFAULT_RETRY_AFTER_MS;
  }
  const trimmed = headerValue.trim();
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.round(seconds * 1_000);
  }
  const dateMs = Date.parse(trimmed);
  if (!Number.isNaN(dateMs)) {
    return Math.max(0, dateMs - Date.now());
  }
  return DEFAULT_RETRY_AFTER_MS;
}

function parseReleaseYear(releaseDate: unknown): number | null {
  if (typeof releaseDate !== 'string') {
    return null;
  }
  const match = /^(\d{4})/.exec(releaseDate.trim());
  if (!match || !match[1]) {
    return null;
  }
  const year = Number(match[1]);
  if (!Number.isInteger(year) || year < 1900 || year > 2100) {
    return null;
  }
  return year;
}

function asNonEmptyString(value: unknown): string | null {
  if (typeof value !== 'string') {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError';
}

function mapHttpError(status: number, retryAfterHeader: string | null): DomainError {
  if (status === 401 || status === 403) {
    return new AuthExpiredError(
      'apple_music',
      'Apple Music 授权已过期或无权限，请重新连接'
    );
  }
  if (status === 404) {
    return new NotFoundError('Apple Music 未找到对应资源');
  }
  if (status === 429) {
    return new RateLimitedError(
      parseRetryAfterMs(retryAfterHeader),
      'Apple Music 请求触发限流，请稍后重试'
    );
  }
  return new DomainError(
    'UPSTREAM_ERROR',
    `Apple Music 上游请求失败 (HTTP ${status})`
  );
}

/**
 * 统一执行带超时控制的 Apple Music HTTP 请求。
 * 任何异常均为脱敏固定文案，绝不包含 Token、请求头或上游原始响应体。
 */
async function executeRequest(
  url: string,
  init: { method: 'GET' | 'POST'; headers: Record<string, string> },
  options: Required<Pick<AppleMusicProtocolOptions, 'fetchImpl' | 'timeoutMs'>>
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort();
  }, options.timeoutMs);

  try {
    return await options.fetchImpl(url, {
      method: init.method,
      headers: init.headers,
      signal: controller.signal
    });
  } catch (error) {
    if (isAbortError(error)) {
      throw new DomainError('UPSTREAM_TIMEOUT', 'Apple Music 上游请求超时，请稍后重试');
    }
    throw new DomainError('UPSTREAM_ERROR', 'Apple Music 上游网络请求失败，请稍后重试');
  } finally {
    clearTimeout(timer);
  }
}

function resolveProtocolOptions(
  options?: AppleMusicProtocolOptions
): Required<AppleMusicProtocolOptions> {
  const rawLimit = options?.searchLimit ?? DEFAULT_APPLE_MUSIC_SEARCH_LIMIT;
  const searchLimit = Math.min(25, Math.max(1, Math.trunc(rawLimit)));
  const rawTimeout = options?.timeoutMs ?? DEFAULT_APPLE_MUSIC_TIMEOUT_MS;
  const timeoutMs = Math.max(1, Math.trunc(rawTimeout));
  return {
    fetchImpl: options?.fetchImpl ?? globalThis.fetch,
    timeoutMs,
    searchLimit
  };
}

/**
 * 将 Apple Music 单曲目录资源解析为标准 TargetCatalogTrack。
 * contentRating（explicit/clean）不改变音乐作品变体类型，变体识别统一复用 core 的 detectVariantKind。
 */
export function mapAppleMusicSongToCatalogTrack(
  resource: AppleMusicSongResource
): TargetCatalogTrack | null {
  const catalogTrackId = asNonEmptyString(resource.id);
  const attrs = resource.attributes;
  if (!catalogTrackId || !attrs) {
    return null;
  }

  const title = asNonEmptyString(attrs.name);
  const artist = asNonEmptyString(attrs.artistName);
  if (!title || !artist) {
    return null;
  }

  const album = asNonEmptyString(attrs.albumName);
  const releaseYear = parseReleaseYear(attrs.releaseDate);
  const isrc = normalizeIsrc(asNonEmptyString(attrs.isrc));
  const url = asNonEmptyString(attrs.url);
  const variantKind = detectVariantKind(title, album);

  return {
    platform: 'apple_music',
    catalogTrackId,
    title,
    artist,
    album,
    releaseYear,
    isrc,
    url,
    variantKind
  };
}

/**
 * 轻量只读探活：调用 GET /v1/me/storefront 验证 Developer Token 与 Music-User-Token。
 * 401/403 返回 valid: false（脱敏原因），绝不泄露任何 Token。
 */
export async function checkAppleMusicAuth(
  ctx: AppleMusicRequestContext,
  options?: AppleMusicProtocolOptions
): Promise<AuthCheckResult> {
  const resolved = resolveProtocolOptions(options);
  const url = `${ctx.apiBaseUrl}/v1/me/storefront`;
  const response = await executeRequest(
    url,
    { method: 'GET', headers: buildHeaders(ctx) },
    resolved
  );

  if (response.status === 401 || response.status === 403) {
    return {
      valid: false,
      accountLabel: null,
      expiresAt: null,
      reason: 'Apple Music 授权已过期或无权限'
    };
  }

  if (!response.ok) {
    throw mapHttpError(response.status, response.headers.get('retry-after'));
  }

  let accountLabel: string | null = ctx.storefront;
  if (response.status !== 204) {
    try {
      const payload = (await response.json()) as AppleMusicStorefrontResponse;
      const storefrontId = asNonEmptyString(payload.data?.[0]?.id);
      if (storefrontId) {
        accountLabel = storefrontId.toLowerCase();
      }
    } catch {
      // 响应体为空或非 JSON 时仍视为探活成功，保留请求 storefront 作为标签
    }
  }

  return {
    valid: true,
    accountLabel,
    expiresAt: null
  };
}

/**
 * 正版目录检索：调用 GET /v1/catalog/{storefront}/search 并提取标准元数据与 ISRC。
 */
export async function searchAppleMusicCatalog(
  ctx: AppleMusicRequestContext,
  query: string,
  options?: AppleMusicProtocolOptions
): Promise<TargetCatalogTrack[]> {
  const trimmedQuery = query.trim();
  if (!trimmedQuery) {
    return [];
  }

  const resolved = resolveProtocolOptions(options);
  const params = new URLSearchParams({
    term: trimmedQuery,
    types: 'songs',
    limit: String(resolved.searchLimit)
  });
  const url = `${ctx.apiBaseUrl}/v1/catalog/${encodeURIComponent(ctx.storefront)}/search?${params.toString()}`;

  const response = await executeRequest(
    url,
    { method: 'GET', headers: buildHeaders(ctx) },
    resolved
  );

  if (!response.ok) {
    throw mapHttpError(response.status, response.headers.get('retry-after'));
  }

  let payload: AppleMusicSearchResponse;
  try {
    payload = (await response.json()) as AppleMusicSearchResponse;
  } catch {
    throw new DomainError('UPSTREAM_ERROR', 'Apple Music 目录检索响应格式无效');
  }

  const songs = payload.results?.songs?.data;
  if (!Array.isArray(songs) || songs.length === 0) {
    return [];
  }

  const tracks: TargetCatalogTrack[] = [];
  for (const song of songs) {
    const mapped = mapAppleMusicSongToCatalogTrack(song);
    if (mapped) {
      tracks.push(mapped);
    }
  }
  return tracks;
}

/**
 * 幂等、只增不删入库：调用 POST /v1/me/library?ids[songs]=<catalogTrackId>。
 * 接受 200 / 201 / 202（含空响应体）/ 204 为成功。
 */
export async function addAppleMusicTrackToLibrary(
  ctx: AppleMusicRequestContext,
  catalogTrackId: string,
  options?: AppleMusicProtocolOptions
): Promise<AddToLibraryResult> {
  const trimmedId = catalogTrackId.trim();
  if (!trimmedId) {
    throw new ValidationError('catalogTrackId 不能为空');
  }

  const resolved = resolveProtocolOptions(options);
  const url = `${ctx.apiBaseUrl}/v1/me/library?ids[songs]=${encodeURIComponent(trimmedId)}`;

  const response = await executeRequest(
    url,
    { method: 'POST', headers: buildHeaders(ctx) },
    resolved
  );

  if (
    response.status === 200 ||
    response.status === 201 ||
    response.status === 202 ||
    response.status === 204
  ) {
    return {
      added: true,
      alreadyPresent: false,
      catalogTrackId: trimmedId
    };
  }

  throw mapHttpError(response.status, response.headers.get('retry-after'));
}
