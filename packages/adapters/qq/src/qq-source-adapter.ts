import {
  AuthExpiredError,
  DomainError,
  RateLimitedError,
  detectVariantKind,
  normalizeIsrc,
  type AuthCheckResult,
  type DecryptedPlatformAccount,
  type LikesPageResult,
  type SourceAdapter,
  type SourceTrackCandidate
} from '../../../core/src/index.js';
import {
  DEFAULT_QQ_ANCHOR_WINDOW_SIZE,
  getQqBaselineAnchorSet,
  normalizeQqUin,
  parseQqBaselineCursor,
  parseQqCredentials,
  parseRetryAfterMs,
  serializeQqBaselineCursor,
  type QqCredentials
} from './credentials.js';

export const DEFAULT_QQ_BASE_URL = 'https://u.y.qq.com';
export const DEFAULT_QQ_TIMEOUT_MS = 10_000;
export const DEFAULT_QQ_PAGE_SIZE = 50;
export const DEFAULT_QQ_MAX_DELTA_SCAN = 1_000;
export const DEFAULT_QQ_RATE_LIMIT_COOLDOWN_MS = 60_000;
export const QQ_DESKTOP_USER_AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/135.0.0.0 Safari/537.36';
export const QQ_ACCEPT_LANGUAGE = 'zh-CN,zh;q=0.9';
const QQ_FAVORITE_DIRID = 201;
const QQ_LOGIN_USER_MODULE = 'music.UserInfo.userInfoServer';
const QQ_LOGIN_USER_METHOD = 'GetLoginUserInfo';
const QQ_LOGIN_INFO_MISSING_CODE = 'AUTH_INFO_MISSING';

const AUTH_EXPIRED_CODES = new Set([401, 403, 1000, 1001, 2000, 10001]);
const RATE_LIMIT_CODES = new Set([429, 100001, 100002, 500001]);

export interface QqMusicSourceAdapterOptions {
  fetchImpl?: typeof fetch;
  baseUrl?: string;
  timeoutMs?: number;
  pageSize?: number;
  /** 单轮增量扫描上限（默认 1000 首），超过时从靠近旧锚点的最老一批向最新推进。 */
  maxDeltaScan?: number;
  /** 滚动锚点窗口大小（默认 5 首）。 */
  anchorWindowSize?: number;
  defaultRetryAfterMs?: number;
  now?: () => number;
}

export interface QqHistoryBatchOptions {
  limit?: number;
  offset?: number;
}

export interface QqHistoryBatchResult extends LikesPageResult {
  total: number | null;
  offset: number;
  limit: number;
}

interface QqDissCreator {
  uin?: unknown;
  musicid?: unknown;
  encrypt_uin?: unknown;
  name?: unknown;
  nick?: unknown;
}

interface QqDissInfo {
  id?: unknown;
  title?: unknown;
  songnum?: unknown;
  host_uin?: unknown;
  host_nick?: unknown;
  creator?: QqDissCreator;
}

interface QqLoginUserInfoData {
  info?: unknown;
}

interface QqRawSinger {
  name?: unknown;
}

interface QqRawAlbum {
  name?: unknown;
  time_public?: unknown;
}

interface QqRawSong {
  id?: unknown;
  songid?: unknown;
  mid?: unknown;
  songmid?: unknown;
  title?: unknown;
  name?: unknown;
  songname?: unknown;
  singer?: unknown;
  album?: unknown;
  albumname?: unknown;
  interval?: unknown;
  duration?: unknown;
  isrc?: unknown;
  time_public?: unknown;
  public_time?: unknown;
  release_year?: unknown;
  url?: unknown;
}

interface QqDissData {
  dirinfo?: QqDissInfo;
  songlist?: unknown;
  song_ids?: unknown;
  total_song_num?: unknown;
}

