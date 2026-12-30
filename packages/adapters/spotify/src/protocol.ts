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
import type {
  SpotifyAnyRequestContext,
  SpotifyWebSessionRequestContext
} from './credentials.js';
import {
  DEFAULT_SPOTIFY_TIMEOUT_MS,
  SPOTIFY_ACCEPT_LANGUAGE,
  SPOTIFY_DESKTOP_USER_AGENT,
  parseRetryAfterMs,
  type SpotifyFetch
} from './oauth.js';

export const DEFAULT_SPOTIFY_SEARCH_LIMIT = 10;
export const DEFAULT_SPOTIFY_PATHFINDER_URL =
  'https://api-partner.spotify.com/pathfinder/v2/query';
export const DEFAULT_SPOTIFY_PROFILE_ATTRIBUTES_HASH =
  '08ffb4730af3746e04a8301396f20875dbbce10c75243803091a9274eacc8ac0';
export const DEFAULT_SPOTIFY_ACCOUNT_ATTRIBUTES_HASH =
  '01805c22bd969e0b50158df8de742772f9f6b8c8dc8fd3ba874431f153acec0c';
export const DEFAULT_SPOTIFY_SEARCH_TRACKS_HASH =
  'b02683192a98dde7966b5e6655a79eeb62713eab703eda9902c932818dd52751';
export const DEFAULT_SPOTIFY_ADD_TO_LIBRARY_HASH =
  '896ebcb47815681340860d121cb5d494e157e2a78d3950385cd54e0393c67148';
export const SPOTIFY_PERSISTED_QUERY_NOT_FOUND_MESSAGE =
  'Spotify 网页接口签名已更新（PERSISTED_QUERY_NOT_FOUND），请重新登录以刷新接口签名';
const DEFAULT_SPOTIFY_API_ORIGIN = 'https://api.spotify.com';
const MARKET_CODE_RE = /^[A-Za-z]{2}$/;
const TRACK_URI_PREFIX = 'spotify:track:';

export interface SpotifyProtocolOptions {
  fetchImpl?: SpotifyFetch;
  timeoutMs?: number;
  searchLimit?: number;
  /** 可选 Pathfinder 端点覆盖（便于离线回环单测）。 */
  pathfinderUrl?: string;
}

export interface SpotifyPathfinderProfile {
  platformUserId: string;
  accountLabel: string;
  market: string | null;
}

export interface SpotifyPathfinderQueryMeta {
  sha256Hash: string;
  version?: number;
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
    Accept: 'application/json',
    'User-Agent': SPOTIFY_DESKTOP_USER_AGENT,
    'Accept-Language': SPOTIFY_ACCEPT_LANGUAGE
  };
  if (ctx.authMode === 'web_session') {
    headers['Origin'] = 'https://open.spotify.com';
    headers['Referer'] = 'https://open.spotify.com/';
    if (ctx.clientToken) {
      headers['client-token'] = ctx.clientToken;
    }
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
): {
  fetchImpl: SpotifyFetch;
  timeoutMs: number;
  searchLimit: number;
  pathfinderUrl?: string;
} {
  const rawLimit = options?.searchLimit ?? DEFAULT_SPOTIFY_SEARCH_LIMIT;
  const searchLimit = Math.min(50, Math.max(1, Math.trunc(rawLimit)));
  const rawTimeout = options?.timeoutMs ?? DEFAULT_SPOTIFY_TIMEOUT_MS;
  const timeoutMs = Math.max(1, Math.trunc(rawTimeout));
  const resolved: {
    fetchImpl: SpotifyFetch;
    timeoutMs: number;
    searchLimit: number;
    pathfinderUrl?: string;
  } = {
    fetchImpl: options?.fetchImpl ?? globalThis.fetch,
    timeoutMs,
    searchLimit
  };
  if (options?.pathfinderUrl) {
    resolved.pathfinderUrl = options.pathfinderUrl;
  }
  return resolved;
}

/**
 * 解析 Spotify Pathfinder `profileAttributes` 响应体。
 *
 * 真实响应形状（2026 Web Player）：
 * `{ data: { me: { profile: { accountId, name, uri, username } } } }`
 */
