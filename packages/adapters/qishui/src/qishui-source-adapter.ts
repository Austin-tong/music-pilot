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
  getBaselineAnchorSet,
  parseBaselineCursor,
  parseQishuiCredentials,
  parseRetryAfterMs,
  serializeBaselineCursor,
  serializeQishuiCredentials,
  type QishuiCredentials
} from './credentials.js';
import { DEFAULT_QISHUI_BASE_URL, DEFAULT_RATE_LIMIT_COOLDOWN_MS } from './qr-login.js';

function verifiedIdentity(credentials: QishuiCredentials, platformUserId: string) {
  if (credentials.platformUserId) return {};
  return {
    credentialsForStorage: () => serializeQishuiCredentials({ ...credentials, platformUserId })
  };
}

export interface QishuiSourceAdapterOptions {
  fetchImpl?: typeof fetch;
  baseUrl?: string;
  pageSize?: number;
  /** 增量拉取单次最大翻页数，避免异常数据无限翻页 */
  maxDeltaPages?: number;
  defaultRetryAfterMs?: number;
  now?: () => number;
}

interface QishuiMePayload {
  status_code?: unknown;
  my_info?: {
    id?: unknown;
    nickname?: unknown;
    public_name?: unknown;
  };
}

interface QishuiRawArtist {
  name?: unknown;
}

interface QishuiRawTrack {
  id?: unknown;
  name?: unknown;
  title?: unknown;
  songname?: unknown;
  public_title?: unknown;
  artists?: unknown;
  artist?: unknown;
  album?: unknown;
  al?: unknown;
  duration?: unknown;
  dt?: unknown;
  isrc?: unknown;
  share_url?: unknown;
  url?: unknown;
  cover_url?: unknown;
  pic_url?: unknown;
}

interface QishuiMixedCollectionItem {
  playable?: QishuiRawTrack;
  collected_at?: unknown;
  created_at?: unknown;
  add_time?: unknown;
  like_time?: unknown;
}

interface QishuiCollectionPayload {
  status_code?: unknown;
  status_info?: unknown;
  mixed_collections?: unknown;
  has_more?: unknown;
  cursor?: unknown;
  next_cursor?: unknown;
  total_num?: unknown;
  total?: unknown;
}

interface QishuiPlaylistSummary {
  id?: unknown;
  title?: unknown;
  type?: unknown;
  count_tracks?: unknown;
  resource_cnt?: {
    track_cnt?: unknown;
  };
}

interface QishuiMyPlaylistsPayload {
  status_code?: unknown;
  status_info?: unknown;
  playlists?: unknown;
  has_more?: unknown;
  next_cursor?: unknown;
  cursor?: unknown;
}

interface QishuiMediaResourceItem {
  id?: unknown;
  type?: unknown;
  playable?: QishuiRawTrack;
  track?: QishuiRawTrack;
  entity?: {
    track?: QishuiRawTrack;
    track_wrapper?: {
      track?: QishuiRawTrack;
    };
  };
  collected_at?: unknown;
  created_at?: unknown;
  add_time?: unknown;
  like_time?: unknown;
}

interface QishuiPlaylistDetailPayload {
  status_code?: unknown;
  status_info?: unknown;
  media_resources?: unknown;
  has_more?: unknown;
  cursor?: unknown;
  next_cursor?: unknown;
  total_num?: unknown;
  total?: unknown;
  playlist?: QishuiPlaylistSummary;
}

interface LikesPageResultInternal {
  items: SourceTrackCandidate[];
  serverCursor: string | null;
  hasMore: boolean;
  total: number | null;
  skippedNonTrack?: boolean;
}

