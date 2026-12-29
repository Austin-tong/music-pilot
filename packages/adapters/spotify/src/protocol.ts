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
import type { SpotifyAnyRequestContext } from './credentials.js';
import {
  DEFAULT_SPOTIFY_TIMEOUT_MS,
  parseRetryAfterMs,
  type SpotifyFetch
} from './oauth.js';

export const DEFAULT_SPOTIFY_SEARCH_LIMIT = 10;

export interface SpotifyProtocolOptions {
  fetchImpl?: SpotifyFetch;
  timeoutMs?: number;
  searchLimit?: number;
}

/**
 * 构造 Spotify Web API 请求头。
 *
 * - 两种鉴权模式都只发 `Authorization: Bearer <accessToken>`。
 * - 网页登录会话模式（web_session）且捕获到 `clientToken` 时，额外附带 `client-token` 头，
 *   与官方 Web Player 的请求形态保持一致；OAuth2 模式绝不附带该头。
 */
function buildHeaders(
  ctx: SpotifyAnyRequestContext,
  hasJsonBody = false
): Record<string, string> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${ctx.accessToken}`,
    Accept: 'application/json'
  };
  if (ctx.authMode === 'web_session' && ctx.clientToken) {
    headers['client-token'] = ctx.clientToken;
  }
  if (hasJsonBody) {
    headers['Content-Type'] = 'application/json';
  }
  return headers;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asNonEmptyString(value: unknown): string | null {
  if (typeof value !== 'string') {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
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

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError';
}

function mapHttpError(status: number, retryAfterHeader: string | null): DomainError {
  if (status === 401 || status === 403) {
    return new AuthExpiredError(
      'spotify',
      'Spotify 授权已过期或无权限，请重新授权连接'
    );
  }
  if (status === 404) {
    return new NotFoundError('Spotify 未找到对应资源');
  }
  if (status === 429) {
    return new RateLimitedError(
      parseRetryAfterMs(retryAfterHeader),
      'Spotify 请求触发限流，请稍后重试'
    );
  }
  return new DomainError(
    'UPSTREAM_ERROR',
    `Spotify 上游请求失败 (HTTP ${status})`
  );
}

function resolveProtocolOptions(
  options?: SpotifyProtocolOptions
): Required<SpotifyProtocolOptions> {
  const rawLimit = options?.searchLimit ?? DEFAULT_SPOTIFY_SEARCH_LIMIT;
  const searchLimit = Math.min(50, Math.max(1, Math.trunc(rawLimit)));
  const rawTimeout = options?.timeoutMs ?? DEFAULT_SPOTIFY_TIMEOUT_MS;
  const timeoutMs = Math.max(1, Math.trunc(rawTimeout));
  return {
    fetchImpl: options?.fetchImpl ?? globalThis.fetch,
    timeoutMs,
    searchLimit
  };
}

/**
 * 统一执行带完整响应体超时控制的 Spotify Web API 请求。
 * 任何异常均为脱敏固定文案，绝不包含 Token、请求头或上游原始响应体。
 */
async function executeSpotifyRequest<T>(
  url: string,
  init: { method: 'GET' | 'PUT'; headers: Record<string, string>; body?: string },
  options: Required<Pick<SpotifyProtocolOptions, 'fetchImpl' | 'timeoutMs'>>,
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
      new DomainError('UPSTREAM_TIMEOUT', 'Spotify 上游请求超时，请稍后重试')
    );
  }, options.timeoutMs);

  const run = async (): Promise<T> => {
    try {
      const response = await options.fetchImpl(url, {
        method: init.method,
        headers: init.headers,
        body: init.body,
        signal: controller.signal
      });
      return await handler(response);
    } catch (error) {
      if (error instanceof DomainError) {
        throw error;
      }
      if (timedOut || controller.signal.aborted || isAbortError(error)) {
        throw new DomainError('UPSTREAM_TIMEOUT', 'Spotify 上游请求超时，请稍后重试');
      }
      throw new DomainError('UPSTREAM_ERROR', 'Spotify 上游网络请求失败，请稍后重试');
    }
  };

  try {
    return await Promise.race([run(), timeoutPromise]);
  } finally {
    clearTimeout(timer);
  }
}

function parseSpotifyArtworkUrl(albumNode: Record<string, unknown> | null): string | null {
  if (!albumNode || !Array.isArray(albumNode['images'])) {
    return null;
  }
  const images = albumNode['images'].filter(isRecord);
  let fallbackUrl: string | null = null;
  let bestUrl: string | null = null;
  let bestDelta = Number.POSITIVE_INFINITY;

  for (const img of images) {
    const rawUrl = asNonEmptyString(img['url']);
    if (!rawUrl || (!rawUrl.startsWith('https://') && !rawUrl.startsWith('http://'))) {
      continue;
    }
    if (!fallbackUrl) {
      fallbackUrl = rawUrl;
    }
    const width =
      typeof img['width'] === 'number' && Number.isFinite(img['width']) ? img['width'] : null;
    if (width !== null) {
      const delta = Math.abs(width - 300);
      if (delta < bestDelta) {
        bestDelta = delta;
        bestUrl = rawUrl;
      }
    }
  }
  return bestUrl ?? fallbackUrl;
}

/**
 * 将 Spotify track JSON 对象映射为标准 TargetCatalogTrack。
 * 安全跳过 null 或畸形字段；变体识别统一复用 core 的 detectVariantKind。
 */
export function mapSpotifyTrackToCatalogTrack(
  resource: unknown
): TargetCatalogTrack | null {
  if (!isRecord(resource)) {
    return null;
  }

  const catalogTrackId = asNonEmptyString(resource['id']);
  const title = asNonEmptyString(resource['name']);
  if (!catalogTrackId || !title) {
    return null;
  }

  const rawArtists = Array.isArray(resource['artists']) ? resource['artists'] : [];
  const artistNames: string[] = [];
  for (const entry of rawArtists) {
    if (isRecord(entry)) {
      const name = asNonEmptyString(entry['name']);
      if (name) {
        artistNames.push(name);
      }
    }
  }
  if (artistNames.length === 0) {
    return null;
  }
  const artist = artistNames.join(', ');

  const albumNode = isRecord(resource['album']) ? resource['album'] : null;
  const album = albumNode ? asNonEmptyString(albumNode['name']) : null;
  const releaseYear = albumNode ? parseReleaseYear(albumNode['release_date']) : null;
  const artworkUrl = parseSpotifyArtworkUrl(albumNode);

  const externalIds = isRecord(resource['external_ids'])
    ? resource['external_ids']
    : null;
  const isrc = externalIds ? normalizeIsrc(asNonEmptyString(externalIds['isrc'])) : null;

  const externalUrls = isRecord(resource['external_urls'])
    ? resource['external_urls']
    : null;
  const url = externalUrls ? asNonEmptyString(externalUrls['spotify']) : null;

  const variantKind = detectVariantKind(title, album);

  return {
    platform: 'spotify',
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
 * 只读探活：调用 GET /v1/me 验证当前 accessToken 是否有效。
 * 401/403 返回 valid: false；HTTP 200 非合法 JSON 对象抛出 UPSTREAM_ERROR。
 */
export async function checkSpotifyAuth(
  ctx: SpotifyAnyRequestContext,
  options?: SpotifyProtocolOptions
): Promise<AuthCheckResult> {
  const resolved = resolveProtocolOptions(options);
  const url = `${ctx.apiBaseUrl}/v1/me`;

  return executeSpotifyRequest(
    url,
    { method: 'GET', headers: buildHeaders(ctx) },
    resolved,
    async (response) => {
      if (response.status === 401 || response.status === 403) {
        return {
          valid: false,
          accountLabel: null,
          platformUserId: null,
          expiresAt: null,
          reason: 'Spotify 授权已过期或无权限'
        };
      }

      if (!response.ok) {
        throw mapHttpError(response.status, response.headers.get('retry-after'));
      }

      const rawText = await response.text();
      let decoded: unknown;
      try {
        decoded = JSON.parse(rawText);
      } catch {
        throw new DomainError('UPSTREAM_ERROR', 'Spotify 鉴权响应格式无效');
      }

      if (!isRecord(decoded)) {
        throw new DomainError('UPSTREAM_ERROR', 'Spotify 鉴权响应格式无效');
      }

      const displayName = asNonEmptyString(decoded['display_name']);
      const userId = asNonEmptyString(decoded['id']);

      // 网页登录会话模式必须拿到真实用户 id：open.spotify.com 未登录时也会签发匿名 guest Bearer，
      // 绝不能把「HTTP 200 但无 id」误判为已登录。
      if (ctx.authMode === 'web_session' && userId === null) {
        return {
          valid: false,
          accountLabel: null,
          platformUserId: null,
          expiresAt: null,
          reason: 'Spotify 网页登录态无效（未识别到已登录账号）'
        };
      }

      return {
        valid: true,
        accountLabel: displayName ?? userId ?? null,
        platformUserId: userId ?? null,
        expiresAt: ctx.expiresAt
      };
    }
  );
}

/**
 * 正版目录检索：调用 GET /v1/search?q=...&type=track&limit=...（可选 market）。
 */
export async function searchSpotifyCatalog(
  ctx: SpotifyAnyRequestContext,
  query: string,
  options?: SpotifyProtocolOptions
): Promise<TargetCatalogTrack[]> {
  const trimmedQuery = query.trim();
  if (!trimmedQuery) {
    return [];
  }

  const resolved = resolveProtocolOptions(options);
  const params = new URLSearchParams({
    q: trimmedQuery,
    type: 'track',
    limit: String(resolved.searchLimit)
  });
  if (ctx.market) {
    params.set('market', ctx.market);
  }
  const url = `${ctx.apiBaseUrl}/v1/search?${params.toString()}`;

  return executeSpotifyRequest(
    url,
    { method: 'GET', headers: buildHeaders(ctx) },
    resolved,
    async (response) => {
      if (!response.ok) {
        throw mapHttpError(response.status, response.headers.get('retry-after'));
      }

      const rawText = await response.text();
      let decoded: unknown;
      try {
        decoded = JSON.parse(rawText);
      } catch {
        throw new DomainError('UPSTREAM_ERROR', 'Spotify 目录检索响应格式无效');
      }

      if (!isRecord(decoded)) {
        throw new DomainError('UPSTREAM_ERROR', 'Spotify 目录检索响应格式无效');
      }

      const tracksNode = isRecord(decoded['tracks']) ? decoded['tracks'] : null;
      const items =
        tracksNode && Array.isArray(tracksNode['items']) ? tracksNode['items'] : null;
      if (!items || items.length === 0) {
        return [];
      }

      const tracks: TargetCatalogTrack[] = [];
      for (const item of items) {
        const mapped = mapSpotifyTrackToCatalogTrack(item);
        if (mapped) {
          tracks.push(mapped);
        }
      }
      return tracks;
    }
  );
}

/**
 * 幂等、只增不删入库：调用 PUT /v1/me/tracks。
 * 接受 200 / 201 / 204 为成功。
 */
export async function addSpotifyTrackToLibrary(
  ctx: SpotifyAnyRequestContext,
  catalogTrackId: string,
  options?: SpotifyProtocolOptions
): Promise<AddToLibraryResult> {
  const trimmedId = catalogTrackId.trim();
  if (!trimmedId) {
    throw new ValidationError('catalogTrackId 不能为空');
  }

  const resolved = resolveProtocolOptions(options);
  const url = `${ctx.apiBaseUrl}/v1/me/tracks`;

  return executeSpotifyRequest(
    url,
    {
      method: 'PUT',
      headers: buildHeaders(ctx, true),
      body: JSON.stringify({ ids: [trimmedId] })
    },
    resolved,
    async (response) => {
      if (
        response.status === 200 ||
        response.status === 201 ||
        response.status === 204
      ) {
        if (response.status !== 204) {
          await response.text();
        }
        return {
          added: true,
          alreadyPresent: false,
          catalogTrackId: trimmedId
        };
      }

      throw mapHttpError(response.status, response.headers.get('retry-after'));
    }
  );
}