interface QqMusicuEnvelope {
  code?: unknown;
  req_0?: {
    code?: unknown;
    data?: unknown;
  };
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

/**
 * 仅接受「非零纯数字」的平台账号标识。
 * 真实 uniform_get_Dissinfo 响应中 creator.uin 常缺失、musicid / host_uin 常为 0，
 * encrypt_uin 为加密串绝不可当作 uin 比较，因此这里一律拒绝 0、空串与非数字串。
 */
function pickUinCandidate(value: unknown): string | null {
  const text = asIdString(value);
  if (!text) {
    return null;
  }
  const normalized = normalizeQqUin(text);
  if (!/^\d+$/.test(normalized) || normalized === '0') {
    return null;
  }
  return normalized;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isAbortError(error: unknown): boolean {
  if (!(error instanceof Error)) {
    return false;
  }
  return error.name === 'AbortError' || error.name === 'TimeoutError';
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
    } else if (isRecord(item)) {
      const name = asText((item as QqRawSinger).name);
      if (name.length > 0) {
        names.push(name);
      }
    }
  }
  return names.join(' / ');
}

function parseAlbumName(raw: QqRawSong): string | null {
  if (isRecord(raw.album)) {
    const name = asText((raw.album as QqRawAlbum).name);
    if (name.length > 0) {
      return name;
    }
  }
  if (typeof raw.album === 'string' && raw.album.trim().length > 0) {
    return raw.album.trim();
  }
  const fallback = asText(raw.albumname);
  return fallback.length > 0 ? fallback : null;
}

function parseReleaseYear(raw: QqRawSong): number | null {
  const albumTime = isRecord(raw.album) ? (raw.album as QqRawAlbum).time_public : undefined;
  const candidates: unknown[] = [raw.release_year, raw.time_public, raw.public_time, albumTime];

  for (const candidate of candidates) {
    if (typeof candidate === 'number' && Number.isInteger(candidate) && candidate >= 1900 && candidate <= 2100) {
      return candidate;
    }
    if (typeof candidate === 'string') {
      const trimmed = candidate.trim();
      const match = /^(\d{4})(?:$|-|\/|\.)/.exec(trimmed);
      if (match && match[1]) {
        const year = Number(match[1]);
        if (Number.isInteger(year) && year >= 1900 && year <= 2100) {
          return year;
        }
      }
    }
  }
  return null;
}

function parseDurationMs(raw: QqRawSong): number | null {
  const candidate = raw.interval ?? raw.duration;
  if (typeof candidate !== 'number' || !Number.isFinite(candidate) || candidate <= 0) {
    return null;
  }
  return candidate < 10_000 ? Math.round(candidate * 1_000) : Math.round(candidate);
}

function getRawSongId(raw: QqRawSong): string {
  return (
    asText(raw.mid) ||
    asText(raw.songmid) ||
    asIdString(raw.id) ||
    asIdString(raw.songid)
  );
}

function parseSongItem(raw: unknown): SourceTrackCandidate | null {
  if (!isRecord(raw)) {
    return null;
  }
  const song = raw as QqRawSong;
  const platformTrackId = getRawSongId(song);
  const title = asText(song.title) || asText(song.name) || asText(song.songname);
  if (!platformTrackId || !title) {
    return null;
  }

  const artist = parseArtistName(song.singer) || '未知艺人';
  const album = parseAlbumName(song);
  const isrc = normalizeIsrc(typeof song.isrc === 'string' ? song.isrc : null);
  const durationMs = parseDurationMs(song);
  const releaseYear = parseReleaseYear(song);
  const url =
    asText(song.url) || `https://y.qq.com/n/ryqq/songDetail/${platformTrackId}`;
  const hintVariantKind = detectVariantKind(title, album);

  return {
    platform: 'qq',
    platformTrackId,
    title,
    artist,
    album,
    isrc,
    durationMs,
    url,
    releaseYear,
    hintVariantKind
  };
}

/**
 * Seam 4：QQ 音乐严格只读 SourceAdapter 实现。
 * - 零写操作，仅实现凭据校验、「我喜欢」增量拉取与历史分批导入；
 * - 单次请求与完整响应体读取受统一 AbortController 超时约束；
 * - 首次无游标执行 baseline-only 建立滚动锚点窗口（默认 Top 5），绝不倒灌历史；
 * - 单轮超过 maxDeltaScan 时从靠近旧锚点的最老一批向最新方向分段推进并返回 hasMore: true；
 * - 畸形响应、非法条目数组或部分详情缺失时绝不建立空基线或跨过缺失曲目推进锚点；
 * - 任何异常与日志严禁泄露 Cookie / qm_keyst / 凭据原文。
 */
