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
  DEFAULT_RATE_LIMIT_COOLDOWN_MS,
  DEFAULT_REQUEST_TIMEOUT_MS,
  getBaselineAnchorSet,
  normalizeBridgeBaseUrl,
  parseBaselineCursor,
  parseNeteaseCredentials,
  parseRetryAfterMs,
  serializeBaselineCursor,
  type NeteaseCredentials
} from './credentials.js';
import {
  createNeteaseTransport,
  type NeteaseEmbeddedApi,
  type NeteaseEmbeddedRequestFn,
  type NeteaseTransport
} from './transport.js';

export interface NeteaseSourceAdapterOptions {
  /** 测试注入 fetch：一旦注入即强制走 HTTP 桥（保持既有单测与回环测试行为） */
  fetchImpl?: typeof fetch;
  /** 显式配置的自定义外部桥地址；缺省 / null 表示进程内内置直连（默认） */
  defaultBridgeBaseUrl?: string | null;
  /** 测试注入内置 api 模块（生产环境不传） */
  embeddedApi?: NeteaseEmbeddedApi;
  embeddedRequestFn?: NeteaseEmbeddedRequestFn;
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
 * - 无交集时依据锚点集合判别新旧：若歌单含旧锚点而 /likelist 不含，则 /likelist 在前；否则歌单在前；
 * - 有交集时将 /likelist 中位于「首个与歌单交集元素之前」的缺失新项置于头部；
 * - 紧跟完整歌单（保持歌单真实顺序）；
 * - 其余 /likelist 中缺失于歌单的旧项置于尾部，绝不前置到头部导致提前撞到旧锚点。
 */
function mergeLikedTrackIds(
  likelistIds: string[],
  playlistIds: string[],
  anchorIds?: Set<string>
): string[] {
  if (playlistIds.length === 0) {
    return likelistIds;
  }
  const playlistSet = new Set(playlistIds);
  const firstOverlapIndex = likelistIds.findIndex((id) => playlistSet.has(id));
  const merged: string[] = [];
  const seen = new Set<string>();

  if (firstOverlapIndex === -1) {
    const playlistHasAnchor = anchorIds ? playlistIds.some((id) => anchorIds.has(id)) : false;
    const likelistHasAnchor = anchorIds ? likelistIds.some((id) => anchorIds.has(id)) : false;
    const first = playlistHasAnchor && !likelistHasAnchor ? likelistIds : playlistIds;
    const second = first === likelistIds ? playlistIds : likelistIds;
    for (const id of first) {
      if (!seen.has(id)) {
        seen.add(id);
        merged.push(id);
      }
    }
    for (const id of second) {
      if (!seen.has(id)) {
        seen.add(id);
        merged.push(id);
      }
    }
    return merged;
  }

  if (firstOverlapIndex > 0) {
    for (let i = 0; i < firstOverlapIndex; i += 1) {
      const id = likelistIds[i];
      if (id && !seen.has(id)) {
        seen.add(id);
        merged.push(id);
      }
    }
  }
  for (const id of playlistIds) {
    if (!seen.has(id)) {
      seen.add(id);
      merged.push(id);
    }
  }
  for (let i = firstOverlapIndex + 1; i < likelistIds.length; i += 1) {
    const id = likelistIds[i];
    if (id && !seen.has(id)) {
      seen.add(id);
      merged.push(id);
    }
  }
  return merged;
}

/**
 * Seam 4：网易云音乐严格只读 SourceAdapter 实现。
 * - 默认通过进程内内置传输层直连官方接口，普通用户无需自建 / 另启任何 3000 端口连接桥；
 *   仅当显式配置了自定义 bridgeBaseUrl（或测试注入 fetchImpl）时才走外部 HTTP 桥；
 * - 绝不实现收藏 / 取消收藏等任何写入接口；
 * - HTTP 桥路径保留防缓存 timestamp 与 x-apicache-force-fetch 请求头；
 * - 首次无游标时执行 baseline-only，仅记录滚动 Top 20 锚点窗口；
 * - 畸形或缺失列表字段响应直接抛 UPSTREAM_ERROR，绝不建立空基线；
 * - 遇 429/风控限流抛结构化 RateLimitedError，过期抛脱敏 AuthExpiredError（绝不泄露 cookie）。
 */
export class NeteaseSourceAdapter implements SourceAdapter {
  readonly id = 'netease' as const;

