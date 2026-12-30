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
export const APPLE_MUSIC_DESKTOP_USER_AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/135.0.0.0 Safari/537.36';
export const APPLE_MUSIC_ACCEPT_LANGUAGE = 'en-US,en;q=0.9';
const DEFAULT_RETRY_AFTER_MS = 1_000;

interface AppleMusicArtwork {
  url?: unknown;
}

interface AppleMusicSongAttributes {
  name?: unknown;
  artistName?: unknown;
  albumName?: unknown;
  releaseDate?: unknown;
  isrc?: unknown;
  url?: unknown;
  artwork?: AppleMusicArtwork;
  contentRating?: unknown;
}

function parseArtworkUrl(raw: unknown): string | null {
  if (!isRecord(raw)) {
    return null;
  }
  const template = asNonEmptyString(raw['url']);
  if (!template) {
    return null;
  }
  const resolved = template.replace(/\{w\}/g, '300').replace(/\{h\}/g, '300');
  if (!resolved.startsWith('https://') && !resolved.startsWith('http://')) {
    return null;
  }
  return resolved;
}

interface AppleMusicStorefrontResponse {
  data?: Array<{
    id?: unknown;
  }>;
}

export type AppleMusicCatalogRequestContext = Pick<
  AppleMusicRequestContext,
  'developerToken' | 'storefront' | 'origin' | 'apiBaseUrl'
>;

/**
 * 公开目录请求头：严禁携带 Media-User-Token / Music-User-Token，
 * 避免 80% 只读搜索流量暴露用户个人账号凭证。
 */
export function buildCatalogHeaders(
  ctx: Pick<AppleMusicRequestContext, 'developerToken' | 'origin'>
): Record<string, string> {
  return {
    Authorization: `Bearer ${ctx.developerToken}`,
    Origin: ctx.origin,
    Referer: `${ctx.origin}/`,
    Accept: 'application/json',
    'Accept-Language': APPLE_MUSIC_ACCEPT_LANGUAGE,
    'User-Agent': APPLE_MUSIC_DESKTOP_USER_AGENT
  };
}

/**
 * 个人账号请求头：仅用于 /v1/me/storefront 登录校验与 /v1/me/library 写入。
 */
export function buildHeaders(ctx: AppleMusicRequestContext): Record<string, string> {
  return {
    Authorization: `Bearer ${ctx.developerToken}`,
    'Media-User-Token': ctx.mediaUserToken,
    'Music-User-Token': ctx.mediaUserToken,
    Origin: ctx.origin,
    Referer: `${ctx.origin}/`,
    Accept: 'application/json',
    'User-Agent': APPLE_MUSIC_DESKTOP_USER_AGENT,
    'Accept-Language': APPLE_MUSIC_ACCEPT_LANGUAGE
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseReleaseYear(releaseDate: unknown): number | null {
  if (typeof releaseDate !== 'string') {
    return null;
  }
  const match = /^(\d{4})(?:$|-)/.exec(releaseDate.trim());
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

/**
 * 内部结构化错误：标识公开目录接口返回 401/403（developerToken 过期/被拒）。
 * 错误码为 UPSTREAM_UNAVAILABLE（绝非 AuthExpiredError），避免下游误判用户个人账号过期。
 */
export class CatalogTokenRejectedError extends DomainError {
  constructor() {
    super('UPSTREAM_UNAVAILABLE', 'Apple Music 公开目录凭据暂不可用，请稍后重试');
  }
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

function mapCatalogHttpError(status: number, retryAfterHeader: string | null): DomainError {
  if (status === 401 || status === 403) {
    return new CatalogTokenRejectedError();
  }
  return mapHttpError(status, retryAfterHeader);
}

/**
 * 统一执行带超时控制的 Apple Music HTTP 请求，超时覆盖连接与完整响应体读取。
 * 任何异常均为脱敏固定文案，绝不包含 Token、请求头或上游原始响应体。
 */
async function executeRequest<T>(
  url: string,
  init: { method: 'GET' | 'POST'; headers: Record<string, string> },
  options: Required<Pick<AppleMusicProtocolOptions, 'fetchImpl' | 'timeoutMs'>>,
  handler: (response: Response) => Promise<T>
): Promise<T> {
  const controller = new AbortController();
  let timedOut = false;
  let rejectTimeout: ((reason?: unknown) => void) | null = null;
  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    rejectTimeout = reject;
  });

  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
    rejectTimeout?.(
      new DomainError('UPSTREAM_TIMEOUT', 'Apple Music 上游请求超时，请稍后重试')
    );
  }, options.timeoutMs);

  const run = async (): Promise<T> => {
    try {
      const response = await options.fetchImpl(url, {
        method: init.method,
        headers: init.headers,
        signal: controller.signal
      });
      return await handler(response);
    } catch (error) {
      if (error instanceof DomainError) {
        throw error;
      }
      if (timedOut || controller.signal.aborted || isAbortError(error)) {
        throw new DomainError('UPSTREAM_TIMEOUT', 'Apple Music 上游请求超时，请稍后重试');
      }
      throw new DomainError('UPSTREAM_ERROR', 'Apple Music 上游网络请求失败，请稍后重试');
    }
  };

  try {
    return await Promise.race([run(), timeoutPromise]);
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
  resource: unknown
): TargetCatalogTrack | null {
  if (!isRecord(resource)) {
    return null;
  }
  const catalogTrackId = asNonEmptyString(resource['id']);
  const attrs = isRecord(resource['attributes'])
    ? (resource['attributes'] as AppleMusicSongAttributes)
    : null;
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
  const artworkUrl = parseArtworkUrl(attrs.artwork);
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
    artworkUrl,
    variantKind
  };
}