export class QqMusicSourceAdapter implements SourceAdapter {
  readonly id = 'qq' as const;

  private readonly fetchImpl: typeof fetch;
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly pageSize: number;
  private readonly maxDeltaScan: number;
  private readonly anchorWindowSize: number;
  private readonly defaultRetryAfterMs: number;
  private readonly now: () => number;

  constructor(options: QqMusicSourceAdapterOptions = {}) {
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.baseUrl = (options.baseUrl ?? DEFAULT_QQ_BASE_URL).replace(/\/+$/, '');
    this.timeoutMs = Math.max(1, options.timeoutMs ?? DEFAULT_QQ_TIMEOUT_MS);
    this.pageSize = Math.min(Math.max(1, options.pageSize ?? DEFAULT_QQ_PAGE_SIZE), 100);
    this.maxDeltaScan = Math.max(1, options.maxDeltaScan ?? DEFAULT_QQ_MAX_DELTA_SCAN);
    this.anchorWindowSize = Math.min(
      Math.max(1, options.anchorWindowSize ?? DEFAULT_QQ_ANCHOR_WINDOW_SIZE),
      20
    );
    this.defaultRetryAfterMs = options.defaultRetryAfterMs ?? DEFAULT_QQ_RATE_LIMIT_COOLDOWN_MS;
    this.now = options.now ?? (() => Date.now());
  }

