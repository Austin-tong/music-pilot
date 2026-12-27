import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import type { ZodError } from 'zod';
import {
  AuthExpiredError,
  ConflictError,
  DomainError,
  EntitlementDeniedError,
  NotFoundError,
  RateLimitedError,
  ValidationError,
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
  parseQishuiCredentials,
  serializeQishuiCredentials,
  type QishuiDeviceIdentity,
  type QrLoginSession
} from '../../adapters/qishui/src/index.js';
import {
  QqMusicSourceAdapter,
  QqQrLoginClient,
  buildQqCookieString,
  extractQqCookieFields,
  normalizeQqUin,
  parseQqCredentials,
  serializeQqCredentials,
  type QqQrLoginSession
} from '../../adapters/qq/src/index.js';
import {
  appleMusicConnectRequestSchema,
  ingestRequestSchema,
  paginationQuerySchema,
  qishuiImportHistorySchema,
  qqConnectRequestSchema,
  qqImportHistorySchema,
  qrSessionIdParamsSchema,
  rebindRequestSchema,
  retryRequestSchema,
  syncRunRequestSchema,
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
  qqQrClient?: QqQrLoginClient;
  qqSourceAdapter?: QqMusicSourceAdapter;
  syncScheduler?: SyncScheduler;
  defaultUserId?: string;
  logger?: boolean;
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
  const qishuiQrClient = deps.qishuiQrClient ?? new QishuiQrLoginClient();
  const registeredQishui = sourceAdapters.get('qishui');
  const qishuiSourceAdapter =
    deps.qishuiSourceAdapter ??
    (registeredQishui instanceof QishuiSourceAdapter ? registeredQishui : new QishuiSourceAdapter());
  const qrSessions = new Map<string, { userId: string; session: QrLoginSession }>();
  const qrPollInFlight = new Map<string, Promise<unknown>>();
  const qqQrClient = deps.qqQrClient ?? new QqQrLoginClient();
  const registeredQq = sourceAdapters.get('qq');
  const qqSourceAdapter =
    deps.qqSourceAdapter ??
    (registeredQq instanceof QqMusicSourceAdapter ? registeredQq : new QqMusicSourceAdapter());
  const qqQrSessions = new Map<string, { userId: string; session: QqQrLoginSession }>();
  const qqQrPollInFlight = new Map<string, Promise<unknown>>();
  const app = Fastify({ logger: deps.logger ?? false });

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
      return sendError(reply, 401, error.code, '目标平台授权已过期，请重新连接');
    }
    if (error instanceof RateLimitedError) {
      return sendError(reply, 429, error.code, '平台请求触发限流，请稍后重试');
    }
    if (error instanceof DomainError) {
      const status =
        error.code === 'ENTITLEMENT_DENIED'
          ? 403
          : error.code === 'TARGET_ADAPTER_UNAVAILABLE'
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

  app.setNotFoundHandler((_request, reply) => {
    return sendError(reply, 404, 'NOT_FOUND', '请求的接口不存在');
  });

  // 健康探活（验证存储连通性）
  app.get('/health', async (request, reply) => {
    const userId = resolveUserId(request, defaultUserId);
    deps.vaultStore.listAccounts(userId);
    return reply.send({
      status: 'ok',
      database: 'connected',
      timestamp: Date.now()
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

  // 平台连接状态（绝不泄露加密或明文凭据）
  app.get('/v1/connections', async (request, reply) => {
    const userId = resolveUserId(request, defaultUserId);
    const accounts = deps.vaultStore.listAccounts(userId).map(toPublicConnection);
    return reply.send({ items: accounts });
  });

  // 启动汽水音乐扫码登录会话
  app.post('/v1/connections/qishui/qr/start', async (request, reply) => {
    const userId = resolveUserId(request, defaultUserId);
    const existing = deps.vaultStore.getAccount(userId, 'qishui');
    const existingDevice: QishuiDeviceIdentity | undefined = existing
      ? parseQishuiCredentials(existing.credentials)?.device
      : undefined;

    const session = await qishuiQrClient.startQrLogin(existingDevice);
    qrSessions.set(session.sessionId, { userId, session });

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
    if (!entry || entry.userId !== userId) {
      throw new NotFoundError('扫码会话不存在或已失效');
    }

    if (qrPollInFlight.has(params.sessionId)) {
      return reply.send({
        status: 'waiting',
        message: '扫码状态确认中，请勿重复轮询',
        retryAfterMs: 1_000,
        cooling: true
      });
    }

    const work = (async () => {
      const poll = await qishuiQrClient.pollQrLogin(entry.session);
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
      if (poll.status === 'cancelled' || poll.status === 'expired' || poll.status === 'failed') {
        qrSessions.delete(params.sessionId);
        return {
          status: poll.status,
          message: poll.message
        };
      }

      // 确认登录成功：加密保存凭据，并立即执行 baseline-only 建立基线游标
      qrSessions.delete(params.sessionId);
      const now = Date.now();
      const plaintextCredentials = serializeQishuiCredentials(poll.credentials);
      let account = deps.vaultStore.saveAccount({
        userId,
        platform: 'qishui',
        status: 'connected',
        plaintextCredentials,
        cursor: null,
        lastVerifiedAt: now,
        now
      });

      let baselineEstablished = false;
      try {
        const decrypted = deps.vaultStore.getAccount(userId, 'qishui');
        if (decrypted) {
          const baseline = await qishuiSourceAdapter.fetchLikesSince(decrypted, null);
          account = deps.vaultStore.saveAccount({
            id: account.id,
            userId,
            platform: 'qishui',
            status: 'connected',
            plaintextCredentials,
            cursor: baseline.nextCursor,
            lastVerifiedAt: now,
            now
          });
          baselineEstablished = true;
        }
      } catch {
        // 基线拉取失败不影响已成功建立的加密连接，后续调度器会继续执行 baseline-only
      }

      deps.syncScheduler?.resumeSource('qishui');

      return {
        status: 'confirmed',
        message: poll.message,
        baselineEstablished,
        account: toPublicConnection(account)
      };
    })();

    qrPollInFlight.set(params.sessionId, work);
    try {
      const responsePayload = await work;
      return reply.send(responsePayload);
    } finally {
      qrPollInFlight.delete(params.sessionId);
    }
  });

  // 显式分批导入汽水历史「我喜欢」
  app.post('/v1/connections/qishui/import-history', async (request, reply) => {
    const userId = resolveUserId(request, defaultUserId);
    const body = parseOrThrow(qishuiImportHistorySchema.safeParse(request.body ?? {}));

    const account = deps.vaultStore.getAccount(userId, 'qishui');
    if (!account) {
      throw new NotFoundError('汽水音乐账号尚未连接');
    }
    if (account.status === 'expired') {
      throw new AuthExpiredError('qishui', '汽水授权已过期，请重新扫码连接');
    }
    if (account.status !== 'connected') {
      throw new DomainError('ACCOUNT_NOT_CONNECTED', '汽水音乐账号当前未处于已连接状态');
    }

    const registeredTargets = deps.syncPipeline.listTargetPlatforms();
    const targetPlatform = body.targetPlatform ?? registeredTargets[0];
    if (!targetPlatform || !registeredTargets.includes(targetPlatform)) {
      return sendError(
        reply,
        503,
        'TARGET_ADAPTER_UNAVAILABLE',
        '当前未注册可用的目标平台适配器，请先完成目标平台接入'
      );
    }

    const batch = await qishuiSourceAdapter.fetchHistoryBatch(
      account,
      body.page,
      body.pageSize,
      body.cursor
    );

    const syncResult =
      batch.items.length > 0
        ? await deps.syncPipeline.ingestAndSync(userId, batch.items, {
            targetPlatform,
            dryRun: body.dryRun,
            allowAgentFallback: body.allowAgentFallback,
            maxAgentTurns: body.maxAgentTurns
          })
        : null;

    return reply.send({
      page: body.page,
      pageSize: body.pageSize,
      importedCount: batch.items.length,
      nextCursor: batch.nextCursor,
      hasMore: batch.hasMore,
      total: batch.total,
      batch: syncResult
    });
  });

  // QQ 音乐直连校验与加密落盘（换绑不同 uin 清空旧游标并立即重建新基线；防覆盖并发新凭据）
  app.post('/v1/connections/qq', async (request, reply) => {
    const userId = resolveUserId(request, defaultUserId);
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

    const prevCreds = latest ? parseQqCredentials(latest.credentials) : null;
    const prevUserId = prevCreds ? normalizeQqUin(prevCreds.platformUserId ?? prevCreds.uin) : null;
    const switchedUser = prevUserId !== null && prevUserId !== uin;
    const keepCursor = latest && !switchedUser ? latest.cursor : null;

    const verifiedAt = Date.now();
    let saved = deps.vaultStore.saveAccount({
      id: latest?.id,
      userId,
      platform: 'qq',
      status: 'connected',
      plaintextCredentials: serializedCredentials,
      cursor: keepCursor,
      lastVerifiedAt: verifiedAt,
      now: verifiedAt
    });

    let baselineEstablished = keepCursor !== null;
    if (!keepCursor) {
      try {
        const decrypted = deps.vaultStore.getAccount(userId, 'qq');
        if (decrypted) {
          const baseline = await qqSourceAdapter.fetchLikesSince(decrypted, null);
          const afterBaseline = deps.vaultStore.getAccount(userId, 'qq');
          if (
            afterBaseline &&
            afterBaseline.id === saved.id &&
            afterBaseline.updatedAt === saved.updatedAt &&
            afterBaseline.credentials === serializedCredentials
          ) {
            saved = deps.vaultStore.saveAccount({
              id: saved.id,
              userId,
              platform: 'qq',
              status: 'connected',
              plaintextCredentials: serializedCredentials,
              cursor: baseline.nextCursor,
              lastVerifiedAt: verifiedAt,
              now: verifiedAt
            });
            baselineEstablished = true;
          }
        }
      } catch {
        // 基线拉取失败不影响已成功建立的加密连接，后续调度器会继续执行 baseline-only
      }
    }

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

  // 显式分批导入 QQ 音乐历史「我喜欢」
  app.post('/v1/connections/qq/import-history', async (request, reply) => {
    const userId = resolveUserId(request, defaultUserId);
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

    const registeredTargets = deps.syncPipeline.listTargetPlatforms();
    const targetPlatform = body.targetPlatform ?? registeredTargets[0];
    if (!targetPlatform || !registeredTargets.includes(targetPlatform)) {
      return sendError(
        reply,
        503,
        'TARGET_ADAPTER_UNAVAILABLE',
        '当前未注册可用的目标平台适配器，请先完成目标平台接入'
      );
    }

    const limit = body.limit ?? body.pageSize;
    const offset = body.offset ?? (body.page - 1) * limit;
    const batch = await qqSourceAdapter.fetchAllLikes(account, { offset, limit });

    const syncResult =
      batch.items.length > 0
        ? await deps.syncPipeline.ingestAndSync(userId, batch.items, {
            targetPlatform,
            dryRun: body.dryRun,
            allowAgentFallback: body.allowAgentFallback,
            maxAgentTurns: body.maxAgentTurns
          })
        : null;

    return reply.send({
      offset: batch.offset,
      limit: batch.limit,
      importedCount: batch.items.length,
      nextCursor: batch.nextCursor,
      hasMore: batch.hasMore,
      total: batch.total,
      batch: syncResult
    });
  });

  // 启动 QQ 音乐 Web 扫码只读登录会话
  app.post('/v1/connections/qq/qr/start', async (request, reply) => {
    const userId = resolveUserId(request, defaultUserId);
    const session = await qqQrClient.startQrLogin();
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

      let baselineEstablished = false;
      try {
        const decrypted = deps.vaultStore.getAccount(userId, 'qq');
        if (decrypted) {
          const baseline = await qqSourceAdapter.fetchLikesSince(decrypted, null);
          const afterBaseline = deps.vaultStore.getAccount(userId, 'qq');
          if (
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

  // Apple Music 凭据校验联通并加密落盘（响应绝不回显任何 Token）
  app.post('/v1/connections/apple-music', async (request, reply) => {
    const userId = resolveUserId(request, defaultUserId);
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
    if (!checkResult.valid) {
      return sendError(
        reply,
        401,
        'AUTH_EXPIRED',
        'Apple Music 授权验证未通过，请检查令牌是否有效'
      );
    }

    const verifiedAt = Date.now();
    const saved = deps.vaultStore.saveAccount({
      id: existing?.id,
      userId,
      platform: 'apple_music',
      status: 'connected',
      plaintextCredentials: serializedCredentials,
      cursor: existing?.cursor ?? null,
      lastVerifiedAt: verifiedAt,
      now: verifiedAt
    });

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
        reason: 'Apple Music 授权已过期，请重新连接',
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

    const targetPlatform =
      body.targetPlatform ?? deps.syncPipeline.listTargetPlatforms()[0] ?? 'apple_music';

    // 在拉取任何源平台数据前先校验目标账户处于 connected 状态，确保 0 源拉取、0 目标调用、0 事件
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

    const batches = [];
    let anyHasMore = false;
    let aborted = false;
    let lastNextCursor: string | null = null;
    for (const sourceAdapter of candidateSources) {
      const account = deps.vaultStore.getAccount(userId, sourceAdapter.id);
      if (!account || account.status !== 'connected') {
        continue;
      }

      let accountSnapshot = {
        id: account.id,
        updatedAt: account.updatedAt,
        credentials: account.credentials
      };
      let cursor = account.cursor;
      for (let pageIndex = 0; pageIndex < MAX_SYNC_PAGES_PER_RUN; pageIndex += 1) {
        const page = await sourceAdapter.fetchLikesSince(account, cursor);
        const batchResult = await deps.syncPipeline.ingestAndSync(userId, page.items, {
          targetPlatform,
          dryRun: body.dryRun,
          allowAgentFallback: body.allowAgentFallback,
          maxAgentTurns: body.maxAgentTurns
        });
        batches.push(batchResult);

        // 发生 AuthExpiredError 熔断时严禁推进游标，并立即终止所有后续源拉取
        if (batchResult.abortedByAuthExpired) {
          anyHasMore = true;
          aborted = true;
          lastNextCursor = cursor;
          break;
        }

        if (!body.dryRun && page.nextCursor !== null) {
          // 写回游标前重读当前账户快照，防止并发换绑时旧同步覆盖新账号凭据
          const latest = deps.vaultStore.getAccount(userId, sourceAdapter.id);
          if (
            !latest ||
            latest.id !== accountSnapshot.id ||
            latest.updatedAt !== accountSnapshot.updatedAt ||
            latest.credentials !== accountSnapshot.credentials
          ) {
            aborted = true;
            lastNextCursor = latest?.cursor ?? cursor;
            break;
          }

          const updated = deps.vaultStore.saveAccount({
            id: latest.id,
            userId: latest.userId,
            platform: latest.platform,
            status: latest.status,
            plaintextCredentials: latest.credentials,
            cursor: page.nextCursor,
            lastVerifiedAt: latest.lastVerifiedAt
          });
          accountSnapshot = {
            id: updated.id,
            updatedAt: updated.updatedAt,
            credentials: latest.credentials
          };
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

    return reply.send({
      status: aborted
        ? 'aborted'
        : batches.length > 0
          ? 'completed'
          : 'no_connected_sources',
      aborted,
      hasMore: anyHasMore,
      nextCursor: lastNextCursor,
      batches
    });
  });

  return app;
}