interface LikedPlaylistFallbackContext {
  resolvedPlaylistId: string | null;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseNonNegativeSafeInt(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

const DEFAULT_PAGE_SIZE = 50;
const DEFAULT_MAX_DELTA_PAGES = 10;
const AUTH_EXPIRED_STATUS_CODES = new Set(['1001', '1002', '1003', '401', '403']);
const RATE_LIMIT_STATUS_CODES = new Set(['7', '429', '10008']);

export const QISHUI_PC_USER_AGENT = 'LunaPC/3.3.0(359450208)';

function buildQishuiPcHeaders(cookie: string): Record<string, string> {
  return {
    Accept: 'application/json, text/javascript',
    'Accept-Language': 'zh-CN,zh;q=0.9',
    'User-Agent': QISHUI_PC_USER_AGENT,
    'x-luna-background-type': 'foreground',
    'x-luna-is-background-req': '0',
    'x-luna-is-local-user': '1',
    Cookie: cookie
  };
}

function applyQishuiPcQueryParams(url: URL, credentials: QishuiCredentials): void {
  url.searchParams.set('aid', credentials.device.aid);
  url.searchParams.set('app_name', 'luna_pc');
  url.searchParams.set('region', 'cn');
  url.searchParams.set('geo_region', 'cn');
  url.searchParams.set('os_region', 'cn');
  url.searchParams.set('device_id', credentials.device.deviceId);
  url.searchParams.set('install_id', credentials.device.installId);
  url.searchParams.set('iid', credentials.device.installId);
  url.searchParams.set('version_name', '3.3.0');
  url.searchParams.set('version_code', '30030000');
  url.searchParams.set('channel', 'official');
  url.searchParams.set('ac', 'wifi');
  url.searchParams.set('tz_name', 'Asia/Shanghai');
  url.searchParams.set('device_platform', 'windows');
  url.searchParams.set('device_type', 'Windows');
  url.searchParams.set('os_version', 'Windows 11');
}

function asText(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function asIdString(value: unknown): string {
  if (typeof value === 'string') {
    return value.trim();
  }
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) {
    return String(value);
  }
  return '';
}

function parseArtistName(raw: unknown): string {
  if (typeof raw === 'string') {
    return raw.trim();
  }
  if (!Array.isArray(raw)) {
    return '';
  }
  const names: string[] = [];
  for (const item of raw) {
    if (typeof item === 'string' && item.trim().length > 0) {
      names.push(item.trim());
    } else if (item && typeof item === 'object') {
      const name = asText((item as QishuiRawArtist).name);
      if (name.length > 0) {
        names.push(name);
      }
    }
  }
  return names.join(' / ');
}

function parseAlbumName(raw: unknown): string | null {
  if (typeof raw === 'string' && raw.trim().length > 0) {
    return raw.trim();
  }
  if (raw && typeof raw === 'object') {
    const name = asText((raw as { name?: unknown }).name);
    return name.length > 0 ? name : null;
  }
  return null;
}

function parseDurationMs(raw: QishuiRawTrack): number | null {
  const candidate = raw.duration ?? raw.dt;
  if (typeof candidate !== 'number' || !Number.isFinite(candidate) || candidate <= 0) {
    return null;
  }
  // 汽水曲目时长通常以秒上报，小于 10000 视为秒并转换为毫秒
  return candidate < 10_000 ? Math.round(candidate * 1000) : Math.round(candidate);
}

function parseIsrc(raw: unknown): string | null {
  const text = asText(raw).toUpperCase();
  if (/^[A-Z]{2}[A-Z0-9]{3}\d{7}$/.test(text)) {
    return text;
  }
  return null;
}

function parseHttpUrl(value: unknown): string | null {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed.startsWith('https://') || trimmed.startsWith('http://')) {
      return trimmed;
    }
    return null;
  }
  if (value && typeof value === 'object') {
    const obj = value as { urls?: unknown; uri?: unknown; url?: unknown };
    if (Array.isArray(obj.urls)) {
      for (const entry of obj.urls) {
        const parsed = parseHttpUrl(entry);
        if (parsed) {
          return parsed;
        }
      }
    }
    const direct = parseHttpUrl(obj.url) ?? parseHttpUrl(obj.uri);
    if (direct) {
      return direct;
    }
  }
  return null;
}

function parseArtworkUrl(raw: QishuiRawTrack): string | null {
  const direct = parseHttpUrl(raw.cover_url) ?? parseHttpUrl(raw.pic_url);
  if (direct) {
    return direct;
  }
  const albumObj = raw.album ?? raw.al;
  if (albumObj && typeof albumObj === 'object') {
    const al = albumObj as {
      url_cover?: unknown;
      cover_url?: unknown;
      pic_url?: unknown;
      cover?: unknown;
      picUrl?: unknown;
    };
    return (
      parseHttpUrl(al.url_cover) ??
      parseHttpUrl(al.cover_url) ??
      parseHttpUrl(al.pic_url) ??
      parseHttpUrl(al.cover) ??
      parseHttpUrl(al.picUrl)
    );
  }
  return null;
}

