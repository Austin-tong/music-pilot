import {
  AuthExpiredError,
  RateLimitedError,
  type AuthCheckResult,
  type DecryptedPlatformAccount,
  type LikesPageResult,
  type SourceAdapter,
  type SourceTrackCandidate
} from '../../../core/src/index.js';
import {
  parseBaselineCursor,
  parseQishuiCredentials,
  parseRetryAfterMs,
  serializeBaselineCursor,
  type QishuiCredentials
} from './credentials.js';
import { DEFAULT_QISHUI_BASE_URL, DEFAULT_RATE_LIMIT_COOLDOWN_MS } from './qr-login.js';

export interface QishuiSourceAdapterOptions {
  fetchImpl?: typeof fetch;
  baseUrl?: string;
  pageSize?: number;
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
}

interface QishuiMixedCollectionItem {
  playable?: QishuiRawTrack;
}

interface QishuiCollectionPayload {
  status_code?: unknown;
  mixed_collections?: unknown;
  has_more?: unknown;
  cursor?: unknown;
  next_cursor?: unknown;
  total_num?: unknown;
  total?: unknown;
}

const DEFAULT_PAGE_SIZE = 50;
const AUTH_EXPIRED_STATUS_CODES = new Set(['1001', '1002', '1003', '401', '403']);
const RATE_LIMIT_STATUS_CODES = new Set(['7', '429', '10008']);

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

function parseTrackItem(raw: QishuiRawTrack): SourceTrackCandidate | null {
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
  const url = asText(raw.share_url) || asText(raw.url) || `https://music.douyin.com/qishui/share/track?track_id=${id}`;

  return {
    platform: 'qishui',
    platformTrackId: id,
    title,
    artist,
    album,
    isrc,
    durationMs,
    url
  };
}

/**
 * Seam 4：汽水音乐严格只读 SourceAdapter 实现。
 * - 不实现任何写入/收藏接口；
 * - 首次无游标时执行 baseline-only 模式，仅记录最新喜爱曲目锚点而不涌入历史曲目；
 * - HTTP 429 或平台限流码抛出结构化 RateLimitedError；
 * - 凭据过期或缺失抛出脱敏 AuthExpiredError（绝不泄露 sessionid / Cookie）。
 */
export class QishuiSourceAdapter implements SourceAdapter {
  readonly id = 'qishui' as const;

  private readonly fetchImpl: typeof fetch;
  private readonly baseUrl: string;
  private readonly pageSize: number;
  private readonly defaultRetryAfterMs: number;
  private readonly now: () => number;