  private readonly fetchImpl: typeof fetch;
  private readonly hasInjectedFetch: boolean;
  private readonly defaultBridgeBaseUrl: string | null;
  private readonly embeddedApi: NeteaseEmbeddedApi | undefined;
  private readonly embeddedRequestFn: NeteaseEmbeddedRequestFn | undefined;
  private readonly pageSize: number;
  private readonly playlistTrackPageSize: number;
  private readonly requestTimeoutMs: number;
  private readonly defaultRetryAfterMs: number;
  private readonly maxDeltaPages: number;
  private readonly maxPlaylistPages: number;
  private readonly now: () => number;

  constructor(options: NeteaseSourceAdapterOptions = {}) {
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.hasInjectedFetch = options.fetchImpl !== undefined;
    const rawDefaultBridge = options.defaultBridgeBaseUrl?.trim();
    this.defaultBridgeBaseUrl =
      rawDefaultBridge && rawDefaultBridge.length > 0
        ? normalizeBridgeBaseUrl(rawDefaultBridge)
        : null;
    this.embeddedApi = options.embeddedApi;
    this.embeddedRequestFn = options.embeddedRequestFn;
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
   * 通过 Cookie 探测网易云登录身份（用于扫码确认或 Cookie 导入校验）。
   * bridgeBaseUrl 缺省 / null 时使用进程内内置直连。
   */
  async verifyCookie(
    cookie: string,
    bridgeBaseUrl?: string | null
  ): Promise<{ uid: string; nickname: string; bridgeBaseUrl: string | null }> {
    return this.fetchLoginIdentity(cookie, this.resolveBridgeBaseUrl(bridgeBaseUrl));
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
        accountLabel: credentials.nickname ?? null,
        expiresAt: credentials.expiresAt,
        reason: '网易云会话已过期，请重新扫码连接'
      };
    }

    try {
      const identity = await this.fetchLoginIdentity(
        credentials.cookie,
        credentials.bridgeBaseUrl ?? null
      );
      if (identity.uid !== credentials.uid) {
        return {
          valid: false,
          accountLabel: credentials.nickname ?? null,
          expiresAt: credentials.expiresAt ?? null,
          reason: '网易云当前登录账号与已绑定账号不一致'
        };
      }
      return {
        valid: true,
        // 绝不回传完整平台账号 ID：无昵称时返回 null
        accountLabel: identity.nickname || credentials.nickname || null,
        expiresAt: credentials.expiresAt ?? null
      };
    } catch (error) {
      if (error instanceof RateLimitedError) {
        throw error;
      }
      if (error instanceof AuthExpiredError) {
        return {
          valid: false,
          accountLabel: credentials.nickname ?? null,
          expiresAt: credentials.expiresAt ?? null,
          reason: '网易云授权已过期，请重新连接'
        };
      }
      // 上游 5xx/503/超时/网络/畸形响应必须向上抛出，不得误判为鉴权失效而覆盖连接状态
      if (error instanceof DomainError) {
        throw error;
      }
      throw new DomainError('UPSTREAM_ERROR', '网易云账号校验服务暂不可用', {
        cause: error
      });
    }
  }

