import { createHash, randomBytes } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import type { ZodError } from 'zod';
import {
  AuthExpiredError,
  ConflictError,
  sameSourceVersion,
  SourceChangedError,
  TargetChangedError,
  DomainError,
  EntitlementDeniedError,
  NotFoundError,
  RateLimitedError,
  ValidationError,
  clampRetryAfterMs,
  isTargetTransientError,
  type DecryptedPlatformAccount,
  type PlatformAccount,
  type PlatformId,
  type SourceAdapter,
  type SyncPipeline,
  type SyncScheduler,
  type TargetAdapter,
  type VaultStore
} from '../../core/src/index.js';
import {
  QishuiQrLoginClient,
  QishuiSourceAdapter,
  extractSessionIdFromCookie,
  generateDeviceIdentity,
  isQishuiDeviceIdentity,
  loadOrCreateQishuiDeviceIdentity,
  parseBaselineCursor,
  parseQishuiCredentials,
  serializeQishuiCredentials,
  type QishuiCredentials,
  type QishuiDeviceIdentity,
  type QrLoginSession
} from '../../adapters/qishui/src/index.js';
import {
  QqMusicSourceAdapter,
  QqMusicWebLoginManager,
  QqQrLoginClient,
  buildQqCookieString,
  extractQqCookieFields,
  normalizeQqUin,
  parseQqCredentials,
  serializeQqCredentials,
  type QqCredentials,
  type QqQrLoginSession
} from '../../adapters/qq/src/index.js';
import {
  NeteaseQrLoginClient,
  NeteaseSourceAdapter,
  NeteaseWebLoginManager,
  normalizeBridgeBaseUrl,
  parseNeteaseCredentials,
  serializeNeteaseCredentials,
  type NeteaseQrLoginSession,
  type NeteaseWebLoginIdentity
} from '../../adapters/netease/src/index.js';
import {
  AppleMusicWebLoginManager,
  type AppleMusicWebCredentials
} from '../../adapters/apple-music/src/index.js';
import {
  DEFAULT_SPOTIFY_REFRESH_LEEWAY_MS,
  SpotifyTargetAdapter,
  SpotifyWebLoginManager,
  buildSpotifyAuthUrl,
  createSpotifyPkcePair,
  exchangeSpotifyCode,
  refreshSpotifyToken,
  serializeSpotifyCredentials,
  type SpotifyFetch,
  type SpotifyWebSessionCredentials
} from '../../adapters/spotify/src/index.js';
import {
  createAuthController,
  type ServerAuthOptions
} from './auth.js';
import {
  LLM_PRESETS,
  createHotReloadLlmGateway,
  redactSecretText,
  shouldPreserveExistingApiKey,
  type HotReloadLlmGatewayController
} from './llm-config.js';
import {
  appleMusicConnectRequestSchema,
  authLoginRequestSchema,
  ingestRequestSchema,
  neteaseConnectRequestSchema,
  neteaseImportHistorySchema,
  neteaseQrStartRequestSchema,
  paginationQuerySchema,
  patchLlmSettingsRequestSchema,
  patchSettingsRequestSchema,
  qishuiConnectRequestSchema,
  qishuiImportHistorySchema,
  qqConnectRequestSchema,
  qqImportHistorySchema,
  qrSessionIdParamsSchema,
  rebindRequestSchema,
  retryRequestSchema,
  spotifyConnectRequestSchema,
  spotifyOauthCallbackRequestSchema,
  spotifyOauthStartRequestSchema,
  syncRunRequestSchema,
  targetSearchParamsSchema,
  targetSearchQuerySchema,
  testLlmSettingsRequestSchema,
  trackIdParamsSchema,
  tracksQueryParamsSchema
} from './schemas.js';

export interface ServerDependencies {
  vaultStore: VaultStore;
  syncPipeline: SyncPipeline;
  sourceAdapters?: Record<string, SourceAdapter> | Map<PlatformId, SourceAdapter>;
  targetAdapters?: Record<string, TargetAdapter> | Map<PlatformId, TargetAdapter>;
  qishuiQrClient?: QishuiQrLoginClient;
  qishuiSourceAdapter?: QishuiSourceAdapter;
  /** 可选本机数据目录（用于持久化汽水设备指纹等运行态文件） */
  dataDir?: string;
  qqQrClient?: QqQrLoginClient;
  qqSourceAdapter?: QqMusicSourceAdapter;
  qqWebLoginManager?: QqMusicWebLoginManager;
  neteaseQrClient?: NeteaseQrLoginClient;
  neteaseSourceAdapter?: NeteaseSourceAdapter;
  neteaseWebLoginManager?: NeteaseWebLoginManager;
  spotifyOauthFetch?: SpotifyFetch;
  /** 可选注入 Spotify 一键网页登录管理器（单测/自定义 dataDir 时使用）。 */
  spotifyWebLoginManager?: SpotifyWebLoginManager;
  appleMusicWebLoginManager?: AppleMusicWebLoginManager;
  llmGatewayController?: HotReloadLlmGatewayController;
  syncScheduler?: SyncScheduler;
  defaultUserId?: string;
  logger?: boolean;
  auth?: ServerAuthOptions;
  /** 可选覆盖：是否配置了可用的 LlmGateway（默认读取 syncPipeline.hasLlmGateway()）。 */
  aiConfigured?: boolean;
  /** 可选覆盖：前端构建产物目录（默认自动探测 packages/web/dist）。 */
  staticDir?: string | null;
}

interface SpotifyOauthStateEntry {
  userId: string;
  clientId: string;
  clientSecret?: string;
  redirectUri: string;
  codeVerifier: string;
  market?: string;
  apiBaseUrl?: string;
  accountsBaseUrl?: string;
  expiresAt: number;
}

const SPOTIFY_OAUTH_STATE_TTL_MS = 10 * 60_000;
const QISHUI_RECOVERY_TOKEN_TTL_MS = 5 * 60_000;
const QISHUI_RECOVERY_MAX_TOKENS_PER_USER = 5;
const QISHUI_RECOVERY_MAX_TOKENS_TOTAL = 200;
const QISHUI_RECOVERY_SWEEP_INTERVAL_MS = 60_000;
const QISHUI_IMPORT_SESSION_TTL_MS = 30 * 60_000;
const QISHUI_IMPORT_MAX_SESSIONS_PER_USER = 10;
const QISHUI_IMPORT_MAX_SESSIONS_TOTAL = 200;
const QISHUI_RECOVERY_TOKEN_INVALID_MESSAGE = '本次登录确认已失效，请重新扫码或重新点击保存';

type QishuiRecoveryStrategy = 'reset_baseline' | 'keep_progress';

interface QishuiRecoveryEntry {
  userId: string;
  credentials: QishuiCredentials;
  binding: string | null;
  epoch: number;
  expiresAt: number;
  used: boolean;
}

interface QishuiImportSessionEntry {
  userId: string;
  /** 会话绑定的来源平台（汽水 / QQ / 网易云）。 */
  platform: PlatformId;
  accountId: string;
  epoch: number;
  expiresAt: number;
}

class QishuiUnverifiedOwnerConflictError extends ConflictError {
  readonly reasonCode = 'ACCOUNT_IDENTITY_UNVERIFIED';

  constructor(message = '原汽水凭据已失效，无法确认进度归属，已保留原绑定') {
    super(message);
  }
}

export interface PublicConnectionView {
  id: string;
  platform: PlatformId;
  status: PlatformAccount['status'];
  cursor: string | null;
  lastVerifiedAt: number | null;
  hasCredentials: boolean;
  createdAt: number;
  updatedAt: number;
}

function parseOrThrow<T>(
  result: { success: true; data: T } | { success: false; error: ZodError }
): T {
  if (!result.success) {
    const detail = result.error.issues
      .map((issue) => `${issue.path.join('.') || 'input'}: ${issue.message}`)
      .join('; ');
    throw new ValidationError(`参数校验失败: ${detail}`);
  }
  return result.data;
}

function resolveUserId(request: FastifyRequest, fallback: string): string {
  const header = request.headers['x-user-id'];
  if (typeof header === 'string' && header.trim().length > 0) {
    return header.trim();
  }
  return fallback;
}

function toPublicConnection(
  account: PlatformAccount | DecryptedPlatformAccount
): PublicConnectionView {
  const hasCredentials =
    'encryptedCredentials' in account
      ? account.encryptedCredentials.length > 0
      : account.credentials.length > 0;
  return {
    id: account.id,
    platform: account.platform,
    status: account.status,
    cursor: account.cursor,
    lastVerifiedAt: account.lastVerifiedAt,
    hasCredentials,
    createdAt: account.createdAt,
    updatedAt: account.updatedAt
  };
}

function toAdapterMap<T extends { readonly id: PlatformId }>(
  adapters?: Record<string, T> | Map<PlatformId, T>
): Map<PlatformId, T> {
  if (!adapters) {
    return new Map();
  }
  if (adapters instanceof Map) {
    return new Map(adapters);
  }
  const map = new Map<PlatformId, T>();
  for (const adapter of Object.values(adapters)) {
    map.set(adapter.id, adapter);
  }
  return map;
}

const MAX_SYNC_PAGES_PER_RUN = 20;
const PUBLIC_AUTH_PATHS = new Set(['/v1/auth/login', '/v1/auth/logout', '/v1/auth/status']);
const CURRENT_DIR = dirname(fileURLToPath(import.meta.url));
const RANGE_TO_MS: Record<'3m' | '1y', number> = {
  '3m': 90 * 24 * 60 * 60 * 1000,
  '1y': 365 * 24 * 60 * 60 * 1000
};
const STATIC_MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
  '.map': 'application/json; charset=utf-8'
};

function normalizeTargetPlatformAlias(raw: string): PlatformId | null {
  const normalized = raw.trim().toLowerCase();
  if (normalized === 'apple-music' || normalized === 'apple_music') {
    return 'apple_music';
  }
  if (normalized === 'spotify') {
    return 'spotify';
  }
  return null;
}

function resolveDefaultWebDistDir(): string | null {
  const candidates = [
    resolve(process.cwd(), 'packages/web/dist'),
    resolve(process.cwd(), '../web/dist'),
    resolve(CURRENT_DIR, '../../web/dist'),
    resolve(CURRENT_DIR, '../../../packages/web/dist')
  ];
  for (const dir of candidates) {
    try {
      if (existsSync(join(dir, 'index.html'))) {
        return dir;
      }
    } catch {
      // 继续尝试下一个候选路径
    }
  }
  return null;
}

function isApiOrHealthPath(pathname: string): boolean {
  const lower = pathname.toLowerCase();
  return lower === '/health' || lower === '/v1' || lower.startsWith('/v1/');
}

function tryResolveStaticFile(rootDir: string, pathname: string): string | null {
  let decodedPath: string;
  try {
    decodedPath = decodeURIComponent(pathname);
  } catch {
    return null;
  }
  if (decodedPath.includes('\0')) {
    return null;
  }
  const relativePath = decodedPath.replace(/^\/+/, '');
  const candidate = resolve(rootDir, relativePath || 'index.html');
  const rootPrefix = rootDir.endsWith(sep) ? rootDir : `${rootDir}${sep}`;
  if (candidate !== rootDir && !candidate.startsWith(rootPrefix)) {
    return null;
  }
  try {
    const stat = statSync(candidate);
    if (stat.isFile()) {
      return candidate;
    }
  } catch {
    return null;
  }
  return null;
}

function getRequestPathname(url: string): string {
  const queryIndex = url.indexOf('?');
  return queryIndex === -1 ? url : url.slice(0, queryIndex);
}

function isFastifyBadRequestError(error: unknown): boolean {
  if (!error || typeof error !== 'object') {
    return false;
  }
  const err = error as { code?: unknown; statusCode?: unknown };
  return (
    err.code === 'FST_ERR_CTP_INVALID_JSON_BODY' ||
    err.code === 'FST_ERR_CTP_EMPTY_JSON_BODY' ||
    err.code === 'FST_ERR_CTP_INVALID_CONTENT_LENGTH' ||
    err.code === 'FST_ERR_CTP_INVALID_MEDIA_TYPE' ||
    err.statusCode === 400
  );
}

function sendError(reply: FastifyReply, statusCode: number, code: string, message: string) {
  return reply.code(statusCode).send({
    error: { code, message }
  });
}

/**
 * 构建 Fastify HTTP API 实例。
 * 所有业务路由仅通过 VaultStore / SyncPipeline / SourceAdapter 交互，严禁直连数据库。
 */