/**
 * 轻量只读探活：调用 GET /v1/me/storefront 验证 Developer Token 与 Music-User-Token。
 * 401/403 返回 valid: false（脱敏原因）；HTTP 200 但响应非合法 JSON 对象时抛出 UPSTREAM_ERROR，
 * 绝不把畸形响应误判为成功或覆盖已有有效凭据。
 */
export async function checkAppleMusicAuth(
  ctx: AppleMusicRequestContext,
  options?: AppleMusicProtocolOptions
): Promise<AuthCheckResult> {
  const resolved = resolveProtocolOptions(options);
  const url = `${ctx.apiBaseUrl}/v1/me/storefront`;

  return executeRequest(
    url,
    { method: 'GET', headers: buildHeaders(ctx) },
    resolved,
    async (response) => {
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

      if (response.status === 204) {
        return {
          valid: true,
          accountLabel: ctx.storefront,
          expiresAt: null
        };
      }

      const rawText = await response.text();
      let decoded: unknown;
      try {
        decoded = JSON.parse(rawText);
      } catch {
        throw new DomainError('UPSTREAM_ERROR', 'Apple Music 鉴权响应格式无效');
      }

      if (!isRecord(decoded) || !Array.isArray(decoded['data'])) {
        throw new DomainError('UPSTREAM_ERROR', 'Apple Music 鉴权响应格式无效');
      }

      const payload = decoded as AppleMusicStorefrontResponse;
      const firstItem = payload.data?.[0];
      const storefrontId = isRecord(firstItem) ? asNonEmptyString(firstItem['id']) : null;

      return {
        valid: true,
        accountLabel: storefrontId ? storefrontId.toLowerCase() : ctx.storefront,
        expiresAt: null
      };
    }
  );
}

/**
 * 正版目录检索：调用 GET /v1/catalog/{storefront}/search 并提取标准元数据与 ISRC。
 * 仅发送公开 developerToken（buildCatalogHeaders），绝不携带用户个人 token。
 */
export async function searchAppleMusicCatalog(
  ctx: AppleMusicCatalogRequestContext,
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

  return executeRequest(
    url,
    { method: 'GET', headers: buildCatalogHeaders(ctx) },
    resolved,
    async (response) => {
      if (!response.ok) {
        throw mapCatalogHttpError(response.status, response.headers.get('retry-after'));
      }

      const rawText = await response.text();
      let decoded: unknown;
      try {
        decoded = JSON.parse(rawText);
      } catch {
        throw new DomainError('UPSTREAM_ERROR', 'Apple Music 目录检索响应格式无效');
      }

      if (!isRecord(decoded)) {
        throw new DomainError('UPSTREAM_ERROR', 'Apple Music 目录检索响应格式无效');
      }

      const results = isRecord(decoded['results']) ? decoded['results'] : null;
      const songsNode = results && isRecord(results['songs']) ? results['songs'] : null;
      const songs = songsNode && Array.isArray(songsNode['data']) ? songsNode['data'] : null;
      if (!songs || songs.length === 0) {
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
  );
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

  return executeRequest(
    url,
    { method: 'POST', headers: buildHeaders(ctx) },
    resolved,
    (response) => {
      if (
        response.status === 200 ||
        response.status === 201 ||
        response.status === 202 ||
        response.status === 204
      ) {
        return Promise.resolve({
          added: true,
          alreadyPresent: false,
          catalogTrackId: trimmedId
        });
      }

      throw mapHttpError(response.status, response.headers.get('retry-after'));
    }
  );
}
