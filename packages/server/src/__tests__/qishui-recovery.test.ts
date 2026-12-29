import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AesGcmSecretCipher,
  OpenSourceEntitlementGate,
  SqliteVaultStore,
  SyncPipeline,
  type TargetAdapter,
  type TrackResolver
} from '../../../core/src/index.js';
import {
  QishuiQrLoginClient,
  QishuiSourceAdapter,
  parseBaselineCursor,
  parseQishuiCredentials,
  serializeBaselineCursor,
  serializeQishuiCredentials
} from '../../../adapters/qishui/src/index.js';
import { createServer } from '../server.js';

interface ErrorEnvelope {
  error: {
    code: string;
    message: string;
    recoveryToken?: string;
  };
}

interface QishuiConnectResponse {
  connection: {
    status: string;
  };
  recoveryStrategy: string | null;
  baselineEstablished: boolean;
}

interface QrStartBody {
  sessionId: string;
}

function deferred() {
  let release!: () => void;
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { wait, release };
}

function likesResponse(ids: string[], nextCursor?: string) {
  return Response.json({
    status_code: 0,
    has_more: Boolean(nextCursor),
    next_cursor: nextCursor,
    mixed_collections: ids.map((id) => ({
      playable: { id, name: `Song ${id}`, artist: '测试歌手' }
    }))
  });
}

function meResponse(userId: string, nickname: string) {
  return Response.json({
    status_code: 0,
    my_info: {
      id: userId,
      nickname
    }
  });
}

function createFixture(options?: {
  legacySession?: string;
  legacyCursor?: string;
  authPassword?: string;
}) {
  const userId = 'local-user';
  const targetPlatform = 'apple_music';
  const cipher = AesGcmSecretCipher.fromBase64Key(Buffer.alloc(32, 9).toString('base64'));
  const vaultStore = new SqliteVaultStore({
    dbPath: ':memory:',
    cipher
  });

  const legacySession = options?.legacySession ?? 'legacy_expired_sess_secret';
  const legacyCursor = options?.legacyCursor ?? JSON.stringify({
    mode: 'baseline',
    anchorTrackId: 'OLD_ANCHOR',
    anchorTrackIds: ['OLD_ANCHOR'],
    serverCursor: null,
    establishedAt: Date.now(),
    scan: {
      next: 'resume-cursor-1',
      head: ['HEAD_1'],
      recentIds: ['HEAD_1'],
      recentCursors: ['resume-cursor-1'],
      checkpoint: 'resume-cursor-1',
      distance: 1,
      interval: 1
    }
  });

  vaultStore.saveAccount({
    userId,
    platform: 'qishui',
    status: 'expired',
    cursor: legacyCursor,
    plaintextCredentials: serializeQishuiCredentials({
      sessionId: legacySession,
      cookie: `sessionid=${legacySession}`,
      device: { deviceId: '100', installId: '200', aid: '386088' }
    })
  });

  vaultStore.saveAccount({
    userId,
    platform: targetPlatform,
    status: 'connected',
    plaintextCredentials: '{}'
  });

  const writes: string[] = [];
  const resolveHook = vi.fn(async (_id: string) => {});
  const fetchLikesHook = vi.fn(
    (session: string, cursor: string | null): Promise<Response> => {
      if (session === 'new_sess_secret') {
        if (!cursor) {
          return Promise.resolve(likesResponse(['NEW_BASE_1', 'HIST_1', 'HIST_2']));
        }
        return Promise.resolve(likesResponse(['DELTA_NEW', 'OLD_ANCHOR']));
      }
      return Promise.resolve(likesResponse(['OLD_1', 'OLD_ANCHOR']));
    }
  );

  const fetchMeHook = vi.fn((session: string): Promise<Response> => {
    if (session === legacySession) {
      return Promise.resolve(new Response(null, { status: 401 }));
    }
    if (session === 'new_sess_secret') {
      return Promise.resolve(meResponse('qs-uid-998877', '新汽水用户'));
    }
    if (session === 'invalid_sess_secret') {
      return Promise.resolve(new Response(null, { status: 401 }));
    }
    return Promise.resolve(meResponse('qs-uid-other', '其他用户'));
  });

  const qishuiSourceAdapter = new QishuiSourceAdapter({
    fetchImpl: (input, init) => {
      const req = input instanceof Request ? input : new Request(String(input), init);
      const url = new URL(req.url);
      const cookie = req.headers.get('cookie') ?? '';
      const sessionMatch = /sessionid=([^;]+)/.exec(cookie);
      const session = sessionMatch?.[1] ?? '';

      if (url.pathname.endsWith('/me')) {
        return fetchMeHook(session);
      }
      if (url.pathname.includes('collection')) {
        return fetchLikesHook(session, url.searchParams.get('cursor'));
      }
      return fetchMeHook(session);
    }
  });

  const qrPollHook = vi.fn();
  const qishuiQrClient = new QishuiQrLoginClient();
  vi.spyOn(qishuiQrClient, 'startQrLogin').mockResolvedValue({
    sessionId: 'qr-sess-1',
    token: 'qr-token-1',
    qrUrl: 'https://example.test/qr',
    qrImageDataUrl: 'data:image/png;base64,AAAA',
    isFrontier: false,
    createdAt: Date.now(),
    expiresAt: Date.now() + 120_000,
    lastPolledAt: 0,
    cooldownUntil: 0,
    device: { deviceId: '100', installId: '200', aid: '386088' },
    jar: new Map()
  });
  vi.spyOn(qishuiQrClient, 'pollQrLogin').mockImplementation(qrPollHook);

  const trackResolver: TrackResolver = {
    async resolve(item) {
      await resolveHook(item.platformTrackId);
      const canonical = {
        title: item.title,
        artist: item.artist,
        album: null,
        releaseYear: null,
        isrc: null,
        variantKind: 'original' as const
      };
      return {
        kind: 'matched',
        resolutionStage: 'deterministic',
        sourceVariantKind: 'original',
        canonical,
        targetTrack: {
          ...canonical,
          platform: targetPlatform,
          catalogTrackId: `am-${item.platformTrackId}`,
          url: null
        },
        reason: '测试直配',
        usage: {
          modelProvider: null,
          modelId: null,
          inputTokens: 0,
          outputTokens: 0,
          latencyMs: 1
        }
      };
    }
  };

  const targetAdapter: TargetAdapter = {
    id: targetPlatform,
    checkAuth: vi.fn(),
    searchCatalog: vi.fn(),
    addToLibrary: (_account, catalogTrackId) => {
      writes.push(catalogTrackId);
      return Promise.resolve({ added: true, alreadyPresent: false, catalogTrackId });
    }
  };

  const syncPipeline = new SyncPipeline({
    vaultStore,
    trackResolver,
    entitlementGate: new OpenSourceEntitlementGate(),
    targetAdapters: { apple_music: targetAdapter }
  });

  const app = createServer({
    vaultStore,
    syncPipeline,
    sourceAdapters: { qishui: qishuiSourceAdapter },
    qishuiSourceAdapter,
    qishuiQrClient,
    defaultUserId: userId,
    ...(options?.authPassword ? { auth: { adminPassword: options.authPassword } } : {})
  });

  return {
    app,
    vaultStore,
    userId,
    legacySession,
    legacyCursor,
    writes,
    resolveHook,
    fetchLikesHook,
    fetchMeHook,
    qrPollHook,
    async close() {
      await app.close();
      vaultStore.close();
    }
  };
}