function parseCollectedAtMs(entry: QishuiMixedCollectionItem): number | null {
  const raw = entry.collected_at ?? entry.like_time ?? entry.add_time ?? entry.created_at;
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    // 10 位秒级时间戳转换为 13 位毫秒级
    return raw < 10_000_000_000 ? Math.round(raw * 1000) : Math.round(raw);
  }
  if (typeof raw === 'string' && raw.trim().length > 0) {
    const numeric = Number(raw.trim());
    if (Number.isFinite(numeric) && numeric > 0) {
      return numeric < 10_000_000_000 ? Math.round(numeric * 1000) : Math.round(numeric);
    }
    const parsedDate = Date.parse(raw.trim());
    if (!Number.isNaN(parsedDate) && parsedDate > 0) {
      return parsedDate;
    }
  }
  return null;
}

function parseTrackItem(
  raw: QishuiRawTrack,
  entry?: QishuiMixedCollectionItem
): SourceTrackCandidate | null {
  const id = asIdString(raw.id);
  const title =
    asText(raw.name) || asText(raw.title) || asText(raw.songname) || asText(raw.public_title);
  if (!id || !title) {
    return null;
  }
  const artist = parseArtistName(raw.artists ?? raw.artist) || '未知艺人';
  const album = parseAlbumName(raw.album ?? raw.al);
  const isrc = parseIsrc(raw.isrc);
  const durationMs = parseDurationMs(raw);
  const artworkUrl = parseArtworkUrl(raw);
  const collectedAt = entry ? parseCollectedAtMs(entry) : null;
  const url =
    asText(raw.share_url) ||
    asText(raw.url) ||
    `https://music.douyin.com/qishui/share/track?track_id=${id}`;

  return {
    platform: 'qishui',
    platformTrackId: id,
    title,
    artist,
    album,
    isrc,
    durationMs,
    url,
    artworkUrl,
    collectedAt
  };
}

/**
 * Seam 4：汽水音乐严格只读 SourceAdapter 实现。
 * - 不实现任何写入/收藏接口；
 * - 首次无游标时执行 baseline-only 模式，仅记录滚动锚点窗口而不涌入历史曲目；
 * - 增量拉取支持跨页翻页直至命中锚点或末尾（若触及单轮上限准确返回 hasMore: true）；
 * - 畸形/空体/缺失列表字段响应抛出脱敏 UPSTREAM_ERROR，绝不建立空基线；
 * - HTTP 429 或平台限流码抛出结构化 RateLimitedError；
 * - 凭据过期或缺失抛出脱敏 AuthExpiredError（绝不泄露上游原文或 sessionid/Cookie）。
 */
export class QishuiSourceAdapter implements SourceAdapter {
  readonly id = 'qishui' as const;

  private readonly fetchImpl: typeof fetch;
  private readonly baseUrl: string;
  private readonly pageSize: number;
  private readonly maxDeltaPages: number;
  private readonly defaultRetryAfterMs: number;
  private readonly now: () => number;

  constructor(options: QishuiSourceAdapterOptions = {}) {
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.baseUrl = (options.baseUrl ?? DEFAULT_QISHUI_BASE_URL).replace(/\/+$/, '');
    this.pageSize = Math.min(Math.max(1, options.pageSize ?? DEFAULT_PAGE_SIZE), 100);
    this.maxDeltaPages = Math.max(1, options.maxDeltaPages ?? DEFAULT_MAX_DELTA_PAGES);
    this.defaultRetryAfterMs = options.defaultRetryAfterMs ?? DEFAULT_RATE_LIMIT_COOLDOWN_MS;
    this.now = options.now ?? (() => Date.now());
  }

  async checkAuth(account: DecryptedPlatformAccount): Promise<AuthCheckResult> {
    const credentials = parseQishuiCredentials(account.credentials);
    if (!credentials) {
      return {
        valid: false,
        accountLabel: null,
        expiresAt: null,
        reason: '汽水凭据格式无效或缺失'
      };
    }

    if (credentials.expiresAt && credentials.expiresAt <= this.now()) {
      return {
        valid: false,
        accountLabel: credentials.nickname ?? null,
        expiresAt: credentials.expiresAt,
        reason: '汽水会话已过期，请重新扫码连接'
      };
    }

    try {
      const me = await this.fetchMe(credentials);
      return {
        ...verifiedIdentity(credentials, me.userId),
        valid: true,
        accountLabel: me.nickname || credentials.nickname || null,
        expiresAt: credentials.expiresAt ?? null
      };
    } catch (error) {
      if (error instanceof AuthExpiredError) {
        return {
          valid: false,
          accountLabel: credentials.nickname ?? null,
          expiresAt: credentials.expiresAt ?? null,
          reason: '汽水授权已失效，请重新扫码连接'
        };
      }
      if (error instanceof RateLimitedError || error instanceof DomainError) {
        throw error;
      }
      throw new DomainError('UPSTREAM_ERROR', '汽水账号校验上游请求失败，请稍后重试');
    }
  }