  async fetchLikesSince(
    account: DecryptedPlatformAccount,
    cursor: string | null
  ): Promise<LikesPageResult> {
    const credentials = this.requireCredentials(account);
    const baseline = parseBaselineCursor(cursor);
    const anchorSet = baseline ? getBaselineAnchorSet(baseline) : undefined;
    const isBaselineOnly = !baseline || !anchorSet;
    const mergedIds = await this.fetchMergedLikedIds(credentials, anchorSet, isBaselineOnly);

    // 首次无游标：仅建立滚动锚点基线，绝不一次性倒灌历史曲目
    if (isBaselineOnly) {
      const anchorIds = mergedIds.slice(0, DEFAULT_ANCHOR_WINDOW_SIZE);
      return {
        items: [],
        nextCursor: serializeBaselineCursor(anchorIds[0] ?? null, this.now(), anchorIds),
        hasMore: false
      };
    }

    const allNewIds: string[] = [];
    const maxScan = this.pageSize * this.maxDeltaPages;

    for (const id of mergedIds) {
      if (anchorSet.has(id)) {
        break;
      }
      allNewIds.push(id);
    }

    // 无新增曲目（包括取消最新首曲但第 2..20 首仍命中窗口的情况）：保持原游标不变
    if (allNewIds.length === 0) {
      return {
        items: [],
        nextCursor: cursor,
        hasMore: false
      };
    }

    // 超过单轮扫描上限时，从靠近旧锚点的最老一批向最新方向推进，确保下轮无重复、不漏歌
    const hasMore = allNewIds.length > maxScan;
    const batchStartIndex = hasMore ? allNewIds.length - maxScan : 0;
    const batchIds = hasMore ? allNewIds.slice(batchStartIndex) : allNewIds;

    const detailMap = await this.fetchSongDetailMap(credentials, batchIds);
    const missingIds = batchIds.filter((id) => !detailMap.has(id));
    if (missingIds.length > 0) {
      // 详情部分缺失时拒绝推进锚点，抛出可重试上游错误，避免永久漏歌
      throw new DomainError(
        'UPSTREAM_ERROR',
        `网易云曲目详情部分缺失（missing=${String(missingIds.length)}），已保留原游标等待重试`
      );
    }

    const items: SourceTrackCandidate[] = [];
    for (const id of batchIds) {
      const found = detailMap.get(id);
      if (found) {
        items.push(found);
      }
    }

    const newAnchorIds = mergedIds.slice(batchStartIndex, batchStartIndex + DEFAULT_ANCHOR_WINDOW_SIZE);
    return {
      items,
      nextCursor: serializeBaselineCursor(newAnchorIds[0] ?? null, this.now(), newAnchorIds),
      hasMore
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
    bridgeBaseUrl: string | null
  ): Promise<{ uid: string; nickname: string; bridgeBaseUrl: string | null }> {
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

  private async fetchMergedLikedIds(
    credentials: NeteaseCredentials,
    anchorIds?: Set<string>,
    baselineOnly = false
  ): Promise<string[]> {
    const likelistIds = await this.fetchLikelistIds(credentials);
    const playlistIds = await this.fetchLikedPlaylistIds(credentials, baselineOnly);
    return mergeLikedTrackIds(likelistIds, playlistIds, anchorIds);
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
      if (!id) {
        throw new DomainError('UPSTREAM_ERROR', '网易云喜爱列表响应包含非法曲目 ID');
      }
      if (!seen.has(id)) {
        seen.add(id);
        ids.push(id);
      }
    }
    return ids;
  }

  private async fetchLikedPlaylistIds(
    credentials: NeteaseCredentials,
    baselineOnly = false
  ): Promise<string[]> {
    const playlistId =
      credentials.likedPlaylistId ?? (await this.resolveLikedPlaylistId(credentials));

    if (!playlistId) {
      return [];
    }

    // 首次建基线只需最新锚点窗口（Top 20），绝不分页拉取全量数千首曲目
    const pageLimit = baselineOnly
      ? Math.min(this.playlistTrackPageSize, DEFAULT_ANCHOR_WINDOW_SIZE)
      : this.playlistTrackPageSize;
    const maxPages = baselineOnly ? 1 : this.maxPlaylistPages;

    const ids: string[] = [];
    const seen = new Set<string>();
    for (let page = 0; page < maxPages; page += 1) {
      const offset = page * pageLimit;
      const payload = await this.freshGetJson<NeteasePlaylistTracksPayload>(
        credentials.bridgeBaseUrl,
        '/playlist/track/all',
        {
          id: playlistId,
          limit: String(pageLimit),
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
        if (!rawSong || typeof rawSong !== 'object') {
          throw new DomainError('UPSTREAM_ERROR', '网易云喜欢的音乐歌单包含非法曲目条目');
        }
        const id = asIdString((rawSong as { id?: unknown }).id);
        if (!id) {
          throw new DomainError('UPSTREAM_ERROR', '网易云喜欢的音乐歌单包含非法曲目 ID');
        }
        if (!seen.has(id)) {
          seen.add(id);
          ids.push(id);
          addedThisPage += 1;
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

  private async fetchSongDetailMap(
    credentials: NeteaseCredentials,
    ids: string[]
  ): Promise<Map<string, SourceTrackCandidate>> {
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

    return byId;
  }

  private async fetchSongDetails(
    credentials: NeteaseCredentials,
    ids: string[]
  ): Promise<SourceTrackCandidate[]> {
    const byId = await this.fetchSongDetailMap(credentials, ids);
    const ordered: SourceTrackCandidate[] = [];
    for (const id of ids) {
      const found = byId.get(id);
      if (found) {
        ordered.push(found);
      }
    }
    return ordered;
  }

  private resolveBridgeBaseUrl(explicit?: string | null): string | null {
    const trimmed = explicit?.trim();
    if (trimmed && trimmed.length > 0) {
      return normalizeBridgeBaseUrl(trimmed);
    }
    return this.defaultBridgeBaseUrl;
  }

  private transportFor(bridgeBaseUrl: string | null | undefined): NeteaseTransport {
    return createNeteaseTransport({
      bridgeBaseUrl,
      // 仅在测试显式注入 fetch 时强制走 HTTP 桥；生产默认走内置直连
      fetchImpl: this.hasInjectedFetch ? this.fetchImpl : undefined,
      timeoutMs: this.requestTimeoutMs,
      now: this.now,
      embeddedApi: this.embeddedApi,
      embeddedRequestFn: this.embeddedRequestFn
    });
  }

  private async freshGetJson<T>(
    bridgeBaseUrl: string | null | undefined,
    path: string,
    query: Record<string, string>,
    cookie: string,
    formatErrorMessage: string
  ): Promise<T> {
    const transport = this.transportFor(bridgeBaseUrl);
    const result = await transport.send({
      path,
      query,
      cookie,
      timeoutMessage: '网易云只读请求超时'
    });

    if (result.status === 429) {
      const retryAfterMs = parseRetryAfterMs(result.retryAfter, this.defaultRetryAfterMs);
      throw new RateLimitedError(retryAfterMs, '网易云请求触发限流，已按退避策略延后重试');
    }

    if (result.status === 401 || result.status === 403 || result.status === 301 || result.status === 302) {
      throw new AuthExpiredError('netease', '网易云授权已过期，请重新连接');
    }

    if (result.status < 200 || result.status >= 300) {
      // 兼容部分桥 / 内置库将 -460 包装为 400、或将 429/301/401/403 包装为 502 的情形
      if (result.json && typeof result.json === 'object' && !Array.isArray(result.json)) {
        const bodyCode = (result.json as { code?: unknown }).code;
        if (typeof bodyCode === 'number' && Number.isFinite(bodyCode)) {
          if (RATE_LIMIT_CODES.has(bodyCode)) {
            const retryAfterMs = parseRetryAfterMs(result.retryAfter, this.defaultRetryAfterMs);
            throw new RateLimitedError(retryAfterMs, '网易云平台风控限流，已按退避策略延后重试');
          }
          if (AUTH_EXPIRED_CODES.has(bodyCode)) {
            throw new AuthExpiredError('netease', '网易云授权已过期，请重新连接');
          }
        }
      }
      throw new DomainError('UPSTREAM_ERROR', `网易云只读请求失败（HTTP ${String(result.status)}）`);
    }

    const raw = result.json;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new DomainError('UPSTREAM_ERROR', formatErrorMessage);
    }
    return raw as T;
  }

  private assertEnvelopeCode(code: unknown, retryAfterHeader: string | null): void {
    if (code === undefined || code === null) {
      return;
    }
    if (typeof code !== 'number' || !Number.isFinite(code)) {
      throw new DomainError('UPSTREAM_ERROR', '网易云接口返回非法响应状态码');
    }
    if (code === 200) {
      return;
    }
    if (RATE_LIMIT_CODES.has(code)) {
      const retryAfterMs = parseRetryAfterMs(retryAfterHeader, this.defaultRetryAfterMs);
      throw new RateLimitedError(retryAfterMs, '网易云平台风控限流，已按退避策略延后重试');
    }
    if (AUTH_EXPIRED_CODES.has(code)) {
      throw new AuthExpiredError('netease', '网易云授权已过期，请重新连接');
    }
    throw new DomainError('UPSTREAM_ERROR', `网易云接口返回异常状态码（code=${String(code)}）`);
  }
}