describe('汽水旧版无 ID 且已失效绑定 409 恢复与断开连接', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('手动 Cookie 触发 409 保留旧绑定；reset_baseline 重建基线、零历史倒灌并补齐加密账号 ID', async () => {
    const f = createFixture();
    try {
      const conflictRes = await f.app.inject({
        method: 'POST',
        url: '/v1/connections/qishui',
        payload: { cookie: 'sessionid=new_sess_secret' }
      });
      expect(conflictRes.statusCode).toBe(409);
      const conflictBody = conflictRes.json<ErrorEnvelope>();
      expect(conflictBody.error.code).toBe('ACCOUNT_IDENTITY_UNVERIFIED');
      expect(conflictRes.body).not.toContain('new_sess_secret');
      expect(conflictRes.body).not.toContain(f.legacySession);
      expect(conflictRes.body).not.toContain('qs-uid-998877');

      // 冲突期间旧绑定和游标必须完好保留
      const before = f.vaultStore.getAccount(f.userId, 'qishui');
      expect(before?.status).toBe('expired');
      expect(before?.cursor).toBe(f.legacyCursor);
      expect(parseQishuiCredentials(before?.credentials ?? '')?.platformUserId).toBeUndefined();

      // 用户显式选择 reset_baseline
      const resetRes = await f.app.inject({
        method: 'POST',
        url: '/v1/connections/qishui',
        payload: {
          cookie: 'sessionid=new_sess_secret',
          recoveryStrategy: 'reset_baseline'
        }
      });
      expect(resetRes.statusCode).toBe(200);
      expect(resetRes.body).not.toContain('new_sess_secret');
      expect(resetRes.body).not.toContain('qs-uid-998877');
      const resetBody = resetRes.json<QishuiConnectResponse>();
      expect(resetBody.recoveryStrategy).toBe('reset_baseline');
      expect(resetBody.baselineEstablished).toBe(true);
      expect(resetBody.connection.status).toBe('connected');

      // 验证落盘加密凭据已补齐 platformUserId，且旧续扫进度被清理为新基线
      const after = f.vaultStore.getAccount(f.userId, 'qishui');
      const parsedAfter = parseQishuiCredentials(after?.credentials ?? '');
      expect(parsedAfter?.platformUserId).toBe('qs-uid-998877');
      const parsedCursor = parseBaselineCursor(after?.cursor ?? null);
      expect(parsedCursor?.anchorTrackId).toBe('NEW_BASE_1');
      expect(parsedCursor?.scan).toBeUndefined();

      // 零历史倒灌：未写入任何歌曲或同步事件
      expect(f.writes).toEqual([]);
      expect(f.vaultStore.queryTracks({ userId: f.userId }).total).toBe(0);

      // 非冲突状态下严禁误用 recoveryStrategy
      const misuseRes = await f.app.inject({
        method: 'POST',
        url: '/v1/connections/qishui',
        payload: {
          cookie: 'sessionid=new_sess_secret',
          recoveryStrategy: 'reset_baseline'
        }
      });
      expect(misuseRes.statusCode).toBe(409);

      // 无效凭证仍返回 401
      const invalidRes = await f.app.inject({
        method: 'POST',
        url: '/v1/connections/qishui',
        payload: {
          cookie: 'sessionid=invalid_sess_secret',
          recoveryStrategy: 'reset_baseline'
        }
      });
      expect(invalidRes.statusCode).toBe(401);
    } finally {
      await f.close();
    }
  });

  it('手动 Cookie reset_baseline 在基线拉取失败时不破坏旧绑定（原子落库）', async () => {
    const f = createFixture();
    f.fetchLikesHook.mockResolvedValueOnce(new Response(null, { status: 500 }));
    try {
      const res = await f.app.inject({
        method: 'POST',
        url: '/v1/connections/qishui',
        payload: {
          cookie: 'sessionid=new_sess_secret',
          recoveryStrategy: 'reset_baseline'
        }
      });
      expect(res.statusCode).toBe(502);

      const after = f.vaultStore.getAccount(f.userId, 'qishui');
      expect(after?.status).toBe('expired');
      expect(after?.cursor).toBe(f.legacyCursor);
      expect(parseQishuiCredentials(after?.credentials ?? '')?.sessionId).toBe(f.legacySession);
    } finally {
      await f.close();
    }
  });

  it('手动 Cookie keep_progress 保留原游标并补齐加密账号 ID，后续增量精确补漏', async () => {
    const f = createFixture();
    try {
      const res = await f.app.inject({
        method: 'POST',
        url: '/v1/connections/qishui',
        payload: {
          cookie: 'sessionid=new_sess_secret',
          recoveryStrategy: 'keep_progress'
        }
      });
      expect(res.statusCode).toBe(200);
      expect(res.body).not.toContain('new_sess_secret');
      expect(res.body).not.toContain('qs-uid-998877');

      const after = f.vaultStore.getAccount(f.userId, 'qishui');
      expect(after?.status).toBe('connected');
      expect(after?.cursor).toBe(f.legacyCursor);
      expect(parseQishuiCredentials(after?.credentials ?? '')?.platformUserId).toBe('qs-uid-998877');

      // 后续同步精确从原锚点补漏新红心 DELTA_NEW
      f.fetchLikesHook.mockResolvedValueOnce(likesResponse(['DELTA_NEW', 'OLD_ANCHOR']));
      const syncRes = await f.app.inject({
        method: 'POST',
        url: '/v1/sync/run',
        payload: { targetPlatform: 'apple_music' }
      });
      expect(syncRes.statusCode).toBe(200);
      expect(f.writes).toEqual(['am-DELTA_NEW']);
      expect(f.vaultStore.queryTracks({ userId: f.userId }).total).toBe(1);
    } finally {
      await f.close();
    }
  });

  it('扫码 409 返回短期一次性不透明令牌：reset_baseline 与 keep_progress 均免二次扫码，过期/重放被拒', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const f = createFixture();
    try {
      f.qrPollHook.mockResolvedValueOnce({
        status: 'confirmed',
        message: 'ok',
        credentials: {
          sessionId: 'new_sess_secret',
          cookie: 'sessionid=new_sess_secret',
          device: { deviceId: '100', installId: '200', aid: '386088' },
          expiresAt: null
        }
      });

      const startRes = await f.app.inject({ method: 'POST', url: '/v1/connections/qishui/qr/start' });
      const { sessionId } = startRes.json<QrStartBody>();

      const pollRes = await f.app.inject({
        method: 'GET',
        url: `/v1/connections/qishui/qr/${sessionId}`
      });
      expect(pollRes.statusCode).toBe(409);
      const pollBody = pollRes.json<ErrorEnvelope>();
      expect(pollBody.error.code).toBe('ACCOUNT_IDENTITY_UNVERIFIED');
      const token = pollBody.error.recoveryToken ?? '';
      expect(typeof token).toBe('string');
      expect(token.length).toBeGreaterThanOrEqual(24);
      // 绝不泄露凭据或账号 ID
      expect(pollRes.body).not.toContain('new_sess_secret');
      expect(pollRes.body).not.toContain(f.legacySession);
      expect(pollRes.body).not.toContain('qs-uid-998877');

      // 使用令牌执行 reset_baseline
      const recoverRes = await f.app.inject({
        method: 'POST',
        url: '/v1/connections/qishui',
        payload: {
          recoveryToken: token,
          recoveryStrategy: 'reset_baseline'
        }
      });
      expect(recoverRes.statusCode).toBe(200);
      const after = f.vaultStore.getAccount(f.userId, 'qishui');
      expect(parseQishuiCredentials(after?.credentials ?? '')?.platformUserId).toBe('qs-uid-998877');
      expect(parseBaselineCursor(after?.cursor ?? null)?.anchorTrackId).toBe('NEW_BASE_1');

      // 重放同一令牌必须被拒且不破坏新绑定
      const replayRes = await f.app.inject({
        method: 'POST',
        url: '/v1/connections/qishui',
        payload: {
          recoveryToken: token,
          recoveryStrategy: 'keep_progress'
        }
      });
      expect(replayRes.statusCode).toBe(409);
      expect(replayRes.json<ErrorEnvelope>().error.message).toBe('本次登录确认已失效，请重新扫码或重新点击保存');
      expect(parseBaselineCursor(f.vaultStore.getAccount(f.userId, 'qishui')?.cursor ?? null)?.anchorTrackId).toBe(
        'NEW_BASE_1'
      );

      // 不存在的令牌被拒
      const unknownRes = await f.app.inject({
        method: 'POST',
        url: '/v1/connections/qishui',
        payload: {
          recoveryToken: 'non-existent-token',
          recoveryStrategy: 'reset_baseline'
        }
      });
      expect(unknownRes.statusCode).toBe(409);
      expect(unknownRes.json<ErrorEnvelope>().error.message).toBe('本次登录确认已失效，请重新扫码或重新点击保存');
    } finally {
      await f.close();
    }

    // 单独验证过期令牌（> 5 分钟）与 keep_progress 路径
    const f2 = createFixture();
    try {
      f2.qrPollHook.mockResolvedValueOnce({
        status: 'confirmed',
        message: 'ok',
        credentials: {
          sessionId: 'new_sess_secret',
          cookie: 'sessionid=new_sess_secret',
          device: { deviceId: '100', installId: '200', aid: '386088' },
          expiresAt: null
        }
      });
      const startRes = await f2.app.inject({ method: 'POST', url: '/v1/connections/qishui/qr/start' });
      const { sessionId } = startRes.json<QrStartBody>();
      const pollRes = await f2.app.inject({
        method: 'GET',
        url: `/v1/connections/qishui/qr/${sessionId}`
      });
      const expiredToken = pollRes.json<ErrorEnvelope>().error.recoveryToken ?? '';
      vi.advanceTimersByTime(5 * 60_000 + 1_000);

      const expiredRes = await f2.app.inject({
        method: 'POST',
        url: '/v1/connections/qishui',
        payload: {
          recoveryToken: expiredToken,
          recoveryStrategy: 'keep_progress'
        }
      });
      expect(expiredRes.statusCode).toBe(409);
      expect(expiredRes.json<ErrorEnvelope>().error.message).toBe('本次登录确认已失效，请重新扫码或重新点击保存');
      expect(f2.vaultStore.getAccount(f2.userId, 'qishui')?.status).toBe('expired');

      // 再扫码一次并通过 keep_progress 一次完成
      f2.qrPollHook.mockResolvedValueOnce({
        status: 'confirmed',
        message: 'ok',
        credentials: {
          sessionId: 'new_sess_secret',
          cookie: 'sessionid=new_sess_secret',
          device: { deviceId: '100', installId: '200', aid: '386088' },
          expiresAt: null
        }
      });
      const startRes2 = await f2.app.inject({ method: 'POST', url: '/v1/connections/qishui/qr/start' });
      const pollRes2 = await f2.app.inject({
        method: 'GET',
        url: `/v1/connections/qishui/qr/${startRes2.json<QrStartBody>().sessionId}`
      });
      const freshToken = pollRes2.json<ErrorEnvelope>().error.recoveryToken ?? '';
      const keepRes = await f2.app.inject({
        method: 'POST',
        url: '/v1/connections/qishui',
        payload: {
          recoveryToken: freshToken,
          recoveryStrategy: 'keep_progress'
        }
      });
      expect(keepRes.statusCode).toBe(200);
      const after2 = f2.vaultStore.getAccount(f2.userId, 'qishui');
      expect(after2?.cursor).toBe(f2.legacyCursor);
      expect(parseQishuiCredentials(after2?.credentials ?? '')?.platformUserId).toBe('qs-uid-998877');
    } finally {
      await f2.close();
    }
  });

  it('断开汽水连接：清凭据与游标、保留 Vault 歌曲、阻止在途旧批写入、重连后干净建基线', async () => {
    const f = createFixture();
    try {
      // 先准备已连接账号并写入一首历史歌曲
      f.vaultStore.saveAccount({
        userId: f.userId,
        platform: 'qishui',
        status: 'connected',
        cursor: serializeBaselineCursor('OLD_ANCHOR'),
        plaintextCredentials: serializeQishuiCredentials({
          platformUserId: 'qs-uid-998877',
          sessionId: 'new_sess_secret',
          cookie: 'sessionid=new_sess_secret',
          device: { deviceId: '100', installId: '200', aid: '386088' }
        })
      });
      const existingTrack = f.vaultStore.upsertCanonicalTrack({
        userId: f.userId,
        title: '保留的歌曲',
        artist: '周杰伦'
      });

      // 发起在途同步并卡在 resolve
      const entered = deferred();
      const gate = deferred();
      f.resolveHook.mockImplementation(async () => {
        entered.release();
        await gate.wait;
      });
      f.fetchLikesHook.mockResolvedValueOnce(likesResponse(['IN_FLIGHT_TRACK', 'OLD_ANCHOR']));

      const pendingSync = f.app.inject({
        method: 'POST',
        url: '/v1/sync/run',
        payload: { targetPlatform: 'apple_music' }
      });
      await entered.wait;

      // 在途期间断开连接
      const delRes = await f.app.inject({
        method: 'DELETE',
        url: '/v1/connections/qishui'
      });
      expect(delRes.statusCode).toBe(200);
      expect(delRes.json()).toEqual({ ok: true, disconnected: true, platform: 'qishui' });
      expect(f.vaultStore.getAccount(f.userId, 'qishui')).toBeNull();

      // 放行在途同步：绝不能写入目标库或重建账号行
      gate.release();
      const syncRes = await pendingSync;
      expect(syncRes.statusCode).toBe(200);
      expect(f.writes).toEqual([]);
      expect(f.vaultStore.getAccount(f.userId, 'qishui')).toBeNull();

      // Vault 中原有歌曲必须完好保留
      expect(f.vaultStore.getTrackDetail(f.userId, existingTrack.id)?.canonical.title).toBe('保留的歌曲');

      // 重连后干净建新基线
      f.fetchLikesHook.mockResolvedValueOnce(likesResponse(['CLEAN_BASE_1']));
      const reconnectRes = await f.app.inject({
        method: 'POST',
        url: '/v1/connections/qishui',
        payload: { cookie: 'sessionid=new_sess_secret' }
      });
      expect(reconnectRes.statusCode).toBe(200);
      const reconnected = f.vaultStore.getAccount(f.userId, 'qishui');
      expect(parseBaselineCursor(reconnected?.cursor ?? null)?.anchorTrackId).toBe('CLEAN_BASE_1');
    } finally {
      await f.close();
    }
  });

  it('鉴权开启时：恢复与断开接口均不得绕过管理员鉴权', async () => {
    const f = createFixture({ authPassword: 'strong-admin-password' });
    try {
      const recoverRes = await f.app.inject({
        method: 'POST',
        url: '/v1/connections/qishui',
        payload: { cookie: 'sessionid=new_sess_secret', recoveryStrategy: 'reset_baseline' }
      });
      expect(recoverRes.statusCode).toBe(401);

      const deleteRes = await f.app.inject({
        method: 'DELETE',
        url: '/v1/connections/qishui'
      });
      expect(deleteRes.statusCode).toBe(401);
    } finally {
      await f.close();
    }
  });
});
