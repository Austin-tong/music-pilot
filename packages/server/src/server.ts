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
  DEFAULT_NETEASE_BRIDGE_URL,
  NeteaseQrLoginClient,
  NeteaseSourceAdapter,
  normalizeBridgeBaseUrl,
  parseNeteaseCredentials,
  serializeNeteaseCredentials,
  type NeteaseQrLoginSession
} from '../../adapters/netease/src/index.js';
import {
  appleMusicConnectRequestSchema,
  ingestRequestSchema,
  neteaseConnectRequestSchema,
  neteaseImportHistorySchema,
  neteaseQrStartRequestSchema,
  paginationQuerySchema,
  qishuiImportHistorySchema,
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
  neteaseQrClient?: NeteaseQrLoginClient;
  neteaseSourceAdapter?: NeteaseSourceAdapter;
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
  const neteaseQrClient = deps.neteaseQrClient ?? new NeteaseQrLoginClient();
  const registeredNetease = sourceAdapters.get('netease');
  const neteaseSourceAdapter =
    deps.neteaseSourceAdapter ??
    (registeredNetease instanceof NeteaseSourceAdapter
      ? registeredNetease
      : new NeteaseSourceAdapter());
  const neteaseQrSessions = new Map<string, { userId: string; session: NeteaseQrLoginSession }>();
  const neteaseQrPollInFlight = new Map<string, Promise<unknown>>();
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

  // 启动网易云音乐扫码登录会话
  app.post('/v1/connections/netease/qr/start', async (request, reply) => {
    const userId = resolveUserId(request, defaultUserId);
    const body = parseOrThrow(neteaseQrStartRequestSchema.safeParse(request.body ?? {}));
    const existing = deps.vaultStore.getAccount(userId, 'netease');
    const existingBridgeUrl = existing
      ? parseNeteaseCredentials(existing.credentials)?.bridgeBaseUrl
      : undefined;
    const bridgeBaseUrl = body.bridgeBaseUrl ?? existingBridgeUrl ?? DEFAULT_NETEASE_BRIDGE_URL;

    const session = await neteaseQrClient.startQrLogin(bridgeBaseUrl);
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

    const work = (async () => {
      const poll = await neteaseQrClient.pollQrLogin(entry.session);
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

      let identity: { uid: string; nickname: string; bridgeBaseUrl: string };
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
          accountLabel: identity.nickname || identity.uid,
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

      deps.syncScheduler?.resumeSource('netease');

      return {
        status: 'confirmed',
        message: poll.message,
        baselineEstablished,
        accountLabel: identity.nickname || identity.uid,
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
    const body = parseOrThrow(neteaseConnectRequestSchema.safeParse(request.body));
    const bridgeBaseUrl = normalizeBridgeBaseUrl(body.bridgeBaseUrl ?? DEFAULT_NETEASE_BRIDGE_URL);
    const identity = await neteaseSourceAdapter.verifyCookie(body.cookie, bridgeBaseUrl);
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
        cursorToSave = baseline.nextCursor;
        baselineEstablished = true;
      } catch {
        // 基线拉取失败不影响已建立的加密连接，且换绑新 UID 时绝不保留旧游标
      }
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

    deps.syncScheduler?.resumeSource('netease');

    return reply.send({
      connection: toPublicConnection(account),
      accountLabel: identity.nickname || identity.uid,
      baselineEstablished
    });
  });

  // 显式分批导入网易云历史「我喜欢」
  app.post('/v1/connections/netease/import-history', async (request, reply) => {
    const userId = resolveUserId(request, defaultUserId);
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

    const batch = await neteaseSourceAdapter.fetchHistoryBatch(
      account,
      body.page,
      body.pageSize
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
          deps.vaultStore.saveAccount({
            id: account.id,
            userId: account.userId,
            platform: account.platform,
            status: account.status,
            plaintextCredentials: account.credentials,
            cursor: page.nextCursor,
            lastVerifiedAt: account.lastVerifiedAt
          });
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