export function parsePathfinderProfileResponse(
  raw: unknown
): SpotifyPathfinderProfile | null {
  if (!isRecord(raw)) {
    return null;
  }
  const data = isRecord(raw['data']) ? raw['data'] : raw;
  const me = isRecord(data['me']) ? data['me'] : null;
  const profile = me && isRecord(me['profile']) ? me['profile'] : null;
  if (!profile) {
    return null;
  }

  const accountId = asNonEmptyString(profile['accountId']);
  const username = asNonEmptyString(profile['username']);
  const uri = asNonEmptyString(profile['uri']);
  const uriId = uri?.startsWith('spotify:user:')
    ? asNonEmptyString(uri.slice('spotify:user:'.length))
    : null;
  const platformUserId = accountId ?? username ?? uriId;
  if (!platformUserId) {
    return null;
  }
  const accountLabel =
    asNonEmptyString(profile['name']) ?? username ?? platformUserId;
  return {
    platformUserId,
    accountLabel,
    market: null
  };
}

/**
 * 解析 Spotify Pathfinder `accountAttributes` 响应体中的国家/市场代码。
 *
 * 真实响应形状（2026 Web Player）：
 * `{ data: { me: { account: { country, product, ... } } } }`
 */
export function parsePathfinderAccountMarket(raw: unknown): string | null {
  if (!isRecord(raw)) {
    return null;
  }
  const data = isRecord(raw['data']) ? raw['data'] : raw;
  const me = isRecord(data['me']) ? data['me'] : null;
  const account = me && isRecord(me['account']) ? me['account'] : null;
  const rawCountry = account ? asNonEmptyString(account['country']) : null;
  return rawCountry && MARKET_CODE_RE.test(rawCountry)
    ? rawCountry.toUpperCase()
    : null;
}

export interface QueryPathfinderProfileInput {
  accessToken: string;
  clientToken: string;
  appPlatform?: string;
  spotifyAppVersion?: string;
  profileQuery?: SpotifyPathfinderQueryMeta;
  accountQuery?: SpotifyPathfinderQueryMeta;
  pathfinderUrl?: string;
  fetchImpl?: SpotifyFetch;
  timeoutMs?: number;
  signal?: AbortSignal;
}

/**
 * 只读调用 Spotify Web Player Pathfinder `profileAttributes`（及可选 `accountAttributes`）。
 *
 * 背景：2026 年 Spotify 对 Web Player token 的 `api.spotify.com/v1/*` 持续返回 HTTP 429，
 * 而官方 Web Player 自身使用 `api-partner.spotify.com/pathfinder/v2/query` 返回 HTTP 200。
 */
export async function querySpotifyPathfinderProfile(
  input: QueryPathfinderProfileInput
): Promise<{
  status: 'ok';
  profile: SpotifyPathfinderProfile;
} | {
  status: 'unauthorized';
} | {
  status: 'rate_limited';
  retryAfterMs: number;
} | {
  status: 'hash_mismatch';
} | {
  status: 'unavailable';
}> {
  const url = input.pathfinderUrl ?? DEFAULT_SPOTIFY_PATHFINDER_URL;
  const fetchImpl = input.fetchImpl ?? globalThis.fetch;
  const timeoutMs = Math.max(
    1,
    Math.trunc(input.timeoutMs ?? DEFAULT_SPOTIFY_TIMEOUT_MS)
  );
  const headers = buildPathfinderHeaders({
    accessToken: input.accessToken,
    clientToken: input.clientToken,
    appPlatform: input.appPlatform,
    spotifyAppVersion: input.spotifyAppVersion
  });

  const profileQuery = input.profileQuery ?? {
    sha256Hash: DEFAULT_SPOTIFY_PROFILE_ATTRIBUTES_HASH,
    version: 1
  };
  const accountQuery = input.accountQuery ?? {
    sha256Hash: DEFAULT_SPOTIFY_ACCOUNT_ATTRIBUTES_HASH,
    version: 1
  };

  try {
    const controller = new AbortController();
    const onExternalAbort = (): void => {
      controller.abort(input.signal?.reason);
    };
    if (input.signal) {
      if (input.signal.aborted) {
        onExternalAbort();
      } else {
        input.signal.addEventListener('abort', onExternalAbort, { once: true });
      }
    }
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    timer.unref?.();
    let profileRes: Response;
    try {
      profileRes = await fetchImpl(url, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          operationName: 'profileAttributes',
          variables: {},
          extensions: {
            persistedQuery: {
              version: profileQuery.version ?? 1,
              sha256Hash: profileQuery.sha256Hash
            }
          }
        }),
        signal: controller.signal
      });
    } finally {
      clearTimeout(timer);
      if (input.signal) {
        input.signal.removeEventListener('abort', onExternalAbort);
      }
    }

    if (profileRes.status === 401 || profileRes.status === 403) {
      return { status: 'unauthorized' };
    }
    if (profileRes.status === 429) {
      return {
        status: 'rate_limited',
        retryAfterMs: parseRetryAfterMs(profileRes.headers.get('retry-after'))
      };
    }
    if (!profileRes.ok) {
      return { status: 'unavailable' };
    }
    const profileJson: unknown = await profileRes.json();
    if (isPersistedQueryNotFoundPayload(profileJson)) {
      return { status: 'hash_mismatch' };
    }
    const profile = parsePathfinderProfileResponse(profileJson);
    if (!profile) {
      return { status: 'unavailable' };
    }

    // 尽力补全市场代码（失败不阻塞校验成功）
    try {
      const marketController = new AbortController();
      const marketTimer = setTimeout(() => marketController.abort(), timeoutMs);
      marketTimer.unref?.();
      try {
        const accountRes = await fetchImpl(url, {
          method: 'POST',
          headers,
          body: JSON.stringify({
            operationName: 'accountAttributes',
            variables: {},
            extensions: {
              persistedQuery: {
                version: accountQuery.version ?? 1,
                sha256Hash: accountQuery.sha256Hash
              }
            }
          }),
          signal: marketController.signal
        });
        if (accountRes.ok) {
          const accountJson: unknown = await accountRes.json();
          const market = parsePathfinderAccountMarket(accountJson);
          if (market) {
            profile.market = market;
          }
        }
      } finally {
        clearTimeout(marketTimer);
      }
    } catch {
      // 忽略市场代码查询失败
    }

    return { status: 'ok', profile };
  } catch {
    return { status: 'unavailable' };
  }
}

