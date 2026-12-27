import {
  AuthExpiredError,
  DomainError,
  RateLimitedError,
  type AuthCheckResult,
  type DecryptedPlatformAccount,
  type LikesPageResult,
  type SourceAdapter,
  type SourceTrackCandidate
} from '../../../core/src/index.js';
import {
  DEFAULT_ANCHOR_WINDOW_SIZE,
  DEFAULT_NETEASE_BRIDGE_URL,
  DEFAULT_RATE_LIMIT_COOLDOWN_MS,
  DEFAULT_REQUEST_TIMEOUT_MS,
  fetchWithBodyTimeout,
  freshTimestamp,
  getBaselineAnchorSet,
  normalizeBridgeBaseUrl,
  parseBaselineCursor,
  parseNeteaseCredentials,
  parseRetryAfterMs,
  serializeBaselineCursor,
  type NeteaseCredentials
} from './credentials.js';

export interface NeteaseSourceAdapterOptions {
  fetchImpl?: typeof fetch;
  defaultBridgeBaseUrl?: string;
  pageSize?: number;
  playlistTrackPageSize?: number;
  requestTimeoutMs?: number;
  defaultRetryAfterMs?: number;
  maxDeltaPages?: number;
  maxPlaylistPages?: number;
  now?: () => number;
}

interface NeteaseLoginStatusPayload {
  code?: unknown;
  data?: {
    code?: unknown;
    account?: {
      id?: unknown;
    } | null;
    profile?: {
      userId?: unknown;
      nickname?: unknown;
    } | null;
  };
}

interface NeteaseLikelistPayload {
  code?: unknown;
  ids?: unknown;
}

interface NeteasePlaylistItem {
  id?: unknown;
  specialType?: unknown;
  userId?: unknown;
  creator?: {
    userId?: unknown;
  } | null;
}

interface NeteaseUserPlaylistPayload {
  code?: unknown;
  playlist?: unknown;
  more?: unknown;
}

interface NeteasePlaylistTracksPayload {
  code?: unknown;
  songs?: unknown;
}

interface NeteaseRawArtist {
  name?: unknown;
}

interface NeteaseRawSong {
  id?: unknown;
  name?: unknown;
  ar?: unknown;
  artists?: unknown;
  al?: unknown;
  album?: unknown;
  dt?: unknown;
  duration?: unknown;
}

interface NeteaseSongDetailPayload {
  code?: unknown;
  songs?: unknown;
}

const LIKED_PLAYLIST_SPECIAL_TYPE = 5;
const USER_PLAYLIST_PAGE_SIZE = 50;
const SONG_DETAIL_BATCH_SIZE = 100;
const DEFAULT_PAGE_SIZE = 50;
const DEFAULT_PLAYLIST_TRACK_PAGE_SIZE = 500;
const DEFAULT_MAX_DELTA_PAGES = 20;
const DEFAULT_MAX_PLAYLIST_PAGES = 20;
const AUTH_EXPIRED_CODES = new Set([301, 302, 401, 403]);
const RATE_LIMIT_CODES = new Set([429, -460]);

function asText(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function asIdString(value: unknown): string {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return /^\d+$/.test(trimmed) ? trimmed : '';
  }
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) {
    return String(value);
  }
  return '';
}

function parseArtists(raw: unknown): string {
  if (!Array.isArray(raw)) {
    return '未知艺人';
  }
  const names: string[] = [];
  for (const item of raw) {
    if (typeof item === 'string' && item.trim().length > 0) {
      names.push(item.trim());
    } else if (item && typeof item === 'object') {
      const name = asText((item as NeteaseRawArtist).name);
      if (name.length > 0) {
        names.push(name);
      }
    }
  }
  return names.length > 0 ? names.join(' / ') : '未知艺人';
}

function parseAlbum(raw: unknown): string | null {
  if (typeof raw === 'string' && raw.trim().length > 0) {
    return raw.trim();
  }
  if (raw && typeof raw === 'object') {
    const name = asText((raw as { name?: unknown }).name);
    return name.length > 0 ? name : null;
  }
  return null;
}