  constructor(options: QishuiSourceAdapterOptions = {}) {
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.baseUrl = (options.baseUrl ?? DEFAULT_QISHUI_BASE_URL).replace(/\/+$/, '');
    this.pageSize = Math.min(Math.max(1, options.pageSize ?? DEFAULT_PAGE_SIZE), 100);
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
        valid: true,
        accountLabel: me.nickname || credentials.nickname || me.userId,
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
      if (error instanceof RateLimitedError) {
        throw error;
      }
      return {
        valid: false,
        accountLabel: credentials.nickname ?? null,
        expiresAt: credentials.expiresAt ?? null,
        reason: '汽水账号校验失败'
      };
    }
  }

  async fetchLikesSince(
    account: DecryptedPlatformAccount,
    cursor: string | null
  ): Promise<LikesPageResult> {
    const credentials = this.requireCredentials(account);
    const platformUserId = credentials.platformUserId ?? (await this.fetchMe(credentials)).userId;

    const baseline = parseBaselineCursor(cursor);
    const page = await this.fetchLikesPage(credentials, platformUserId, '', this.pageSize);
    const topTrackId = page.items[0]?.platformTrackId ?? null;

    // 首次无游标：仅建立基线（baseline-only），不涌入历史老歌
    if (!baseline) {
      return {
        items: [],
        nextCursor: serializeBaselineCursor(topTrackId, page.serverCursor, this.now()),
        hasMore: false
      };
    }

    // 已有基线锚点：按最新倒序截取锚点之前的新增曲目
    const newItems: SourceTrackCandidate[] = [];
    for (const item of page.items) {
      if (baseline.anchorTrackId && item.platformTrackId === baseline.anchorTrackId) {
        break;
      }
      newItems.push(item);
    }

    // 无新增曲目时保持原游标或仅在首次空库出现首曲时更新
    if (newItems.length === 0) {
      return {
        items: [],
        nextCursor: cursor,
        hasMore: false
      };
    }

    return {
      items: newItems,
      nextCursor: serializeBaselineCursor(topTrackId, page.serverCursor, this.now()),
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

    if (explicitCursor !== undefined && explicitCursor !== null) {
      const batch = await this.fetchLikesPage(credentials, platformUserId, explicitCursor, boundedSize);
      return {
        items: batch.items,
        nextCursor: batch.serverCursor,
        hasMore: batch.hasMore,
        total: batch.total
      };
    }

    const safePage = Math.max(1, Math.floor(page));
    let currentCursor = '';
    for (let currentPage = 1; currentPage <= safePage; currentPage += 1) {
      const batch = await this.fetchLikesPage(credentials, platformUserId, currentCursor, boundedSize);
      if (currentPage === safePage) {
        return {
          items: batch.items,
          nextCursor: batch.serverCursor,
          hasMore: batch.hasMore,
          total: batch.total
        };
      }
      if (!batch.hasMore || !batch.serverCursor) {
        return {
          items: [],
          nextCursor: null,
          hasMore: false,
          total: batch.total
        };
      }
      currentCursor = batch.serverCursor;
    }

    return {
      items: [],
      nextCursor: null,
      hasMore: false,
      total: null
    };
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

  private async fetchMe(credentials: QishuiCredentials): Promise<{ userId: string; nickname: string }> {
    const url = new URL('/luna/pc/me', this.baseUrl);
    url.searchParams.set('aid', credentials.device.aid);
    url.searchParams.set('device_id', credentials.device.deviceId);
    url.searchParams.set('install_id', credentials.device.installId);

    const response = await this.fetchImpl(url.toString(), {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        Cookie: credentials.cookie
      }
    });

    this.assertHttpStatus(response);
    const payload = (await response.json()) as QishuiMePayload;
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
    count: number
  ): Promise<{
    items: SourceTrackCandidate[];
    serverCursor: string | null;
    hasMore: boolean;
    total: number | null;
  }> {
    const url = new URL('/luna/pc/user/collection/mixed', this.baseUrl);
    url.searchParams.set('user_id', platformUserId);
    url.searchParams.set('cursor', serverCursor);
    url.searchParams.set('count', String(count));
    url.searchParams.set('item_types', 'track');
    url.searchParams.set('aid', credentials.device.aid);
    url.searchParams.set('device_id', credentials.device.deviceId);
    url.searchParams.set('install_id', credentials.device.installId);

    const response = await this.fetchImpl(url.toString(), {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        Cookie: credentials.cookie
      }
    });

    this.assertHttpStatus(response);
    const payload = (await response.json()) as QishuiCollectionPayload;
    this.assertEnvelopeStatus(payload.status_code, response.headers.get('retry-after'));

    const rawItems = Array.isArray(payload.mixed_collections)
      ? (payload.mixed_collections as QishuiMixedCollectionItem[])
      : [];

    const items: SourceTrackCandidate[] = [];
    for (const entry of rawItems) {
      if (entry && typeof entry === 'object' && entry.playable && typeof entry.playable === 'object') {
        const parsed = parseTrackItem(entry.playable);
        if (parsed) {
          items.push(parsed);
        }
      }
    }

    const rawNext = asText(payload.next_cursor ?? payload.cursor);
    const nextCursor = rawNext.length > 0 ? rawNext : null;
    const hasMore = payload.has_more === true && nextCursor !== null;
    const rawTotal = payload.total_num ?? payload.total;
    const total =
      typeof rawTotal === 'number' && Number.isSafeInteger(rawTotal) && rawTotal >= 0
        ? rawTotal
        : null;

    return {
      items,
      serverCursor: nextCursor,
      hasMore,
      total
    };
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
      throw new Error(`汽水只读请求失败（HTTP ${String(response.status)}）`);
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
    throw new Error(`汽水接口返回异常状态码（status_code=${normalized}）`);
  }
}