function isPersistedQueryNotFoundPayload(raw: unknown): boolean {
  if (!isRecord(raw) || !Array.isArray(raw['errors'])) {
    return false;
  }
  for (const entry of raw['errors']) {
    if (!isRecord(entry)) {
      continue;
    }
    const message = asNonEmptyString(entry['message']) ?? '';
    const extensions = isRecord(entry['extensions']) ? entry['extensions'] : null;
    const code = extensions ? (asNonEmptyString(extensions['code']) ?? '') : '';
    if (
      /PersistedQueryNotFound|PERSISTED_QUERY_NOT_FOUND/i.test(message) ||
      /PersistedQueryNotFound|PERSISTED_QUERY_NOT_FOUND/i.test(code)
    ) {
      return true;
    }
  }
  return false;
}

function shouldUsePathfinder(
  ctx: SpotifyAnyRequestContext,
  resolved: { pathfinderUrl?: string }
): ctx is SpotifyWebSessionRequestContext & { clientToken: string } {
  if (ctx.authMode !== 'web_session' || !ctx.clientToken) {
    return false;
  }
  return (
    resolved.pathfinderUrl !== undefined ||
    ctx.apiBaseUrl.replace(/\/+$/, '') === DEFAULT_SPOTIFY_API_ORIGIN
  );
}