function parseDurationMs(song: NeteaseRawSong): number | null {
  const candidate = song.dt ?? song.duration;
  if (typeof candidate !== 'number' || !Number.isFinite(candidate) || candidate <= 0) {
    return null;
  }
  return Math.round(candidate);
}

function parseSong(raw: unknown): SourceTrackCandidate | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return null;
  }
  const song = raw as NeteaseRawSong;
  const id = asIdString(song.id);
  const title = asText(song.name);
  if (!id || !title) {
    return null;
  }
  return {
    platform: 'netease',
    platformTrackId: id,
    title,
    artist: parseArtists(song.ar ?? song.artists),
    album: parseAlbum(song.al ?? song.album),
    isrc: null,
    durationMs: parseDurationMs(song),
    url: `https://music.163.com/#/song?id=${id}`
  };
}

/**
 * 合并 /likelist 与「喜欢的音乐」歌单 ID：
 * - /likelist 存在滞后时，歌单往往已能读到最新收藏；
 * - 歌单独有的新曲目按歌单原始顺序置于前端，并保留 /likelist 中其余曲目，去重不漏歌。
 */
function mergeLikedTrackIds(likelistIds: string[], playlistIds: string[]): string[] {
  const likelistSet = new Set(likelistIds);
  const merged: string[] = [];
  const seen = new Set<string>();

  for (const id of playlistIds) {
    if (!likelistSet.has(id) && !seen.has(id)) {
      seen.add(id);
      merged.push(id);
    }
  }
  for (const id of likelistIds) {
    if (!seen.has(id)) {
      seen.add(id);
      merged.push(id);
    }
  }
  return merged;
}

/**
 * Seam 4：网易云音乐严格只读 SourceAdapter 实现（面向本地 api-enhanced 桥）。
 * - 绝不实现收藏 / 取消收藏等任何写入接口；
 * - 所有读取请求带严格递增防缓存 timestamp 与 x-apicache-force-fetch 请求头；
 * - 全程使用 AbortController 覆盖响应头与响应体完整超时控制；
 * - 首次无游标时执行 baseline-only，仅记录滚动 Top 20 锚点窗口；
 * - 畸形或缺失列表字段响应直接抛 UPSTREAM_ERROR，绝不建立空基线；
 * - 遇 429/风控限流抛结构化 RateLimitedError，过期抛脱敏 AuthExpiredError（绝不泄露 cookie）。
 */
export class NeteaseSourceAdapter implements SourceAdapter {
  readonly id = 'netease' as const;

  private readonly fetchImpl: typeof fetch;
  private readonly defaultBridgeBaseUrl: string;
  private readonly pageSize: number;
  private readonly playlistTrackPageSize: number;
  private readonly requestTimeoutMs: number;
  private readonly defaultRetryAfterMs: number;
  private readonly maxDeltaPages: number;
  private readonly maxPlaylistPages: number;
  private readonly now: () => number;

  constructor(options: NeteaseSourceAdapterOptions = {}) {
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.defaultBridgeBaseUrl = normalizeBridgeBaseUrl(
      options.defaultBridgeBaseUrl ?? DEFAULT_NETEASE_BRIDGE_URL
    );
    this.pageSize = Math.min(Math.max(1, options.pageSize ?? DEFAULT_PAGE_SIZE), 100);
    this.playlistTrackPageSize = Math.min(
      Math.max(1, options.playlistTrackPageSize ?? DEFAULT_PLAYLIST_TRACK_PAGE_SIZE),
      1000
    );
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.defaultRetryAfterMs = options.defaultRetryAfterMs ?? DEFAULT_RATE_LIMIT_COOLDOWN_MS;
    this.maxDeltaPages = Math.max(1, options.maxDeltaPages ?? DEFAULT_MAX_DELTA_PAGES);
    this.maxPlaylistPages = Math.max(1, options.maxPlaylistPages ?? DEFAULT_MAX_PLAYLIST_PAGES);
    this.now = options.now ?? (() => Date.now());
  }