export function createServer(deps: ServerDependencies): FastifyInstance {
  const defaultUserId = deps.defaultUserId ?? 'local-user';
  const sourceAdapters = toAdapterMap(deps.sourceAdapters);
  const targetAdapters = toAdapterMap(deps.targetAdapters);
  const qishuiQrClient =
    deps.qishuiQrClient ??
    new QishuiQrLoginClient(deps.dataDir ? { dataDir: deps.dataDir } : {});
  const registeredQishui = sourceAdapters.get('qishui');
  const qishuiSourceAdapter =
    deps.qishuiSourceAdapter ??
    (registeredQishui instanceof QishuiSourceAdapter ? registeredQishui : new QishuiSourceAdapter());
  const qrSessions = new Map<
    string,
    { userId: string; session: QrLoginSession; binding: string | null; accountId: string | null; epoch: number }
  >();
  const qrPollInFlight = new Map<string, Promise<{ statusCode: number; body: unknown }>>();
  const qishuiRecoveryTokens = new Map<string, QishuiRecoveryEntry>();
  const qishuiImportSessions = new Map<string, QishuiImportSessionEntry>();
  /**
   * 按 (userId, platform) 维护的单调递增连接代次。
   * 空绑定 DELETE 同样递增；任何在途连接请求必须在首次 await 前捕获代次，
   * 并在每个 await 之后及落库/登记会话之前复核，失配即丢弃旧结果、拒绝写入。
   */
  const userPlatformEpochs = new Map<string, number>();
  const platformEpochKey = (userId: string, platform: PlatformId): string =>
    `${userId}:${platform}`;
  const getPlatformEpoch = (userId: string, platform: PlatformId): number =>
    userPlatformEpochs.get(platformEpochKey(userId, platform)) ?? 0;
  const bumpPlatformEpoch = (userId: string, platform: PlatformId): number => {
    const next = getPlatformEpoch(userId, platform) + 1;
    userPlatformEpochs.set(platformEpochKey(userId, platform), next);
    return next;
  };
  const isPlatformEpochUnchanged = (
    userId: string,
    platform: PlatformId,
    expectedEpoch: number
  ): boolean => getPlatformEpoch(userId, platform) === expectedEpoch;
  const getQishuiEpoch = (userId: string): number => getPlatformEpoch(userId, 'qishui');
  const bumpQishuiEpoch = (userId: string): number => bumpPlatformEpoch(userId, 'qishui');
  const qishuiRecoverySweepTimer = setInterval(() => {
    const now = Date.now();
    sweepExpiredQishuiRecoveryTokens(now);
    sweepExpiredQishuiImportSessions(now);
  }, QISHUI_RECOVERY_SWEEP_INTERVAL_MS);
  qishuiRecoverySweepTimer.unref?.();
  const qqQrClient = deps.qqQrClient ?? new QqQrLoginClient();
  const registeredQq = sourceAdapters.get('qq');
  const qqSourceAdapter =
    deps.qqSourceAdapter ??
    (registeredQq instanceof QqMusicSourceAdapter ? registeredQq : new QqMusicSourceAdapter());
  const qqQrSessions = new Map<string, { userId: string; session: QqQrLoginSession }>();
  const qqQrPollInFlight = new Map<string, Promise<unknown>>();
  const qqWebLoginManager =
    deps.qqWebLoginManager ??
    new QqMusicWebLoginManager({
      dataDir: deps.dataDir,
      sourceAdapter: qqSourceAdapter,
      getAccountSnapshot: (userId) => {
        const existing = deps.vaultStore.getAccount(userId, 'qq');
        if (!existing) {
          return null;
        }
        return {
          id: existing.id,
          updatedAt: existing.updatedAt,
          credentials: existing.credentials
        };
      },
      onConfirmed: async (userId, credentials: QqCredentials, checkResult, context) => {
        if (!context.isStillActive()) {
          return false;
        }
        const startEpoch = getPlatformEpoch(userId, 'qq');
        const latest = deps.vaultStore.getAccount(userId, 'qq');
        const initial = context.initialSnapshot;
        const unchanged =
          initial === null
            ? latest === null
            : latest !== null &&
              latest.id === initial.id &&
              latest.updatedAt === initial.updatedAt &&
              latest.credentials === initial.credentials;
        if (!unchanged) {
          return false;
        }
        const now = Date.now();
        const existingCreds = latest ? parseQqCredentials(latest.credentials) : null;
        const uinChanged = existingCreds !== null && existingCreds.uin !== credentials.uin;
        const preserveCursor =
          !uinChanged && latest?.cursor !== null && latest?.cursor !== undefined;
        let cursorToSave: string | null = preserveCursor ? latest.cursor : null;
        const plaintextCredentials = serializeQqCredentials({
          ...credentials,
          nickname: checkResult.accountLabel ?? credentials.nickname
        });
        if (!preserveCursor) {
          const probeAccount: DecryptedPlatformAccount = {
            id: latest?.id ?? 'probe',
            userId,
            platform: 'qq',
            status: 'connected',
            credentials: plaintextCredentials,
            cursor: null,
            lastVerifiedAt: now,
            createdAt: latest?.createdAt ?? now,
            updatedAt: now
          };
          try {
            const baseline = await qqSourceAdapter.fetchLikesSince(probeAccount, null);
            cursorToSave = baseline.nextCursor;
          } catch {
            // 基线拉取失败不影响已建立的加密连接
          }
        }
        if (!context.isStillActive()) {
          return false;
        }
        if (!isPlatformEpochUnchanged(userId, 'qq', startEpoch)) {
          return false;
        }
        const recheck = deps.vaultStore.getAccount(userId, 'qq');
        const stillUnchanged =
          initial === null
            ? recheck === null
            : recheck !== null &&
              recheck.id === initial.id &&
              recheck.updatedAt === initial.updatedAt &&
              recheck.credentials === initial.credentials;
        if (!stillUnchanged) {
          return false;
        }
        deps.vaultStore.saveAccount({
          id: recheck?.id,
          userId,
          platform: 'qq',
          status: 'connected',
          plaintextCredentials,
          cursor: cursorToSave,
          lastVerifiedAt: now,
          now
        });
        bumpPlatformEpoch(userId, 'qq');
        deps.syncScheduler?.resumeSource('qq');
        return true;
      }
    });
  const appleMusicWebLoginSessions = new Map<string, string>();
  const clearQqUserMemorySessions = (userId: string) => {
    for (const [sessionId, entry] of qqQrSessions.entries()) {
      if (entry.userId === userId) {
        qqQrSessions.delete(sessionId);
        qqQrPollInFlight.delete(sessionId);
      }
    }
  };
  const clearNeteaseUserMemorySessions = (userId: string) => {
    for (const [sessionId, entry] of neteaseQrSessions.entries()) {
      if (entry.userId === userId) {
        neteaseQrSessions.delete(sessionId);
        neteaseQrPollInFlight.delete(sessionId);
      }
    }
  };
  const clearSpotifyUserMemorySessions = (userId: string) => {
    for (const [stateKey, entry] of spotifyOauthStates.entries()) {
      if (entry.userId === userId) {
        spotifyOauthStates.delete(stateKey);
      }
    }
  };
  const cancelAppleMusicUserWebLogins = async (userId: string) => {
    const ids: string[] = [];
    for (const [sessionId, ownerId] of appleMusicWebLoginSessions.entries()) {
      if (ownerId === userId) {
        ids.push(sessionId);
        appleMusicWebLoginSessions.delete(sessionId);
      }
    }
    await Promise.all(ids.map((id) => appleMusicWebLoginManager.cancelSession(userId, id)));
    // 同时取消仍在启动中的会话（DELETE 可能发生在 startSession 的 await 期间）
    if (typeof appleMusicWebLoginManager.cancelUserSessions === 'function') {
      await appleMusicWebLoginManager.cancelUserSessions(userId);
    }
  };
  const spotifyWebLoginSessions = new Map<string, string>();
  const cancelSpotifyUserWebLogins = async (userId: string) => {
    const ids: string[] = [];
    for (const [sessionId, ownerId] of spotifyWebLoginSessions.entries()) {
      if (ownerId === userId) {
        ids.push(sessionId);
        spotifyWebLoginSessions.delete(sessionId);
      }
    }
    await Promise.all(
      ids.map((id) => spotifyWebLoginManager.cancelSession(userId, id))
    );
    // 同时取消仍在启动中的会话（DELETE 可能发生在 startSession 的 await 期间）
    if (typeof spotifyWebLoginManager.cancelUserSessions === 'function') {
      await spotifyWebLoginManager.cancelUserSessions(userId);
    }
  };
  const resolveConnectedTargetPlatforms = (userId: string): PlatformId[] => {
    return deps.syncPipeline.listTargetPlatforms().filter((platform) => {
      const account = deps.vaultStore.getAccount(userId, platform);
      return account !== null && account.status === 'connected';
    });
  };
  /**
   * 仍绑定（未断开）但已 expired 的目标平台；存在时严禁推进来源游标。
   */
  const resolveBoundExpiredTargetPlatforms = (userId: string): PlatformId[] => {
    return deps.syncPipeline.listTargetPlatforms().filter((platform) => {
      const account = deps.vaultStore.getAccount(userId, platform);
      return account !== null && account.status === 'expired';
    });
  };
  /**
   * 目标边界单独标记目标过期（条件更新），绝不触碰来源账号状态。
   */
  const markTargetExpiredConditionally = (userId: string, platform: PlatformId): void => {
    try {
      const current = deps.vaultStore.getAccount(userId, platform);
      if (!current || current.status === 'expired') {
        return;
      }
      if (typeof deps.vaultStore.markAccountExpiredIfUnchanged === 'function') {
        deps.vaultStore.markAccountExpiredIfUnchanged(current);
      }
    } catch {
      // 目标状态标记失败不得影响来源绑定与本轮投递
    }
  };

  // ---- 目标账号身份摘要：识别「同平台换绑到不同账号」，避免旧 synced 状态假成功跳过新账号 ----
  const PLATFORM_ACCOUNT_IDENTITY_KEY = 'platformAccountIdentity';

  const readCredentialsJson = (credentials: string): Record<string, unknown> | null => {
    try {
      const decoded: unknown = JSON.parse(credentials);
      return typeof decoded === 'object' && decoded !== null && !Array.isArray(decoded)
        ? (decoded as Record<string, unknown>)
        : null;
    } catch {
      return null;
    }
  };

  const readPlatformAccountIdentity = (credentials: string): string | null => {
    const value = readCredentialsJson(credentials)?.[PLATFORM_ACCOUNT_IDENTITY_KEY];
    return typeof value === 'string' && value.length > 0 ? value : null;
  };

  const withPlatformAccountIdentity = (credentials: string, identity: string): string => {
    const parsed = readCredentialsJson(credentials);
    if (!parsed) {
      return credentials;
    }
    parsed[PLATFORM_ACCOUNT_IDENTITY_KEY] = identity;
    return JSON.stringify(parsed);
  };

  /**
   * 计算去敏后的目标账号身份摘要（仅落盘摘要，绝不落盘任何 Token 原文）。
   * - 平台提供稳定用户 ID（如 Spotify `GET /v1/me` 的 `id`）时以其为准：
   *   同账号刷新 accessToken / refreshToken 摘要不变，绝不轮换绑定行；
   * - 平台无稳定用户 ID（如 Apple Music）时回退到「账号昵称 + 账号主体凭据」的摘要。
   */
  const computeTargetAccountIdentity = (
    platform: PlatformId,
    credentials: string,
    checkResult: { accountLabel: string | null; platformUserId?: string | null }
  ): string => {
    const platformUserId = checkResult.platformUserId;
    if (typeof platformUserId === 'string' && platformUserId.trim().length > 0) {
      const digest = createHash('sha256')
        .update(`${platform}\n${platformUserId.trim()}`)
        .digest('hex')
        .slice(0, 32);
      return `uid:${digest}`;
    }
    const parsed = readCredentialsJson(credentials) ?? {};
    const accountSubject =
      platform === 'apple_music' && typeof parsed['mediaUserToken'] === 'string'
        ? parsed['mediaUserToken']
        : '';
    const digest = createHash('sha256')
      .update([platform, checkResult.accountLabel ?? '', accountSubject].join('\n'))
      .digest('hex')
      .slice(0, 32);
    return `digest:${digest}`;
  };

  /**
   * 是否需要在事务内轮换目标绑定行主键：仅当旧凭据与新凭据都带身份摘要且不相同时。
   * 任一侧缺失（历史数据 / 平台未提供身份信号）时保持原主键以维持幂等。
   */
  const shouldRotateTargetBindingId = (
    existing: DecryptedPlatformAccount | null,
    nextIdentity: string
  ): boolean => {
    if (!existing) {
      return false;
    }
    const previous = readPlatformAccountIdentity(existing.credentials);
    return previous !== null && previous !== nextIdentity;
  };

  const saveTargetAccountBinding = (
    input: Parameters<VaultStore['saveAccount']>[0],
    rotateId: boolean
  ): PlatformAccount => {
    if (rotateId && typeof deps.vaultStore.rebindAccountWithNewId === 'function') {
      return deps.vaultStore.rebindAccountWithNewId(input);
    }
    return deps.vaultStore.saveAccount(input);
  };
  const neteaseQrClient = deps.neteaseQrClient ?? new NeteaseQrLoginClient();
  const registeredNetease = sourceAdapters.get('netease');
  const neteaseSourceAdapter =
    deps.neteaseSourceAdapter ??
    (registeredNetease instanceof NeteaseSourceAdapter
      ? registeredNetease
      : new NeteaseSourceAdapter());
  const neteaseQrSessions = new Map<string, { userId: string; session: NeteaseQrLoginSession }>();
  const neteaseQrPollInFlight = new Map<string, Promise<unknown>>();
  const neteaseWebLoginManager =
    deps.neteaseWebLoginManager ??
    new NeteaseWebLoginManager({
      dataDir: deps.dataDir,
      sourceAdapter: neteaseSourceAdapter,
      getAccountSnapshot: (userId) => {
        const existing = deps.vaultStore.getAccount(userId, 'netease');
        if (!existing) {
          return null;
        }
        return {
          id: existing.id,
          updatedAt: existing.updatedAt,
          credentials: existing.credentials
        };
      },
      onConfirmed: async (userId, identity: NeteaseWebLoginIdentity, context) => {
        if (!context.isStillActive()) {
          return false;
        }
        const startEpoch = getPlatformEpoch(userId, 'netease');
        const latest = deps.vaultStore.getAccount(userId, 'netease');
        const initial = context.initialSnapshot;
        const unchanged =
          initial === null
            ? latest === null
            : latest !== null &&
              latest.id === initial.id &&
              latest.updatedAt === initial.updatedAt &&
              latest.credentials === initial.credentials;
        if (!unchanged) {
          return false;
        }
        const now = Date.now();
        const existingCreds = latest ? parseNeteaseCredentials(latest.credentials) : null;
        const uidChanged = existingCreds !== null && existingCreds.uid !== identity.uid;
        const preserveCursor =
          !uidChanged && latest?.cursor !== null && latest?.cursor !== undefined;
        let cursorToSave: string | null = preserveCursor ? latest.cursor : null;
        const plaintextCredentials = serializeNeteaseCredentials({
          cookie: identity.cookie,
          uid: identity.uid,
          bridgeBaseUrl: identity.bridgeBaseUrl,
          nickname: identity.nickname || undefined,
          expiresAt: null
        });
        if (!preserveCursor) {
          const probeAccount: DecryptedPlatformAccount = {
            id: latest?.id ?? 'probe',
            userId,
            platform: 'netease',
            status: 'connected',
            credentials: plaintextCredentials,
            cursor: null,
            lastVerifiedAt: now,
            createdAt: latest?.createdAt ?? now,
            updatedAt: now
          };
          try {
            const baseline = await neteaseSourceAdapter.fetchLikesSince(probeAccount, null);
            cursorToSave = baseline.nextCursor;
          } catch {
            // 基线拉取失败不影响已校验通过的加密连接
          }
        }
        if (!context.isStillActive() || !isPlatformEpochUnchanged(userId, 'netease', startEpoch)) {
          return false;
        }
        deps.vaultStore.saveAccount({
          id: latest?.id,
          userId,
          platform: 'netease',
          status: 'connected',
          plaintextCredentials,
          cursor: cursorToSave,
          lastVerifiedAt: now,
          now
        });
        bumpPlatformEpoch(userId, 'netease');
        deps.syncScheduler?.resumeSource('netease');
        return true;
      }
    });
  const spotifyOauthStates = new Map<string, SpotifyOauthStateEntry>();
  const llmGatewayController =
    deps.llmGatewayController ??
    createHotReloadLlmGateway({
      vaultStore: deps.vaultStore,
      defaultUserId
    });
  const appleMusicWebLoginManager =
    deps.appleMusicWebLoginManager ??
    new AppleMusicWebLoginManager({
      checkAuth: async (credentials: AppleMusicWebCredentials) => {
        const appleMusicAdapter = targetAdapters.get('apple_music');
        if (!appleMusicAdapter) {
          throw new DomainError(
            'TARGET_ADAPTER_UNAVAILABLE',
            '当前未注册 Apple Music 目标适配器'
          );
        }
        const now = Date.now();
        return appleMusicAdapter.checkAuth({
          id: 'probe',
          userId: defaultUserId,
          platform: 'apple_music',
          status: 'disconnected',
          credentials: JSON.stringify(credentials),
          cursor: null,
          lastVerifiedAt: null,
          createdAt: now,
          updatedAt: now
        });
      },
      getAccountSnapshot: (userId) => {
        const existing = deps.vaultStore.getAccount(userId, 'apple_music');
        if (!existing) {
          return null;
        }
        return {
          id: existing.id,
          updatedAt: existing.updatedAt,
          credentials: existing.credentials
        };
      },
      onConfirmed: (userId, credentials, checkResult, context) => {
        if (!context.isStillActive()) {
          return false;
        }
        const startEpoch = getPlatformEpoch(userId, 'apple_music');
        const latest = deps.vaultStore.getAccount(userId, 'apple_music');
        const initial = context.initialSnapshot;
        const unchanged =
          initial === null
            ? latest === null
            : latest !== null &&
              latest.id === initial.id &&
              latest.updatedAt === initial.updatedAt &&
              latest.credentials === initial.credentials;
        if (!unchanged) {
          return false;
        }
        if (!isPlatformEpochUnchanged(userId, 'apple_music', startEpoch)) {
          return false;
        }
        const now = Date.now();
        const serialized = JSON.stringify(credentials);
        const webIdentity = computeTargetAccountIdentity('apple_music', serialized, checkResult);
        saveTargetAccountBinding(
          {
            id: latest?.id,
            userId,
            platform: 'apple_music',
            status: 'connected',
            plaintextCredentials: withPlatformAccountIdentity(serialized, webIdentity),
            cursor: latest?.cursor ?? null,
            lastVerifiedAt: now,
            now
          },
          shouldRotateTargetBindingId(latest, webIdentity)
        );
        bumpPlatformEpoch(userId, 'apple_music');
        return true;
      }
    });
  const spotifyWebLoginManager =
    deps.spotifyWebLoginManager ??
    new SpotifyWebLoginManager({
      dataDir: deps.dataDir,
      getAccountSnapshot: (userId) => {
        const existing = deps.vaultStore.getAccount(userId, 'spotify');
        if (!existing) {
          return null;
        }
        return {
          id: existing.id,
          updatedAt: existing.updatedAt,
          credentials: existing.credentials
        };
      },
      onConfirmed: (
        userId,
        credentials: SpotifyWebSessionCredentials,
        checkResult,
        context
      ) => {
        if (!context.isStillActive()) {
          return false;
        }
        const startEpoch = getPlatformEpoch(userId, 'spotify');
        const latest = deps.vaultStore.getAccount(userId, 'spotify');
        const initial = context.initialSnapshot;
        const unchanged =
          initial === null
            ? latest === null
            : latest !== null &&
              latest.id === initial.id &&
              latest.updatedAt === initial.updatedAt &&
              latest.credentials === initial.credentials;
        if (!unchanged) {
          return false;
        }
        if (!isPlatformEpochUnchanged(userId, 'spotify', startEpoch)) {
          return false;
        }
        const now = Date.now();
        const serialized = serializeSpotifyCredentials(credentials);
        const webIdentity = computeTargetAccountIdentity('spotify', serialized, checkResult);
        const saved = saveTargetAccountBinding(
          {
            id: latest?.id,
            userId,
            platform: 'spotify',
            status: 'connected',
            plaintextCredentials: withPlatformAccountIdentity(serialized, webIdentity),
            cursor: latest?.cursor ?? null,
            lastVerifiedAt: now,
            now
          },
          shouldRotateTargetBindingId(latest, webIdentity)
        );
        bumpPlatformEpoch(userId, 'spotify');
        const spotifyAdapter = targetAdapters.get('spotify');
        if (spotifyAdapter instanceof SpotifyTargetAdapter) {
          spotifyAdapter.invalidateAccountCache(userId, saved.id);
        }
        return true;
      }
    });
  const auth = createAuthController(deps.auth);
  const staticRoot =
    deps.staticDir === undefined
      ? resolveDefaultWebDistDir()
      : deps.staticDir && existsSync(join(deps.staticDir, 'index.html'))
        ? resolve(deps.staticDir)
        : null;
  const app = Fastify({ logger: deps.logger ?? false });

  app.addHook('onClose', async () => {
    clearInterval(qishuiRecoverySweepTimer);
    await Promise.all([
      appleMusicWebLoginManager.closeAll(),
      qqWebLoginManager.closeAll(),
      neteaseWebLoginManager.closeAll(),
      spotifyWebLoginManager.closeAll()
    ]);
  });

  // 自托管鉴权拦截：在 onRequest 阶段（请求体解析前）执行，
  // 路径前缀归一化小写比较，确保空 JSON 请求体与 /V1/* 均优先返回 401 UNAUTHORIZED
  app.addHook('onRequest', async (request, reply) => {
    if (!auth.enabled) {
      return;
    }
    const normalizedPathname = getRequestPathname(request.url).toLowerCase();
    if (!normalizedPathname.startsWith('/v1/') || PUBLIC_AUTH_PATHS.has(normalizedPathname)) {
      return;
    }
    if (!auth.isRequestAuthenticated(request)) {
      return sendError(reply, 401, 'UNAUTHORIZED', '未授权访问，请先登录');
    }
  });

  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof ValidationError) {
      return sendError(reply, 400, error.code, error.message);
    }
    if (error instanceof EntitlementDeniedError) {
      return sendError(reply, 403, error.code, error.message);
    }
    if (error instanceof NotFoundError) {
      return sendError(reply, 404, error.code, error.message);
    }
    if (error instanceof ConflictError) {
      return sendError(reply, 409, error.code, error.message);
    }
    if (error instanceof AuthExpiredError) {
      const sourceLabel =
        error.platform === 'qishui'
          ? '汽水音乐'
          : error.platform === 'netease'
            ? '网易云音乐'
            : error.platform === 'qq'
              ? 'QQ 音乐'
              : null;
      const message = sourceLabel
        ? `来源平台（${sourceLabel}）授权已过期，请重新连接`
        : '目标平台授权已过期，请重新连接';
      return sendError(reply, 401, error.code, message);
    }
    if (error instanceof RateLimitedError) {
      return sendError(reply, 429, error.code, '平台请求触发限流，请稍后重试');
    }
    if (error instanceof DomainError) {
      const status =
        error.code === 'ENTITLEMENT_DENIED'
          ? 403
          : error.code === 'TARGET_ADAPTER_UNAVAILABLE' ||
              error.code === 'BROWSER_UNAVAILABLE' ||
              error.code === 'UPSTREAM_UNAVAILABLE'
            ? 503
            : error.code === 'UPSTREAM_TIMEOUT'
              ? 504
              : error.code === 'UPSTREAM_ERROR'
                ? 502
                : 400;
      return sendError(reply, status, error.code, error.message);
    }
    if (isFastifyBadRequestError(error)) {
      return sendError(reply, 400, 'VALIDATION_ERROR', '请求体格式不合法，请检查 JSON 内容');
    }

    // 严禁将未知/上游原始错误消息（可能包含 token/凭据）直接返回给 HTTP 客户端
    return sendError(reply, 500, 'INTERNAL_ERROR', '服务内部错误，请稍后重试');
  });

  app.setNotFoundHandler((request, reply) => {
    const pathname = getRequestPathname(request.url);
    if (
      (request.method === 'GET' || request.method === 'HEAD') &&
      pathname === '/favicon.ico'
    ) {
      return reply.code(204).send();
    }
    if (
      staticRoot &&
      (request.method === 'GET' || request.method === 'HEAD') &&
      !isApiOrHealthPath(pathname)
    ) {
      const staticFile = tryResolveStaticFile(staticRoot, pathname);
      if (staticFile) {
        const ext = extname(staticFile).toLowerCase();
        const contentType = STATIC_MIME_TYPES[ext] ?? 'application/octet-stream';
        const isImmutableAsset = pathname.startsWith('/assets/');
        reply.header('Content-Type', contentType);
        reply.header(
          'Cache-Control',
          isImmutableAsset ? 'public, max-age=31536000, immutable' : 'no-cache'
        );
        return reply.send(request.method === 'HEAD' ? undefined : readFileSync(staticFile));
      }

      // SPA fallback：无扩展名路径（或前端路由）回落到 index.html
      if (!extname(pathname)) {
        const indexPath = join(staticRoot, 'index.html');
        if (existsSync(indexPath)) {
          reply.header('Content-Type', 'text/html; charset=utf-8');
          reply.header('Cache-Control', 'no-cache');
          return reply.send(request.method === 'HEAD' ? undefined : readFileSync(indexPath));
        }
      }
    }

    return sendError(reply, 404, 'NOT_FOUND', '请求的接口不存在');
  });

  // 健康探活（始终公开，供 Docker HEALTHCHECK 探活，不泄露敏感信息）
  app.get('/health', async (request, reply) => {
    const userId = resolveUserId(request, defaultUserId);
    deps.vaultStore.listAccounts(userId);
    return reply.send({
      status: 'ok',
      database: 'connected',
      timestamp: Date.now()
    });
  });

  // 查询鉴权模式与当前会话状态
  app.get('/v1/auth/status', async (request, reply) => {
    return reply.send({
      authEnabled: auth.enabled,
      authenticated: auth.isRequestAuthenticated(request),
      mode: auth.mode
    });
  });

  // 管理员口令登录（timingSafeEqual + 失败速率限制 + 签名 HttpOnly Cookie & Bearer Token）
  app.post('/v1/auth/login', async (request, reply) => {
    if (!auth.enabled) {
      return reply.send({
        authEnabled: false,
        authenticated: true,
        mode: auth.mode,
        token: null,
        expiresAt: null
      });
    }

    const clientKey = request.ip || 'unknown';
    const limit = auth.checkLoginRateLimit(clientKey);
    if (!limit.allowed) {
      reply.header('Retry-After', String(limit.retryAfterSeconds));
      return sendError(
        reply,
        429,
        'RATE_LIMITED',
        `登录失败次数过多，请在 ${limit.retryAfterSeconds} 秒后重试`
      );
    }

    const body = parseOrThrow(authLoginRequestSchema.safeParse(request.body));
    if (!auth.verifyPassword(body.password)) {
      const updatedLimit = auth.recordLoginFailure(clientKey);
      if (!updatedLimit.allowed) {
        reply.header('Retry-After', String(updatedLimit.retryAfterSeconds));
        return sendError(
          reply,
          429,
          'RATE_LIMITED',
          `登录失败次数过多，请在 ${updatedLimit.retryAfterSeconds} 秒后重试`
        );
      }
      return sendError(reply, 401, 'UNAUTHORIZED', '管理员口令错误');
    }

    auth.clearLoginFailures(clientKey);
    const session = auth.issueSession();
    auth.setSessionCookie(reply, session);
    return reply.send({
      authEnabled: true,
      authenticated: true,
      mode: auth.mode,
      token: session.token,
      expiresAt: session.expiresAt
    });
  });

  // 登出并吊销当前会话
  app.post('/v1/auth/logout', async (request, reply) => {
    auth.revokeRequestSession(request);
    auth.clearSessionCookie(reply);
    return reply.send({
      ok: true,
      authenticated: false
    });
  });

  // 标准采集入库与同步
  app.post('/v1/vault/ingest', async (request, reply) => {
    const userId = resolveUserId(request, defaultUserId);
    const body = parseOrThrow(ingestRequestSchema.safeParse(request.body));
    const result = await deps.syncPipeline.ingestAndSync(userId, body.items, {
      targetPlatform: body.targetPlatform,
      dryRun: body.dryRun,
      allowAgentFallback: body.allowAgentFallback,
      maxAgentTurns: body.maxAgentTurns
    });
    return reply.send(result);
  });

  // 统一音乐库分页检索
  app.get('/v1/vault/tracks', async (request, reply) => {
    const userId = resolveUserId(request, defaultUserId);
    const query = parseOrThrow(tracksQueryParamsSchema.safeParse(request.query));
    const result = deps.vaultStore.queryTracks({
      userId,
      keyword: query.keyword,
      status: query.status,
      variantOnly: query.variantOnly,
      limit: query.limit,
      offset: query.offset
    });
    return reply.send(result);
  });

  // 单曲权威详情（含来源变体、目标映射与近期同步事件）
  app.get('/v1/vault/tracks/:id', async (request, reply) => {
    const userId = resolveUserId(request, defaultUserId);
    const params = parseOrThrow(trackIdParamsSchema.safeParse(request.params));
    const detail = deps.vaultStore.getTrackDetail(userId, params.id);
    if (!detail) {
      throw new NotFoundError(`权威曲目不存在: ${params.id}`);
    }
    return reply.send(detail);
  });

  // 事后手动换绑并投递
  app.post('/v1/vault/tracks/:id/rebind', async (request, reply) => {
    const userId = resolveUserId(request, defaultUserId);
    const params = parseOrThrow(trackIdParamsSchema.safeParse(request.params));
    const body = parseOrThrow(rebindRequestSchema.safeParse(request.body));
    const outcome = await deps.syncPipeline.rebindAndDeliver(
      userId,
      params.id,
      body.targetPlatform,
      body.targetCatalogId,
      {
        rawTitle: body.rawTitle,
        rawArtist: body.rawArtist,
        rawAlbum: body.rawAlbum,
        rawUrl: body.rawUrl,
        matchReason: body.matchReason
      }
    );
    return reply.send(outcome);
  });

  // 重试 unavailable / failed 曲目
  app.post('/v1/vault/tracks/:id/retry', async (request, reply) => {
    const userId = resolveUserId(request, defaultUserId);
    const params = parseOrThrow(trackIdParamsSchema.safeParse(request.params));
    const body = parseOrThrow(retryRequestSchema.safeParse(request.body));
    const outcome = await deps.syncPipeline.retryUnavailable(
      userId,
      params.id,
      body.targetPlatform,
      {
        allowAgentFallback: body.allowAgentFallback,
        maxAgentTurns: body.maxAgentTurns
      }
    );
    return reply.send(outcome);
  });

  // 同步动态流水
  app.get('/v1/activity', async (request, reply) => {
    const userId = resolveUserId(request, defaultUserId);
    const query = parseOrThrow(paginationQuerySchema.safeParse(request.query));
    const events = deps.vaultStore.listSyncEvents({
      userId,
      limit: query.limit,
      offset: query.offset
    });
    return reply.send(events);
  });

  const resolveAiConfigured = (userId: string, llmConfigSource: 'ui' | 'env' | 'none'): boolean => {
    if (llmConfigSource === 'ui') {
      return true;
    }
    if (deps.aiConfigured !== undefined) {
      return deps.aiConfigured;
    }
    if (deps.llmGatewayController) {
      return deps.llmGatewayController.hasConfiguredGateway(userId);
    }
    return deps.syncPipeline.hasLlmGateway();
  };

  const resolveEffectiveSpotifyClientId = (userId: string): string | null => {
    const saved = deps.vaultStore.getUserSettings(userId).spotifyClientId?.trim();
    if (saved) {
      return saved;
    }
    const fromEnv = process.env['SPOTIFY_CLIENT_ID']?.trim();
    return fromEnv ? fromEnv : null;
  };
  const resolveEffectiveNeteaseBridgeUrl = (userId: string): string | null => {
    const saved = deps.vaultStore.getUserSettings(userId).neteaseBridgeUrl?.trim();
    return saved ? saved : null;
  };
  const filterHistoryItems = <T extends { collectedAt?: number | null }>(
    items: T[],
    options: {
      range?: '3m' | '1y' | 'all' | 'since';
      since?: string;
      sinceTimestamp?: number | null;
      limit?: number;
      fallbackCap?: number;
    }
  ): { selectedItems: T[]; filterMode: 'timestamp' | 'recent_fallback' | 'all'; usedFallback: boolean } => {
    let parsedSinceDateMs: number | null = null;
    if (options.since) {
      const candidate = Date.parse(`${options.since}T00:00:00.000Z`);
      if (!Number.isFinite(candidate)) {
        throw new ValidationError('起始日期无效，请重新选择');
      }
      parsedSinceDateMs = candidate;
    }
    const now = Date.now();
    const effectiveSinceMs =
      options.sinceTimestamp !== undefined && options.sinceTimestamp !== null
        ? options.sinceTimestamp
        : parsedSinceDateMs !== null
          ? parsedSinceDateMs
          : options.range === '3m' || options.range === '1y'
            ? now - RANGE_TO_MS[options.range]
            : null;
    if (effectiveSinceMs !== null) {
      const hasAnyTimestamp = items.some(
        (item) => typeof item.collectedAt === 'number' && Number.isFinite(item.collectedAt)
      );
      if (hasAnyTimestamp) {
        return {
          selectedItems: items.filter(
            (item) =>
              typeof item.collectedAt === 'number' && item.collectedAt >= effectiveSinceMs
          ),
          filterMode: 'timestamp',
          usedFallback: false
        };
      }
      const cap =
        options.limit ??
        (options.range === '3m' ? 50 : options.range === '1y' ? 200 : (options.fallbackCap ?? items.length));
      return {
        selectedItems: items.slice(0, cap),
        filterMode: 'recent_fallback',
        usedFallback: true
      };
    }
    return {
      selectedItems: options.limit !== undefined ? items.slice(0, options.limit) : items,
      filterMode: 'all',
      usedFallback: false
    };
  };
  const isBridgeNetworkError = (error: unknown): boolean => {
    if (error instanceof DomainError) {
      return error.code === 'UPSTREAM_TIMEOUT' || error.code === 'UPSTREAM_ERROR';
    }
    if (!(error instanceof Error)) {
      return false;
    }
    const msg = error.message.toLowerCase();
    const causeCode =
      typeof (error as { cause?: { code?: unknown } }).cause?.code === 'string'
        ? (error as { cause: { code: string } }).cause.code.toLowerCase()
        : '';
    const errCodeValue = (error as Error & { code?: unknown }).code;
    const errCode = typeof errCodeValue === 'string' ? errCodeValue.toLowerCase() : '';
    const combined = `${msg} ${causeCode} ${errCode}`;
    return (
      error.name === 'TypeError' ||
      error.name === 'AbortError' ||
      error.name === 'TimeoutError' ||
      combined.includes('econnrefused') ||
      combined.includes('econnreset') ||
      combined.includes('enotfound') ||
      combined.includes('ehostunreach') ||
      combined.includes('fetch failed') ||
      combined.includes('connect') ||
      combined.includes('请求超时') ||
      combined.includes('network')
    );
  };

  // 同步偏好真实配置读取（含脱敏 LLM 模型配置与非敏感平台连接参数）
  app.get('/v1/settings', async (request, reply) => {
    const userId = resolveUserId(request, defaultUserId);
    const settings = deps.vaultStore.getUserSettings(userId);
    const llmConfig = llmGatewayController.getPublicConfig(userId);
    const aiConfigured = resolveAiConfigured(userId, llmConfig.source);
    return reply.send({
      autoSyncEnabled: settings.autoSyncEnabled,
      aiFallbackEnabled: settings.aiFallbackEnabled,
      spotifyClientId: resolveEffectiveSpotifyClientId(userId),
      neteaseBridgeUrl: resolveEffectiveNeteaseBridgeUrl(userId),
      aiConfigured,
      llmConfig,
      presets: LLM_PRESETS
    });
  });

  // 同步偏好真实配置更新
  app.patch('/v1/settings', async (request, reply) => {
    const userId = resolveUserId(request, defaultUserId);
    const body = parseOrThrow(patchSettingsRequestSchema.safeParse(request.body ?? {}));
    const updated = deps.vaultStore.updateUserSettings({
      userId,
      autoSyncEnabled: body.autoSyncEnabled,
      aiFallbackEnabled: body.aiFallbackEnabled,
      spotifyClientId:
        body.spotifyClientId === undefined
          ? undefined
          : body.spotifyClientId === null || body.spotifyClientId.trim() === ''
            ? null
            : body.spotifyClientId.trim(),
      neteaseBridgeUrl:
        body.neteaseBridgeUrl === undefined
          ? undefined
          : body.neteaseBridgeUrl === null || body.neteaseBridgeUrl.trim() === ''
            ? null
            : normalizeBridgeBaseUrl(body.neteaseBridgeUrl.trim())
    });
    // 若用户显式更新/清空了网易云桥地址，同步更新已保存账号凭据中的 bridgeBaseUrl，
    // 确保 verify、扫码启动与后续同步拉取全部即时切回内置直连（null）或新桥地址。
    if (body.neteaseBridgeUrl !== undefined) {
      const existingNetease = deps.vaultStore.getAccount(userId, 'netease');
      if (existingNetease) {
        const parsedNetease = parseNeteaseCredentials(existingNetease.credentials);
        if (parsedNetease && (parsedNetease.bridgeBaseUrl ?? null) !== (updated.neteaseBridgeUrl ?? null)) {
          const nextPlaintext = serializeNeteaseCredentials({
            ...parsedNetease,
            bridgeBaseUrl: updated.neteaseBridgeUrl ?? null
          });
          deps.vaultStore.saveAccount({
            id: existingNetease.id,
            userId: existingNetease.userId,
            platform: existingNetease.platform,
            status: existingNetease.status,
            plaintextCredentials: nextPlaintext,
            cursor: existingNetease.cursor,
            lastVerifiedAt: existingNetease.lastVerifiedAt,
            now: Date.now()
          });
        }
      }
    }
    const llmConfig = llmGatewayController.getPublicConfig(userId);
    const aiConfigured = resolveAiConfigured(userId, llmConfig.source);
    return reply.send({
      autoSyncEnabled: updated.autoSyncEnabled,
      aiFallbackEnabled: updated.aiFallbackEnabled,
      spotifyClientId: resolveEffectiveSpotifyClientId(userId),
      neteaseBridgeUrl: resolveEffectiveNeteaseBridgeUrl(userId),
      aiConfigured,
      llmConfig,
      presets: LLM_PRESETS
    });
  });

  // 读取当前用户的 AI 模型安全视图（绝不返回明文密钥）
  app.get('/v1/settings/llm', async (request, reply) => {
    const userId = resolveUserId(request, defaultUserId);
    const settings = deps.vaultStore.getUserSettings(userId);
    const llmConfig = llmGatewayController.getPublicConfig(userId);
    return reply.send({
      ...llmConfig,
      updatedAt: settings.updatedAt,
      presets: LLM_PRESETS
    });
  });

  // 保存并热生效 AI 模型配置（API Key 加密落库，响应绝不回显明文；切换 provider/baseUrl 或 ollama 时严格清理旧密钥）
  app.patch('/v1/settings/llm', async (request, reply) => {
    const userId = resolveUserId(request, defaultUserId);
    const body = parseOrThrow(patchLlmSettingsRequestSchema.safeParse(request.body ?? {}));
    const existing = deps.vaultStore.getDecryptedLlmSettings?.(userId);
    const targetProvider = body.provider.trim().toLowerCase();
    const normalizedBaseUrl =
      body.baseUrl === undefined
        ? undefined
        : body.baseUrl === null || body.baseUrl.trim() === ''
          ? null
          : body.baseUrl.trim();
    const effectiveTargetBaseUrl =
      normalizedBaseUrl === undefined ? existing?.baseUrl ?? null : normalizedBaseUrl;
    const shouldClearKey = body.clearApiKey === true;
    const trimmedKey = typeof body.apiKey === 'string' ? body.apiKey.trim() : '';

    const preserveExisting =
      trimmedKey.length === 0 &&
      shouldPreserveExistingApiKey({
        existingProvider: existing?.provider,
        existingBaseUrl: existing?.baseUrl,
        targetProvider,
        targetBaseUrl: effectiveTargetBaseUrl,
        clearApiKey: shouldClearKey
      });

    const llmApiKeyInput =
      trimmedKey.length > 0 && targetProvider !== 'ollama'
        ? trimmedKey
        : preserveExisting
          ? undefined
          : null;

    const updated = deps.vaultStore.updateUserSettings({
      userId,
      llmProvider: targetProvider,
      llmBaseUrl: normalizedBaseUrl,
      llmModelId: body.modelId.trim(),
      llmApiKey: llmApiKeyInput,
      clearLlmApiKey: llmApiKeyInput === null
    });

    llmGatewayController.invalidate(userId);
    const llmConfig = llmGatewayController.getPublicConfig(userId);
    const aiConfigured = resolveAiConfigured(userId, llmConfig.source);
    return reply.send({
      autoSyncEnabled: updated.autoSyncEnabled,
      aiFallbackEnabled: updated.aiFallbackEnabled,
      aiConfigured,
      llmConfig,
      presets: LLM_PRESETS
    });
  });

  // AI 模型低 token 连通测活（绝不回显任何密钥；严禁跨 provider/baseUrl 复用旧密钥）
  app.post('/v1/settings/llm/test', async (request, reply) => {
    const userId = resolveUserId(request, defaultUserId);
    const body = parseOrThrow(testLlmSettingsRequestSchema.safeParse(request.body ?? {}));
    const current = llmGatewayController.resolveRuntimeConfig(userId).config;
    const provider = body.provider?.trim().toLowerCase() || current?.provider || 'openai-compatible';
    const modelId = body.modelId?.trim() || current?.modelId || '';
    if (!modelId) {
      return sendError(reply, 400, 'VALIDATION_ERROR', '请先填写模型名称 (Model ID)');
    }
    const baseUrl =
      body.baseUrl === undefined
        ? current?.baseUrl ?? null
        : body.baseUrl === null || body.baseUrl.trim() === ''
          ? null
          : body.baseUrl.trim();
    const trimmedKey = typeof body.apiKey === 'string' ? body.apiKey.trim() : '';

    const canReuseSavedKey =
      trimmedKey.length === 0 &&
      shouldPreserveExistingApiKey({
        existingProvider: current?.provider,
        existingBaseUrl: current?.baseUrl,
        targetProvider: provider,
        targetBaseUrl: baseUrl
      });

    const apiKey =
      provider === 'ollama'
        ? null
        : trimmedKey.length > 0
          ? trimmedKey
          : canReuseSavedKey
            ? current?.apiKey ?? null
            : null;

    if (
      provider !== 'ollama' &&
      !apiKey &&
      (provider === 'openai' || provider === 'anthropic' || provider === 'deepseek' || provider === 'gemini')
    ) {
      return sendError(
        reply,
        400,
        'VALIDATION_ERROR',
        '切换服务商或接口地址后请填入对应的访问密钥再测试'
      );
    }

    const result = await llmGatewayController.testConfig({
      provider,
      baseUrl,
      modelId,
      apiKey
    });

    return reply.send({
      ok: result.ok,
      latencyMs: result.latencyMs,
      message: redactSecretText(result.message, apiKey)
    });
  });

  // 目标平台正版目录检索（供替代换绑抽屉直接调用）
  app.get('/v1/targets/:platform/search', async (request, reply) => {
    const userId = resolveUserId(request, defaultUserId);
    const params = parseOrThrow(targetSearchParamsSchema.safeParse(request.params));
    const query = parseOrThrow(targetSearchQuerySchema.safeParse(request.query));
    const platform = normalizeTargetPlatformAlias(params.platform);
    if (!platform) {
      return sendError(reply, 400, 'VALIDATION_ERROR', '不支持的目标平台标识');
    }

    const adapter = targetAdapters.get(platform);
    if (!adapter) {
      return sendError(reply, 400, 'TARGET_ADAPTER_UNAVAILABLE', '当前目标平台尚未接入');
    }

    const account = deps.vaultStore.getAccount(userId, platform);
    if (!account) {
      return sendError(reply, 409, 'ACCOUNT_NOT_CONNECTED', '目标平台尚未连接，请先完成授权');
    }
    if (account.status === 'expired') {
      return sendError(reply, 409, 'AUTH_EXPIRED', '目标平台授权已过期，请重新连接');
    }
    if (account.status !== 'connected') {
      return sendError(reply, 409, 'ACCOUNT_NOT_CONNECTED', '目标平台当前未处于已连接状态');
    }

    deps.syncPipeline.assertTargetNotCoolingDown(platform);
    let rawResults;
    try {
      rawResults = await adapter.searchCatalog(account, query.q);
    } catch (error) {
      if (error instanceof RateLimitedError) {
        const clamped = new RateLimitedError(
          clampRetryAfterMs(error.retryAfterMs),
          '平台请求触发限流，请稍后重试'
        );
        deps.syncPipeline.recordTargetRateLimit(platform, clamped);
        throw clamped;
      }
      throw error;
    }
    const items = rawResults.slice(0, query.limit).map((track) => ({
      platformTrackId: track.catalogTrackId,
      title: track.title,
      artist: track.artist,
      album: track.album,
      releaseYear: track.releaseYear,
      isrc: track.isrc,
      artworkUrl: track.artworkUrl ?? null,
      rawUrl: track.url,
      variantKind: track.variantKind
    }));

    return reply.send({
      platform,
      query: query.q,
      items
    });
  });

  // 平台连接状态（绝不泄露加密或明文凭据）
  app.get('/v1/connections', async (request, reply) => {
    const userId = resolveUserId(request, defaultUserId);
    const accounts = deps.vaultStore.listAccounts(userId).map(toPublicConnection);
    return reply.send({ items: accounts });
  });

  // 扫码会话只记录绑定摘要，不额外持有旧凭据。同步推进游标不改变绑定。
  function bindingKey(account: DecryptedPlatformAccount | null) {
    return account ? createHash('sha256').update(account.credentials).digest('hex') : null;
  }

  function sweepExpiredQishuiRecoveryTokens(now = Date.now()) {
    for (const [token, entry] of qishuiRecoveryTokens.entries()) {
      if (entry.used || entry.expiresAt <= now) {
        qishuiRecoveryTokens.delete(token);
      }
    }
  }

  function sweepExpiredQishuiImportSessions(now = Date.now()) {
    for (const [id, entry] of qishuiImportSessions.entries()) {
      if (entry.expiresAt <= now) {
        qishuiImportSessions.delete(id);
      }
    }
  }

  /** DELETE 断开时清除该用户（可选限定平台）的全部历史导入会话。 */
  function clearUserImportSessions(userId: string, platform?: PlatformId) {
    for (const [id, entry] of qishuiImportSessions.entries()) {
      if (entry.userId === userId && (platform === undefined || entry.platform === platform)) {
        qishuiImportSessions.delete(id);
      }
    }
  }

  function clearQishuiUserMemorySessions(userId: string) {
    for (const [sessionId, entry] of qrSessions.entries()) {
      if (entry.userId === userId) {
        qrSessions.delete(sessionId);
      }
    }
    for (const [token, entry] of qishuiRecoveryTokens.entries()) {
      if (entry.userId === userId) {
        qishuiRecoveryTokens.delete(token);
      }
    }
    for (const [id, entry] of qishuiImportSessions.entries()) {
      if (entry.userId === userId && entry.platform === 'qishui') {
        qishuiImportSessions.delete(id);
      }
    }
  }

  function issueQishuiImportSession(userId: string, accountId: string, epoch: number): string {
    return issueImportSession(userId, 'qishui', accountId, epoch);
  }

  /**
   * 签发绑定 (userId, platform, accountId, epoch) 的服务端不透明历史导入会话。
   * 容量有界（单用户与全局上限）且带 TTL；绝不回显调用方自带的伪造 ID。
   */
  function issueImportSession(
    userId: string,
    platform: PlatformId,
    accountId: string,
    epoch: number
  ): string {
    const now = Date.now();
    sweepExpiredQishuiImportSessions(now);

    const userIds: string[] = [];
    for (const [id, entry] of qishuiImportSessions.entries()) {
      if (entry.userId === userId) {
        userIds.push(id);
      }
    }
    while (userIds.length >= QISHUI_IMPORT_MAX_SESSIONS_PER_USER) {
      const oldest = userIds.shift();
      if (oldest) {
        qishuiImportSessions.delete(oldest);
      }
    }
    while (qishuiImportSessions.size >= QISHUI_IMPORT_MAX_SESSIONS_TOTAL) {
      const oldestKey = qishuiImportSessions.keys().next().value;
      if (typeof oldestKey === 'string') {
        qishuiImportSessions.delete(oldestKey);
      } else {
        break;
      }
    }

    const importSessionId = randomBytes(18).toString('base64url');
    qishuiImportSessions.set(importSessionId, {
      userId,
      platform,
      accountId,
      epoch,
      expiresAt: now + QISHUI_IMPORT_SESSION_TTL_MS
    });
    return importSessionId;
  }

  /**
   * 校验历史导入会话是否仍然绑定当前 (userId, platform, accountId, epoch)。
   * 任何不匹配（伪造 ID / 换绑 / DELETE 重连 / 过期）均返回 false，调用方必须中止且零拉取零写入。
   */
  function validateImportSession(
    importSessionId: string,
    userId: string,
    platform: PlatformId,
    accountId: string,
    epoch: number
  ): boolean {
    const now = Date.now();
    sweepExpiredQishuiImportSessions(now);
    const entry = qishuiImportSessions.get(importSessionId);
    if (!entry) {
      return false;
    }
    if (entry.expiresAt <= now) {
      qishuiImportSessions.delete(importSessionId);
      return false;
    }
    if (entry.userId !== userId || entry.platform !== platform) {
      return false;
    }
    if (entry.accountId !== accountId || entry.epoch !== epoch) {
      return false;
    }
    return true;
  }

  function issueQishuiRecoveryToken(
    userId: string,
    credentials: QishuiCredentials,
    binding: string | null,
    epoch: number
  ): string {
    const now = Date.now();
    sweepExpiredQishuiRecoveryTokens(now);

    // 限制单用户最多保留 N 条待确认令牌，超限淘汰该用户最旧条目
    const userTokens: string[] = [];
    for (const [key, entry] of qishuiRecoveryTokens.entries()) {
      if (entry.userId === userId) {
        userTokens.push(key);
      }
    }
    while (userTokens.length >= QISHUI_RECOVERY_MAX_TOKENS_PER_USER) {
      const oldest = userTokens.shift();
      if (oldest) {
        qishuiRecoveryTokens.delete(oldest);
      }
    }

    // 限制全局总条目数，超限淘汰全局最旧条目
    while (qishuiRecoveryTokens.size >= QISHUI_RECOVERY_MAX_TOKENS_TOTAL) {
      const oldestKey = qishuiRecoveryTokens.keys().next().value;
      if (typeof oldestKey === 'string') {
        qishuiRecoveryTokens.delete(oldestKey);
      } else {
        break;
      }
    }

    const token = randomBytes(24).toString('base64url');
    qishuiRecoveryTokens.set(token, {
      userId,
      credentials,
      binding,
      epoch,
      expiresAt: now + QISHUI_RECOVERY_TOKEN_TTL_MS,
      used: false
    });
    return token;
  }

  function consumeQishuiRecoveryToken(userId: string, token: string): QishuiRecoveryEntry | null {
    const now = Date.now();
    sweepExpiredQishuiRecoveryTokens(now);
    const entry = qishuiRecoveryTokens.get(token);
    if (
      !entry ||
      entry.userId !== userId ||
      entry.used ||
      entry.expiresAt <= now ||
      entry.epoch !== getQishuiEpoch(userId)
    ) {
      return null;
    }
    entry.used = true;
    qishuiRecoveryTokens.delete(token);
    return entry;
  }

  function assertQishuiEpochUnchanged(userId: string, expectedEpoch: number): void {
    if (getQishuiEpoch(userId) !== expectedEpoch) {
      throw new ConflictError('汽水账号连接状态已变更，请重新连接');
    }
  }

  async function bindQishui(
    userId: string,
    credentials: QishuiCredentials,
    existing: DecryptedPlatformAccount | null,
    mode: 'manual' | 'qr',
    recoveryStrategy: QishuiRecoveryStrategy | undefined,
    expectedEpoch: number
  ) {
    assertQishuiEpochUnchanged(userId, expectedEpoch);
    const me = await qishuiSourceAdapter.fetchMe(credentials);
    assertQishuiEpochUnchanged(userId, expectedEpoch);
    const old = existing && parseQishuiCredentials(existing.credentials);
    let previousId = old?.platformUserId;
    let unverifiedLegacyOwner = false;
    if (existing && !previousId) {
      // 旧版未保存平台 ID。只能用旧凭据独立核实，不能根据昵称或收藏猜测。
      if (!old) {
        unverifiedLegacyOwner = true;
      } else {
        try {
          previousId = (await qishuiSourceAdapter.fetchMe(old)).userId;
        } catch (error) {
          if (error instanceof AuthExpiredError) {
            unverifiedLegacyOwner = true;
          } else {
            throw error;
          }
        }
        assertQishuiEpochUnchanged(userId, expectedEpoch);
      }
    }

    if (unverifiedLegacyOwner && !recoveryStrategy) {
      throw new QishuiUnverifiedOwnerConflictError();
    }
    if (!unverifiedLegacyOwner && recoveryStrategy) {
      throw new ConflictError('当前连接状态无需使用账号归属恢复策略，请重新连接');
    }

    const plaintextCredentials = serializeQishuiCredentials({ ...credentials, platformUserId: me.userId });
    const sameUser = unverifiedLegacyOwner
      ? recoveryStrategy === 'keep_progress'
      : previousId === me.userId;
    let cursor = sameUser && existing ? existing.cursor : null;
    let baselineWarning: string | null = null;
    const mustEstablishFreshBaseline =
      (unverifiedLegacyOwner && recoveryStrategy === 'reset_baseline') ||
      !parseBaselineCursor(cursor);
    if (mustEstablishFreshBaseline) {
      const now = Date.now();
      const probe: DecryptedPlatformAccount = {
        id: existing?.id ?? 'probe', userId, platform: 'qishui', status: 'connected',
        credentials: plaintextCredentials, cursor: null, lastVerifiedAt: null,
        createdAt: existing?.createdAt ?? now, updatedAt: now
      };
      try {
        const baseline = await qishuiSourceAdapter.fetchLikesSince(probe, null);
        assertQishuiEpochUnchanged(userId, expectedEpoch);
        if (!parseBaselineCursor(baseline.nextCursor)) {
          throw new DomainError('UPSTREAM_ERROR', '汽水基线无效，请稍后重试');
        }
        cursor = baseline.nextCursor;
      } catch (error) {
        // 若期间发生断开/换绑，优先以代次冲突丢弃旧结果
        assertQishuiEpochUnchanged(userId, expectedEpoch);
        // 仅首次扫码可保存已验明身份的凭据，交由调度器重试空基线。
        if (existing || mode !== 'qr' || error instanceof AuthExpiredError) throw error;
        baselineWarning = error instanceof DomainError
          ? error.message : '汽水基线拉取暂时失败，稍后会自动重试';
      }
    }

    assertQishuiEpochUnchanged(userId, expectedEpoch);
    const latest = deps.vaultStore.getAccount(userId, 'qishui');
    // 同账号续期跟随并发同步的最新进度。换号或重建基线若遇原账号进度变化，放弃迟到的结果。
    if (
      latest?.id !== existing?.id ||
      latest?.credentials !== existing?.credentials ||
      (!sameUser && latest?.cursor !== existing?.cursor)
    ) {
      throw new ConflictError('汽水账号或同步进度已更新，请重新连接');
    }
    if (sameUser && latest && parseBaselineCursor(latest.cursor)) {
      cursor = latest.cursor;
    }

    const now = Date.now();
    const account = deps.vaultStore.saveAccount({
      id: latest?.id, userId, platform: 'qishui', status: 'connected',
      plaintextCredentials, cursor, lastVerifiedAt: now, now
    });
    // 成功落库后递增代次，使任何与本次并发的旧连接/旧扫码轮询全部失效
    bumpQishuiEpoch(userId);
    deps.syncScheduler?.resumeSource('qishui');
    return {
      account,
      accountLabel: me.nickname || null,
      baselineWarning,
      baselineEstablished: !baselineWarning,
      recoveryStrategy: unverifiedLegacyOwner ? recoveryStrategy ?? null : null
    };
  }

  // 启动汽水音乐扫码登录会话
  app.post('/v1/connections/qishui/qr/start', async (request, reply) => {
    const userId = resolveUserId(request, defaultUserId);
    const startEpoch = getQishuiEpoch(userId);
    const existing = deps.vaultStore.getAccount(userId, 'qishui');
    const parsedDevice = existing
      ? parseQishuiCredentials(existing.credentials)?.device
      : undefined;
    const existingDevice: QishuiDeviceIdentity | undefined = isQishuiDeviceIdentity(parsedDevice)
      ? parsedDevice
      : undefined;

    const session = await qishuiQrClient.startQrLogin(existingDevice);
    if (getQishuiEpoch(userId) !== startEpoch) {
      return sendError(reply, 409, 'CONFLICT', '汽水绑定状态已更新，请重新生成二维码');
    }
    qrSessions.set(session.sessionId, {
      userId,
      session,
      binding: bindingKey(existing),
      accountId: existing?.id ?? null,
      epoch: startEpoch
    });

    return reply.send({
      sessionId: session.sessionId,
      qrUrl: session.qrUrl,
      qrImageDataUrl: session.qrImageDataUrl,
      expiresAt: session.expiresAt
    });
  });

  // 轮询汽水扫码状态；同 sessionId 防并发重入；成功后加密落库并仅建立基线（绝不回传 sessionid / cookie）
  app.get('/v1/connections/qishui/qr/:sessionId', async (request, reply) => {
    const userId = resolveUserId(request, defaultUserId);
    const params = parseOrThrow(qrSessionIdParamsSchema.safeParse(request.params));
    const entry = qrSessions.get(params.sessionId);
    if (!entry || entry.userId !== userId || entry.epoch !== getQishuiEpoch(userId)) {
      throw new NotFoundError('扫码会话不存在或已失效');
    }

    if (qrPollInFlight.has(params.sessionId)) {
      return reply.send({
        status: 'waiting',
        message: '扫码状态确认中，请勿重复轮询',
        retryAfterMs: 1_000,
        cooling: false
      });
    }

    const work = (async (): Promise<{ statusCode: number; body: unknown }> => {
      const poll = await qishuiQrClient.pollQrLogin(entry.session);
      if (entry.epoch !== getQishuiEpoch(userId)) {
        qrSessions.delete(params.sessionId);
        return {
          statusCode: 200,
          body: { status: 'failed', message: '汽水绑定已更新，请重新扫码' }
        };
      }
      if (poll.status === 'waiting') {
        return {
          statusCode: 200,
          body: {
            status: 'waiting',
            message: poll.message,
            retryAfterMs: poll.retryAfterMs ?? null,
            cooling: poll.cooling ?? false
          }
        };
      }
      if (poll.status === 'scanned') {
        return {
          statusCode: 200,
          body: {
            status: 'scanned',
            message: poll.message
          }
        };
      }
      if (poll.status === 'cancelled' || poll.status === 'expired' || poll.status === 'failed') {
        qrSessions.delete(params.sessionId);
        if (poll.status === 'failed') {
          request.log.warn(
            { platform: 'qishui', stage: 'qr_poll', reason: poll.message },
            '汽水扫码登录失败'
          );
        }
        return {
          statusCode: 200,
          body: {
            status: poll.status,
            message: poll.message
          }
        };
      }

      qrSessions.delete(params.sessionId);
      const existing = deps.vaultStore.getAccount(userId, 'qishui');
      if (
        entry.epoch !== getQishuiEpoch(userId) ||
        (existing?.id ?? null) !== entry.accountId ||
        bindingKey(existing) !== entry.binding
      ) {
        return {
          statusCode: 200,
          body: { status: 'failed', message: '汽水绑定已更新，请重新扫码' }
        };
      }
      try {
        const { account, baselineWarning } = await bindQishui(
          userId,
          poll.credentials,
          existing,
          'qr',
          undefined,
          entry.epoch
        );
        return {
          statusCode: 200,
          body: {
            status: 'confirmed',
            message: baselineWarning ? `登录成功（${baselineWarning}）` : poll.message,
            baselineEstablished: !baselineWarning,
            baselineWarning,
            account: toPublicConnection(account)
          }
        };
      } catch (error) {
        if (error instanceof QishuiUnverifiedOwnerConflictError) {
          if (entry.epoch !== getQishuiEpoch(userId)) {
            return {
              statusCode: 200,
              body: { status: 'failed', message: '汽水绑定已更新，请重新扫码' }
            };
          }
          const recoveryToken = issueQishuiRecoveryToken(
            userId,
            poll.credentials,
            bindingKey(existing),
            entry.epoch
          );
          return {
            statusCode: 409,
            body: {
              error: {
                code: error.reasonCode,
                message: error.message,
                recoveryToken
              }
            }
          };
        }
        return {
          statusCode: 200,
          body: {
            status: 'failed',
            message: error instanceof DomainError ? error.message : '汽水连接失败，请稍后重试'
          }
        };
      }
    })();

    qrPollInFlight.set(params.sessionId, work);
    try {
      const result = await work;
      return reply.code(result.statusCode).send(result.body);
    } finally {
      qrPollInFlight.delete(params.sessionId);
    }
  });

  // 重测已保存的汽水音乐凭据健康状态（防迟到 401 覆盖并发重连的新凭据）
  app.post('/v1/connections/qishui/verify', async (request, reply) => {
    const userId = resolveUserId(request, defaultUserId);
    const account = deps.vaultStore.getAccount(userId, 'qishui');
    if (!account) {
      throw new NotFoundError('汽水音乐账号未连接');
    }

    const snapshotId = account.id;
    const snapshotUpdatedAt = account.updatedAt;
    const snapshotCredentials = account.credentials;
    const startedAt = performance.now();

    let valid = false;
    let accountLabel: string | null = null;
    let credentialsForStorage: (() => string) | undefined;
    try {
      const checkResult = await qishuiSourceAdapter.checkAuth(account);
      if (checkResult.valid) credentialsForStorage = checkResult.credentialsForStorage;
      valid = checkResult.valid;
      accountLabel = checkResult.accountLabel;
    } catch (error) {
      if (!(error instanceof AuthExpiredError)) {
        throw error;
      }
      valid = false;
    }
    const latencyMs = Math.max(0, Math.round(performance.now() - startedAt));

    const latest = deps.vaultStore.getAccount(userId, 'qishui');
    if (
      !latest ||
      latest.id !== snapshotId ||
      latest.updatedAt !== snapshotUpdatedAt ||
      latest.credentials !== snapshotCredentials ||
      latest.cursor !== account.cursor
    ) {
      if (!latest) {
        return reply.send({
          valid: false,
          stale: true,
          accountLabel: null,
          latencyMs,
          reason: '账号状态已变更，已忽略过期的校验结果',
          connection: null
        });
      }
      return reply.send({
        valid: latest.status === 'connected',
        stale: true,
        accountLabel: null,
        latencyMs,
        connection: toPublicConnection(latest)
      });
    }

    const now = Date.now();
    const updated = deps.vaultStore.saveAccount({
      id: latest.id,
      userId: latest.userId,
      platform: latest.platform,
      status: valid ? 'connected' : 'expired',
      plaintextCredentials: credentialsForStorage?.() ?? latest.credentials,
      cursor: latest.cursor,
      lastVerifiedAt: valid ? now : latest.lastVerifiedAt,
      now
    });

    if (!valid) {
      return reply.send({
        valid: false,
        accountLabel: null,
        latencyMs,
        reason: '汽水音乐授权已过期，请重新扫码连接',
        connection: toPublicConnection(updated)
      });
    }

    return reply.send({
      valid: true,
      accountLabel,
      latencyMs,
      connection: toPublicConnection(updated)
    });
  });

  // 手动粘贴汽水音乐 Cookie / sessionid 兜底连接，或携带一次性确认令牌完成 409 恢复（绝不回显明文）
  app.post('/v1/connections/qishui', async (request, reply) => {
    const userId = resolveUserId(request, defaultUserId);
    const body = parseOrThrow(qishuiConnectRequestSchema.safeParse(request.body ?? {}));

    const expectedEpoch = getQishuiEpoch(userId);
    const existing = deps.vaultStore.getAccount(userId, 'qishui');
    let credentials: QishuiCredentials;
    let mode: 'manual' | 'qr' = 'manual';

    if (body.recoveryToken) {
      const tokenEntry = consumeQishuiRecoveryToken(userId, body.recoveryToken);
      if (
        !tokenEntry ||
        tokenEntry.epoch !== expectedEpoch ||
        bindingKey(existing) !== tokenEntry.binding
      ) {
        return sendError(
          reply,
          409,
          'RECOVERY_TOKEN_INVALID',
          QISHUI_RECOVERY_TOKEN_INVALID_MESSAGE
        );
      }
      credentials = tokenEntry.credentials;
      mode = 'qr';
    } else {
      const rawInput = body.cookie!;
      const isBareSessionId = !rawInput.includes('=') && !rawInput.includes(';');
      const normalizedCookie = isBareSessionId ? `sessionid=${rawInput}` : rawInput;
      const sessionId = isBareSessionId
        ? rawInput
        : extractSessionIdFromCookie(normalizedCookie);

      if (!sessionId) {
        throw new ValidationError('未能识别有效的汽水音乐 sessionid，请检查后重新粘贴');
      }

      const parsedDevice = existing
        ? parseQishuiCredentials(existing.credentials)?.device
        : undefined;
      const device: QishuiDeviceIdentity = isQishuiDeviceIdentity(parsedDevice)
        ? parsedDevice
        : deps.dataDir
          ? loadOrCreateQishuiDeviceIdentity(deps.dataDir)
          : generateDeviceIdentity();

      credentials = {
        sessionId,
        cookie: normalizedCookie,
        device,
        expiresAt: null
      };
    }

    try {
      const { account, accountLabel, baselineEstablished, baselineWarning, recoveryStrategy } =
        await bindQishui(
          userId,
          credentials,
          existing,
          mode,
          body.recoveryStrategy,
          expectedEpoch
        );
      return reply.send({
        connection: toPublicConnection(account),
        accountLabel,
        baselineEstablished,
        baselineWarning,
        recoveryStrategy
      });
    } catch (error) {
      if (error instanceof QishuiUnverifiedOwnerConflictError) {
        return sendError(reply, 409, error.reasonCode, error.message);
      }
      if (error instanceof ConflictError) throw error;
      if (error instanceof AuthExpiredError) {
        return sendError(
          reply,
          401,
          'AUTH_EXPIRED',
          '汽水音乐凭证无效或已过期，请检查后重新粘贴'
        );
      }
      if (error instanceof RateLimitedError) {
        return sendError(reply, 429, error.code, '汽水音乐请求触发限流，请稍后重试');
      }
      if (error instanceof DomainError && error.code === 'UPSTREAM_TIMEOUT') {
        return sendError(reply, 504, error.code, '汽水音乐校验超时，请稍后重试');
      }
      request.log.warn(
        {
          platform: 'qishui',
          stage: mode === 'qr' ? 'qr_recovery' : 'manual_connect',
          errorCode: error instanceof DomainError ? error.code : 'UPSTREAM_ERROR'
        },
        '汽水音乐手动连接失败'
      );
      return sendError(
        reply,
        502,
        'UPSTREAM_ERROR',
        '汽水音乐连接服务暂时不可用，请稍后重试'
      );
    }
  });

  // 断开当前汽水音乐连接（清空凭据与游标、推进代次、作废待确认扫码/恢复令牌、阻断在途旧批写入；绝不删除 Vault 歌曲）
  app.delete('/v1/connections/qishui', async (request, reply) => {
    const userId = resolveUserId(request, defaultUserId);
    const existing = deps.vaultStore.getAccount(userId, 'qishui');
    if (!deps.vaultStore.deleteAccount) {
      if (existing) {
        return sendError(reply, 501, 'NOT_SUPPORTED', '当前存储后端不支持断开平台连接');
      }
      bumpQishuiEpoch(userId);
      clearQishuiUserMemorySessions(userId);
      return reply.send({
        ok: true,
        disconnected: false,
        platform: 'qishui'
      });
    }

    const disconnected = deps.vaultStore.deleteAccount(userId, 'qishui');
    bumpQishuiEpoch(userId);
    clearQishuiUserMemorySessions(userId);
    return reply.send({
      ok: true,
      disconnected,
      platform: 'qishui'
    });
  });

  // 显式分批导入汽水历史「我喜欢」
  app.post('/v1/connections/qishui/import-history', async (request, reply) => {
    const userId = resolveUserId(request, defaultUserId);
    const body = parseOrThrow(qishuiImportHistorySchema.safeParse(request.body ?? {}));

    const sourceSnapshot = deps.vaultStore.getAccount(userId, 'qishui');
    const startEpoch = getQishuiEpoch(userId);

    const buildAbortedImportResponse = (filterMode: 'timestamp' | 'recent_fallback' | 'all' = 'all') => ({
      status: 'aborted' as const,
      aborted: true,
      page: body.page,
      pageSize: body.pageSize,
      importedCount: 0,
      filterMode,
      nextCursor: null,
      hasMore: false,
      total: null,
      batch: null,
      importSessionId: null,
      message: '汽水音乐绑定已变更或已断开，已中止本次历史导入'
    });

    // 若携带了跨页 importSessionId，先在拉取源数据前核对绑定实例与代次，防止换绑后串号导入
    if (body.importSessionId) {
      sweepExpiredQishuiImportSessions();
      const sessionEntry = qishuiImportSessions.get(body.importSessionId);
      if (
        !sessionEntry ||
        !sourceSnapshot ||
        sourceSnapshot.status !== 'connected' ||
        sessionEntry.userId !== userId ||
        sessionEntry.platform !== 'qishui' ||
        sessionEntry.accountId !== sourceSnapshot.id ||
        sessionEntry.epoch !== startEpoch
      ) {
        if (sessionEntry) {
          qishuiImportSessions.delete(body.importSessionId);
        }
        return reply.send(buildAbortedImportResponse());
      }
    }

    if (!sourceSnapshot) {
      throw new NotFoundError('汽水音乐账号尚未连接');
    }
    if (sourceSnapshot.status === 'expired') {
      throw new AuthExpiredError('qishui', '汽水授权已过期，请重新扫码连接');
    }
    if (sourceSnapshot.status !== 'connected') {
      throw new DomainError('ACCOUNT_NOT_CONNECTED', '汽水音乐账号当前未处于已连接状态');
    }

    const activeImportSessionId =
      body.importSessionId ?? issueQishuiImportSession(userId, sourceSnapshot.id, startEpoch);

    const registeredTargets = deps.syncPipeline.listTargetPlatforms();
    let targetPlatforms: PlatformId[];
    if (body.targetPlatform) {
      if (!registeredTargets.includes(body.targetPlatform)) {
        return sendError(
          reply,
          503,
          'TARGET_ADAPTER_UNAVAILABLE',
          '当前未注册可用的目标平台适配器，请先完成目标平台接入'
        );
      }
      targetPlatforms = [body.targetPlatform];
    } else {
      if (registeredTargets.length === 0) {
        return sendError(
          reply,
          503,
          'TARGET_ADAPTER_UNAVAILABLE',
          '当前未注册可用的目标平台适配器，请先完成目标平台接入'
        );
      }
      targetPlatforms = resolveConnectedTargetPlatforms(userId);
    }

    let parsedSinceDateMs: number | null = null;
    if (body.since) {
      const candidate = Date.parse(`${body.since}T00:00:00.000Z`);
      if (!Number.isFinite(candidate)) {
        throw new ValidationError('起始日期无效，请重新选择');
      }
      parsedSinceDateMs = candidate;
    }

    const batch = await qishuiSourceAdapter.fetchHistoryBatch(
      sourceSnapshot,
      body.page,
      body.pageSize,
      body.cursor
    );

    // 取页期间若账号已断开或换绑，立即中止且零新增入库
    const afterFetch = deps.vaultStore.getAccount(userId, 'qishui');
    if (getQishuiEpoch(userId) !== startEpoch || !sameSourceVersion(sourceSnapshot, afterFetch)) {
      qishuiImportSessions.delete(activeImportSessionId);
      return reply.send(buildAbortedImportResponse());
    }

    const now = Date.now();
    const effectiveSinceMs =
      body.sinceTimestamp !== undefined && body.sinceTimestamp !== null
        ? body.sinceTimestamp
        : parsedSinceDateMs !== null
          ? parsedSinceDateMs
          : body.range === '3m' || body.range === '1y'
            ? now - RANGE_TO_MS[body.range]
            : null;

    let selectedItems = batch.items;
    let filterMode: 'timestamp' | 'recent_fallback' | 'all' = 'all';
    if (effectiveSinceMs !== null) {
      const hasAnyTimestamp = batch.items.some(
        (item) => typeof item.collectedAt === 'number' && Number.isFinite(item.collectedAt)
      );
      if (hasAnyTimestamp) {
        filterMode = 'timestamp';
        selectedItems = batch.items.filter(
          (item) =>
            typeof item.collectedAt === 'number' && item.collectedAt >= effectiveSinceMs
        );
      } else {
        filterMode = 'recent_fallback';
        const fallbackCap =
          body.limit ?? (body.range === '3m' ? 50 : body.range === '1y' ? 200 : body.pageSize);
        selectedItems = batch.items.slice(0, fallbackCap);
      }
    } else if (body.limit !== undefined) {
      selectedItems = batch.items.slice(0, body.limit);
    }

    if (selectedItems.length > 0 && targetPlatforms.length === 0) {
      throw new NotFoundError('当前未连接任何可用的目标平台，请先连接 Apple Music 或 Spotify');
    }

    const syncBatches = [];
    const rateLimitedTargets: PlatformId[] = [];
    const transientFailedTargets: PlatformId[] = [];
    let firstRateLimitedError: RateLimitedError | null = null;
    let firstTransientError: DomainError | null = null;
    if (selectedItems.length > 0) {
      for (const targetPlatform of targetPlatforms) {
        try {
          const result = await deps.syncPipeline.ingestAndSync(userId, selectedItems, {
            sourceSnapshot,
            targetPlatform,
            dryRun: body.dryRun,
            allowAgentFallback: body.allowAgentFallback,
            maxAgentTurns: body.maxAgentTurns
          });
          syncBatches.push(result);
        } catch (error) {
          if (error instanceof SourceChangedError) {
            qishuiImportSessions.delete(activeImportSessionId);
            return reply.send(buildAbortedImportResponse(filterMode));
          }
          if (error instanceof AuthExpiredError) {
            // 目标边界单独处理：仅标记该目标过期，绝不影响来源绑定
            markTargetExpiredConditionally(userId, targetPlatform);
            continue;
          }
          if (error instanceof RateLimitedError) {
            rateLimitedTargets.push(targetPlatform);
            if (!firstRateLimitedError) {
              firstRateLimitedError = error;
            }
            continue;
          }
          if (isTargetTransientError(error)) {
            transientFailedTargets.push(targetPlatform);
            if (!firstTransientError) {
              firstTransientError = error;
            }
            continue;
          }
          if (error instanceof TargetChangedError || error instanceof NotFoundError) {
            // 目标在投递期间被断开或换绑：零写入丢弃
            continue;
          }
          throw error;
        }
      }
      if (syncBatches.length === 0) {
        if (rateLimitedTargets.length === targetPlatforms.length && firstRateLimitedError !== null) {
          throw firstRateLimitedError;
        }
        if (
          rateLimitedTargets.length + transientFailedTargets.length === targetPlatforms.length &&
          (firstTransientError !== null || firstRateLimitedError !== null)
        ) {
          throw new DomainError('UPSTREAM_UNAVAILABLE', '目标平台暂时不可用，请稍后重试');
        }
      }
    }

    if (!batch.hasMore) {
      qishuiImportSessions.delete(activeImportSessionId);
    }

    const hasPartialTargetFailure =
      rateLimitedTargets.length > 0 || transientFailedTargets.length > 0;
    return reply.send({
      page: body.page,
      pageSize: body.pageSize,
      importedCount: hasPartialTargetFailure
        ? syncBatches.reduce((max, b) => Math.max(max, b.synced), 0)
        : selectedItems.length,
      filterMode,
      nextCursor: batch.nextCursor,
      hasMore: batch.hasMore,
      total: batch.total,
      importSessionId: batch.hasMore ? activeImportSessionId : null,
      ...(rateLimitedTargets.length > 0
        ? { rateLimitedTargets: Array.from(new Set(rateLimitedTargets)) }
        : {}),
      ...(transientFailedTargets.length > 0
        ? { transientFailedTargets: Array.from(new Set(transientFailedTargets)) }
        : {}),
      batch: syncBatches[0] ?? null,
      batches: syncBatches
    });
  });

  // QQ 音乐直连校验与加密落盘（换绑不同 uin 清空旧游标并立即重建新基线；防覆盖并发新凭据）
  app.post('/v1/connections/qq', async (request, reply) => {
    const userId = resolveUserId(request, defaultUserId);
    // 首次 await 之前捕获连接代次
    const startEpoch = getPlatformEpoch(userId, 'qq');
    const body = parseOrThrow(qqConnectRequestSchema.safeParse(request.body));
    const extracted = body.cookie ? extractQqCookieFields(body.cookie) : { uin: null, qmKeyst: null };
    const rawUin = body.uin ?? extracted.uin;
    const qmKeyst = body.qmKeyst ?? extracted.qmKeyst;
    if (!rawUin || !qmKeyst) {
      throw new ValidationError('QQ 音乐凭据缺少有效的 uin 或 qm_keyst');
    }

    const uin = normalizeQqUin(rawUin);
    const cookie = buildQqCookieString({ uin, qmKeyst, cookie: body.cookie });
    const serializedCredentials = serializeQqCredentials({
      uin,
      qmKeyst,
      cookie,
      platformUserId: uin,
      nickname: body.nickname,
      expiresAt: null
    });

    const now = Date.now();
    const existing = deps.vaultStore.getAccount(userId, 'qq');
    const snapshot = existing
      ? { id: existing.id, updatedAt: existing.updatedAt, credentials: existing.credentials }
      : null;

    const probeAccount: DecryptedPlatformAccount = {
      id: existing?.id ?? 'probe',
      userId,
      platform: 'qq',
      status: existing?.status ?? 'disconnected',
      credentials: serializedCredentials,
      cursor: existing?.cursor ?? null,
      lastVerifiedAt: existing?.lastVerifiedAt ?? null,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now
    };

    const checkResult = await qqSourceAdapter.checkAuth(probeAccount);
    if (!isPlatformEpochUnchanged(userId, 'qq', startEpoch)) {
      return sendError(
        reply,
        409,
        'CONFLICT',
        'QQ 音乐连接状态已变更（已断开或重新绑定），本次连接未保存'
      );
    }
    if (!checkResult.valid) {
      return sendError(
        reply,
        401,
        'AUTH_EXPIRED',
        'QQ 音乐授权验证未通过，请检查凭据是否有效'
      );
    }

    // 校验完成后重新读取，防止覆盖并发写入的新凭据
    const latest = deps.vaultStore.getAccount(userId, 'qq');
    const sameSnapshot =
      snapshot === null
        ? latest === null
        : latest !== null &&
          latest.id === snapshot.id &&
          latest.updatedAt === snapshot.updatedAt &&
          latest.credentials === snapshot.credentials;

    if (!sameSnapshot) {
      return sendError(
        reply,
        409,
        'CONFLICT',
        '检测到并发更新的 QQ 音乐凭据，本次连接未覆盖最新凭据'
      );
    }
    if (!isPlatformEpochUnchanged(userId, 'qq', startEpoch)) {
      return sendError(
        reply,
        409,
        'CONFLICT',
        'QQ 音乐连接状态已变更（已断开或重新绑定），本次连接未保存'
      );
    }

    const prevCreds = latest ? parseQqCredentials(latest.credentials) : null;
    const prevUserId = prevCreds ? normalizeQqUin(prevCreds.platformUserId ?? prevCreds.uin) : null;
    const switchedUser = prevUserId !== null && prevUserId !== uin;
    const keepCursor = latest && !switchedUser ? latest.cursor : null;

    const verifiedAt = Date.now();
    // 全程在内存中完成身份一致性校验与基线获取，绝不提前写入 SQLite
    const candidateAccount: DecryptedPlatformAccount = {
      id: latest?.id ?? 'probe',
      userId,
      platform: 'qq',
      status: 'connected',
      credentials: serializedCredentials,
      cursor: keepCursor,
      lastVerifiedAt: verifiedAt,
      createdAt: latest?.createdAt ?? verifiedAt,
      updatedAt: verifiedAt
    };

    let nextCursor = keepCursor;
    let baselineEstablished = keepCursor !== null;
    try {
      if (keepCursor === null) {
        const baseline = await qqSourceAdapter.fetchLikesSince(candidateAccount, null);
        nextCursor = baseline.nextCursor;
        baselineEstablished = true;
      } else {
        // 已有游标：仍需做一次身份一致性校验（防串号），但不推进游标、不回灌历史
        await qqSourceAdapter.fetchLikesSince(candidateAccount, keepCursor);
      }
    } catch (error) {
      // 身份不一致：上游「我喜欢」属于其他 uin，绝不能写入本次绑定（防串号）
      if (error instanceof DomainError && error.code === 'ACCOUNT_MISMATCH') {
        return sendError(
          reply,
          401,
          'ACCOUNT_MISMATCH',
          'QQ 音乐返回的账号标识与凭据不一致，已拒绝连接'
        );
      }
      // 其他基线/身份校验拉取失败不影响已成功建立的加密连接，后续调度器会继续执行 baseline-only
    }

    // 写库前最后复核连接代次与账号快照，防止并发 DELETE 或其他重连被覆盖
    const finalLatest = deps.vaultStore.getAccount(userId, 'qq');
    const finalSameSnapshot =
      snapshot === null
        ? finalLatest === null
        : finalLatest !== null &&
          finalLatest.id === snapshot.id &&
          finalLatest.updatedAt === snapshot.updatedAt &&
          finalLatest.credentials === snapshot.credentials;

    if (!finalSameSnapshot || !isPlatformEpochUnchanged(userId, 'qq', startEpoch)) {
      return sendError(
        reply,
        409,
        'CONFLICT',
        'QQ 音乐连接状态已变更（已断开或重新绑定），本次连接未保存'
      );
    }

    const saved = deps.vaultStore.saveAccount({
      id: finalLatest?.id,
      userId,
      platform: 'qq',
      status: 'connected',
      plaintextCredentials: serializedCredentials,
      cursor: nextCursor,
      lastVerifiedAt: verifiedAt,
      now: verifiedAt
    });
    bumpPlatformEpoch(userId, 'qq');

    deps.syncScheduler?.resumeSource('qq');

    return reply.send({
      connection: toPublicConnection(saved),
      accountLabel: checkResult.accountLabel,
      baselineEstablished,
      userSwitched: switchedUser
    });
  });

  // 重测已保存的 QQ 音乐凭据健康状态（防迟到 401 覆盖并发重连的新凭据）
  app.post('/v1/connections/qq/verify', async (request, reply) => {
    const userId = resolveUserId(request, defaultUserId);
    const account = deps.vaultStore.getAccount(userId, 'qq');
    if (!account) {
      throw new NotFoundError('QQ 音乐账号未连接');
    }

    const snapshotId = account.id;
    const snapshotUpdatedAt = account.updatedAt;
    const snapshotCredentials = account.credentials;
    const startEpoch = getPlatformEpoch(userId, 'qq');

    let valid = false;
    let accountLabel: string | null = null;
    try {
      const checkResult = await qqSourceAdapter.checkAuth(account);
      valid = checkResult.valid;
      accountLabel = checkResult.accountLabel;
    } catch (error) {
      if (!(error instanceof AuthExpiredError)) {
        throw error;
      }
      valid = false;
    }

    if (!isPlatformEpochUnchanged(userId, 'qq', startEpoch)) {
      const latestAfterEpoch = deps.vaultStore.getAccount(userId, 'qq');
      return reply.send({
        valid: latestAfterEpoch?.status === 'connected',
        stale: true,
        accountLabel: null,
        connection: latestAfterEpoch ? toPublicConnection(latestAfterEpoch) : null
      });
    }

    const latest = deps.vaultStore.getAccount(userId, 'qq');
    if (
      !latest ||
      latest.id !== snapshotId ||
      latest.updatedAt !== snapshotUpdatedAt ||
      latest.credentials !== snapshotCredentials
    ) {
      if (!latest) {
        return reply.send({
          valid: false,
          stale: true,
          accountLabel: null,
          reason: '账号状态已变更，已忽略过期的校验结果',
          connection: null
        });
      }
      return reply.send({
        valid: latest.status === 'connected',
        stale: true,
        accountLabel: null,
        connection: toPublicConnection(latest)
      });
    }

    const now = Date.now();
    const updated = deps.vaultStore.saveAccount({
      id: latest.id,
      userId: latest.userId,
      platform: latest.platform,
      status: valid ? 'connected' : 'expired',
      plaintextCredentials: latest.credentials,
      cursor: latest.cursor,
      lastVerifiedAt: valid ? now : latest.lastVerifiedAt,
      now
    });

    if (!valid) {
      return reply.send({
        valid: false,
        accountLabel: null,
        reason: 'QQ 音乐授权已过期，请重新连接',
        connection: toPublicConnection(updated)
      });
    }

    return reply.send({
      valid: true,
      accountLabel,
      connection: toPublicConnection(updated)
    });
  });

  // 断开当前 QQ 音乐连接（清空凭据与游标、作废扫码与网页登录会话；绝不删除 Vault 歌曲）
  app.delete('/v1/connections/qq', async (request, reply) => {
    const userId = resolveUserId(request, defaultUserId);
    // 空绑定 DELETE 同样递增代次，阻断任何在途连接请求复活绑定
    bumpPlatformEpoch(userId, 'qq');
    clearUserImportSessions(userId, 'qq');
    const existing = deps.vaultStore.getAccount(userId, 'qq');
    if (!deps.vaultStore.deleteAccount) {
      if (existing) {
        return sendError(reply, 501, 'NOT_SUPPORTED', '当前存储后端不支持断开平台连接');
      }
      clearQqUserMemorySessions(userId);
      await qqWebLoginManager.cancelUserSessions(userId);
      return reply.send({
        ok: true,
        disconnected: false,
        platform: 'qq'
      });
    }

    const disconnected = deps.vaultStore.deleteAccount(userId, 'qq');
    clearQqUserMemorySessions(userId);
    await qqWebLoginManager.cancelUserSessions(userId);
    return reply.send({
      ok: true,
      disconnected,
      platform: 'qq'
    });
  });

  // 启动 QQ 音乐桌面端一键网页登录（自动拉起持久化浏览器并监听 CDP 捕获凭证）
  app.post('/v1/connections/qq/web-login/start', async (request, reply) => {
    const userId = resolveUserId(request, defaultUserId);
    // 首次 await 之前捕获代次；启动途中若发生 DELETE，启动完成后立即关闭句柄并返回取消态
    const startEpoch = getPlatformEpoch(userId, 'qq');
    const state = await qqWebLoginManager.startSession(userId);
    if (!isPlatformEpochUnchanged(userId, 'qq', startEpoch)) {
      const cancelled = await qqWebLoginManager.cancelSession(userId, state.sessionId);
      return reply.send(cancelled ?? { ...state, status: 'expired' });
    }
    return reply.send(state);
  });

  // 查询 QQ 音乐一键网页登录状态（绝不回传任何 Cookie / Token 原文）
  app.get('/v1/connections/qq/web-login/:sessionId', async (request, reply) => {
    const userId = resolveUserId(request, defaultUserId);
    const params = parseOrThrow(qrSessionIdParamsSchema.safeParse(request.params));
    const state = qqWebLoginManager.getSession(userId, params.sessionId);
    if (!state) {
      throw new NotFoundError('QQ 音乐网页登录会话不存在或已失效');
    }
    const account =
      state.status === 'confirmed'
        ? deps.vaultStore.getAccount(userId, 'qq')
        : null;
    return reply.send({
      ...state,
      account: account ? toPublicConnection(account) : null
    });
  });

  // 取消并关闭 QQ 音乐一键网页登录窗口
  app.delete('/v1/connections/qq/web-login/:sessionId', async (request, reply) => {
    const userId = resolveUserId(request, defaultUserId);
    const params = parseOrThrow(qrSessionIdParamsSchema.safeParse(request.params));
    const state = await qqWebLoginManager.cancelSession(userId, params.sessionId);
    if (!state) {
      throw new NotFoundError('QQ 音乐网页登录会话不存在或已失效');
    }
    return reply.send({
      ok: true,
      ...state
    });
  });

  // 显式分批导入 QQ 音乐历史「我喜欢」
  app.post('/v1/connections/qq/import-history', async (request, reply) => {
    const userId = resolveUserId(request, defaultUserId);
    // 首次 await 之前捕获连接代次
    const startEpoch = getPlatformEpoch(userId, 'qq');
    const body = parseOrThrow(qqImportHistorySchema.safeParse(request.body ?? {}));

    const account = deps.vaultStore.getAccount(userId, 'qq');
    if (!account) {
      throw new NotFoundError('QQ 音乐账号尚未连接');
    }
    if (account.status === 'expired') {
      throw new AuthExpiredError('qq', 'QQ 音乐授权已过期，请重新连接');
    }
    if (account.status !== 'connected') {
      throw new DomainError('ACCOUNT_NOT_CONNECTED', 'QQ 音乐账号当前未处于已连接状态');
    }

    const sourceSnapshot = account;
    const buildAbortedImportResponse = () => ({
      status: 'aborted',
      aborted: true,
      offset: body.offset ?? null,
      limit: body.limit ?? body.pageSize,
      importedCount: 0,
      filterMode: 'all' as const,
      usedFallback: false,
      nextCursor: null,
      hasMore: false,
      total: null,
      importSessionId: null,
      batch: null,
      batches: [],
      message: 'QQ 音乐绑定已变更或已断开，已中止本次历史导入'
    });

    // 续页会话必须绑定当前 (userId, platform, accountId, epoch)；伪造或失效一律零拉取零写入
    if (body.importSessionId) {
      if (
        !validateImportSession(
          body.importSessionId,
          userId,
          'qq',
          sourceSnapshot.id,
          startEpoch
        )
      ) {
        return reply.send(buildAbortedImportResponse());
      }
    }
    const activeImportSessionId =
      body.importSessionId ?? issueImportSession(userId, 'qq', sourceSnapshot.id, startEpoch);

    const registeredTargets = deps.syncPipeline.listTargetPlatforms();
    let targetPlatforms: PlatformId[];
    if (body.targetPlatform) {
      if (!registeredTargets.includes(body.targetPlatform)) {
        return sendError(
          reply,
          503,
          'TARGET_ADAPTER_UNAVAILABLE',
          '当前未注册可用的目标平台适配器，请先完成目标平台接入'
        );
      }
      targetPlatforms = [body.targetPlatform];
    } else {
      if (registeredTargets.length === 0) {
        return sendError(
          reply,
          503,
          'TARGET_ADAPTER_UNAVAILABLE',
          '当前未注册可用的目标平台适配器，请先完成目标平台接入'
        );
      }
      targetPlatforms = resolveConnectedTargetPlatforms(userId);
      if (targetPlatforms.length === 0) {
        throw new NotFoundError('当前未连接任何可用的目标平台，请先连接 Apple Music 或 Spotify');
      }
    }

    const limit = Math.min(body.limit ?? body.pageSize, 100);
    const cursorOffset =
      body.cursor && /^\d+$/.test(body.cursor) ? Number(body.cursor) : undefined;
    const offset = body.offset ?? cursorOffset ?? (body.page - 1) * limit;
    const batch = await qqSourceAdapter.fetchAllLikes(account, { offset, limit });

    // 取页期间若发生 DELETE / 换绑，立即中止且零写入
    const afterFetch = deps.vaultStore.getAccount(userId, 'qq');
    if (
      !isPlatformEpochUnchanged(userId, 'qq', startEpoch) ||
      !sameSourceVersion(sourceSnapshot, afterFetch)
    ) {
      qishuiImportSessions.delete(activeImportSessionId);
      return reply.send(buildAbortedImportResponse());
    }

    const filtered = filterHistoryItems(batch.items, {
      range: body.range,
      since: body.since,
      sinceTimestamp: body.sinceTimestamp,
      limit: body.limit,
      fallbackCap: body.pageSize
    });

    const syncBatches = [];
    const rateLimitedTargets: PlatformId[] = [];
    const transientFailedTargets: PlatformId[] = [];
    let firstRateLimitedError: RateLimitedError | null = null;
    let firstTransientError: DomainError | null = null;
    if (filtered.selectedItems.length > 0) {
      for (const targetPlatform of targetPlatforms) {
        try {
          const result = await deps.syncPipeline.ingestAndSync(userId, filtered.selectedItems, {
            sourceSnapshot,
            targetPlatform,
            dryRun: body.dryRun,
            allowAgentFallback: body.allowAgentFallback,
            maxAgentTurns: body.maxAgentTurns
          });
          syncBatches.push(result);
        } catch (error) {
          if (error instanceof SourceChangedError) {
            qishuiImportSessions.delete(activeImportSessionId);
            return reply.send(buildAbortedImportResponse());
          }
          if (error instanceof AuthExpiredError) {
            // 目标边界单独处理：仅标记该目标过期，绝不影响来源绑定
            markTargetExpiredConditionally(userId, targetPlatform);
            continue;
          }
          if (error instanceof RateLimitedError) {
            rateLimitedTargets.push(targetPlatform);
            if (!firstRateLimitedError) {
              firstRateLimitedError = error;
            }
            continue;
          }
          if (isTargetTransientError(error)) {
            transientFailedTargets.push(targetPlatform);
            if (!firstTransientError) {
              firstTransientError = error;
            }
            continue;
          }
          if (error instanceof TargetChangedError || error instanceof NotFoundError) {
            // 目标在投递期间被断开或换绑：零写入丢弃
            continue;
          }
          throw error;
        }
      }
      if (syncBatches.length === 0) {
        if (rateLimitedTargets.length === targetPlatforms.length && firstRateLimitedError !== null) {
          throw firstRateLimitedError;
        }
        if (
          rateLimitedTargets.length + transientFailedTargets.length === targetPlatforms.length &&
          (firstTransientError !== null || firstRateLimitedError !== null)
        ) {
          throw new DomainError('UPSTREAM_UNAVAILABLE', '目标平台暂时不可用，请稍后重试');
        }
      }
    }

    if (!batch.hasMore) {
      qishuiImportSessions.delete(activeImportSessionId);
    }

    const hasPartialTargetFailure =
      rateLimitedTargets.length > 0 || transientFailedTargets.length > 0;
    return reply.send({
      offset: batch.offset,
      limit: batch.limit,
      importedCount: hasPartialTargetFailure
        ? syncBatches.reduce((max, b) => Math.max(max, b.synced), 0)
        : filtered.selectedItems.length,
      filterMode: filtered.filterMode,
      usedFallback: filtered.usedFallback,
      nextCursor: batch.nextCursor,
      hasMore: batch.hasMore,
      total: batch.total,
      importSessionId: batch.hasMore ? activeImportSessionId : null,
      ...(rateLimitedTargets.length > 0
        ? { rateLimitedTargets: Array.from(new Set(rateLimitedTargets)) }
        : {}),
      ...(transientFailedTargets.length > 0
        ? { transientFailedTargets: Array.from(new Set(transientFailedTargets)) }
        : {}),
      batch: syncBatches[0] ?? null,
      batches: syncBatches
    });
  });

  // 启动 QQ 音乐 Web 扫码只读登录会话
  app.post('/v1/connections/qq/qr/start', async (request, reply) => {
    const userId = resolveUserId(request, defaultUserId);
    // 首次 await 之前捕获连接代次
    const startEpoch = getPlatformEpoch(userId, 'qq');
    const session = await qqQrClient.startQrLogin();
    // 启动期间若发生 DELETE / 换绑，严禁登记会话（否则后续 poll 会复活绑定）
    if (!isPlatformEpochUnchanged(userId, 'qq', startEpoch)) {
      return sendError(
        reply,
        409,
        'CONFLICT',
        'QQ 音乐连接状态已变更（已断开或重新绑定），本次扫码未启动'
      );
    }
    qqQrSessions.set(session.sessionId, { userId, session });

    return reply.send({
      sessionId: session.sessionId,
      qrUrl: session.qrUrl,
      qrImageDataUrl: session.qrImageDataUrl,
      expiresAt: session.expiresAt
    });
  });

  // 轮询 QQ 音乐扫码状态（并发防重入；慢确认不得覆盖并发直连新凭据）
  app.get('/v1/connections/qq/qr/:sessionId', async (request, reply) => {
    const userId = resolveUserId(request, defaultUserId);
    const params = parseOrThrow(qrSessionIdParamsSchema.safeParse(request.params));
    const entry = qqQrSessions.get(params.sessionId);
    if (!entry || entry.userId !== userId) {
      throw new NotFoundError('扫码会话不存在或已失效');
    }

    if (qqQrPollInFlight.has(params.sessionId)) {
      return reply.send({
        status: 'waiting',
        message: '扫码状态确认中，请勿重复轮询',
        retryAfterMs: 1_000,
        cooling: true
      });
    }

    const beforeAccount = deps.vaultStore.getAccount(userId, 'qq');
    const beforeSnapshot = beforeAccount
      ? {
          id: beforeAccount.id,
          updatedAt: beforeAccount.updatedAt,
          credentials: beforeAccount.credentials
        }
      : null;
    // 首次 await 之前捕获连接代次
    const startEpoch = getPlatformEpoch(userId, 'qq');

    const work = (async () => {
      const poll = await qqQrClient.pollQrLogin(entry.session);
      if (poll.status === 'waiting') {
        return {
          status: 'waiting',
          message: poll.message,
          retryAfterMs: poll.retryAfterMs ?? null,
          cooling: poll.cooling ?? false
        };
      }
      if (poll.status === 'scanned') {
        return {
          status: 'scanned',
          message: poll.message
        };
      }
      if (poll.status === 'expired' || poll.status === 'failed') {
        qqQrSessions.delete(params.sessionId);
        return {
          status: poll.status,
          message: poll.message
        };
      }

      qqQrSessions.delete(params.sessionId);

      // 扫码期间若发生 DELETE / 换绑，严禁复活绑定
      if (!isPlatformEpochUnchanged(userId, 'qq', startEpoch)) {
        const latestAfterEpoch = deps.vaultStore.getAccount(userId, 'qq');
        return {
          status: 'confirmed',
          stale: true,
          message: 'QQ 音乐连接状态已变更（已断开或重新绑定），本次扫码未保存',
          baselineEstablished: false,
          account: latestAfterEpoch ? toPublicConnection(latestAfterEpoch) : null
        };
      }

      // 慢确认落盘前重读，不得覆盖并发直连写入的新凭据
      const latest = deps.vaultStore.getAccount(userId, 'qq');
      const unchanged =
        beforeSnapshot === null
          ? latest === null
          : latest !== null &&
            latest.id === beforeSnapshot.id &&
            latest.updatedAt === beforeSnapshot.updatedAt &&
            latest.credentials === beforeSnapshot.credentials;

      if (!unchanged && latest) {
        return {
          status: 'confirmed',
          stale: true,
          message: '检测到并发更新的新凭据，已保留最新连接',
          baselineEstablished: false,
          account: toPublicConnection(latest)
        };
      }

      const now = Date.now();
      const plaintextCredentials = serializeQqCredentials(poll.credentials);
      let account = deps.vaultStore.saveAccount({
        id: latest?.id,
        userId,
        platform: 'qq',
        status: 'connected',
        plaintextCredentials,
        cursor: null,
        lastVerifiedAt: now,
        now
      });
      bumpPlatformEpoch(userId, 'qq');

      let baselineEstablished = false;
      try {
        const decrypted = deps.vaultStore.getAccount(userId, 'qq');
        if (decrypted) {
          const baseline = await qqSourceAdapter.fetchLikesSince(decrypted, null);
          const afterBaseline = deps.vaultStore.getAccount(userId, 'qq');
          if (
            isPlatformEpochUnchanged(userId, 'qq', startEpoch + 1) &&
            afterBaseline &&
            afterBaseline.id === account.id &&
            afterBaseline.updatedAt === account.updatedAt &&
            afterBaseline.credentials === plaintextCredentials
          ) {
            account = deps.vaultStore.saveAccount({
              id: account.id,
              userId,
              platform: 'qq',
              status: 'connected',
              plaintextCredentials,
              cursor: baseline.nextCursor,
              lastVerifiedAt: now,
              now
            });
            baselineEstablished = true;
          }
        }
      } catch {
        // 基线拉取失败不影响已成功建立的加密连接
      }

      deps.syncScheduler?.resumeSource('qq');

      return {
        status: 'confirmed',
        message: poll.message,
        baselineEstablished,
        account: toPublicConnection(account)
      };
    })();

    qqQrPollInFlight.set(params.sessionId, work);
    try {
      const responsePayload = await work;
      return reply.send(responsePayload);
    } finally {
      qqQrPollInFlight.delete(params.sessionId);
    }
  });

  // 启动网易云音乐扫码登录会话
  app.post('/v1/connections/netease/qr/start', async (request, reply) => {
    const userId = resolveUserId(request, defaultUserId);
    const body = parseOrThrow(neteaseQrStartRequestSchema.safeParse(request.body ?? {}));
    const savedBridgeUrl = deps.vaultStore.getUserSettings(userId).neteaseBridgeUrl?.trim() || null;
    const rawExplicitBody =
      body.bridgeBaseUrl === undefined
        ? undefined
        : body.bridgeBaseUrl === null || body.bridgeBaseUrl.trim() === ''
          ? null
          : body.bridgeBaseUrl.trim();
    // 仅以请求显式传入值或当前平台设置为准；平台设置已清空为 null 时绝不回退到旧账号凭据里的旧桥地址
    const bridgeBaseUrl = rawExplicitBody !== undefined ? rawExplicitBody : savedBridgeUrl;

    // 首次 await 之前捕获连接代次
    const startEpoch = getPlatformEpoch(userId, 'netease');

    let session: NeteaseQrLoginSession;
    try {
      session = await neteaseQrClient.startQrLogin(bridgeBaseUrl);
    } catch (error) {
      if (isBridgeNetworkError(error)) {
        if (bridgeBaseUrl) {
          return sendError(
            reply,
            502,
            'BRIDGE_UNAVAILABLE',
            '无法连上你填写的自定义连接桥，请检查地址是否正确，或清空地址切回内置直连'
          );
        }
        return sendError(
          reply,
          502,
          'UPSTREAM_ERROR',
          '网易云音乐登录服务暂时繁忙，请稍后重试或切换一键网页登录'
        );
      }
      throw error;
    }
    // 启动期间若发生 DELETE / 换绑，严禁登记会话（否则后续 poll 会复活绑定）
    if (!isPlatformEpochUnchanged(userId, 'netease', startEpoch)) {
      return sendError(
        reply,
        409,
        'CONFLICT',
        '网易云音乐连接状态已变更（已断开或重新绑定），本次扫码未启动'
      );
    }
    neteaseQrSessions.set(session.sessionId, { userId, session });

    return reply.send({
      sessionId: session.sessionId,
      qrUrl: session.qrUrl,
      qrImageDataUrl: session.qrImageDataUrl,
      expiresAt: session.expiresAt
    });
  });

  // 轮询网易云扫码状态；userId 严格隔离，并发慢确认防重入，成功后加密落盘并仅建立基线（绝不回传 cookie）
  app.get('/v1/connections/netease/qr/:sessionId', async (request, reply) => {
    const userId = resolveUserId(request, defaultUserId);
    const params = parseOrThrow(qrSessionIdParamsSchema.safeParse(request.params));
    const entry = neteaseQrSessions.get(params.sessionId);
    if (!entry || entry.userId !== userId) {
      throw new NotFoundError('扫码会话不存在或已失效');
    }

    if (neteaseQrPollInFlight.has(params.sessionId)) {
      return reply.send({
        status: 'waiting',
        message: '扫码状态确认中，请勿重复轮询',
        retryAfterMs: 1_000,
        cooling: true
      });
    }

    // 首次 await 之前捕获连接代次
    const startEpoch = getPlatformEpoch(userId, 'netease');

    const work = (async () => {
      const poll = await neteaseQrClient.pollQrLogin(entry.session);
      if (poll.status === 'waiting') {
        return {
          status: 'waiting',
          message: poll.message,
          retryAfterMs: poll.retryAfterMs ?? null,
          cooling: poll.cooling ?? false
        };
      }      if (poll.status === 'scanned') {
        return {
          status: 'scanned',
          message: poll.message
        };
      }
      if (poll.status === 'expired' || poll.status === 'failed') {
        neteaseQrSessions.delete(params.sessionId);
        return {
          status: poll.status,
          message: poll.message
        };
      }

      // 确认登录成功：慢确认期间保留会话，待校验与基线完成后单次落盘再清理会话；若期间已被并发更新则丢弃旧写回
      const snapshot = deps.vaultStore.getAccount(userId, 'netease');
      const snapshotId = snapshot?.id ?? null;
      const snapshotUpdatedAt = snapshot?.updatedAt ?? null;
      const snapshotCredentials = snapshot?.credentials ?? null;

      let identity: { uid: string; nickname: string; bridgeBaseUrl: string | null };
      let plaintextCredentials: string;
      let baselineCursor: string | null = null;
      let baselineEstablished = false;

      try {
        identity = await neteaseSourceAdapter.verifyCookie(poll.cookie, poll.bridgeBaseUrl);
        const now = Date.now();
        plaintextCredentials = serializeNeteaseCredentials({
          cookie: poll.cookie,
          uid: identity.uid,
          bridgeBaseUrl: identity.bridgeBaseUrl,
          nickname: identity.nickname || undefined,
          expiresAt: null
        });

        const probeAccount: DecryptedPlatformAccount = {
          id: snapshot?.id ?? 'probe',
          userId,
          platform: 'netease',
          status: 'connected',
          credentials: plaintextCredentials,
          cursor: null,
          lastVerifiedAt: now,
          createdAt: snapshot?.createdAt ?? now,
          updatedAt: now
        };

        try {
          const baseline = await neteaseSourceAdapter.fetchLikesSince(probeAccount, null);
          baselineCursor = baseline.nextCursor;
          baselineEstablished = true;
        } catch {
          // 基线拉取失败不影响已成功校验的加密连接，后续调度器会继续执行 baseline-only
        }
      } finally {
        neteaseQrSessions.delete(params.sessionId);
      }

      const latest = deps.vaultStore.getAccount(userId, 'netease');
      // 扫码期间若发生 DELETE / 换绑，严禁复活绑定
      if (!isPlatformEpochUnchanged(userId, 'netease', startEpoch)) {
        return {
          status: 'confirmed',
          stale: true,
          message: '网易云连接状态已变更（已断开或重新绑定），本次扫码未保存',
          baselineEstablished: false,
          accountLabel: identity.nickname || null,
          account: latest ? toPublicConnection(latest) : null
        };
      }
      if (
        (latest?.id ?? null) !== snapshotId ||
        (latest?.updatedAt ?? null) !== snapshotUpdatedAt ||
        (latest?.credentials ?? null) !== snapshotCredentials
      ) {
        return {
          status: 'confirmed',
          stale: true,
          message: '账号已在其他请求中更新，已忽略过期扫码写回',
          baselineEstablished: false,
          accountLabel: identity.nickname || null,
          account: latest ? toPublicConnection(latest) : null
        };
      }

      const now = Date.now();
      const account = deps.vaultStore.saveAccount({
        id: snapshot?.id,
        userId,
        platform: 'netease',
        status: 'connected',
        plaintextCredentials,
        cursor: baselineCursor,
        lastVerifiedAt: now,
        now
      });
      bumpPlatformEpoch(userId, 'netease');

      deps.syncScheduler?.resumeSource('netease');

      return {
        status: 'confirmed',
        message: poll.message,
        baselineEstablished,
        accountLabel: identity.nickname || null,
        account: toPublicConnection(account)
      };
    })();

    neteaseQrPollInFlight.set(params.sessionId, work);
    try {
      const responsePayload = await work;
      return reply.send(responsePayload);
    } finally {
      neteaseQrPollInFlight.delete(params.sessionId);
    }
  });

  // 直接导入网易云 Cookie 与 bridgeBaseUrl 并校验落盘（响应绝不回显 cookie）
  app.post('/v1/connections/netease', async (request, reply) => {
    const userId = resolveUserId(request, defaultUserId);
    // 首次 await 之前捕获连接代次
    const startEpoch = getPlatformEpoch(userId, 'netease');
    const body = parseOrThrow(neteaseConnectRequestSchema.safeParse(request.body));
    const rawBridge = body.bridgeBaseUrl?.trim();
    const bridgeBaseUrl = rawBridge ? normalizeBridgeBaseUrl(rawBridge) : null;
    const identity = await neteaseSourceAdapter.verifyCookie(body.cookie, bridgeBaseUrl);
    if (!isPlatformEpochUnchanged(userId, 'netease', startEpoch)) {
      return sendError(
        reply,
        409,
        'CONFLICT',
        '网易云连接状态已变更（已断开或重新绑定），本次连接未保存'
      );
    }
    const now = Date.now();
    const existing = deps.vaultStore.getAccount(userId, 'netease');
    const existingUid = existing
      ? (parseNeteaseCredentials(existing.credentials)?.uid ?? null)
      : null;
    const uidChanged = existingUid !== null && existingUid !== identity.uid;
    const plaintextCredentials = serializeNeteaseCredentials({
      cookie: body.cookie,
      uid: identity.uid,
      bridgeBaseUrl: identity.bridgeBaseUrl,
      likedPlaylistId: body.likedPlaylistId ?? null,
      nickname: identity.nickname || undefined,
      expiresAt: null
    });

    const preserveExistingCursor =
      !uidChanged && existing?.cursor !== null && existing?.cursor !== undefined;
    let cursorToSave: string | null = preserveExistingCursor ? existing.cursor : null;
    let baselineEstablished = preserveExistingCursor;

    if (!preserveExistingCursor) {
      const probeAccount: DecryptedPlatformAccount = {
        id: existing?.id ?? 'probe',
        userId,
        platform: 'netease',
        status: 'connected',
        credentials: plaintextCredentials,
        cursor: null,
        lastVerifiedAt: now,
        createdAt: existing?.createdAt ?? now,
        updatedAt: now
      };
      try {
        const baseline = await neteaseSourceAdapter.fetchLikesSince(probeAccount, null);
        if (!isPlatformEpochUnchanged(userId, 'netease', startEpoch)) {
          return sendError(
            reply,
            409,
            'CONFLICT',
            '网易云连接状态已变更（已断开或重新绑定），本次连接未保存'
          );
        }
        cursorToSave = baseline.nextCursor;
        baselineEstablished = true;
      } catch {
        // 基线拉取失败不影响已建立的加密连接，且换绑新 UID 时绝不保留旧游标
      }
    }

    if (!isPlatformEpochUnchanged(userId, 'netease', startEpoch)) {
      return sendError(
        reply,
        409,
        'CONFLICT',
        '网易云连接状态已变更（已断开或重新绑定），本次连接未保存'
      );
    }

    const account = deps.vaultStore.saveAccount({
      id: existing?.id,
      userId,
      platform: 'netease',
      status: 'connected',
      plaintextCredentials,
      cursor: cursorToSave,
      lastVerifiedAt: now,
      now
    });
    bumpPlatformEpoch(userId, 'netease');

    deps.syncScheduler?.resumeSource('netease');

    return reply.send({
      connection: toPublicConnection(account),
      accountLabel: identity.nickname || null,
      baselineEstablished
    });
  });

  // 重测已保存的网易云凭据健康状态（防迟到 401 覆盖并发重连的新凭据）
  app.post('/v1/connections/netease/verify', async (request, reply) => {
    const userId = resolveUserId(request, defaultUserId);
    const account = deps.vaultStore.getAccount(userId, 'netease');
    if (!account) {
      throw new NotFoundError('网易云音乐账号未连接');
    }

    const snapshotId = account.id;
    const snapshotUpdatedAt = account.updatedAt;
    const snapshotCredentials = account.credentials;
    const startEpoch = getPlatformEpoch(userId, 'netease');

    // 以当前平台设置为准：若用户已清空自定义桥地址，探测时即时切回内置直连（null）
    const effectiveBridgeUrl = resolveEffectiveNeteaseBridgeUrl(userId);
    const parsedAccountCreds = parseNeteaseCredentials(account.credentials);
    const probeCredentials =
      parsedAccountCreds && (parsedAccountCreds.bridgeBaseUrl ?? null) !== effectiveBridgeUrl
        ? serializeNeteaseCredentials({
            ...parsedAccountCreds,
            bridgeBaseUrl: effectiveBridgeUrl
          })
        : account.credentials;
    const probeAccount =
      probeCredentials === account.credentials
        ? account
        : { ...account, credentials: probeCredentials };

    let valid = false;
    let accountLabel: string | null = null;
    try {
      const checkResult = await neteaseSourceAdapter.checkAuth(probeAccount);
      valid = checkResult.valid;
      accountLabel = checkResult.accountLabel;
    } catch (error) {
      if (!(error instanceof AuthExpiredError)) {
        throw error;
      }
      valid = false;
    }

    if (!isPlatformEpochUnchanged(userId, 'netease', startEpoch)) {
      const latestAfterEpoch = deps.vaultStore.getAccount(userId, 'netease');
      return reply.send({
        platform: 'netease',
        status: latestAfterEpoch?.status ?? 'disconnected',
        valid: latestAfterEpoch?.status === 'connected',
        stale: true,
        lastVerifiedAt: latestAfterEpoch?.lastVerifiedAt ?? null,
        accountLabel: null,
        connection: latestAfterEpoch ? toPublicConnection(latestAfterEpoch) : null
      });
    }

    const latest = deps.vaultStore.getAccount(userId, 'netease');
    if (
      !latest ||
      latest.id !== snapshotId ||
      latest.updatedAt !== snapshotUpdatedAt ||
      latest.credentials !== snapshotCredentials
    ) {
      if (!latest) {
        return reply.send({
          platform: 'netease',
          status: 'disconnected',
          valid: false,
          stale: true,
          lastVerifiedAt: null,
          accountLabel: null,
          reason: '账号状态已变更，已忽略过期的校验结果',
          connection: null
        });
      }
      return reply.send({
        platform: 'netease',
        status: latest.status,
        valid: latest.status === 'connected',
        stale: true,
        lastVerifiedAt: latest.lastVerifiedAt,
        accountLabel: null,
        connection: toPublicConnection(latest)
      });
    }

    const now = Date.now();
    const latestParsedCreds = parseNeteaseCredentials(latest.credentials);
    const credentialsToPersist =
      latestParsedCreds && (latestParsedCreds.bridgeBaseUrl ?? null) !== effectiveBridgeUrl
        ? serializeNeteaseCredentials({
            ...latestParsedCreds,
            bridgeBaseUrl: effectiveBridgeUrl
          })
        : latest.credentials;
    const updated = deps.vaultStore.saveAccount({
      id: latest.id,
      userId: latest.userId,
      platform: latest.platform,
      status: valid ? 'connected' : 'expired',
      plaintextCredentials: credentialsToPersist,
      cursor: latest.cursor,
      lastVerifiedAt: valid ? now : latest.lastVerifiedAt,
      now
    });

    if (!valid) {
      return reply.send({
        platform: 'netease',
        status: updated.status,
        valid: false,
        lastVerifiedAt: updated.lastVerifiedAt,
        accountLabel: null,
        reason: '网易云授权已过期，请重新连接',
        connection: toPublicConnection(updated)
      });
    }

    return reply.send({
      platform: 'netease',
      status: updated.status,
      valid: true,
      lastVerifiedAt: updated.lastVerifiedAt,
      accountLabel,
      connection: toPublicConnection(updated)
    });
  });

  // 断开当前网易云连接（清空凭据与游标、作废待确认扫码会话；绝不删除 Vault 歌曲）
  app.delete('/v1/connections/netease', async (request, reply) => {
    const userId = resolveUserId(request, defaultUserId);
    // 空绑定 DELETE 同样递增代次，阻断任何在途连接请求复活绑定
    bumpPlatformEpoch(userId, 'netease');
    clearUserImportSessions(userId, 'netease');
    const existing = deps.vaultStore.getAccount(userId, 'netease');
    if (!deps.vaultStore.deleteAccount) {
      if (existing) {
        return sendError(reply, 501, 'NOT_SUPPORTED', '当前存储后端不支持断开平台连接');
      }
      clearNeteaseUserMemorySessions(userId);
      await neteaseWebLoginManager.cancelUserSessions(userId);
      return reply.send({
        ok: true,
        disconnected: false,
        platform: 'netease'
      });
    }

    const disconnected = deps.vaultStore.deleteAccount(userId, 'netease');
    clearNeteaseUserMemorySessions(userId);
    await neteaseWebLoginManager.cancelUserSessions(userId);
    return reply.send({
      ok: true,
      disconnected,
      platform: 'netease'
    });
  });

  // 启动网易云音乐桌面端一键网页登录（自动拉起持久化浏览器并监听 CDP 捕获 MUSIC_U）
  app.post('/v1/connections/netease/web-login/start', async (request, reply) => {
    const userId = resolveUserId(request, defaultUserId);
    const savedBridgeUrl = deps.vaultStore.getUserSettings(userId).neteaseBridgeUrl?.trim() || null;
    // 首次 await 之前捕获代次；启动途中若发生 DELETE，启动完成后立即关闭句柄并返回取消态
    const startEpoch = getPlatformEpoch(userId, 'netease');
    const state = await neteaseWebLoginManager.startSession(userId, {
      bridgeBaseUrl: savedBridgeUrl
    });
    if (!isPlatformEpochUnchanged(userId, 'netease', startEpoch)) {
      const cancelled = await neteaseWebLoginManager.cancelSession(userId, state.sessionId);
      return reply.send(cancelled ?? { ...state, status: 'expired', stage: 'expired' });
    }
    return reply.send(state);
  });

  // 查询网易云音乐一键网页登录状态（绝不回传任何 Cookie / MUSIC_U 原文）
  app.get('/v1/connections/netease/web-login/:sessionId', async (request, reply) => {
    const userId = resolveUserId(request, defaultUserId);
    const params = parseOrThrow(qrSessionIdParamsSchema.safeParse(request.params));
    const state = neteaseWebLoginManager.getSession(userId, params.sessionId);
    if (!state) {
      throw new NotFoundError('网易云音乐网页登录会话不存在或已失效');
    }
    const account =
      state.status === 'confirmed'
        ? deps.vaultStore.getAccount(userId, 'netease')
        : null;
    return reply.send({
      ...state,
      account: account ? toPublicConnection(account) : null
    });
  });

  // 取消并关闭网易云音乐一键网页登录窗口
  app.delete('/v1/connections/netease/web-login/:sessionId', async (request, reply) => {
    const userId = resolveUserId(request, defaultUserId);
    const params = parseOrThrow(qrSessionIdParamsSchema.safeParse(request.params));
    const state = await neteaseWebLoginManager.cancelSession(userId, params.sessionId);
    if (!state) {
      throw new NotFoundError('网易云音乐网页登录会话不存在或已失效');
    }
    return reply.send({
      ok: true,
      ...state
    });
  });

  // 显式分批导入网易云历史「我喜欢」
  app.post('/v1/connections/netease/import-history', async (request, reply) => {
    const userId = resolveUserId(request, defaultUserId);
    // 首次 await 之前捕获连接代次
    const startEpoch = getPlatformEpoch(userId, 'netease');
    const body = parseOrThrow(neteaseImportHistorySchema.safeParse(request.body ?? {}));

    const account = deps.vaultStore.getAccount(userId, 'netease');
    if (!account) {
      throw new NotFoundError('网易云音乐账号尚未连接');
    }
    if (account.status === 'expired') {
      throw new AuthExpiredError('netease', '网易云授权已过期，请重新连接');
    }
    if (account.status !== 'connected') {
      throw new DomainError('ACCOUNT_NOT_CONNECTED', '网易云音乐账号当前未处于已连接状态');
    }

    const sourceSnapshot = account;
    const buildAbortedImportResponse = () => ({
      status: 'aborted',
      aborted: true,
      page: body.page,
      pageSize: body.pageSize,
      importedCount: 0,
      filterMode: 'all' as const,
      usedFallback: false,
      nextCursor: null,
      hasMore: false,
      total: null,
      importSessionId: null,
      batch: null,
      batches: [],
      message: '网易云绑定已变更或已断开，已中止本次历史导入'
    });

    // 续页会话必须绑定当前 (userId, platform, accountId, epoch)；伪造或失效一律零拉取零写入
    if (body.importSessionId) {
      if (
        !validateImportSession(
          body.importSessionId,
          userId,
          'netease',
          sourceSnapshot.id,
          startEpoch
        )
      ) {
        return reply.send(buildAbortedImportResponse());
      }
    }
    const activeImportSessionId =
      body.importSessionId ?? issueImportSession(userId, 'netease', sourceSnapshot.id, startEpoch);

    const registeredTargets = deps.syncPipeline.listTargetPlatforms();
    let targetPlatforms: PlatformId[];
    if (body.targetPlatform) {
      if (!registeredTargets.includes(body.targetPlatform)) {
        return sendError(
          reply,
          503,
          'TARGET_ADAPTER_UNAVAILABLE',
          '当前未注册可用的目标平台适配器，请先完成目标平台接入'
        );
      }
      targetPlatforms = [body.targetPlatform];
    } else {
      if (registeredTargets.length === 0) {
        return sendError(
          reply,
          503,
          'TARGET_ADAPTER_UNAVAILABLE',
          '当前未注册可用的目标平台适配器，请先完成目标平台接入'
        );
      }
      targetPlatforms = resolveConnectedTargetPlatforms(userId);
      if (targetPlatforms.length === 0) {
        throw new NotFoundError('当前未连接任何可用的目标平台，请先连接 Apple Music 或 Spotify');
      }
    }

    const effectivePage =
      body.cursor && /^\d+$/.test(body.cursor) ? Math.max(1, Number(body.cursor)) : body.page;
    const batch = await neteaseSourceAdapter.fetchHistoryBatch(
      account,
      effectivePage,
      body.pageSize
    );

    // 取页期间若发生 DELETE / 换绑，立即中止且零写入
    const afterFetch = deps.vaultStore.getAccount(userId, 'netease');
    if (
      !isPlatformEpochUnchanged(userId, 'netease', startEpoch) ||
      !sameSourceVersion(sourceSnapshot, afterFetch)
    ) {
      qishuiImportSessions.delete(activeImportSessionId);
      return reply.send(buildAbortedImportResponse());
    }

    const filtered = filterHistoryItems(batch.items, {
      range: body.range,
      since: body.since,
      sinceTimestamp: body.sinceTimestamp,
      limit: body.limit,
      fallbackCap: body.pageSize
    });

    const syncBatches = [];
    const rateLimitedTargets: PlatformId[] = [];
    const transientFailedTargets: PlatformId[] = [];
    let firstRateLimitedError: RateLimitedError | null = null;
    let firstTransientError: DomainError | null = null;
    if (filtered.selectedItems.length > 0) {
      for (const targetPlatform of targetPlatforms) {
        try {
          const result = await deps.syncPipeline.ingestAndSync(userId, filtered.selectedItems, {
            sourceSnapshot,
            targetPlatform,
            dryRun: body.dryRun,
            allowAgentFallback: body.allowAgentFallback,
            maxAgentTurns: body.maxAgentTurns
          });
          syncBatches.push(result);
        } catch (error) {
          if (error instanceof SourceChangedError) {
            qishuiImportSessions.delete(activeImportSessionId);
            return reply.send(buildAbortedImportResponse());
          }
          if (error instanceof AuthExpiredError) {
            // 目标边界单独处理：仅标记该目标过期，绝不影响来源绑定
            markTargetExpiredConditionally(userId, targetPlatform);
            continue;
          }
          if (error instanceof RateLimitedError) {
            rateLimitedTargets.push(targetPlatform);
            if (!firstRateLimitedError) {
              firstRateLimitedError = error;
            }
            continue;
          }
          if (isTargetTransientError(error)) {
            transientFailedTargets.push(targetPlatform);
            if (!firstTransientError) {
              firstTransientError = error;
            }
            continue;
          }
          if (error instanceof TargetChangedError || error instanceof NotFoundError) {
            // 目标在投递期间被断开或换绑：零写入丢弃
            continue;
          }
          throw error;
        }
      }
      if (syncBatches.length === 0) {
        if (rateLimitedTargets.length === targetPlatforms.length && firstRateLimitedError !== null) {
          throw firstRateLimitedError;
        }
        if (
          rateLimitedTargets.length + transientFailedTargets.length === targetPlatforms.length &&
          (firstTransientError !== null || firstRateLimitedError !== null)
        ) {
          throw new DomainError('UPSTREAM_UNAVAILABLE', '目标平台暂时不可用，请稍后重试');
        }
      }
    }

    if (!batch.hasMore) {
      qishuiImportSessions.delete(activeImportSessionId);
    }

    const hasPartialTargetFailure =
      rateLimitedTargets.length > 0 || transientFailedTargets.length > 0;
    return reply.send({
      page: effectivePage,
      pageSize: body.pageSize,
      importedCount: hasPartialTargetFailure
        ? syncBatches.reduce((max, b) => Math.max(max, b.synced), 0)
        : filtered.selectedItems.length,
      filterMode: filtered.filterMode,
      usedFallback: filtered.usedFallback,
      nextCursor: batch.nextCursor,
      hasMore: batch.hasMore,
      total: batch.total,
      importSessionId: batch.hasMore ? activeImportSessionId : null,
      ...(rateLimitedTargets.length > 0
        ? { rateLimitedTargets: Array.from(new Set(rateLimitedTargets)) }
        : {}),
      ...(transientFailedTargets.length > 0
        ? { transientFailedTargets: Array.from(new Set(transientFailedTargets)) }
        : {}),
      batch: syncBatches[0] ?? null,
      batches: syncBatches
    });
  });

  // 断开当前 Apple Music 连接（清空凭据与游标、取消挂起网页登录会话；绝不删除 Vault 歌曲）
  app.delete('/v1/connections/apple-music', async (request, reply) => {
    const userId = resolveUserId(request, defaultUserId);
    // 空绑定 DELETE 同样递增代次，阻断任何在途连接请求复活绑定
    bumpPlatformEpoch(userId, 'apple_music');
    const existing = deps.vaultStore.getAccount(userId, 'apple_music');
    if (!deps.vaultStore.deleteAccount) {
      if (existing) {
        return sendError(reply, 501, 'NOT_SUPPORTED', '当前存储后端不支持断开平台连接');
      }
      await cancelAppleMusicUserWebLogins(userId);
      return reply.send({
        ok: true,
        disconnected: false,
        platform: 'apple_music'
      });
    }

    const disconnected = deps.vaultStore.deleteAccount(userId, 'apple_music');
    await cancelAppleMusicUserWebLogins(userId);
    return reply.send({
      ok: true,
      disconnected,
      platform: 'apple_music'
    });
  });

  // 启动 Apple Music 一键网页登录（自动拉起本机浏览器并监听 CDP 捕获凭证）
  app.post('/v1/connections/apple-music/web-login/start', async (request, reply) => {
    const userId = resolveUserId(request, defaultUserId);
    // 首次 await 之前捕获代次；启动途中若发生 DELETE，启动完成后立即关闭句柄并返回取消态
    const startEpoch = getPlatformEpoch(userId, 'apple_music');
    const state = await appleMusicWebLoginManager.startSession(userId);
    if (!isPlatformEpochUnchanged(userId, 'apple_music', startEpoch)) {
      const cancelled = await appleMusicWebLoginManager.cancelSession(userId, state.sessionId);
      return reply.send(cancelled ?? { ...state, status: 'expired' });
    }
    appleMusicWebLoginSessions.set(state.sessionId, userId);
    return reply.send(state);
  });

  // 查询 Apple Music 一键网页登录状态（绝不回传任何 Token 原文）
  app.get('/v1/connections/apple-music/web-login/:sessionId', async (request, reply) => {
    const userId = resolveUserId(request, defaultUserId);
    const params = parseOrThrow(qrSessionIdParamsSchema.safeParse(request.params));
    const state = appleMusicWebLoginManager.getSession(userId, params.sessionId);
    if (!state) {
      throw new NotFoundError('Apple Music 网页登录会话不存在或已失效');
    }
    const account =
      state.status === 'confirmed'
        ? deps.vaultStore.getAccount(userId, 'apple_music')
        : null;
    return reply.send({
      ...state,
      account: account ? toPublicConnection(account) : null
    });
  });

  // 取消并关闭 Apple Music 一键网页登录窗口
  app.post('/v1/connections/apple-music/web-login/:sessionId/cancel', async (request, reply) => {
    const userId = resolveUserId(request, defaultUserId);
    const params = parseOrThrow(qrSessionIdParamsSchema.safeParse(request.params));
    const state = await appleMusicWebLoginManager.cancelSession(userId, params.sessionId);
    if (!state) {
      throw new NotFoundError('Apple Music 网页登录会话不存在或已失效');
    }
    return reply.send({
      ok: true,
      ...state
    });
  });

  // Apple Music 凭据校验联通并加密落盘（响应绝不回显任何 Token）
  app.post('/v1/connections/apple-music', async (request, reply) => {
    const userId = resolveUserId(request, defaultUserId);
    // 首次 await 之前捕获连接代次
    const startEpoch = getPlatformEpoch(userId, 'apple_music');
    const body = parseOrThrow(appleMusicConnectRequestSchema.safeParse(request.body));
    const appleMusicAdapter = targetAdapters.get('apple_music');
    if (!appleMusicAdapter) {
      throw new DomainError(
        'TARGET_ADAPTER_UNAVAILABLE',
        '当前未注册 Apple Music 目标适配器'
      );
    }

    const credentialsPayload: Record<string, string> = {
      developerToken: body.developerToken,
      mediaUserToken: body.mediaUserToken,
      storefront: body.storefront
    };
    if (body.origin !== undefined) {
      credentialsPayload['origin'] = body.origin;
    }
    if (body.apiBaseUrl !== undefined) {
      credentialsPayload['apiBaseUrl'] = body.apiBaseUrl;
    }
    const serializedCredentials = JSON.stringify(credentialsPayload);
    const now = Date.now();
    const existing = deps.vaultStore.getAccount(userId, 'apple_music');

    const probeAccount: DecryptedPlatformAccount = {
      id: existing?.id ?? 'probe',
      userId,
      platform: 'apple_music',
      status: existing?.status ?? 'disconnected',
      credentials: serializedCredentials,
      cursor: existing?.cursor ?? null,
      lastVerifiedAt: existing?.lastVerifiedAt ?? null,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now
    };

    const checkResult = await appleMusicAdapter.checkAuth(probeAccount);
    if (!isPlatformEpochUnchanged(userId, 'apple_music', startEpoch)) {
      return sendError(
        reply,
        409,
        'CONFLICT',
        'Apple Music 连接状态已变更（已断开或重新绑定），本次连接未保存'
      );
    }
    if (!checkResult.valid) {
      return sendError(
        reply,
        401,
        'AUTH_EXPIRED',
        'Apple Music 授权验证未通过，请检查令牌是否有效'
      );
    }

    const verifiedAt = Date.now();
    const appleIdentity = computeTargetAccountIdentity(
      'apple_music',
      serializedCredentials,
      checkResult
    );
    const saved = saveTargetAccountBinding(
      {
        id: existing?.id,
        userId,
        platform: 'apple_music',
        status: 'connected',
        plaintextCredentials: withPlatformAccountIdentity(serializedCredentials, appleIdentity),
        cursor: existing?.cursor ?? null,
        lastVerifiedAt: verifiedAt,
        now: verifiedAt
      },
      shouldRotateTargetBindingId(existing, appleIdentity)
    );
    bumpPlatformEpoch(userId, 'apple_music');

    return reply.send({
      connection: toPublicConnection(saved),
      accountLabel: checkResult.accountLabel,
      storefront: body.storefront
    });
  });

  // 重测已保存的 Apple Music 凭据健康状态（更新 last_verified_at 或 expired）
  app.post('/v1/connections/apple-music/verify', async (request, reply) => {
    const userId = resolveUserId(request, defaultUserId);
    const account = deps.vaultStore.getAccount(userId, 'apple_music');
    if (!account) {
      throw new NotFoundError('Apple Music 账号未连接');
    }

    const appleMusicAdapter = targetAdapters.get('apple_music');
    if (!appleMusicAdapter) {
      throw new DomainError(
        'TARGET_ADAPTER_UNAVAILABLE',
        '当前未注册 Apple Music 目标适配器'
      );
    }

    // 记录校验发起时的账户快照，避免迟到的 verify 覆盖并发重连写入的新凭据
    const snapshotId = account.id;
    const snapshotUpdatedAt = account.updatedAt;
    const snapshotCredentials = account.credentials;
    const startEpoch = getPlatformEpoch(userId, 'apple_music');
    const startedAt = performance.now();

    let valid = false;
    let accountLabel: string | null = null;
    try {
      const checkResult = await appleMusicAdapter.checkAuth(account);
      valid = checkResult.valid;
      accountLabel = checkResult.accountLabel;
    } catch (error) {
      if (!(error instanceof AuthExpiredError)) {
        throw error;
      }
      valid = false;
    }
    const latencyMs = Math.max(0, Math.round(performance.now() - startedAt));

    if (!isPlatformEpochUnchanged(userId, 'apple_music', startEpoch)) {
      const latestAfterEpoch = deps.vaultStore.getAccount(userId, 'apple_music');
      return reply.send({
        valid: latestAfterEpoch?.status === 'connected',
        stale: true,
        accountLabel: null,
        latencyMs,
        connection: latestAfterEpoch ? toPublicConnection(latestAfterEpoch) : null
      });
    }

    const latest = deps.vaultStore.getAccount(userId, 'apple_music');
    if (
      !latest ||
      latest.id !== snapshotId ||
      latest.updatedAt !== snapshotUpdatedAt ||
      latest.credentials !== snapshotCredentials
    ) {
      if (!latest) {
        return reply.send({
          valid: false,
          stale: true,
          accountLabel: null,
          latencyMs,
          reason: '账号状态已变更，已忽略过期的校验结果',
          connection: null
        });
      }
      return reply.send({
        valid: latest.status === 'connected',
        stale: true,
        accountLabel: null,
        latencyMs,
        connection: toPublicConnection(latest)
      });
    }

    const now = Date.now();
    const updated = deps.vaultStore.saveAccount({
      id: latest.id,
      userId: latest.userId,
      platform: latest.platform,
      status: valid ? 'connected' : 'expired',
      plaintextCredentials: latest.credentials,
      cursor: latest.cursor,
      lastVerifiedAt: valid ? now : latest.lastVerifiedAt,
      now
    });

    if (!valid) {
      return reply.send({
        valid: false,
        accountLabel: null,
        latencyMs,
        reason: 'Apple Music 授权已过期，请重新连接',
        connection: toPublicConnection(updated)
      });
    }

    return reply.send({
      valid: true,
      accountLabel,
      latencyMs,
      connection: toPublicConnection(updated)
    });
  });

  // 断开当前 Spotify 连接（清空凭据与游标、作废待完成 OAuth state；绝不删除 Vault 歌曲）
  app.delete('/v1/connections/spotify', async (request, reply) => {
    const userId = resolveUserId(request, defaultUserId);
    // 空绑定 DELETE 同样递增代次，阻断任何在途连接请求复活绑定
    bumpPlatformEpoch(userId, 'spotify');
    const existing = deps.vaultStore.getAccount(userId, 'spotify');
    if (!deps.vaultStore.deleteAccount) {
      if (existing) {
        return sendError(reply, 501, 'NOT_SUPPORTED', '当前存储后端不支持断开平台连接');
      }
      clearSpotifyUserMemorySessions(userId);
      await cancelSpotifyUserWebLogins(userId);
      return reply.send({
        ok: true,
        disconnected: false,
        platform: 'spotify'
      });
    }

    const disconnected = deps.vaultStore.deleteAccount(userId, 'spotify');
    clearSpotifyUserMemorySessions(userId);
    await cancelSpotifyUserWebLogins(userId);
    return reply.send({
      ok: true,
      disconnected,
      platform: 'spotify'
    });
  });

  // 启动 Spotify 一键网页登录（拉起本机持久化浏览器并通过 CDP 捕获官方 Web Player 会话）
  app.post('/v1/connections/spotify/web-login/start', async (request, reply) => {
    const userId = resolveUserId(request, defaultUserId);
    // 首次 await 之前捕获代次；启动途中若发生 DELETE，启动完成后立即取消并返回取消态（严禁复活）
    const startEpoch = getPlatformEpoch(userId, 'spotify');
    const state = await spotifyWebLoginManager.startSession(userId);
    if (!isPlatformEpochUnchanged(userId, 'spotify', startEpoch)) {
      const cancelled = await spotifyWebLoginManager.cancelSession(userId, state.sessionId);
      return reply.send(cancelled ?? { ...state, status: 'expired' });
    }
    spotifyWebLoginSessions.set(state.sessionId, userId);
    return reply.send(state);
  });

  // 查询 Spotify 一键网页登录状态（绝不回传任何 Token / Cookie 原文）
  app.get('/v1/connections/spotify/web-login/:sessionId', async (request, reply) => {
    const userId = resolveUserId(request, defaultUserId);
    const params = parseOrThrow(qrSessionIdParamsSchema.safeParse(request.params));
    const state = spotifyWebLoginManager.getSession(userId, params.sessionId);
    if (!state) {
      throw new NotFoundError('Spotify 网页登录会话不存在或已失效');
    }
    const account =
      state.status === 'confirmed'
        ? deps.vaultStore.getAccount(userId, 'spotify')
        : null;
    return reply.send({
      ...state,
      account: account ? toPublicConnection(account) : null
    });
  });

  // 取消并关闭 Spotify 一键网页登录窗口（DELETE 幂等清理浏览器进程与定时器）
  app.delete('/v1/connections/spotify/web-login/:sessionId', async (request, reply) => {
    const userId = resolveUserId(request, defaultUserId);
    const params = parseOrThrow(qrSessionIdParamsSchema.safeParse(request.params));
    const state = await spotifyWebLoginManager.cancelSession(userId, params.sessionId);
    spotifyWebLoginSessions.delete(params.sessionId);
    if (!state) {
      throw new NotFoundError('Spotify 网页登录会话不存在或已失效');
    }
    return reply.send({
      ok: true,
      ...state
    });
  });

  // 启动 Spotify OAuth2 PKCE 授权会话（生成授权 URL 与一次性 state，绑定 userId）
  app.post('/v1/connections/spotify/oauth/start', (request, reply) => {
    const userId = resolveUserId(request, defaultUserId);
    const body = parseOrThrow(spotifyOauthStartRequestSchema.safeParse(request.body ?? {}));
    const clientId = body.clientId ?? resolveEffectiveSpotifyClientId(userId);
    if (!clientId) {
      throw new ValidationError('请先填写 Spotify Client ID，或在环境变量 SPOTIFY_CLIENT_ID 中配置');
    }
    const hostHeader = typeof request.headers['host'] === 'string' && request.headers['host'].trim()
      ? request.headers['host'].trim()
      : '127.0.0.1:8730';
    const protoHeader =
      typeof request.headers['x-forwarded-proto'] === 'string' && request.headers['x-forwarded-proto'].trim()
        ? request.headers['x-forwarded-proto'].split(',')[0]?.trim() || 'http'
        : 'http';
    const redirectUri = body.redirectUri ?? `${protoHeader}://${hostHeader}/v1/connections/spotify/oauth/callback`;
    const now = Date.now();

    // 清理过期 state
    for (const [key, entry] of spotifyOauthStates.entries()) {
      if (entry.expiresAt <= now) {
        spotifyOauthStates.delete(key);
      }
    }

    const state = randomBytes(16).toString('hex');
    const pkce = createSpotifyPkcePair();
    const expiresAt = now + SPOTIFY_OAUTH_STATE_TTL_MS;

    const stateEntry: SpotifyOauthStateEntry = {
      userId,
      clientId,
      redirectUri,
      codeVerifier: pkce.codeVerifier,
      expiresAt
    };
    if (body.clientSecret !== undefined) {
      stateEntry.clientSecret = body.clientSecret;
    }
    if (body.market !== undefined) {
      stateEntry.market = body.market;
    }
    if (body.apiBaseUrl !== undefined) {
      stateEntry.apiBaseUrl = body.apiBaseUrl;
    }
    if (body.accountsBaseUrl !== undefined) {
      stateEntry.accountsBaseUrl = body.accountsBaseUrl;
    }
    spotifyOauthStates.set(state, stateEntry);

    const authUrl = buildSpotifyAuthUrl({
      clientId,
      redirectUri,
      state,
      codeChallenge: pkce.codeChallenge,
      scope: body.scope,
      accountsBaseUrl: body.accountsBaseUrl,
      showDialog: body.showDialog
    });

    return reply.send({
      state,
      authUrl,
      redirectUri,
      expiresAt
    });
  });

  // 处理 Spotify OAuth2 回调：校验一次性 state 与 userId、换取 Token、探活并加密落盘
  app.post('/v1/connections/spotify/oauth/callback', async (request, reply) => {
    const userId = resolveUserId(request, defaultUserId);
    // 首次 await 之前捕获连接代次
    const startEpoch = getPlatformEpoch(userId, 'spotify');
    const body = parseOrThrow(spotifyOauthCallbackRequestSchema.safeParse(request.body));
    const spotifyAdapter = targetAdapters.get('spotify');
    if (!spotifyAdapter) {
      throw new DomainError('TARGET_ADAPTER_UNAVAILABLE', '当前未注册 Spotify 目标适配器');
    }

    const entry = spotifyOauthStates.get(body.state);
    if (!entry || entry.userId !== userId || entry.expiresAt <= Date.now()) {
      if (entry && entry.expiresAt <= Date.now()) {
        spotifyOauthStates.delete(body.state);
      }
      throw new ValidationError('Spotify OAuth state 无效或已过期，请重新发起授权');
    }
    // 一次性消费 state，防止重放
    spotifyOauthStates.delete(body.state);

    const tokenResult = await exchangeSpotifyCode({
      clientId: entry.clientId,
      clientSecret: entry.clientSecret,
      code: body.code,
      redirectUri: entry.redirectUri,
      codeVerifier: entry.codeVerifier,
      accountsBaseUrl: entry.accountsBaseUrl,
      fetchImpl: deps.spotifyOauthFetch
    });

    if (!tokenResult.refreshToken) {
      throw new DomainError('UPSTREAM_ERROR', 'Spotify 授权响应未返回 refresh_token');
    }

    if (!isPlatformEpochUnchanged(userId, 'spotify', startEpoch)) {
      return sendError(
        reply,
        409,
        'CONFLICT',
        'Spotify 连接状态已变更（已断开或重新绑定），本次授权未保存'
      );
    }

    const serializedCredentials = serializeSpotifyCredentials({
      clientId: entry.clientId,
      clientSecret: entry.clientSecret,
      accessToken: tokenResult.accessToken,
      refreshToken: tokenResult.refreshToken,
      expiresAt: tokenResult.expiresAt,
      market: entry.market,
      apiBaseUrl: entry.apiBaseUrl,
      accountsBaseUrl: entry.accountsBaseUrl
    });

    const now = Date.now();
    const existing = deps.vaultStore.getAccount(userId, 'spotify');
    const probeAccount: DecryptedPlatformAccount = {
      id: existing?.id ?? 'probe',
      userId,
      platform: 'spotify',
      status: existing?.status ?? 'disconnected',
      credentials: serializedCredentials,
      cursor: existing?.cursor ?? null,
      lastVerifiedAt: existing?.lastVerifiedAt ?? null,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now
    };

    let credentialsToSave = serializedCredentials;
    const checkResult =
      spotifyAdapter instanceof SpotifyTargetAdapter
        ? await spotifyAdapter.checkAuthWithRefresh(probeAccount)
        : await spotifyAdapter.checkAuth(probeAccount);
    if (!checkResult.valid) {
      return sendError(
        reply,
        401,
        'AUTH_EXPIRED',
        'Spotify 授权验证未通过，请重新发起授权'
      );
    }
    if (!isPlatformEpochUnchanged(userId, 'spotify', startEpoch)) {
      return sendError(
        reply,
        409,
        'CONFLICT',
        'Spotify 连接状态已变更（已断开或重新绑定），本次授权未保存'
      );
    }
    if (
      'updatedCredentials' in checkResult &&
      typeof checkResult.updatedCredentials === 'string'
    ) {
      credentialsToSave = checkResult.updatedCredentials;
    }
    const verifiedAt = Date.now();
    const oauthIdentity = computeTargetAccountIdentity(
      'spotify',
      credentialsToSave,
      checkResult
    );
    const saved = saveTargetAccountBinding(
      {
        id: existing?.id,
        userId,
        platform: 'spotify',
        status: 'connected',
        plaintextCredentials: withPlatformAccountIdentity(credentialsToSave, oauthIdentity),
        cursor: existing?.cursor ?? null,
        lastVerifiedAt: verifiedAt,
        now: verifiedAt
      },
      shouldRotateTargetBindingId(existing, oauthIdentity)
    );
    bumpPlatformEpoch(userId, 'spotify');
    if (spotifyAdapter instanceof SpotifyTargetAdapter) {
      spotifyAdapter.invalidateAccountCache(userId, saved.id);
    }

    return reply.send({
      connection: toPublicConnection(saved),
      accountLabel: checkResult.accountLabel,
      market: entry.market ?? null
    });
  });

  // 直接导入已获取的 Spotify OAuth 凭据并校验加密落盘（响应绝不回显任何 Token/Secret）
  app.post('/v1/connections/spotify', async (request, reply) => {
    const userId = resolveUserId(request, defaultUserId);
    // 首次 await 之前捕获连接代次
    const startEpoch = getPlatformEpoch(userId, 'spotify');
    const body = parseOrThrow(spotifyConnectRequestSchema.safeParse(request.body));
    const spotifyAdapter = targetAdapters.get('spotify');
    if (!spotifyAdapter) {
      throw new DomainError('TARGET_ADAPTER_UNAVAILABLE', '当前未注册 Spotify 目标适配器');
    }

    let accessToken = body.accessToken;
    let refreshToken = body.refreshToken;
    let expiresAt = body.expiresAt;

    if (expiresAt <= Date.now() + DEFAULT_SPOTIFY_REFRESH_LEEWAY_MS) {
      const refreshed = await refreshSpotifyToken({
        clientId: body.clientId,
        clientSecret: body.clientSecret,
        refreshToken,
        accountsBaseUrl: body.accountsBaseUrl,
        fetchImpl: deps.spotifyOauthFetch
      });
      accessToken = refreshed.accessToken;
      refreshToken = refreshed.refreshToken ?? refreshToken;
      expiresAt = refreshed.expiresAt;
    }

    const serializedCredentials = serializeSpotifyCredentials({
      clientId: body.clientId,
      clientSecret: body.clientSecret,
      accessToken,
      refreshToken,
      expiresAt,
      market: body.market,
      apiBaseUrl: body.apiBaseUrl,
      accountsBaseUrl: body.accountsBaseUrl
    });

    const now = Date.now();
    const existing = deps.vaultStore.getAccount(userId, 'spotify');
    // 首次直连探活统一使用 'probe' 作为 id，确保探活期间若触发 401 自动刷新能把轮换后的新凭据交回本路由落盘
    const probeAccount: DecryptedPlatformAccount = {
      id: 'probe',
      userId,
      platform: 'spotify',
      status: existing?.status ?? 'disconnected',
      credentials: serializedCredentials,
      cursor: existing?.cursor ?? null,
      lastVerifiedAt: existing?.lastVerifiedAt ?? null,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now
    };

    let credentialsToSave = serializedCredentials;
    const checkResult =
      spotifyAdapter instanceof SpotifyTargetAdapter
        ? await spotifyAdapter.checkAuthWithRefresh(probeAccount)
        : await spotifyAdapter.checkAuth(probeAccount);
    if (!checkResult.valid) {
      return sendError(
        reply,
        401,
        'AUTH_EXPIRED',
        'Spotify 授权验证未通过，请检查凭据是否有效'
      );
    }
    if (!isPlatformEpochUnchanged(userId, 'spotify', startEpoch)) {
      return sendError(
        reply,
        409,
        'CONFLICT',
        'Spotify 连接状态已变更（已断开或重新绑定），本次连接未保存'
      );
    }
    if (
      'updatedCredentials' in checkResult &&
      typeof checkResult.updatedCredentials === 'string'
    ) {
      credentialsToSave = checkResult.updatedCredentials;
    }
    const verifiedAt = Date.now();
    const saved = saveTargetAccountBinding(
      {
        id: existing?.id,
        userId,
        platform: 'spotify',
        status: 'connected',
        plaintextCredentials: withPlatformAccountIdentity(
          credentialsToSave,
          computeTargetAccountIdentity('spotify', credentialsToSave, checkResult)
        ),
        cursor: existing?.cursor ?? null,
        lastVerifiedAt: verifiedAt,
        now: verifiedAt
      },
      shouldRotateTargetBindingId(
        existing,
        computeTargetAccountIdentity('spotify', credentialsToSave, checkResult)
      )
    );
    bumpPlatformEpoch(userId, 'spotify');
    if (spotifyAdapter instanceof SpotifyTargetAdapter) {
      spotifyAdapter.invalidateAccountCache(userId, saved.id);
    }

    return reply.send({
      connection: toPublicConnection(saved),
      accountLabel: checkResult.accountLabel,
      market: body.market ?? null
    });
  });

  // 重测已保存的 Spotify 凭据健康状态（乐观版本防迟到 verify 回滚新凭据，同时区分自身刷新与外部重连）
  app.post('/v1/connections/spotify/verify', async (request, reply) => {
    const userId = resolveUserId(request, defaultUserId);
    const account = deps.vaultStore.getAccount(userId, 'spotify');
    if (!account) {
      throw new NotFoundError('Spotify 账号未连接');
    }

    const spotifyAdapter = targetAdapters.get('spotify');
    if (!spotifyAdapter) {
      throw new DomainError('TARGET_ADAPTER_UNAVAILABLE', '当前未注册 Spotify 目标适配器');
    }

    const snapshotId = account.id;
    const snapshotUpdatedAt = account.updatedAt;
    const snapshotCredentials = account.credentials;
    const startEpoch = getPlatformEpoch(userId, 'spotify');

    let valid = false;
    let accountLabel: string | null = null;
    let selfRefreshedCredentials: string | undefined;
    try {
      const checkResult =
        spotifyAdapter instanceof SpotifyTargetAdapter
          ? await spotifyAdapter.checkAuthWithRefresh(account)
          : await spotifyAdapter.checkAuth(account);
      valid = checkResult.valid;
      accountLabel = checkResult.accountLabel;
      if (
        'updatedCredentials' in checkResult &&
        typeof checkResult.updatedCredentials === 'string'
      ) {
        selfRefreshedCredentials = checkResult.updatedCredentials;
      }
    } catch (error) {
      if (!(error instanceof AuthExpiredError)) {
        throw error;
      }
      valid = false;
    }

    const latest = deps.vaultStore.getAccount(userId, 'spotify');
    if (!latest || !isPlatformEpochUnchanged(userId, 'spotify', startEpoch)) {
      return reply.send({
        valid: latest?.status === 'connected',
        stale: true,
        accountLabel: null,
        reason: '账号状态已变更，已忽略过期的校验结果',
        connection: latest ? toPublicConnection(latest) : null
      });
    }

    const matchesOriginalSnapshot =
      latest.id === snapshotId &&
      latest.updatedAt === snapshotUpdatedAt &&
      latest.credentials === snapshotCredentials;
    const matchesSelfRefresh =
      selfRefreshedCredentials !== undefined &&
      latest.id === snapshotId &&
      latest.credentials === selfRefreshedCredentials;

    // 仅当既非原始快照、也非本次 verify 自身触发的刷新结果时，才视为并发重连并放弃写回
    if (!matchesOriginalSnapshot && !matchesSelfRefresh) {
      return reply.send({
        valid: latest.status === 'connected',
        stale: true,
        accountLabel,
        connection: toPublicConnection(latest)
      });
    }

    const now = Date.now();
    const updated = deps.vaultStore.saveAccount({
      id: latest.id,
      userId: latest.userId,
      platform: latest.platform,
      status: valid ? 'connected' : 'expired',
      plaintextCredentials: latest.credentials,
      cursor: latest.cursor,
      lastVerifiedAt: valid ? now : latest.lastVerifiedAt,
      now
    });

    if (!valid) {
      return reply.send({
        valid: false,
        accountLabel: null,
        reason: 'Spotify 授权已过期，请重新连接',
        connection: toPublicConnection(updated)
      });
    }

    return reply.send({
      valid: true,
      accountLabel,
      connection: toPublicConnection(updated)
    });
  });

  // 手动立即同步触发
  app.post('/v1/sync/run', async (request, reply) => {
    const userId = resolveUserId(request, defaultUserId);
    const body = parseOrThrow(syncRunRequestSchema.safeParse(request.body ?? {}));

    const candidateSources = body.sourcePlatform
      ? (() => {
          const adapter = sourceAdapters.get(body.sourcePlatform);
          return adapter ? [adapter] : [];
        })()
      : Array.from(sourceAdapters.values());

    if (candidateSources.length === 0) {
      return reply.send({
        status: 'no_sources_registered',
        message: '当前未注册可用的源平台适配器，请通过 /v1/vault/ingest 上报或待接入源适配器',
        batches: []
      });
    }

    let targetPlatforms: PlatformId[];
    if (body.targetPlatform) {
      const targetPlatform = body.targetPlatform;
      // 显式指定目标时，在拉取任何源平台数据前先校验目标账户处于 connected 状态，确保 0 源拉取、0 目标调用、0 事件
      const targetAccount = deps.vaultStore.getAccount(userId, targetPlatform);
      if (!targetAccount) {
        throw new NotFoundError(`目标平台账号未连接: ${targetPlatform}`);
      }
      if (targetAccount.status === 'expired') {
        throw new AuthExpiredError(targetPlatform, '目标平台授权已过期，请重新连接');
      }
      if (targetAccount.status !== 'connected') {
        throw new DomainError(
          'ACCOUNT_NOT_CONNECTED',
          `目标平台账号当前状态为 ${targetAccount.status}，请先完成连接验证`
        );
      }
      targetPlatforms = [targetPlatform];
    } else {
      targetPlatforms = resolveConnectedTargetPlatforms(userId);
      if (targetPlatforms.length === 0) {
        throw new NotFoundError('当前未连接任何可用的目标平台，请先连接 Apple Music 或 Spotify');
      }
    }

    const batches = [];
    const rateLimitedTargets: PlatformId[] = [];
    const transientFailedTargets: PlatformId[] = [];
    let firstRateLimitedError: RateLimitedError | null = null;
    let anyHasMore = false;
    let aborted = false;
    let lastNextCursor: string | null = null;
    for (const sourceAdapter of candidateSources) {
      let account = deps.vaultStore.getAccount(userId, sourceAdapter.id);
      if (!account || account.status !== 'connected') {
        continue;
      }

      let cursor = account.cursor;
      for (let pageIndex = 0; pageIndex < MAX_SYNC_PAGES_PER_RUN; pageIndex += 1) {
        // 拉取前记录本页起始已有的 expired 目标与计划投递集合：
        // 拉取期间重连的目标本轮无法投递，必须冻结游标留待下一轮补投
        const expiredTargetsBeforeFetch = resolveBoundExpiredTargetPlatforms(userId);
        const hadExpiredTargetBeforeFetch = expiredTargetsBeforeFetch.length > 0;
        const plannedTargetPlatforms = Array.from(
          new Set<PlatformId>([...targetPlatforms, ...expiredTargetsBeforeFetch])
        );

        const page = await sourceAdapter.fetchLikesSince(account, cursor);
        // 上游返回时可能已经换绑或推进进度，旧批次不能进入入库与投递流水线。
        const current = deps.vaultStore.getAccount(userId, sourceAdapter.id);
        if (!sameSourceVersion(account, current)) {
          aborted = true;
          lastNextCursor = current?.cursor ?? null;
          break;
        }
        let anyTargetBlocked = false;
        let sourceChangedMidPage = false;
        const deliveredTargetPlatforms = new Set<PlatformId>();
        const deliveryAttempted = page.items.length > 0;
        for (const targetPlatform of targetPlatforms) {
          let batchResult;
          try {
            batchResult = await deps.syncPipeline.ingestAndSync(userId, page.items, {
              sourceSnapshot: account,
              targetPlatform,
              dryRun: body.dryRun,
              allowAgentFallback: body.allowAgentFallback,
              maxAgentTurns: body.maxAgentTurns
            });
          } catch (error) {
            if (error instanceof SourceChangedError) {
              sourceChangedMidPage = true;
              lastNextCursor = deps.vaultStore.getAccount(userId, sourceAdapter.id)?.cursor ?? null;
              break;
            }
            if (error instanceof AuthExpiredError) {
              // 目标边界单独处理：仅标记该目标 expired 并冻结源游标，继续向其余健康目标投递
              markTargetExpiredConditionally(userId, targetPlatform);
              anyTargetBlocked = true;
              continue;
            }
            if (error instanceof RateLimitedError) {
              // 单目标限流：跳过并继续投递其余健康目标，随后冻结源游标
              rateLimitedTargets.push(targetPlatform);
              if (!firstRateLimitedError) {
                firstRateLimitedError = error;
              }
              anyTargetBlocked = true;
              continue;
            }
            if (isTargetTransientError(error)) {
              // 单目标瞬态不可用：绝不标 expired，跳过并继续投递其余健康目标，随后冻结源游标
              transientFailedTargets.push(targetPlatform);
              anyTargetBlocked = true;
              continue;
            }
            if (error instanceof TargetChangedError || error instanceof NotFoundError) {
              // 目标在投递期间被断开或换绑：零写入丢弃，冻结源游标
              anyTargetBlocked = true;
              continue;
            }
            throw error;
          }
          batches.push(batchResult);
          if (batchResult.abortedByAuthExpired || batchResult.abortedByTargetChanged) {
            // 单目标授权失效/绑定变更仅冻结源游标，仍继续向其余已连接目标投递
            anyTargetBlocked = true;
          } else {
            deliveredTargetPlatforms.add(targetPlatform);
          }
        }

        if (sourceChangedMidPage) {
          aborted = true;
          break;
        }

        if (
          deliveryAttempted &&
          deliveredTargetPlatforms.size === 0 &&
          targetPlatforms.length > 0 &&
          rateLimitedTargets.length >= targetPlatforms.length &&
          firstRateLimitedError !== null
        ) {
          throw firstRateLimitedError;
        }

        // 起始已有 expired 目标（拉取期间可能已重连但本轮未投递）、本页计划目标未全部投递、
        // 仍绑定的 expired 目标、或任一目标本轮熔断时，严禁推进游标并终止后续源拉取
        const undeliveredTargetPlatforms = deliveryAttempted
          ? plannedTargetPlatforms.filter((platform) => !deliveredTargetPlatforms.has(platform))
          : [];
        if (
          anyTargetBlocked ||
          hadExpiredTargetBeforeFetch ||
          undeliveredTargetPlatforms.length > 0 ||
          resolveBoundExpiredTargetPlatforms(userId).length > 0
        ) {
          anyHasMore = true;
          aborted = true;
          lastNextCursor = cursor;
          break;
        }

        if (!body.dryRun && page.nextCursor !== null) {
          // 写回游标前重读当前账户快照，防止并发换绑时旧同步覆盖新账号凭据
          const latest = deps.vaultStore.getAccount(userId, sourceAdapter.id);
          if (!latest || !sameSourceVersion(account, latest)) {
            aborted = true;
            lastNextCursor = latest?.cursor ?? cursor;
            break;
          }

          const credentials: string = page.credentialsForStorage?.() ?? latest.credentials;
          const updated = deps.vaultStore.saveAccount({
            id: latest.id,
            userId: latest.userId,
            platform: latest.platform,
            status: latest.status,
            plaintextCredentials: credentials,
            cursor: page.nextCursor,
            lastVerifiedAt: latest.lastVerifiedAt
          });
          account = { ...latest, credentials, cursor: updated.cursor, updatedAt: updated.updatedAt };
        }

        cursor = page.nextCursor;
        lastNextCursor = page.nextCursor;

        if (!page.hasMore || page.nextCursor === null) {
          break;
        }
        if (pageIndex === MAX_SYNC_PAGES_PER_RUN - 1) {
          anyHasMore = true;
        }
      }

      if (aborted) {
        break;
      }
    }

    if (!body.dryRun) {
      deps.syncScheduler?.notifyManualSync(body.sourcePlatform);
    }

    return reply.send({
      status: aborted
        ? 'aborted'
        : batches.length > 0
          ? 'completed'
          : 'no_connected_sources',
      aborted,
      hasMore: anyHasMore,
      nextCursor: lastNextCursor,
      ...(rateLimitedTargets.length > 0
        ? { rateLimitedTargets: Array.from(new Set(rateLimitedTargets)) }
        : {}),
      ...(transientFailedTargets.length > 0
        ? { transientFailedTargets: Array.from(new Set(transientFailedTargets)) }
        : {}),
      batches
    });
  });

  return app;
}