function buildPathfinderHeaders(input: {
  accessToken: string;
  clientToken: string;
  appPlatform?: string;
  spotifyAppVersion?: string;
}): Record<string, string> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${input.accessToken}`,
    'client-token': input.clientToken,
    'app-platform': input.appPlatform ?? 'WebPlayer',
    'Content-Type': 'application/json',
    Accept: 'application/json',
    'User-Agent': SPOTIFY_DESKTOP_USER_AGENT,
    'Accept-Language': SPOTIFY_ACCEPT_LANGUAGE,
    Origin: 'https://open.spotify.com',
    Referer: 'https://open.spotify.com/'
  };
  if (input.spotifyAppVersion) {
    headers['spotify-app-version'] = input.spotifyAppVersion;
  }
  return headers;
}

function extractTrackIdFromUri(uri: string | null): string | null {
  if (!uri || !uri.startsWith(TRACK_URI_PREFIX)) {
    return null;
  }
  return asNonEmptyString(uri.slice(TRACK_URI_PREFIX.length));
}

function toSpotifyTrackUri(catalogTrackId: string): string {
  return catalogTrackId.startsWith(TRACK_URI_PREFIX)
    ? catalogTrackId
    : `${TRACK_URI_PREFIX}${catalogTrackId}`;
}

function parsePathfinderArtworkUrl(albumNode: Record<string, unknown> | null): string | null {
  if (!albumNode) {
    return null;
  }
  const coverArt = isRecord(albumNode['coverArt']) ? albumNode['coverArt'] : null;
  const sources =
    coverArt && Array.isArray(coverArt['sources']) ? coverArt['sources'] : null;
  if (!sources) {
    return null;
  }
  return parseSpotifyArtworkUrl({ images: sources });
}

/**
 * 将 Spotify Pathfinder `searchTracks` 的单条 track item 映射为标准 TargetCatalogTrack。
 *
 * 真实响应路径（2026 Web Player）：
 * `data.searchV2.tracksV2.items[i].item.data`
 */
export function mapPathfinderTrackToCatalogTrack(
  entry: unknown
): TargetCatalogTrack | null {
  if (!isRecord(entry)) {
    return null;
  }
  const itemNode = isRecord(entry['item']) ? entry['item'] : entry;
  const data = isRecord(itemNode['data']) ? itemNode['data'] : itemNode;

  const uri = asNonEmptyString(data['uri']);
  const catalogTrackId = asNonEmptyString(data['id']) ?? extractTrackIdFromUri(uri);
  const title = asNonEmptyString(data['name']);
  if (!catalogTrackId || !title) {
    return null;
  }

  const artistsNode = isRecord(data['artists']) ? data['artists'] : null;
  const rawArtistItems =
    artistsNode && Array.isArray(artistsNode['items']) ? artistsNode['items'] : [];
  const artistNames: string[] = [];
  for (const artistEntry of rawArtistItems) {
    if (!isRecord(artistEntry)) {
      continue;
    }
    const profile = isRecord(artistEntry['profile']) ? artistEntry['profile'] : null;
    const name = profile ? asNonEmptyString(profile['name']) : null;
    if (name) {
      artistNames.push(name);
    }
  }
  if (artistNames.length === 0) {
    return null;
  }

  const albumNode = isRecord(data['albumOfTrack']) ? data['albumOfTrack'] : null;
  const album = albumNode ? asNonEmptyString(albumNode['name']) : null;
  const artworkUrl = parsePathfinderArtworkUrl(albumNode);
  const dateNode =
    albumNode && isRecord(albumNode['date']) ? albumNode['date'] : null;
  const rawYear = dateNode?.['year'];
  const releaseYear =
    typeof rawYear === 'number' &&
    Number.isInteger(rawYear) &&
    rawYear >= 1900 &&
    rawYear <= 2100
      ? rawYear
      : null;

  return {
    platform: 'spotify',
    catalogTrackId,
    title,
    artist: artistNames.join(', '),
    album,
    releaseYear,
    isrc: null,
    url: `https://open.spotify.com/track/${catalogTrackId}`,
    artworkUrl,
    variantKind: detectVariantKind(title, album)
  };
}

async function executePathfinderQuery(
  ctx: SpotifyWebSessionRequestContext & { clientToken: string },
  resolved: {
    fetchImpl: SpotifyFetch;
    timeoutMs: number;
    pathfinderUrl?: string;
  },
  operationName: string,
  defaultHash: string,
  variables: Record<string, unknown>
): Promise<Record<string, unknown>> {
  const url = resolved.pathfinderUrl ?? DEFAULT_SPOTIFY_PATHFINDER_URL;
  const sha256Hash = ctx.pathfinderHashes?.[operationName] ?? defaultHash;
  const headers = buildPathfinderHeaders({
    accessToken: ctx.accessToken,
    clientToken: ctx.clientToken,
    appPlatform: ctx.appPlatform,
    spotifyAppVersion: ctx.spotifyAppVersion
  });

  return executeSpotifyRequest(
    url,
    {
      method: 'POST',
      headers,
      body: JSON.stringify({
        operationName,
        variables,
        extensions: {
          persistedQuery: {
            version: 1,
            sha256Hash
          }
        }
      })
    },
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
        throw new DomainError('UPSTREAM_ERROR', 'Spotify Pathfinder 响应格式无效');
      }
      if (!isRecord(decoded)) {
        throw new DomainError('UPSTREAM_ERROR', 'Spotify Pathfinder 响应格式无效');
      }
      if (isPersistedQueryNotFoundPayload(decoded)) {
        throw new DomainError(
          'UPSTREAM_ERROR',
          SPOTIFY_PERSISTED_QUERY_NOT_FOUND_MESSAGE
        );
      }
      return decoded;
    }
  );
}

/**
 * 统一执行带完整响应体超时控制的 Spotify Web API 请求。
 * 任何异常均为脱敏固定文案，绝不包含 Token、请求头或上游原始响应体。
 */