  /**
   * 通过 Cookie 与桥地址探测网易云登录身份（用于扫码确认或 Cookie 导入校验）。
   */
  async verifyCookie(
    cookie: string,
    bridgeBaseUrl?: string
  ): Promise<{ uid: string; nickname: string; bridgeBaseUrl: string }> {
    const resolvedBaseUrl = normalizeBridgeBaseUrl(bridgeBaseUrl ?? this.defaultBridgeBaseUrl);
    return this.fetchLoginIdentity(cookie, resolvedBaseUrl);
  }

  async checkAuth(account: DecryptedPlatformAccount): Promise<AuthCheckResult> {
    const credentials = parseNeteaseCredentials(account.credentials);
    if (!credentials) {
      return {
        valid: false,
        accountLabel: null,
        expiresAt: null,
        reason: '网易云凭据格式无效或缺失'
      };
    }

    if (credentials.expiresAt && credentials.expiresAt <= this.now()) {
      return {
        valid: false,
        accountLabel: credentials.nickname ?? credentials.uid,
        expiresAt: credentials.expiresAt,
        reason: '网易云会话已过期，请重新扫码连接'
      };
    }

    try {
      const identity = await this.fetchLoginIdentity(
        credentials.cookie,
        credentials.bridgeBaseUrl
      );
      if (identity.uid !== credentials.uid) {
        return {
          valid: false,
          accountLabel: credentials.nickname ?? credentials.uid,
          expiresAt: credentials.expiresAt ?? null,
          reason: '网易云当前登录账号与已绑定账号不一致'
        };
      }
      return {
        valid: true,
        accountLabel: identity.nickname || credentials.nickname || identity.uid,
        expiresAt: credentials.expiresAt ?? null
      };
    } catch (error) {
      if (error instanceof RateLimitedError) {
        throw error;
      }
      if (error instanceof AuthExpiredError) {
        return {
          valid: false,
          accountLabel: credentials.nickname ?? credentials.uid,
          expiresAt: credentials.expiresAt ?? null,
          reason: '网易云授权已过期，请重新连接'
        };
      }
      return {
        valid: false,
        accountLabel: credentials.nickname ?? credentials.uid,
        expiresAt: credentials.expiresAt ?? null,
        reason: '网易云账号校验失败'
      };
    }
  }

  async fetchLikesSince(
    account: DecryptedPlatformAccount,
    cursor: string | null
  ): Promise<LikesPageResult> {
    const credentials = this.requireCredentials(account);
    const mergedIds = await this.fetchMergedLikedIds(credentials);
    const baseline = parseBaselineCursor(cursor);

    // 首次无游标：仅建立滚动锚点基线，绝不一次性倒灌历史曲目
    if (!baseline) {
      const anchorIds = mergedIds.slice(0, DEFAULT_ANCHOR_WINDOW_SIZE);
      return {
        items: [],
        nextCursor: serializeBaselineCursor(anchorIds[0] ?? null, this.now(), anchorIds),
        hasMore: false
      };
    }

    const anchorSet = getBaselineAnchorSet(baseline);
    const newIds: string[] = [];
    const maxScan = this.pageSize * this.maxDeltaPages;
    let hitAnchor = false;
    let reachedEnd = false;

    for (let i = 0; i < mergedIds.length && i < maxScan; i += 1) {
      const id = mergedIds[i];
      if (!id) {
        continue;
      }
      if (anchorSet.has(id)) {
        hitAnchor = true;
        break;
      }
      newIds.push(id);
    }

    if (hitAnchor || mergedIds.length <= maxScan) {
      reachedEnd = true;
    }

    // 无新增曲目（包括取消最新首曲但第 2..20 首仍命中窗口的情况）：保持原游标不变
    if (newIds.length === 0) {
      return {
        items: [],
        nextCursor: cursor,
        hasMore: !reachedEnd
      };
    }

    const items = await this.fetchSongDetails(credentials, newIds);

    if (!reachedEnd) {
      return {
        items,
        nextCursor: cursor,
        hasMore: true
      };
    }

    const newAnchorIds = mergedIds.slice(0, DEFAULT_ANCHOR_WINDOW_SIZE);
    return {
      items,
      nextCursor: serializeBaselineCursor(newAnchorIds[0] ?? null, this.now(), newAnchorIds),
      hasMore: false
    };
  }