  async checkAuth(account: DecryptedPlatformAccount): Promise<AuthCheckResult> {
    const credentials = parseQqCredentials(account.credentials);
    if (!credentials) {
      return {
        valid: false,
        accountLabel: null,
        expiresAt: null,
        reason: 'QQ 音乐凭据格式无效或缺失'
      };
    }

    if (credentials.expiresAt && credentials.expiresAt <= this.now()) {
      return {
        valid: false,
        accountLabel: credentials.nickname ?? null,
        expiresAt: credentials.expiresAt,
        reason: 'QQ 音乐授权已过期，请重新连接'
      };
    }

    try {
      // 鉴权只依赖「登录用户信息」接口：Cookie 中的 uin 与 qm_keyst 必须成对有效，
      // 缺 Cookie / 篡改 key / 篡改 uin 均会返回 1000，因此它才是真正的凭据校验。
      // 绝不能再用「我喜欢」歌单反推身份：该接口不带 Cookie 也会返回公开歌单数据。
      const identity = await this.fetchLoginUserInfo(credentials);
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
          reason: 'QQ 音乐授权已失效，请重新连接'
        };
      }
      // 上游 5xx/503/超时/网络/畸形响应必须向上抛出，不得误判为鉴权失效而覆盖连接状态
      if (error instanceof DomainError) {
        if (error.code === 'ACCOUNT_MISMATCH') {
          return {
            valid: false,
            accountLabel: null,
            expiresAt: credentials.expiresAt ?? null,
            reason: 'QQ 音乐返回账号标识与凭据不一致'
          };
        }
        if (error.code === QQ_LOGIN_INFO_MISSING_CODE) {
          return {
            valid: false,
            accountLabel: null,
            expiresAt: credentials.expiresAt ?? null,
            reason: 'QQ 音乐响应缺少登录用户信息'
          };
        }
        throw error;
      }
      throw new DomainError('UPSTREAM_ERROR', 'QQ 音乐校验服务暂不可用');
    }
  }

  async fetchLikesSince(
    account: DecryptedPlatformAccount,
    cursor: string | null
  ): Promise<LikesPageResult> {
    const credentials = this.requireCredentials(account);
    const baseline = parseQqBaselineCursor(cursor);

    // 首次无游标：仅建立滚动锚点基线，绝不倒灌历史
    if (!baseline) {
      const firstPage = await this.fetchFavoritePage(credentials, 0, this.pageSize);
      if (firstPage.hasMissingDetail) {
        throw new DomainError('UPSTREAM_ERROR', 'QQ 音乐曲目详情不完整，暂不建立基线');
      }
      const anchorIds = firstPage.items
        .slice(0, this.anchorWindowSize)
        .map((item) => item.platformTrackId);
      const topTrackId = anchorIds[0] ?? null;
      return {
        items: [],
        nextCursor: serializeQqBaselineCursor(
          topTrackId,
          anchorIds,
          firstPage.total,
          this.now(),
          this.anchorWindowSize
        ),
        hasMore: false
      };
    }

    const anchorSet = getQqBaselineAnchorSet(baseline);
    const collectedNewestFirst: SourceTrackCandidate[] = [];
    const seenIds = new Set<string>();
    const topIdsFromHead: string[] = [];

    let offset = 0;
    let totalSongs: number | null = null;
    let hitAnchor = false;
    let reachedEnd = false;

    // 当超过 maxDeltaScan 时仍继续向右扫描以定位旧锚点（最多放宽到安全上限防止死循环）
    const hardSafetyLimit = Math.max(this.maxDeltaScan * 10, 5_000);

    while (offset < hardSafetyLimit) {
      const page = await this.fetchFavoritePage(credentials, offset, this.pageSize);
      if (page.total !== null) {
        totalSongs = page.total;
      }

      if (page.items.length === 0 && !page.hasMissingDetail) {
        if (totalSongs !== null && offset < totalSongs) {
          throw new DomainError('UPSTREAM_ERROR', 'QQ 音乐歌单分页返回矛盾空页，已暂停推进游标');
        }
        reachedEnd = true;
        break;
      }

      // 上游本页存在未拿到详情的曲目（即使同页含旧锚点），绝不跨过缺失曲目推进锚点
      if (page.hasMissingDetail) {
        throw new DomainError('UPSTREAM_ERROR', 'QQ 音乐曲目详情不完整，已暂停推进游标');
      }

      for (const item of page.items) {
        if (topIdsFromHead.length < this.anchorWindowSize) {
          topIdsFromHead.push(item.platformTrackId);
        }
        if (anchorSet.has(item.platformTrackId)) {
          hitAnchor = true;
          break;
        }
        if (!seenIds.has(item.platformTrackId)) {
          seenIds.add(item.platformTrackId);
          collectedNewestFirst.push(item);
        }
      }

      if (hitAnchor) {
        reachedEnd = true;
        break;
      }

      offset += page.rawCount;
      if (page.rawCount === 0 || (totalSongs !== null && offset >= totalSongs)) {
        reachedEnd = true;
        break;
      }
      if (page.rawCount < this.pageSize && totalSongs === null) {
        reachedEnd = true;
        break;
      }
    }

    if (!reachedEnd) {
      throw new DomainError('UPSTREAM_ERROR', 'QQ 音乐增量扫描超出安全上限，已暂停推进游标');
    }

    if (collectedNewestFirst.length === 0) {
      return {
        items: [],
        nextCursor: cursor,
        hasMore: false
      };
    }

    const previousAnchorIds: string[] = [];
    if (baseline.anchorTrackIds) {
      previousAnchorIds.push(...baseline.anchorTrackIds);
    }
    if (baseline.anchorTrackId) {
      previousAnchorIds.push(baseline.anchorTrackId);
    }

    // 超过单轮扫描上限：从靠近旧锚点的最老一批向最新方向分段推进，确保多轮连续不重复、不漏歌
    if (collectedNewestFirst.length > this.maxDeltaScan) {
      const startIndex = collectedNewestFirst.length - this.maxDeltaScan;
      const oldestBatch = collectedNewestFirst.slice(startIndex);
      const batchAnchorIds = [
        ...oldestBatch.slice(0, this.anchorWindowSize).map((item) => item.platformTrackId),
        ...previousAnchorIds
      ];
      const batchTopId = batchAnchorIds[0] ?? null;

      return {
        items: oldestBatch,
        nextCursor: serializeQqBaselineCursor(
          batchTopId,
          batchAnchorIds,
          totalSongs,
          this.now(),
          this.anchorWindowSize
        ),
        hasMore: true
      };
    }

    // 合并新顶部曲目与旧锚点窗口，保持完整 N 个锚点防删歌漂移
    const finalAnchorIds = [...topIdsFromHead, ...previousAnchorIds];
    const finalTopId = finalAnchorIds[0] ?? null;
    return {
      items: collectedNewestFirst,
      nextCursor: serializeQqBaselineCursor(
        finalTopId,
        finalAnchorIds,
        totalSongs,
        this.now(),
        this.anchorWindowSize
      ),
      hasMore: false
    };
  }

  async fetchAllLikesPaged(
    account: DecryptedPlatformAccount,
    page: number
  ): Promise<LikesPageResult> {
    const safePage = Math.max(1, Math.floor(page));
    const offset = (safePage - 1) * this.pageSize;
    const result = await this.fetchAllLikes(account, { offset, limit: this.pageSize });
    return {
      items: result.items,
      nextCursor: result.nextCursor,
      hasMore: result.hasMore
    };
  }

  /**
   * 严格只读的历史分批导入（支持 offset / limit）。
   */
  async fetchAllLikes(
    account: DecryptedPlatformAccount,
    options: QqHistoryBatchOptions = {}
  ): Promise<QqHistoryBatchResult> {
    const credentials = this.requireCredentials(account);
    const limit = Math.min(Math.max(1, Math.floor(options.limit ?? this.pageSize)), 100);
    const offset = Math.max(0, Math.floor(options.offset ?? 0));

    const page = await this.fetchFavoritePage(credentials, offset, limit);
    if (page.hasMissingDetail) {
      throw new DomainError('UPSTREAM_ERROR', 'QQ 音乐历史列表存在缺失详情曲目');
    }

    const nextOffset = offset + page.rawCount;
    const hasMore =
      page.total !== null
        ? nextOffset < page.total && page.rawCount > 0
        : page.rawCount >= limit;

    return {
      items: page.items,
      nextCursor: hasMore ? String(nextOffset) : null,
      hasMore,
      total: page.total,
      offset,
      limit
    };
  }

  private requireCredentials(account: DecryptedPlatformAccount): QqCredentials {
    const credentials = parseQqCredentials(account.credentials);
    if (!credentials) {
      throw new AuthExpiredError('qq', 'QQ 音乐授权凭据无效或已过期，请重新连接');
    }
    if (credentials.expiresAt && credentials.expiresAt <= this.now()) {
      throw new AuthExpiredError('qq', 'QQ 音乐授权已过期，请重新连接');
    }
    return credentials;
  }

  /**
   * 只读鉴权探针：拉取「当前登录用户信息」。
   * - 真实响应结构：req_0.code === 0 且 data.info 为对象（info 内含 nick 等字段）；
   * - 缺 Cookie / 篡改 qm_keyst / 篡改 uin 均返回 req_0.code === 1000（由 assertEnvelopeCode 转为 AuthExpiredError）；
   * - 请求体里的 comm.uin 不参与鉴权（实测传 0 / 伪造值 / 完全省略均不影响结果），身份完全由 Cookie 决定。
   */
  private async fetchLoginUserInfo(credentials: QqCredentials): Promise<{ nickname: string }> {
    const uinNumeric = normalizeQqUin(credentials.uin);
    const body = JSON.stringify({
      comm: {
        uin: uinNumeric,
        format: 'json',
        ct: 24,
        cv: 0
      },
      req_0: {
        module: QQ_LOGIN_USER_MODULE,
        method: QQ_LOGIN_USER_METHOD,
        param: {}
      }
    });

    const url = new URL('/cgi-bin/musicu.fcg', this.baseUrl);
    const { payload, retryAfterHeader } = await this.fetchJsonWithTimeout<QqMusicuEnvelope>(
      url.toString(),
      {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
          Cookie: credentials.cookie,
          Origin: 'https://y.qq.com',
          Referer: 'https://y.qq.com/',
          'User-Agent': QQ_DESKTOP_USER_AGENT,
          'Accept-Language': QQ_ACCEPT_LANGUAGE
        },
        body
      },
      'QQ 音乐登录校验响应格式异常'
    );

    this.assertEnvelopeCode(payload.code, retryAfterHeader);
    if (!isRecord(payload.req_0)) {
      throw new DomainError('UPSTREAM_ERROR', 'QQ 音乐登录校验响应缺少 req_0 字段');
    }
    this.assertEnvelopeCode(payload.req_0.code, retryAfterHeader);

    if (!isRecord(payload.req_0.data)) {
      throw new DomainError(QQ_LOGIN_INFO_MISSING_CODE, 'QQ 音乐登录校验响应缺少 data 对象');
    }
    const data = payload.req_0.data as QqLoginUserInfoData;
    if (!isRecord(data.info)) {
      throw new DomainError(QQ_LOGIN_INFO_MISSING_CODE, 'QQ 音乐登录校验响应缺少登录用户信息');
    }

    const info = data.info as { nick?: unknown; name?: unknown };
    return { nickname: asText(info.nick) || asText(info.name) };
  }

  private async fetchFavoritePage(
    credentials: QqCredentials,
    songBegin: number,
    songNum: number
  ): Promise<{
    userId: string | null;
    nickname: string;
    items: SourceTrackCandidate[];
    rawCount: number;
    total: number | null;
    hasMissingDetail: boolean;
  }> {
    const uinNumeric = normalizeQqUin(credentials.uin);
    const body = JSON.stringify({
      comm: {
        uin: uinNumeric,
        format: 'json',
        ct: 24,
        cv: 0
      },
      req_0: {
        module: 'music.srfDissInfo.aiDissInfo',
        method: 'uniform_get_Dissinfo',
        param: {
          dirid: QQ_FAVORITE_DIRID,
          song_begin: songBegin,
          song_num: songNum,
          tag: 1,
          onlysonglist: 0,
          orderlist: 1,
          uin: uinNumeric
        }
      }
    });

    const url = new URL('/cgi-bin/musicu.fcg', this.baseUrl);
    const { payload, retryAfterHeader } = await this.fetchJsonWithTimeout<QqMusicuEnvelope>(
      url.toString(),
      {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
          Cookie: credentials.cookie,
          Origin: 'https://y.qq.com',
          Referer: 'https://y.qq.com/',
          'User-Agent': QQ_DESKTOP_USER_AGENT,
          'Accept-Language': QQ_ACCEPT_LANGUAGE
        },
        body
      },
      'QQ 音乐响应格式异常'
    );

    this.assertEnvelopeCode(payload.code, retryAfterHeader);
    if (!isRecord(payload.req_0)) {
      throw new DomainError('UPSTREAM_ERROR', 'QQ 音乐响应缺少 req_0 字段');
    }
    this.assertEnvelopeCode(payload.req_0.code, retryAfterHeader);

    if (!isRecord(payload.req_0.data)) {
      throw new DomainError('UPSTREAM_ERROR', 'QQ 音乐歌单响应缺少 data 对象');
    }

    const data = payload.req_0.data as QqDissData;
    // 严格校验：songlist 必须显式为数组（空歌单为 []），否则绝不建空基线或推进游标
    if (!Array.isArray(data.songlist)) {
      throw new DomainError('UPSTREAM_ERROR', 'QQ 音乐歌单响应缺少有效歌曲列表');
    }

    const rawList = data.songlist;
    const items: SourceTrackCandidate[] = [];
    let hasMissingDetail = false;
    const presentIds = new Set<string>();

    for (const rawEntry of rawList) {
      if (!isRecord(rawEntry)) {
        throw new DomainError('UPSTREAM_ERROR', 'QQ 音乐歌单包含非法歌曲条目');
      }
      const parsed = parseSongItem(rawEntry);
      if (!parsed) {
        // 含有效 ID 但缺 title/详情视为部分缺失；无有效 ID 视为非法条目
        const rawId = getRawSongId(rawEntry);
        if (rawId) {
          hasMissingDetail = true;
          continue;
        }
        throw new DomainError('UPSTREAM_ERROR', 'QQ 音乐歌单包含非法歌曲条目');
      }
      presentIds.add(parsed.platformTrackId);
      items.push(parsed);
    }

    // 若上游同时返回 song_ids，检查是否存在详情缺失的曲目 ID
    if (Array.isArray(data.song_ids)) {
      for (const idItem of data.song_ids) {
        const idStr = asIdString(idItem);
        if (idStr && !presentIds.has(idStr)) {
          hasMissingDetail = true;
          break;
        }
      }
    }

    const dirinfo = isRecord(data.dirinfo) ? data.dirinfo : undefined;
    const creator = isRecord(dirinfo?.creator) ? dirinfo?.creator : undefined;
    // 真实响应：creator.uin 缺失、creator.musicid 与 dirinfo.host_uin 常为 0、encrypt_uin 为加密串。
    // 仅接受非零纯数字标识；取不到则不参与一致性判定，绝不用 encrypt_uin 误判串号。
    const creatorUin =
      pickUinCandidate(creator?.uin) ??
      pickUinCandidate(creator?.musicid) ??
      pickUinCandidate(dirinfo?.host_uin);
    const nickname =
      asText(creator?.name) || asText(creator?.nick) || asText(dirinfo?.host_nick);

    const expectedUin = normalizeQqUin(credentials.platformUserId ?? credentials.uin);
    if (creatorUin && creatorUin !== expectedUin) {
      throw new DomainError('ACCOUNT_MISMATCH', 'QQ 音乐返回账号标识与凭据不一致');
    }

    const rawTotal = data.total_song_num ?? data.dirinfo?.songnum;
    const total =
      typeof rawTotal === 'number' && Number.isSafeInteger(rawTotal) && rawTotal >= 0
        ? rawTotal
        : null;

    // 矛盾空页校验：上游声称 total > songBegin 却返回空列表时，绝不建空基线或推进游标漏歌
    if (total !== null && total > songBegin && rawList.length === 0) {
      throw new DomainError('UPSTREAM_ERROR', 'QQ 音乐歌单分页返回矛盾空页');
    }

    return {
      userId: creatorUin,
      nickname,
      items,
      rawCount: rawList.length,
      total,
      hasMissingDetail
    };
  }

  private async fetchJsonWithTimeout<T>(
    url: string,
    init: RequestInit,
    safeErrorMessage: string
  ): Promise<{ payload: T; retryAfterHeader: string | null }> {
    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort();
    }, this.timeoutMs);

    try {
      const response = await this.fetchImpl(url, {
        ...init,
        signal: controller.signal
      });
      this.assertHttpStatus(response);

      const retryAfterHeader = response.headers.get('retry-after');
      const rawText = await response.text();
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawText);
      } catch {
        throw new DomainError('UPSTREAM_ERROR', safeErrorMessage);
      }
      if (!isRecord(parsed)) {
        throw new DomainError('UPSTREAM_ERROR', safeErrorMessage);
      }
      return { payload: parsed as T, retryAfterHeader };
    } catch (error) {
      if (error instanceof DomainError) {
        throw error;
      }
      if (isAbortError(error)) {
        throw new DomainError('UPSTREAM_TIMEOUT', 'QQ 音乐请求超时');
      }
      throw new DomainError('UPSTREAM_ERROR', safeErrorMessage);
    } finally {
      clearTimeout(timer);
    }
  }

  private assertHttpStatus(response: Response): void {
    if (response.status === 429) {
      const retryAfterMs = parseRetryAfterMs(
        response.headers.get('retry-after'),
        this.defaultRetryAfterMs
      );
      throw new RateLimitedError(retryAfterMs, 'QQ 音乐请求触发限流，已按退避策略延后重试');
    }
    if (response.status === 401 || response.status === 403) {
      throw new AuthExpiredError('qq', 'QQ 音乐授权已过期，请重新连接');
    }
    if (!response.ok) {
      throw new DomainError('UPSTREAM_ERROR', `QQ 音乐只读请求失败（HTTP ${String(response.status)}）`);
    }
  }

  private assertEnvelopeCode(code: unknown, retryAfterHeader: string | null): void {
    if (typeof code !== 'number' || !Number.isFinite(code)) {
      throw new DomainError('UPSTREAM_ERROR', 'QQ 音乐响应缺少有效状态码');
    }
    if (code === 0) {
      return;
    }
    if (RATE_LIMIT_CODES.has(code)) {
      const retryAfterMs = parseRetryAfterMs(retryAfterHeader, this.defaultRetryAfterMs);
      throw new RateLimitedError(retryAfterMs, 'QQ 音乐平台风控限流，已按退避策略延后重试');
    }
    if (AUTH_EXPIRED_CODES.has(code)) {
      throw new AuthExpiredError('qq', 'QQ 音乐授权已过期，请重新连接');
    }
    // 绝不透传上游原始错误文本或敏感字段
    throw new DomainError('UPSTREAM_ERROR', 'QQ 音乐接口返回异常状态');
  }
}