async function executeSpotifyRequest<T>(
  url: string,
  init: { method: 'GET' | 'PUT' | 'POST'; headers: Record<string, string>; body?: string },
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

  // web_session 模式下优先直接走 Pathfinder profileAttributes，避免每次先白撞 api.spotify.com/v1/me 触发 429
  if (shouldUsePathfinder(ctx, resolved)) {
    try {
      const pf = await querySpotifyPathfinderProfile({
        accessToken: ctx.accessToken,
        clientToken: ctx.clientToken,
        appPlatform: ctx.appPlatform,
        spotifyAppVersion: ctx.spotifyAppVersion,
        profileQuery: ctx.pathfinderHashes?.['profileAttributes']
          ? { sha256Hash: ctx.pathfinderHashes['profileAttributes'], version: 1 }
          : undefined,
        accountQuery: ctx.pathfinderHashes?.['accountAttributes']
          ? { sha256Hash: ctx.pathfinderHashes['accountAttributes'], version: 1 }
          : undefined,
        pathfinderUrl: resolved.pathfinderUrl,
        fetchImpl: resolved.fetchImpl,
        timeoutMs: resolved.timeoutMs
      });
      if (pf.status === 'ok') {
        return {
          valid: true,
          accountLabel: pf.profile.accountLabel,
          platformUserId: pf.profile.platformUserId,
          expiresAt: ctx.expiresAt
        };
      }
      if (pf.status === 'unauthorized') {
        return {
          valid: false,
          accountLabel: null,
          platformUserId: null,
          expiresAt: null,
          reason: 'Spotify 授权已过期或无权限'
        };
      }
      if (pf.status === 'hash_mismatch') {
        throw new DomainError(
          'UPSTREAM_ERROR',
          SPOTIFY_PERSISTED_QUERY_NOT_FOUND_MESSAGE
        );
      }
    } catch (error) {
      if (error instanceof DomainError) {
        throw error;
      }
    }
  }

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

      if (response.status === 429 && ctx.authMode === 'web_session' && ctx.clientToken) {
        const canUsePathfinder =
          resolved.pathfinderUrl !== undefined ||
          ctx.apiBaseUrl.replace(/\/+$/, '') === DEFAULT_SPOTIFY_API_ORIGIN;
        if (canUsePathfinder) {
          const pf = await querySpotifyPathfinderProfile({
            accessToken: ctx.accessToken,
            clientToken: ctx.clientToken,
            pathfinderUrl: resolved.pathfinderUrl,
            fetchImpl: resolved.fetchImpl,
            timeoutMs: resolved.timeoutMs
          });
          if (pf.status === 'ok') {
            return {
              valid: true,
              accountLabel: pf.profile.accountLabel,
              platformUserId: pf.profile.platformUserId,
              expiresAt: ctx.expiresAt
            };
          }
          if (pf.status === 'unauthorized') {
            return {
              valid: false,
              accountLabel: null,
              platformUserId: null,
              expiresAt: null,
              reason: 'Spotify 授权已过期或无权限'
            };
          }
        }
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

  if (shouldUsePathfinder(ctx, resolved)) {
    const decoded = await executePathfinderQuery(
      ctx,
      resolved,
      'searchTracks',
      DEFAULT_SPOTIFY_SEARCH_TRACKS_HASH,
      {
        searchTerm: trimmedQuery,
        offset: 0,
        limit: resolved.searchLimit,
        numberOfTopResults: resolved.searchLimit,
        includePreReleases: false,
        includeAlbumPreReleases: false,
        includeAudiobooks: true,
        includeAuthors: true,
        includeEpisodeContentRatingsV2: true
      }
    );

    const data = isRecord(decoded['data']) ? decoded['data'] : null;
    const searchV2 = data && isRecord(data['searchV2']) ? data['searchV2'] : null;
    const tracksV2 =
      searchV2 && isRecord(searchV2['tracksV2']) ? searchV2['tracksV2'] : null;
    const items =
      tracksV2 && Array.isArray(tracksV2['items']) ? tracksV2['items'] : null;
    if (!items || items.length === 0) {
      return [];
    }
    const tracks: TargetCatalogTrack[] = [];
    for (const item of items) {
      const mapped = mapPathfinderTrackToCatalogTrack(item);
      if (mapped) {
        tracks.push(mapped);
      }
    }
    return tracks;
  }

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

  if (shouldUsePathfinder(ctx, resolved)) {
    const uri = toSpotifyTrackUri(trimmedId);
    const decoded = await executePathfinderQuery(
      ctx,
      resolved,
      'addToLibrary',
      DEFAULT_SPOTIFY_ADD_TO_LIBRARY_HASH,
      {
        libraryItemUris: [uri],
        interactionId: null
      }
    );
    if (Array.isArray(decoded['errors']) && decoded['errors'].length > 0) {
      throw new DomainError('UPSTREAM_ERROR', 'Spotify Pathfinder 写入曲库失败');
    }
    return {
      added: true,
      alreadyPresent: false,
      catalogTrackId: trimmedId
    };
  }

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