  async fetchAllLikesPaged(
    account: DecryptedPlatformAccount,
    page: number
  ): Promise<LikesPageResult> {
    const result = await this.fetchHistoryBatch(account, page, this.pageSize);
    return {
      items: result.items,
      nextCursor: result.nextCursor,
      hasMore: result.hasMore
    };
  }

  /**
   * 显式分批导入历史「我喜欢」：支持自定义 pageSize，防止空页同游标死循环。
   */
  async fetchHistoryBatch(
    account: DecryptedPlatformAccount,
    page: number,
    pageSize: number = this.pageSize
  ): Promise<{
    items: SourceTrackCandidate[];
    nextCursor: string | null;
    hasMore: boolean;
    total: number;
  }> {
    const credentials = this.requireCredentials(account);
    const mergedIds = await this.fetchMergedLikedIds(credentials);
    const boundedSize = Math.min(Math.max(1, pageSize), 100);
    const safePage = Math.max(1, Math.floor(page));
    const offset = (safePage - 1) * boundedSize;

    if (offset >= mergedIds.length) {
      return {
        items: [],
        nextCursor: null,
        hasMore: false,
        total: mergedIds.length
      };
    }

    const sliceIds = mergedIds.slice(offset, offset + boundedSize);
    if (sliceIds.length === 0) {
      return {
        items: [],
        nextCursor: null,
        hasMore: false,
        total: mergedIds.length
      };
    }

    const items = await this.fetchSongDetails(credentials, sliceIds);
    const hasMore = offset + sliceIds.length < mergedIds.length;
    return {
      items,
      nextCursor: hasMore ? String(safePage + 1) : null,
      hasMore,
      total: mergedIds.length
    };
  }

  private requireCredentials(account: DecryptedPlatformAccount): NeteaseCredentials {
    const credentials = parseNeteaseCredentials(account.credentials);
    if (!credentials) {
      throw new AuthExpiredError('netease', '网易云授权凭据无效或已过期，请重新连接');
    }
    if (credentials.expiresAt && credentials.expiresAt <= this.now()) {
      throw new AuthExpiredError('netease', '网易云授权已过期，请重新连接');
    }
    return credentials;
  }

  private async fetchLoginIdentity(
    cookie: string,
    bridgeBaseUrl: string
  ): Promise<{ uid: string; nickname: string; bridgeBaseUrl: string }> {
    const payload = await this.freshGetJson<NeteaseLoginStatusPayload>(
      bridgeBaseUrl,
      '/login/status',
      {},
      cookie,
      '网易云登录状态响应格式异常'
    );
    this.assertEnvelopeCode(payload.code, null);
    const inner = payload.data;
    if (!inner || typeof inner !== 'object') {
      throw new AuthExpiredError('netease', '网易云授权已过期，无法读取登录状态');
    }
    this.assertEnvelopeCode(inner.code, null);

    const uid = asIdString(inner.account?.id ?? inner.profile?.userId);
    if (!uid) {
      throw new AuthExpiredError('netease', '网易云授权已过期，请重新扫码连接');
    }
    const nickname = asText(inner.profile?.nickname);
    return { uid, nickname, bridgeBaseUrl };
  }

  private async fetchMergedLikedIds(credentials: NeteaseCredentials): Promise<string[]> {
    const likelistIds = await this.fetchLikelistIds(credentials);
    const playlistIds = await this.fetchLikedPlaylistIds(credentials);
    return mergeLikedTrackIds(likelistIds, playlistIds);
  }