  async fetchLikesSince(
    account: DecryptedPlatformAccount,
    cursor: string | null
  ): Promise<LikesPageResult> {
    const credentials = this.requireCredentials(account);
    const platformUserId = credentials.platformUserId ?? (await this.fetchMe(credentials)).userId;

    const identity = verifiedIdentity(credentials, platformUserId);
    const baseline = parseBaselineCursor(cursor);
    const fallbackCtx: LikedPlaylistFallbackContext = { resolvedPlaylistId: null };

    // 首次无游标：仅建立滚动锚点基线（baseline-only），不涌入历史老歌
    if (!baseline) {
      let currentCursor = '';
      const visitedCursors = new Set<string>();
      let anchorIds: string[] = [];
      let lastServerCursor: string | null = null;

      for (let pageIndex = 0; pageIndex < this.maxDeltaPages; pageIndex += 1) {
        const page = await this.fetchLikesPage(
          credentials,
          platformUserId,
          currentCursor,
          this.pageSize,
          fallbackCtx
        );
        lastServerCursor = page.serverCursor;

        if (page.items.length > 0) {
          anchorIds = page.items
            .slice(0, DEFAULT_ANCHOR_WINDOW_SIZE)
            .map((item) => item.platformTrackId);
          break;
        }

        if (!page.hasMore) {
          break;
        }

        if (
          !page.serverCursor ||
          page.serverCursor === currentCursor ||
          visitedCursors.has(page.serverCursor)
        ) {
          throw new DomainError('UPSTREAM_ERROR', '汽水基线分页游标无效或循环，请稍后重试');
        }

        visitedCursors.add(page.serverCursor);
        currentCursor = page.serverCursor;
        if (pageIndex === this.maxDeltaPages - 1) {
          throw new DomainError('UPSTREAM_ERROR', '汽水基线空页超过上限，请稍后重试');
        }
      }

      const topTrackId = anchorIds[0] ?? null;
      return {
        ...identity,
        items: [],
        nextCursor: serializeBaselineCursor(topTrackId, lastServerCursor, this.now(), anchorIds),
        hasMore: false
      };
    }

    const anchorSet = getBaselineAnchorSet(baseline);
    const newItems: SourceTrackCandidate[] = [];
    // 仅续扫字段用于翻页。旧版 serverCursor 只是建立基线时的分页信息。
    const scan = baseline.scan;
    const topAnchorIds = scan?.head ?? [];
    const hadNewItems = topAnchorIds.length > 0;
    const seenIds = new Set([...topAnchorIds, ...(scan?.recentIds ?? [])]);
    let serverCursor = scan?.next ?? '';
    let hitAnchor = false;
    let reachedEnd = false;
    let lastServerCursor: string | null = null;
    const firstCursors = new Set(scan?.firstCursors);
    const visitedCursors = new Set(scan?.recentCursors);
    let checkpoint = scan?.checkpoint ?? '';
    let distance = scan?.distance ?? 0;
    let interval = scan?.interval ?? 1;

    for (let pageIndex = 0; pageIndex < this.maxDeltaPages; pageIndex += 1) {
      const page = await this.fetchLikesPage(
        credentials,
        platformUserId,
        serverCursor,
        this.pageSize,
        fallbackCtx
      );
      lastServerCursor = page.serverCursor;

      for (const item of page.items) {
        if (topAnchorIds.length < DEFAULT_ANCHOR_WINDOW_SIZE && !topAnchorIds.includes(item.platformTrackId)) {
          topAnchorIds.push(item.platformTrackId);
        }
        if (anchorSet.has(item.platformTrackId)) {
          hitAnchor = true;
          break;
        }
        if (!seenIds.has(item.platformTrackId)) {
          seenIds.add(item.platformTrackId);
          newItems.push(item);
        }
      }

      if (hitAnchor) {
        reachedEnd = true;
        break;
      }

      // 空页也可能指向有效的下一页。分页链损坏时整批重试，不能提交新锚点。
      if (!page.hasMore) {
        reachedEnd = true;
        break;
      }
      // 旧版可能在第二圈持久化了检查点，修复后的必经页仍会命中它。
      // 仅遇到这种旧断点时重建检测路径，不丢弃已投递窗口，也不增加本批请求预算。
      if (scan && !scan.firstCursors && checkpoint && checkpoint === scan.checkpoint &&
          page.serverCursor === checkpoint &&
          !visitedCursors.has(checkpoint) && !firstCursors.has(checkpoint)) {
        serverCursor = '';
        checkpoint = '';
        distance = 0;
        interval = 1;
        visitedCursors.clear();
        firstCursors.clear();
        break;
      }
      if (!page.serverCursor || page.serverCursor === serverCursor ||
          firstCursors.has(page.serverCursor) || page.serverCursor === checkpoint ||
          visitedCursors.has(page.serverCursor)) {
        throw new DomainError('UPSTREAM_ERROR', '汽水增量分页游标无效或循环，请稍后重试');
      }

      // 首段入口跨批固定，回跳时在错误边停止，重试从错误边之前读取修复页。
      // 近邻窗口拦截短环，其他跨批循环用 Brent 倍增检查点检测。
      if (firstCursors.size < 20) firstCursors.add(page.serverCursor);
      if (++distance === interval) {
        checkpoint = page.serverCursor;
        distance = 0;
        interval *= 2;
      }
      visitedCursors.add(page.serverCursor);
      serverCursor = page.serverCursor;
    }

    if (!reachedEnd) {
      // 成功投递后由调用方一并提交续扫位置。保留扫描开始时的头部，
      // 扫描期间插到首页的新歌在下一轮从首页读取。跨批去重窗口最多一页。
      return {
        ...identity,
        items: newItems,
        nextCursor: JSON.stringify({
          ...baseline,
          scan: {
            next: serverCursor,
            head: topAnchorIds,
            recentIds: Array.from(seenIds).slice(-100),
            firstCursors: Array.from(firstCursors),
            recentCursors: Array.from(visitedCursors).slice(-20),
            checkpoint, distance, interval
          }
        }),
        hasMore: true
      };
    }

    // 命中旧锚点本身不算新增。仅翻过空页时完整保留旧窗口。
    if (!newItems.length && !hadNewItems) {
      const nextCursor = scan ? JSON.stringify({ ...baseline, scan: undefined }) : cursor;
      return { ...identity, items: [], nextCursor, hasMore: false };
    }

    const newTopId = topAnchorIds[0] ?? null;
    return {
      ...identity,
      items: newItems,
      nextCursor: serializeBaselineCursor(newTopId, lastServerCursor, this.now(), topAnchorIds),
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
   * 显式「分批导入历史我喜欢」方法：支持自定义 pageSize 与 serverCursor。
   */
  async fetchHistoryBatch(
    account: DecryptedPlatformAccount,
    page: number,
    pageSize: number = this.pageSize,
    explicitCursor?: string | null
  ): Promise<{
    items: SourceTrackCandidate[];
    nextCursor: string | null;
    hasMore: boolean;
    total: number | null;
  }> {
    const credentials = this.requireCredentials(account);
    const platformUserId = credentials.platformUserId ?? (await this.fetchMe(credentials)).userId;
    const boundedSize = Math.min(Math.max(1, pageSize), 100);
    const fallbackCtx: LikedPlaylistFallbackContext = { resolvedPlaylistId: null };

    if (explicitCursor !== undefined && explicitCursor !== null) {
      const visitedCursors = new Set<string>(explicitCursor ? [explicitCursor] : []);
      const result = await this.fetchNextNonEmptyHistoryPage(
        credentials,
        platformUserId,
        explicitCursor,
        boundedSize,
        fallbackCtx,
        visitedCursors,
        true
      );
      return {
        items: result.items,
        nextCursor: result.nextCursor,
        hasMore: result.hasMore,
        total: result.total
      };
    }

    const safePage = Math.max(1, Math.floor(page));
    let currentCursor = '';
    const visitedCursors = new Set<string>();

    for (let currentPage = 1; currentPage <= safePage; currentPage += 1) {
      const batch = await this.fetchNextNonEmptyHistoryPage(
        credentials,
        platformUserId,
        currentCursor,
        boundedSize,
        fallbackCtx,
        visitedCursors,
        false
      );

      if (currentPage === safePage) {
        return {
          items: batch.items,
          nextCursor: batch.nextCursor,
          hasMore: batch.hasMore,
          total: batch.total
        };
      }

      if (!batch.hasMore || !batch.nextCursor) {
        return {
          items: [],
          nextCursor: null,
          hasMore: false,
          total: batch.total
        };
      }
      visitedCursors.add(batch.nextCursor);
      currentCursor = batch.nextCursor;
    }

    return {
      items: [],
      nextCursor: null,
      hasMore: false,
      total: null
    };
  }

  private async fetchNextNonEmptyHistoryPage(
    credentials: QishuiCredentials,
    platformUserId: string,
    startCursor: string,
    count: number,
    fallbackCtx: LikedPlaylistFallbackContext,
    visitedCursors: Set<string>,
    allowInitialStall: boolean
  ): Promise<{
    items: SourceTrackCandidate[];
    nextCursor: string | null;
    hasMore: boolean;
    total: number | null;
  }> {
    let currentCursor = startCursor;

    for (let step = 0; step < this.maxDeltaPages; step += 1) {
      const batch = await this.fetchLikesPage(
        credentials,
        platformUserId,
        currentCursor,
        count,
        fallbackCtx
      );

      const cursorStalled =
        !batch.serverCursor ||
        batch.serverCursor === currentCursor ||
        visitedCursors.has(batch.serverCursor);

      if (batch.items.length > 0) {
        return {
          items: batch.items,
          nextCursor: cursorStalled ? null : batch.serverCursor,
          hasMore: cursorStalled ? false : batch.hasMore,
          total: batch.total
        };
      }

      if (!batch.hasMore) {
        return {
          items: [],
          nextCursor: null,
          hasMore: false,
          total: batch.total
        };
      }

      if (cursorStalled || !batch.serverCursor) {
        if (allowInitialStall && step === 0 && !batch.skippedNonTrack) {
          return {
            items: [],
            nextCursor: null,
            hasMore: false,
            total: batch.total
          };
        }
        throw new DomainError('UPSTREAM_ERROR', '汽水历史分页游标无效或循环，请稍后重试');
      }

      visitedCursors.add(batch.serverCursor);
      currentCursor = batch.serverCursor;
    }

    throw new DomainError('UPSTREAM_ERROR', '汽水历史分页空页超过上限，请稍后重试');
  }

  private requireCredentials(account: DecryptedPlatformAccount): QishuiCredentials {
    const credentials = parseQishuiCredentials(account.credentials);
    if (!credentials) {
      throw new AuthExpiredError('qishui', '汽水授权凭据无效或已过期，请重新扫码连接');
    }
    if (credentials.expiresAt && credentials.expiresAt <= this.now()) {
      throw new AuthExpiredError('qishui', '汽水授权已过期，请重新扫码连接');
    }
    return credentials;
  }

  async fetchMe(credentials: QishuiCredentials): Promise<{ userId: string; nickname: string }> {
    const url = new URL('/luna/pc/me', this.baseUrl);
    applyQishuiPcQueryParams(url, credentials);

    const response = await this.fetchImpl(url.toString(), {
      method: 'GET',
      headers: buildQishuiPcHeaders(credentials.cookie)
    });

    this.assertHttpStatus(response);
    const payload = await this.readJsonObject<QishuiMePayload>(response, '汽水账号响应格式异常');
    this.assertEnvelopeStatus(payload.status_code, response.headers.get('retry-after'));

    const info = payload.my_info;
    const userId = asIdString(info?.id);
    if (!userId) {
      throw new AuthExpiredError('qishui', '汽水授权已失效，无法读取账号信息');
    }
    const nickname = asText(info?.nickname) || asText(info?.public_name);
    return { userId, nickname };
  }

  private async fetchLikesPage(
    credentials: QishuiCredentials,
    platformUserId: string,
    serverCursor: string,
    count: number,
    fallbackCtx: LikedPlaylistFallbackContext
  ): Promise<LikesPageResultInternal> {
    if (fallbackCtx.resolvedPlaylistId) {
      return this.fetchLikedPlaylistDetailPage(
        credentials,
        fallbackCtx.resolvedPlaylistId,
        serverCursor,
        count
      );
    }

    const url = new URL('/luna/pc/user/collection/mixed', this.baseUrl);
    url.searchParams.set('user_id', platformUserId);
    url.searchParams.set('cursor', serverCursor);
    url.searchParams.set('count', String(count));
    url.searchParams.set('item_types', 'track');
    applyQishuiPcQueryParams(url, credentials);

    const response = await this.fetchImpl(url.toString(), {
      method: 'GET',
      headers: buildQishuiPcHeaders(credentials.cookie)
    });

    this.assertHttpStatus(response);
    const payload = await this.readJsonObject<QishuiCollectionPayload>(
      response,
      '汽水喜爱列表响应格式异常'
    );
    this.assertEnvelopeStatus(payload.status_code, response.headers.get('retry-after'));

    // 真实汽水接口对部分账号会返回仅含 status_info 的空信封（省略 status_code 与 mixed_collections），
    // 此时回退到「我喜欢的音乐」歌单详情接口（/luna/pc/me/playlist -> /luna/pc/playlist/detail）。
    if (payload.mixed_collections === undefined && isPlainObject(payload.status_info)) {
      const playlistId = await this.resolveLikedPlaylistId(credentials);
      fallbackCtx.resolvedPlaylistId = playlistId;
      return this.fetchLikedPlaylistDetailPage(credentials, playlistId, serverCursor, count);
    }

    // 畸形响应校验：必须显式包含 mixed_collections 数组（空列表应为 []），否则绝不建空基线
    if (!Array.isArray(payload.mixed_collections)) {
      throw new DomainError('UPSTREAM_ERROR', '汽水喜爱列表响应缺少有效条目列表');
    }

    const rawItems = payload.mixed_collections as QishuiMixedCollectionItem[];
    const items: SourceTrackCandidate[] = [];
    for (const entry of rawItems) {
      if (entry && typeof entry === 'object' && entry.playable && typeof entry.playable === 'object') {
        const parsed = parseTrackItem(entry.playable, entry);
        if (parsed) {
          items.push(parsed);
        }
      }
    }

    const rawNext = asText(payload.next_cursor ?? payload.cursor);
    const nextCursor = rawNext.length > 0 ? rawNext : null;
    const hasMore = payload.has_more === true;
    const total = parseNonNegativeSafeInt(payload.total_num ?? payload.total);

    return {
      items,
      serverCursor: nextCursor,
      hasMore,
      total
    };
  }

  private async resolveLikedPlaylistId(credentials: QishuiCredentials): Promise<string> {
    const url = new URL('/luna/pc/me/playlist', this.baseUrl);
    url.searchParams.set('cursor', '');
    url.searchParams.set('count', '50');
    applyQishuiPcQueryParams(url, credentials);

    const response = await this.fetchImpl(url.toString(), {
      method: 'GET',
      headers: buildQishuiPcHeaders(credentials.cookie)
    });

    this.assertHttpStatus(response);
    const payload = await this.readJsonObject<QishuiMyPlaylistsPayload>(
      response,
      '汽水喜爱列表响应格式异常'
    );
    this.assertEnvelopeStatus(payload.status_code, response.headers.get('retry-after'));

    if (!Array.isArray(payload.playlists)) {
      throw new DomainError('UPSTREAM_ERROR', '汽水喜爱列表响应缺少有效条目列表');
    }

    const playlists = payload.playlists as QishuiPlaylistSummary[];
    const liked =
      playlists.find((entry) => entry && typeof entry === 'object' && entry.type === 1) ??
      playlists.find(
        (entry) => entry && typeof entry === 'object' && asText(entry.title) === '我喜欢的音乐'
      );
    const playlistId = liked ? asIdString(liked.id) : '';
    if (!playlistId) {
      throw new DomainError('UPSTREAM_ERROR', '汽水喜爱列表响应缺少有效条目列表');
    }
    return playlistId;
  }

  private async fetchLikedPlaylistDetailPage(
    credentials: QishuiCredentials,
    playlistId: string,
    serverCursor: string,
    count: number
  ): Promise<LikesPageResultInternal> {
    const url = new URL('/luna/pc/playlist/detail', this.baseUrl);
    url.searchParams.set('playlist_id', playlistId);
    url.searchParams.set('cursor', serverCursor);
    url.searchParams.set('count', String(count));
    applyQishuiPcQueryParams(url, credentials);

    const response = await this.fetchImpl(url.toString(), {
      method: 'GET',
      headers: buildQishuiPcHeaders(credentials.cookie)
    });

    this.assertHttpStatus(response);
    const payload = await this.readJsonObject<QishuiPlaylistDetailPayload>(
      response,
      '汽水喜爱列表响应格式异常'
    );
    this.assertEnvelopeStatus(payload.status_code, response.headers.get('retry-after'));

    const hasMore = payload.has_more === true;
    const isDeclaredEmptyPlaylist =
      payload.media_resources === undefined &&
      !hasMore &&
      payload.playlist?.count_tracks === 0;
    if (!Array.isArray(payload.media_resources) && !isDeclaredEmptyPlaylist) {
      throw new DomainError('UPSTREAM_ERROR', '汽水喜爱列表响应缺少有效条目列表');
    }

    const rawItems = Array.isArray(payload.media_resources)
      ? (payload.media_resources as QishuiMediaResourceItem[])
      : [];
    const items: SourceTrackCandidate[] = [];
    let skippedNonTrack = false;
    for (const entry of rawItems) {
      if (!entry || typeof entry !== 'object') {
        continue;
      }
      if (typeof entry.type === 'string' && entry.type !== 'track') {
        skippedNonTrack = true;
        continue;
      }
      const rawTrack =
        entry.entity?.track_wrapper?.track ??
        entry.entity?.track ??
        entry.track ??
        entry.playable;
      if (rawTrack && typeof rawTrack === 'object') {
        const parsed = parseTrackItem(rawTrack, entry);
        if (parsed) {
          items.push(parsed);
        }
      }
    }

    const rawNext = asText(payload.next_cursor ?? payload.cursor);
    const nextCursor = rawNext.length > 0 ? rawNext : null;
    const total = parseNonNegativeSafeInt(
      payload.playlist?.count_tracks ??
        payload.playlist?.resource_cnt?.track_cnt ??
        payload.total_num ??
        payload.total
    );

    return {
      items,
      serverCursor: nextCursor,
      hasMore,
      total,
      ...(skippedNonTrack ? { skippedNonTrack: true } : {})
    };
  }

  private async readJsonObject<T>(response: Response, safeMessage: string): Promise<T> {
    let raw: unknown;
    try {
      raw = await response.json();
    } catch {
      throw new DomainError('UPSTREAM_ERROR', safeMessage);
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new DomainError('UPSTREAM_ERROR', safeMessage);
    }
    return raw as T;
  }

  private assertHttpStatus(response: Response): void {
    if (response.status === 429) {
      const retryAfterMs = parseRetryAfterMs(
        response.headers.get('retry-after'),
        this.defaultRetryAfterMs
      );
      throw new RateLimitedError(retryAfterMs, '汽水请求触发限流，已按退避策略延后重试');
    }

    if (response.status === 401 || response.status === 403) {
      throw new AuthExpiredError('qishui', '汽水授权已过期，请重新扫码连接');
    }

    if (!response.ok) {
      throw new DomainError('UPSTREAM_ERROR', `汽水只读请求失败（HTTP ${String(response.status)}）`);
    }
  }

  private assertEnvelopeStatus(statusCode: unknown, retryAfterHeader: string | null): void {
    if (statusCode === undefined || statusCode === null) {
      return;
    }
    const normalized =
      typeof statusCode === 'string' || typeof statusCode === 'number'
        ? String(statusCode).trim()
        : '';
    if (normalized === '0' || normalized === '') {
      return;
    }
    if (RATE_LIMIT_STATUS_CODES.has(normalized)) {
      const retryAfterMs = parseRetryAfterMs(retryAfterHeader, this.defaultRetryAfterMs);
      throw new RateLimitedError(retryAfterMs, '汽水平台风控限流，已按退避策略延后重试');
    }
    if (AUTH_EXPIRED_STATUS_CODES.has(normalized)) {
      throw new AuthExpiredError('qishui', '汽水授权已过期，请重新扫码连接');
    }
    // 绝不透传上游原始 status_code 字符串（可能包含 token 或敏感信息）
    throw new DomainError('UPSTREAM_ERROR', '汽水接口返回异常状态');
  }
}
