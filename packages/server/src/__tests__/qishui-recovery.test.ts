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

  it('P1-1：历史导入在取页、排队、首曲解析与跨页四时点遇到断开/换绑均中止且零写入', async () => {
    const points = ['fetch', 'queue', 'resolve', 'next_page'] as const;
    for (const point of points) {
      const f = createFixture();
      try {
        f.vaultStore.saveAccount({
          userId: f.userId,
          platform: 'qishui',
          status: 'connected',
          cursor: serializeBaselineCursor('OLD_ANCHOR'),
          plaintextCredentials: serializeQishuiCredentials({
            platformUserId: 'qs-uid-old',
            sessionId: 'new_sess_secret',
            cookie: 'sessionid=new_sess_secret',
            device: { deviceId: '100', installId: '200', aid: '386088' }
          })
        });
        const preserved = f.vaultStore.upsertCanonicalTrack({
          userId: f.userId,
          title: '已有曲目',
          artist: '歌手'
        });

        const entered = deferred();
        const release = deferred();

        f.fetchLikesHook.mockImplementation(async () => {
          if (point === 'fetch') {
            entered.release();
            await release.wait;
          }
          return likesResponse(['IMP_1', 'IMP_2']);
        });

        if (point === 'resolve') {
          f.resolveHook.mockImplementationOnce(async () => {
            entered.release();
            await release.wait;
          });
        }

        if (point === 'next_page') {
          // 模拟第 1 页后断开再请求第 2 页
          const delRes = await f.app.inject({ method: 'DELETE', url: '/v1/connections/qishui' });
          expect(delRes.statusCode).toBe(200);
          const page2Res = await f.app.inject({
            method: 'POST',
            url: '/v1/connections/qishui/import-history',
            payload: { page: 2, pageSize: 50, range: 'all', targetPlatform: 'apple_music' }
          });
          expect(page2Res.statusCode).toBe(404);
          expect(f.writes).toEqual([]);
          expect(f.vaultStore.queryTracks({ userId: f.userId }).total).toBe(1);
          expect(f.vaultStore.getTrackDetail(f.userId, preserved.id)?.canonical.title).toBe('已有曲目');
          continue;
        }

        if (point === 'queue') {
          // 占用队列，模拟 import-history 排队等待
          const holdEntered = deferred();
          const holdRelease = deferred();
          f.resolveHook.mockImplementationOnce(async () => {
            holdEntered.release();
            await holdRelease.wait;
          });
          const holder = f.app.inject({
            method: 'POST',
            url: '/v1/vault/ingest',
            payload: {
              targetPlatform: 'apple_music',
              dryRun: true,
              items: [{ platform: 'qq', platformTrackId: 'HOLD_1', title: 'HOLD', artist: '歌手' }]
            }
          });
          await holdEntered.wait;

          const impPromise = f.app.inject({
            method: 'POST',
            url: '/v1/connections/qishui/import-history',
            payload: { page: 1, pageSize: 50, range: 'all', targetPlatform: 'apple_music' }
          });
          await new Promise((r) => setTimeout(r, 20));
          const delRes = await f.app.inject({ method: 'DELETE', url: '/v1/connections/qishui' });
          expect(delRes.statusCode).toBe(200);
          holdRelease.release();
          await holder;
          const impRes = await impPromise;
          expect(impRes.statusCode).toBe(200);
          expect(impRes.json<{ aborted?: boolean; importedCount: number }>().aborted).toBe(true);
          expect(impRes.json<{ importedCount: number }>().importedCount).toBe(0);
          expect(f.writes).toEqual([]);
          expect(f.vaultStore.queryTracks({ userId: f.userId }).total).toBe(1); // 仅保留原有 1 首（dryRun 不写库）
          continue;
        }

        const impPromise = f.app.inject({
          method: 'POST',
          url: '/v1/connections/qishui/import-history',
          payload: { page: 1, pageSize: 50, range: 'all', targetPlatform: 'apple_music' }
        });
        await entered.wait;

        const delRes = await f.app.inject({ method: 'DELETE', url: '/v1/connections/qishui' });
        expect(delRes.statusCode).toBe(200);
        if (point === 'resolve') {
          // 断开后再换绑另一账号 B
          f.fetchLikesHook.mockResolvedValueOnce(likesResponse(['B_BASE']));
          f.vaultStore.saveAccount({
            userId: f.userId,
            platform: 'qishui',
            status: 'connected',
            cursor: serializeBaselineCursor('B_BASE'),
            plaintextCredentials: serializeQishuiCredentials({
              platformUserId: 'qs-uid-new-b',
              sessionId: 'new_sess_secret',
              cookie: 'sessionid=new_sess_secret',
              device: { deviceId: '100', installId: '200', aid: '386088' }
            })
          });
        }
        release.release();

        const impRes = await impPromise;
        expect(impRes.statusCode).toBe(200);
        const body = impRes.json<{ aborted?: boolean; importedCount: number }>();
        expect(body.aborted).toBe(true);
        expect(body.importedCount).toBe(0);
        expect(f.writes).toEqual([]);
        expect(f.vaultStore.queryTracks({ userId: f.userId }).total).toBe(1);
        expect(f.vaultStore.getTrackDetail(f.userId, preserved.id)?.canonical.title).toBe('已有曲目');
      } finally {
        await f.close();
      }
    }
  });

  it('P1-2：DELETE 推进代次后，迟到的手动连接与扫码轮询均不得复活已断开账号或覆盖同凭据重连', async () => {
    // 场景 1：无绑定时挂起首个手动连接身份读取 -> 另一连接成功并 DELETE -> 放行旧手动请求
    {
      const f = createFixture();
      f.vaultStore.deleteAccount(f.userId, 'qishui');
      const meEntered = deferred();
      const meRelease = deferred();
      let blockFirst = true;
      f.fetchMeHook.mockImplementation(async (session) => {
        if (session === 'slow_sess' && blockFirst) {
          blockFirst = false;
          meEntered.release();
          await meRelease.wait;
          return meResponse('qs-uid-slow', '慢账号');
        }
        return meResponse('qs-uid-fast', '快账号');
      });
      f.fetchLikesHook.mockResolvedValue(likesResponse(['BASE_1']));
      try {
        const slowReq = f.app.inject({
          method: 'POST',
          url: '/v1/connections/qishui',
          payload: { cookie: 'sessionid=slow_sess' }
        });
        await meEntered.wait;

        const fastReq = await f.app.inject({
          method: 'POST',
          url: '/v1/connections/qishui',
          payload: { cookie: 'sessionid=fast_sess' }
        });
        expect(fastReq.statusCode).toBe(200);

        const delRes = await f.app.inject({ method: 'DELETE', url: '/v1/connections/qishui' });
        expect(delRes.statusCode).toBe(200);
        expect(f.vaultStore.getAccount(f.userId, 'qishui')).toBeNull();

        meRelease.release();
        const slowRes = await slowReq;
        expect(slowRes.statusCode).toBe(409);
        expect(f.vaultStore.getAccount(f.userId, 'qishui')).toBeNull();
      } finally {
        await f.close();
      }
    }

    // 场景 2：无绑定时挂起已开始的扫码轮询 -> 另一连接成功并 DELETE -> 放行旧轮询
    {
      const f = createFixture();
      f.vaultStore.deleteAccount(f.userId, 'qishui');
      const pollEntered = deferred();
      const pollRelease = deferred();
      f.qrPollHook.mockImplementationOnce(async () => {
        pollEntered.release();
        await pollRelease.wait;
        return {
          status: 'confirmed',
          message: 'ok',
          credentials: {
            sessionId: 'slow_qr_sess',
            cookie: 'sessionid=slow_qr_sess',
            device: { deviceId: '100', installId: '200', aid: '386088' },
            expiresAt: null
          }
        };
      });
      f.fetchLikesHook.mockResolvedValue(likesResponse(['BASE_2']));
      try {
        const startRes = await f.app.inject({ method: 'POST', url: '/v1/connections/qishui/qr/start' });
        const { sessionId } = startRes.json<QrStartBody>();
        const pollReq = f.app.inject({ method: 'GET', url: `/v1/connections/qishui/qr/${sessionId}` });
        await pollEntered.wait;

        const fastReq = await f.app.inject({
          method: 'POST',
          url: '/v1/connections/qishui',
          payload: { cookie: 'sessionid=new_sess_secret' }
        });
        expect(fastReq.statusCode).toBe(200);

        const delRes = await f.app.inject({ method: 'DELETE', url: '/v1/connections/qishui' });
        expect(delRes.statusCode).toBe(200);

        pollRelease.release();
        const pollRes = await pollReq;
        expect(pollRes.json<{ status: string }>().status).toBe('failed');
        expect(f.vaultStore.getAccount(f.userId, 'qishui')).toBeNull();
      } finally {
        await f.close();
      }
    }

    // 场景 3：已绑 A 时挂起确认 B 的扫码轮询 -> DELETE 后用相同凭据重连 A -> 放行旧轮询
    {
      const f = createFixture();
      const credsA = serializeQishuiCredentials({
        platformUserId: 'qs-uid-a',
        sessionId: 'sess_a',
        cookie: 'sessionid=sess_a',
        device: { deviceId: '100', installId: '200', aid: '386088' }
      });
      f.vaultStore.saveAccount({
        userId: f.userId,
        platform: 'qishui',
        status: 'connected',
        cursor: serializeBaselineCursor('ANCHOR_A'),
        plaintextCredentials: credsA
      });
      f.fetchMeHook.mockImplementation((session) =>
        Promise.resolve(meResponse(session === 'sess_a' ? 'qs-uid-a' : 'qs-uid-b', session))
      );
      f.fetchLikesHook.mockResolvedValue(likesResponse(['BASE_A']));

      const pollEntered = deferred();
      const pollRelease = deferred();
      f.qrPollHook.mockImplementationOnce(async () => {
        pollEntered.release();
        await pollRelease.wait;
        return {
          status: 'confirmed',
          message: 'ok',
          credentials: {
            sessionId: 'sess_b',
            cookie: 'sessionid=sess_b',
            device: { deviceId: '100', installId: '200', aid: '386088' },
            expiresAt: null
          }
        };
      });

      try {
        const startRes = await f.app.inject({ method: 'POST', url: '/v1/connections/qishui/qr/start' });
        const { sessionId } = startRes.json<QrStartBody>();
        const pollReq = f.app.inject({ method: 'GET', url: `/v1/connections/qishui/qr/${sessionId}` });
        await pollEntered.wait;

        const delRes = await f.app.inject({ method: 'DELETE', url: '/v1/connections/qishui' });
        expect(delRes.statusCode).toBe(200);

        const reconnectA = await f.app.inject({
          method: 'POST',
          url: '/v1/connections/qishui',
          payload: { cookie: 'sessionid=sess_a' }
        });
        expect(reconnectA.statusCode).toBe(200);

        pollRelease.release();
        const pollRes = await pollReq;
        expect(pollRes.json<{ status: string }>().status).toBe('failed');
        const current = f.vaultStore.getAccount(f.userId, 'qishui');
        expect(parseQishuiCredentials(current?.credentials ?? '')?.platformUserId).toBe('qs-uid-a');
      } finally {
        await f.close();
      }
    }
  });

  it('P2：recoveryToken 单用户容量上限淘汰最旧令牌，周期清理释放过期条目', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
    const f = createFixture();
    try {
      const tokens: string[] = [];
      for (let i = 0; i < 6; i += 1) {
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
        const pollRes = await f.app.inject({
          method: 'GET',
          url: `/v1/connections/qishui/qr/${startRes.json<QrStartBody>().sessionId}`
        });
        expect(pollRes.statusCode).toBe(409);
        tokens.push(pollRes.json<ErrorEnvelope>().error.recoveryToken ?? '');
      }

      // 第 1 条应因单用户上限（5）被淘汰
      const evictedRes = await f.app.inject({
        method: 'POST',
        url: '/v1/connections/qishui',
        payload: { recoveryToken: tokens[0], recoveryStrategy: 'keep_progress' }
      });
      expect(evictedRes.statusCode).toBe(409);
      expect(evictedRes.json<ErrorEnvelope>().error.code).toBe('RECOVERY_TOKEN_INVALID');

      // 推进超过 5 分钟并触发周期清扫，最新令牌也已过期
      vi.advanceTimersByTime(6 * 60_000);
      const expiredRes = await f.app.inject({
        method: 'POST',
        url: '/v1/connections/qishui',
        payload: { recoveryToken: tokens[5], recoveryStrategy: 'keep_progress' }
      });
      expect(expiredRes.statusCode).toBe(409);
      expect(expiredRes.json<ErrorEnvelope>().error.code).toBe('RECOVERY_TOKEN_INVALID');
    } finally {
      await f.close();
    }
  });

  it('P2：自定义 Store 缺失 deleteAccount 时，有账号返回 501，无账号幂等返回 ok=true/disconnected=false', async () => {
    const f = createFixture();
    const storeWithoutDelete = Object.create(f.vaultStore) as typeof f.vaultStore;
    Object.defineProperty(storeWithoutDelete, 'deleteAccount', { value: undefined });
    const app = createServer({
      vaultStore: storeWithoutDelete,
      syncPipeline: new SyncPipeline({
        vaultStore: storeWithoutDelete,
        trackResolver: {
          resolve: () => Promise.reject(new Error('unused'))
        },
        entitlementGate: new OpenSourceEntitlementGate()
      }),
      defaultUserId: f.userId
    });
    try {
      // 有账号 -> 501 NOT_SUPPORTED
      const failRes = await app.inject({ method: 'DELETE', url: '/v1/connections/qishui' });
      expect(failRes.statusCode).toBe(501);
      expect(failRes.json<ErrorEnvelope>().error.code).toBe('NOT_SUPPORTED');

      // 删除账号后再调用 -> 幂等成功 disconnected: false
      f.vaultStore.deleteAccount(f.userId, 'qishui');
      const okRes = await app.inject({ method: 'DELETE', url: '/v1/connections/qishui' });
      expect(okRes.statusCode).toBe(200);
      expect(okRes.json()).toEqual({ ok: true, disconnected: false, platform: 'qishui' });
    } finally {
      await app.close();
      await f.close();
    }
  });

  it('P1-1 跨页收口：第 1 页返回 importSessionId 后断开并换绑 B，第 2 页携带旧 importSessionId 直接中止且零源拉取/零写入', async () => {
    const f = createFixture();
    try {
      f.vaultStore.saveAccount({
        userId: f.userId,
        platform: 'qishui',
        status: 'connected',
        cursor: serializeBaselineCursor('ANCHOR_A'),
        plaintextCredentials: serializeQishuiCredentials({
          platformUserId: 'qs-uid-a',
          sessionId: 'sess_a',
          cookie: 'sessionid=sess_a',
          device: { deviceId: '100', installId: '200', aid: '386088' }
        })
      });
      f.fetchLikesHook.mockImplementationOnce(() =>
        Promise.resolve(likesResponse(['A_1'], 'cursor_after_a1'))
      );

      const page1Res = await f.app.inject({
        method: 'POST',
        url: '/v1/connections/qishui/import-history',
        payload: { page: 1, pageSize: 1, range: 'all', targetPlatform: 'apple_music' }
      });
      expect(page1Res.statusCode).toBe(200);
      const page1 = page1Res.json<{
        importedCount: number;
        hasMore: boolean;
        nextCursor: string | null;
        importSessionId: string | null;
      }>();
      expect(page1.importedCount).toBe(1);
      expect(page1.hasMore).toBe(true);
      expect(page1.nextCursor).toBe('cursor_after_a1');
      expect(typeof page1.importSessionId).toBe('string');

      // 两次请求之间断开 A 并换绑 B
      const delRes = await f.app.inject({ method: 'DELETE', url: '/v1/connections/qishui' });
      expect(delRes.statusCode).toBe(200);
      f.vaultStore.saveAccount({
        userId: f.userId,
        platform: 'qishui',
        status: 'connected',
        cursor: serializeBaselineCursor('ANCHOR_B'),
        plaintextCredentials: serializeQishuiCredentials({
          platformUserId: 'qs-uid-b',
          sessionId: 'sess_b',
          cookie: 'sessionid=sess_b',
          device: { deviceId: '100', installId: '200', aid: '386088' }
        })
      });

      const callsBefore = f.fetchLikesHook.mock.calls.length;
      const writesBefore = f.writes.length;
      const tracksBefore = f.vaultStore.queryTracks({ userId: f.userId }).total;

      const page2Res = await f.app.inject({
        method: 'POST',
        url: '/v1/connections/qishui/import-history',
        payload: {
          page: 2,
          pageSize: 1,
          range: 'all',
          cursor: page1.nextCursor,
          importSessionId: page1.importSessionId,
          targetPlatform: 'apple_music'
        }
      });
      expect(page2Res.statusCode).toBe(200);
      const page2 = page2Res.json<{
        aborted?: boolean;
        importedCount: number;
        hasMore: boolean;
        nextCursor: string | null;
      }>();
      expect(page2.aborted).toBe(true);
      expect(page2.importedCount).toBe(0);
      expect(page2.hasMore).toBe(false);
      expect(page2.nextCursor).toBeNull();
      // 零源拉取、零新增入库、零目标写入
      expect(f.fetchLikesHook.mock.calls.length).toBe(callsBefore);
      expect(f.writes.length).toBe(writesBefore);
      expect(f.vaultStore.queryTracks({ userId: f.userId }).total).toBe(tracksBefore);
    } finally {
      await f.close();
    }
  });
});