  private async fetchLikelistIds(credentials: NeteaseCredentials): Promise<string[]> {
    const payload = await this.freshGetJson<NeteaseLikelistPayload>(
      credentials.bridgeBaseUrl,
      '/likelist',
      { uid: credentials.uid },
      credentials.cookie,
      '网易云喜爱列表响应格式异常'
    );
    this.assertEnvelopeCode(payload.code, null);

    if (!Array.isArray(payload.ids)) {
      throw new DomainError('UPSTREAM_ERROR', '网易云喜爱列表响应缺少有效 ids 数组');
    }

    const ids: string[] = [];
    const seen = new Set<string>();
    for (const rawId of payload.ids) {
      const id = asIdString(rawId);
      if (id && !seen.has(id)) {
        seen.add(id);
        ids.push(id);
      }
    }
    return ids;
  }

  private async fetchLikedPlaylistIds(credentials: NeteaseCredentials): Promise<string[]> {
    const playlistId =
      credentials.likedPlaylistId ?? (await this.resolveLikedPlaylistId(credentials));

    if (!playlistId) {
      return [];
    }

    const ids: string[] = [];
    const seen = new Set<string>();
    for (let page = 0; page < this.maxPlaylistPages; page += 1) {
      const offset = page * this.playlistTrackPageSize;
      const payload = await this.freshGetJson<NeteasePlaylistTracksPayload>(
        credentials.bridgeBaseUrl,
        '/playlist/track/all',
        {
          id: playlistId,
          limit: String(this.playlistTrackPageSize),
          offset: String(offset)
        },
        credentials.cookie,
        '网易云喜欢的音乐歌单曲目响应格式异常'
      );
      this.assertEnvelopeCode(payload.code, null);

      if (!Array.isArray(payload.songs)) {
        throw new DomainError('UPSTREAM_ERROR', '网易云喜欢的音乐歌单响应缺少有效 songs 数组');
      }

      if (payload.songs.length === 0) {
        break;
      }

      let addedThisPage = 0;
      for (const rawSong of payload.songs) {
        if (rawSong && typeof rawSong === 'object') {
          const id = asIdString((rawSong as { id?: unknown }).id);
          if (id && !seen.has(id)) {
            seen.add(id);
            ids.push(id);
            addedThisPage += 1;
          }
        }
      }

      // 防止服务端反复返回相同页导致死循环
      if (addedThisPage === 0) {
        break;
      }
    }

    return ids;
  }

  private async resolveLikedPlaylistId(credentials: NeteaseCredentials): Promise<string | null> {
    for (let page = 0; page < 10; page += 1) {
      const offset = page * USER_PLAYLIST_PAGE_SIZE;
      const payload = await this.freshGetJson<NeteaseUserPlaylistPayload>(
        credentials.bridgeBaseUrl,
        '/user/playlist',
        {
          uid: credentials.uid,
          limit: String(USER_PLAYLIST_PAGE_SIZE),
          offset: String(offset)
        },
        credentials.cookie,
        '网易云用户歌单响应格式异常'
      );
      this.assertEnvelopeCode(payload.code, null);

      if (!Array.isArray(payload.playlist)) {
        throw new DomainError('UPSTREAM_ERROR', '网易云用户歌单响应缺少有效 playlist 数组');
      }

      for (const rawItem of payload.playlist) {
        if (!rawItem || typeof rawItem !== 'object') {
          continue;
        }
        const entry = rawItem as NeteasePlaylistItem;
        if (Number(entry.specialType) !== LIKED_PLAYLIST_SPECIAL_TYPE) {
          continue;
        }
        const owner = asIdString(entry.userId ?? entry.creator?.userId);
        if (owner && owner !== credentials.uid) {
          continue;
        }
        const id = asIdString(entry.id);
        if (id) {
          return id;
        }
      }

      if (payload.more !== true || payload.playlist.length === 0) {
        break;
      }
    }
    return null;
  }

  private async fetchSongDetails(
    credentials: NeteaseCredentials,
    ids: string[]
  ): Promise<SourceTrackCandidate[]> {
    const byId = new Map<string, SourceTrackCandidate>();

    for (let offset = 0; offset < ids.length; offset += SONG_DETAIL_BATCH_SIZE) {
      const batch = ids.slice(offset, offset + SONG_DETAIL_BATCH_SIZE);
      if (batch.length === 0) {
        continue;
      }
      const payload = await this.freshGetJson<NeteaseSongDetailPayload>(
        credentials.bridgeBaseUrl,
        '/song/detail',
        { ids: batch.join(',') },
        credentials.cookie,
        '网易云曲目详情响应格式异常'
      );
      this.assertEnvelopeCode(payload.code, null);

      if (!Array.isArray(payload.songs)) {
        throw new DomainError('UPSTREAM_ERROR', '网易云曲目详情响应缺少有效 songs 数组');
      }

      for (const rawSong of payload.songs) {
        const parsed = parseSong(rawSong);
        if (parsed) {
          byId.set(parsed.platformTrackId, parsed);
        }
      }
    }

    const ordered: SourceTrackCandidate[] = [];
    for (const id of ids) {
      const found = byId.get(id);
      if (found) {
        ordered.push(found);
      }
    }
    return ordered;
  }

  private async freshGetJson<T>(
    bridgeBaseUrl: string,
    path: string,
    query: Record<string, string>,
    cookie: string,
    formatErrorMessage: string
  ): Promise<T> {
    const url = new URL(path, bridgeBaseUrl);
    for (const [k, v] of Object.entries(query)) {
      url.searchParams.set(k, v);
    }
    url.searchParams.set('timestamp', String(freshTimestamp(this.now)));

    const { response, bodyText } = await fetchWithBodyTimeout(
      this.fetchImpl,
      url.toString(),
      {
        method: 'GET',
        headers: {
          Accept: 'application/json',
          Cookie: cookie,
          Referer: 'https://music.163.com/',
          'x-apicache-force-fetch': 'true'
        }
      },
      this.requestTimeoutMs
    );

    if (response.status === 429) {
      const retryAfterMs = parseRetryAfterMs(
        response.headers.get('retry-after'),
        this.defaultRetryAfterMs
      );
      throw new RateLimitedError(retryAfterMs, '网易云请求触发限流，已按退避策略延后重试');
    }

    if (response.status === 401 || response.status === 403) {
      throw new AuthExpiredError('netease', '网易云授权已过期，请重新连接');
    }

    if (!response.ok) {
      throw new DomainError('UPSTREAM_ERROR', `网易云只读请求失败（HTTP ${String(response.status)}）`);
    }

    let raw: unknown;
    try {
      raw = JSON.parse(bodyText);
    } catch {
      throw new DomainError('UPSTREAM_ERROR', formatErrorMessage);
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new DomainError('UPSTREAM_ERROR', formatErrorMessage);
    }
    return raw as T;
  }

  private assertEnvelopeCode(code: unknown, retryAfterHeader: string | null): void {
    if (code === undefined || code === null) {
      return;
    }
    const numeric = typeof code === 'number' ? code : Number(code);
    if (!Number.isFinite(numeric) || numeric === 200) {
      return;
    }
    if (RATE_LIMIT_CODES.has(numeric)) {
      const retryAfterMs = parseRetryAfterMs(retryAfterHeader, this.defaultRetryAfterMs);
      throw new RateLimitedError(retryAfterMs, '网易云平台风控限流，已按退避策略延后重试');
    }
    if (AUTH_EXPIRED_CODES.has(numeric)) {
      throw new AuthExpiredError('netease', '网易云授权已过期，请重新连接');
    }
    throw new DomainError('UPSTREAM_ERROR', `网易云接口返回异常状态码（code=${String(numeric)}）`);
  }
}
