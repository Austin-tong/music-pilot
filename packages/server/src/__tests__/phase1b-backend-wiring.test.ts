import { describe, expect, it, vi } from 'vitest';
import {
  AesGcmSecretCipher,
  AuthExpiredError,
  DefaultTrackResolver,
  OpenSourceEntitlementGate,
  SqliteVaultStore,
  SyncPipeline,
  type SourceAdapter,
  type TargetAdapter,
  type VaultStore
} from '../../../core/src/index.js';
import { NeteaseQrLoginClient, NeteaseSourceAdapter } from '../../../adapters/netease/src/index.js';
import { QqMusicSourceAdapter, QqMusicWebLoginManager } from '../../../adapters/qq/src/index.js';
import { createServer } from '../server.js';

function createTestCipher() {
  return AesGcmSecretCipher.fromBase64Key(
    Buffer.from('0123456789abcdef0123456789abcdef').toString('base64')
  );
}

function createTargetAdapter(
  id: 'apple_music' | 'spotify',
  options?: { failAddWithAuthExpired?: boolean }
) {
  let searchSeq = 0;
  const addToLibrary = vi.fn((_acc: unknown, catalogTrackId: string) => {
    if (options?.failAddWithAuthExpired) {
      return Promise.reject(new AuthExpiredError(id, `${id} token expired`));
    }
    return Promise.resolve({ catalogTrackId, added: true, alreadyPresent: false });
  });
  const adapter: TargetAdapter = {
    id,
    checkAuth: vi.fn(() => Promise.resolve({ valid: true, accountLabel: id, expiresAt: null })),
    searchCatalog: vi.fn((_acc, q: string) => {
      searchSeq += 1;
      return Promise.resolve([
        {
          platform: id,
          catalogTrackId: `${id}-track-${String(searchSeq)}`,
          title: '晴天',
          artist: '歌手A',
          album: '专辑A',
          releaseYear: 2024,
          isrc: q.startsWith('CN') ? q : null,
          url: null,
          variantKind: 'original' as const
        }
      ]);
    }),
    addToLibrary
  };
  return { adapter, addToLibrary };
}

function createSourceAdapter(
  id: 'qishui' | 'qq' | 'netease',
  items: Array<{
    platformTrackId: string;
    title: string;
    artist: string;
    isrc?: string | null;
    collectedAt?: number | null;
  }>
): SourceAdapter {
  const mapped = items.map((item) => ({
    platform: id,
    platformTrackId: item.platformTrackId,
    title: item.title,
    artist: item.artist,
    album: '专辑A',
    isrc: item.isrc ?? 'CNABC2400001',
    durationMs: 180_000,
    url: null,
    collectedAt: item.collectedAt ?? null,
    hintVariantKind: 'original' as const
  }));

  return {
    id,
    checkAuth: vi.fn(() => Promise.resolve({ valid: true, accountLabel: `${id}-user`, expiresAt: null })),
    fetchLikesSince: vi.fn(() =>
      Promise.resolve({
        items: mapped,
        nextCursor: `${id}-cursor-next`,
        hasMore: false
      })
    ),
    fetchAllLikesPaged: vi.fn(() =>
      Promise.resolve({
        items: mapped,
        nextCursor: null,
        hasMore: false
      })
    )
  };
}

interface SyncRunResponseBody {
  status: string;
  aborted: boolean;
  batches: Array<{ targetPlatform: string }>;
}

interface ErrorResponseBody {
  error: { code: string; message: string };
}

interface VerifyResponseBody {
  platform: string;
  status: string;
  valid: boolean;
  stale?: boolean;
  lastVerifiedAt: number | null;
}

interface SpotifyOauthStartBody {
  state: string;
  authUrl: string;
  redirectUri: string;
  expiresAt: number;
}

interface WebLoginResponseBody {
  sessionId: string;
  status: string;
  ok?: boolean;
}

interface ImportHistoryResponseBody {
  status?: string;
  aborted?: boolean;
  importedCount: number;
  hasMore: boolean;
  nextCursor: string | null;
  importSessionId: string | null;
  usedFallback?: boolean;
  batch: { targetPlatform: string } | null;
}

describe('Phase 1b 后端多目标调度与三平台契约', () => {
  it('POST /v1/sync/run 省略 targetPlatform：仅连 Spotify、双目标与单目标 401 隔离、无目标 404', async () => {
    const cipher = createTestCipher();
    const vaultStore = new SqliteVaultStore({ dbPath: ':memory:', cipher });
    const apple = createTargetAdapter('apple_music', { failAddWithAuthExpired: true });
    const spotify = createTargetAdapter('spotify');
    const qishuiAdapter = createSourceAdapter('qishui', [
      { platformTrackId: 'qs-1', title: '晴天', artist: '歌手A' }
    ]);

    const syncPipeline = new SyncPipeline({
      vaultStore,
      trackResolver: new DefaultTrackResolver({ vaultStore }),
      entitlementGate: new OpenSourceEntitlementGate(),
      targetAdapters: { apple_music: apple.adapter, spotify: spotify.adapter }
    });

    const app = createServer({
      vaultStore,
      syncPipeline,
      sourceAdapters: { qishui: qishuiAdapter },
      targetAdapters: { apple_music: apple.adapter, spotify: spotify.adapter },
      logger: false
    });

    // 1. 无目标平台连接 -> 404
    const noTargetRes = await app.inject({
      method: 'POST',
      url: '/v1/sync/run',
      payload: {}
    });
    expect(noTargetRes.statusCode).toBe(404);

    // 连接来源平台
    vaultStore.saveAccount({
      userId: 'local-user',
      platform: 'qishui',
      status: 'connected',
      plaintextCredentials: JSON.stringify({ sessionId: 'qs-secret' }),
      cursor: 'cursor-initial'
    });

    // 2. 仅连 Spotify -> 自动同步到 Spotify（不报 Apple Music 未连接）
    vaultStore.saveAccount({
      userId: 'local-user',
      platform: 'spotify',
      status: 'connected',
      plaintextCredentials: JSON.stringify({ token: 'sp-secret' })
    });

    const onlySpotifyRes = await app.inject({
      method: 'POST',
      url: '/v1/sync/run',
      payload: {}
    });
    expect(onlySpotifyRes.statusCode).toBe(200);
    const onlySpotifyBody = onlySpotifyRes.json<SyncRunResponseBody>();
    expect(onlySpotifyBody.status).toBe('completed');
    expect(onlySpotifyBody.batches).toHaveLength(1);
    expect(onlySpotifyBody.batches[0]?.targetPlatform).toBe('spotify');
    expect(spotify.addToLibrary).toHaveBeenCalledTimes(1);
    expect(apple.addToLibrary).not.toHaveBeenCalled();

    // 重置源游标并同时连接 Apple Music（Apple Music 触发 401）
    let runSeq = 0;
    vi.spyOn(qishuiAdapter, 'fetchLikesSince').mockImplementation(() => {
      runSeq += 1;
      return Promise.resolve({
        items: [
          {
            platform: 'qishui',
            platformTrackId: `qs-dual-${String(runSeq)}`,
            title: '晴天',
            artist: '歌手A',
            album: '专辑A',
            isrc: `CNABC240000${String(runSeq + 1)}`,
            durationMs: 180_000,
            url: null,
            collectedAt: null,
            hintVariantKind: 'original' as const
          }
        ],
        nextCursor: `qishui-cursor-${String(runSeq)}`,
        hasMore: false
      });
    });
    vaultStore.saveAccount({
      userId: 'local-user',
      platform: 'qishui',
      status: 'connected',
      plaintextCredentials: JSON.stringify({ sessionId: 'qs-secret' }),
      cursor: 'cursor-frozen'
    });
    vaultStore.saveAccount({
      userId: 'local-user',
      platform: 'apple_music',
      status: 'connected',
      plaintextCredentials: JSON.stringify({ token: 'am-expired' })
    });

    const dualRes = await app.inject({
      method: 'POST',
      url: '/v1/sync/run',
      payload: {}
    });
    expect(dualRes.statusCode).toBe(200);
    const dualBody = dualRes.json<SyncRunResponseBody>();
    expect(dualBody.aborted).toBe(true);
    expect(dualBody.batches).toHaveLength(2);
    expect(vaultStore.getAccount('local-user', 'apple_music')?.status).toBe('expired');
    expect(vaultStore.getAccount('local-user', 'spotify')?.status).toBe('connected');
    expect(spotify.addToLibrary).toHaveBeenCalledTimes(2);
    expect(vaultStore.getAccount('local-user', 'qishui')?.cursor).toBe('cursor-frozen');

    await app.close();
    vaultStore.close();
  });

  it('四平台统一 DELETE 断开：保留 Vault 曲目、无账号幂等、缺 deleteAccount 返 501', async () => {
    const cipher = createTestCipher();
    const vaultStore = new SqliteVaultStore({ dbPath: ':memory:', cipher });
    const syncPipeline = new SyncPipeline({
      vaultStore,
      trackResolver: new DefaultTrackResolver({ vaultStore }),
      entitlementGate: new OpenSourceEntitlementGate()
    });

    const track = vaultStore.upsertCanonicalTrack({
      userId: 'local-user',
      title: '保留曲目',
      artist: '歌手B'
    });

    const app = createServer({
      vaultStore,
      syncPipeline,
      logger: false
    });

    const routes: Array<{ path: string; platform: 'apple_music' | 'spotify' | 'netease' | 'qq' }> = [
      { path: '/v1/connections/apple-music', platform: 'apple_music' },
      { path: '/v1/connections/spotify', platform: 'spotify' },
      { path: '/v1/connections/netease', platform: 'netease' },
      { path: '/v1/connections/qq', platform: 'qq' }
    ];

    for (const { path, platform } of routes) {
      const emptyRes = await app.inject({ method: 'DELETE', url: path });
      expect(emptyRes.statusCode).toBe(200);
      expect(emptyRes.json<Record<string, unknown>>()).toMatchObject({ ok: true, disconnected: false });

      vaultStore.saveAccount({
        userId: 'local-user',
        platform,
        status: 'connected',
        plaintextCredentials: JSON.stringify({ token: `${platform}-secret` }),
        cursor: 'c-1'
      });
      const delRes = await app.inject({ method: 'DELETE', url: path });
      expect(delRes.statusCode).toBe(200);
      expect(delRes.json<Record<string, unknown>>()).toMatchObject({ ok: true, disconnected: true });
      expect(vaultStore.getAccount('local-user', platform)).toBeNull();
      expect(vaultStore.getTrackDetail('local-user', track.id)).not.toBeNull();
    }

    await app.close();

    // 缺失 deleteAccount 且存在账号 -> 501 NOT_SUPPORTED
    const storeWithoutDelete = Object.assign(
      Object.create(Object.getPrototypeOf(vaultStore) as object) as object,
      vaultStore,
      { deleteAccount: undefined }
    ) as VaultStore;
    vaultStore.saveAccount({
      userId: 'local-user',
      platform: 'spotify',
      status: 'connected',
      plaintextCredentials: JSON.stringify({ token: 'sp-keep' })
    });
    const app501 = createServer({
      vaultStore: storeWithoutDelete,
      syncPipeline,
      logger: false
    });
    const res501 = await app501.inject({ method: 'DELETE', url: '/v1/connections/spotify' });
    expect(res501.statusCode).toBe(501);
    expect(res501.json<ErrorResponseBody>().error.code).toBe('NOT_SUPPORTED');
    await app501.close();
    vaultStore.close();
  });

  it('POST /v1/connections/netease/verify：成功更新、失效保留 lastVerifiedAt、并发换绑返 stale', async () => {
    const cipher = createTestCipher();
    const vaultStore = new SqliteVaultStore({ dbPath: ':memory:', cipher });
    const neteaseAdapter = new NeteaseSourceAdapter();
    const checkAuthSpy = vi.spyOn(neteaseAdapter, 'checkAuth');

    const syncPipeline = new SyncPipeline({
      vaultStore,
      trackResolver: new DefaultTrackResolver({ vaultStore }),
      entitlementGate: new OpenSourceEntitlementGate()
    });
    const app = createServer({
      vaultStore,
      syncPipeline,
      sourceAdapters: { netease: neteaseAdapter },
      neteaseSourceAdapter: neteaseAdapter,
      logger: false
    });

    expect((await app.inject({ method: 'POST', url: '/v1/connections/netease/verify' })).statusCode).toBe(404);

    const initial = vaultStore.saveAccount({
      userId: 'local-user',
      platform: 'netease',
      status: 'connected',
      plaintextCredentials: JSON.stringify({ cookie: 'MUSIC_U=old', uid: '100', bridgeBaseUrl: 'http://127.0.0.1:3000' }),
      lastVerifiedAt: 1_000,
      now: 1_000
    });

    checkAuthSpy.mockResolvedValueOnce({ valid: true, accountLabel: '网易用户', expiresAt: null });
    const okRes = await app.inject({ method: 'POST', url: '/v1/connections/netease/verify' });
    expect(okRes.statusCode).toBe(200);
    const okBody = okRes.json<VerifyResponseBody>();
    expect(okBody).toMatchObject({ platform: 'netease', status: 'connected', valid: true });
    expect(okBody.lastVerifiedAt).toBeGreaterThanOrEqual(1_000);

    const prevVerified = vaultStore.getAccount('local-user', 'netease')?.lastVerifiedAt;
    checkAuthSpy.mockRejectedValueOnce(new AuthExpiredError('netease', 'expired'));
    const expRes = await app.inject({ method: 'POST', url: '/v1/connections/netease/verify' });
    expect(expRes.statusCode).toBe(200);
    const expBody = expRes.json<VerifyResponseBody>();
    expect(expBody).toMatchObject({ platform: 'netease', status: 'expired', valid: false });
    expect(expBody.lastVerifiedAt).toBe(prevVerified);

    checkAuthSpy.mockImplementationOnce(() => {
      vaultStore.saveAccount({
        id: initial.id,
        userId: 'local-user',
        platform: 'netease',
        status: 'connected',
        plaintextCredentials: JSON.stringify({ cookie: 'MUSIC_U=new', uid: '200', bridgeBaseUrl: 'http://127.0.0.1:3000' }),
        now: Date.now() + 50
      });
      return Promise.reject(new AuthExpiredError('netease', 'late expired'));
    });
    const staleRes = await app.inject({ method: 'POST', url: '/v1/connections/netease/verify' });
    expect(staleRes.statusCode).toBe(200);
    expect(staleRes.json<VerifyResponseBody>().stale).toBe(true);
    expect(vaultStore.getAccount('local-user', 'netease')?.status).toBe('connected');

    await app.close();
    vaultStore.close();
  });

  it('锁定契约：settings 持久化、Spotify OAuth 可省参数、网易云桥不可达 502 BRIDGE_UNAVAILABLE、QQ web-login 路由', async () => {
    const cipher = createTestCipher();
    const vaultStore = new SqliteVaultStore({ dbPath: ':memory:', cipher });
    const fakeQrClient = new NeteaseQrLoginClient({
      fetchImpl: vi.fn(() =>
        Promise.reject(
          Object.assign(new TypeError('fetch failed'), {
            cause: { code: 'ECONNREFUSED' }
          })
        )
      ) as unknown as typeof fetch
    });
    const fakeQqWebLogin = new QqMusicWebLoginManager({
      detectBrowser: () => '/fake/chrome',
      launchBrowser: () =>
        Promise.resolve({
          pid: 1,
          wsEndpoint: 'ws://127.0.0.1:9999/devtools/browser/fake',
          close: () => Promise.resolve()
        }),
      createWebSocket: () => ({
        readyState: 1,
        send: () => undefined,
        close: () => undefined,
        addEventListener: () => undefined
      })
    });

    const syncPipeline = new SyncPipeline({
      vaultStore,
      trackResolver: new DefaultTrackResolver({ vaultStore }),
      entitlementGate: new OpenSourceEntitlementGate()
    });
    const app = createServer({
      vaultStore,
      syncPipeline,
      neteaseQrClient: fakeQrClient,
      qqWebLoginManager: fakeQqWebLogin,
      logger: false
    });

    const patchRes = await app.inject({
      method: 'PATCH',
      url: '/v1/settings',
      payload: {
        spotifyClientId: 'sp-client-123',
        neteaseBridgeUrl: 'http://127.0.0.1:3099'
      }
    });
    expect(patchRes.statusCode).toBe(200);
    expect(patchRes.json<Record<string, unknown>>()).toMatchObject({
      spotifyClientId: 'sp-client-123',
      neteaseBridgeUrl: 'http://127.0.0.1:3099'
    });

    const oauthRes = await app.inject({
      method: 'POST',
      url: '/v1/connections/spotify/oauth/start',
      payload: {}
    });
    expect(oauthRes.statusCode).toBe(200);
    const oauthBody = oauthRes.json<SpotifyOauthStartBody>();
    expect(oauthBody.state).toBeTruthy();
    expect(oauthBody.authUrl).toContain('sp-client-123');
    expect(oauthBody.redirectUri).toContain('/v1/connections/spotify/oauth/callback');
    expect(typeof oauthBody.expiresAt).toBe('number');

    const qrRes = await app.inject({
      method: 'POST',
      url: '/v1/connections/netease/qr/start',
      payload: {}
    });
    expect(qrRes.statusCode).toBe(502);
    expect(qrRes.json<ErrorResponseBody>().error.code).toBe('BRIDGE_UNAVAILABLE');

    const wlStart = await app.inject({
      method: 'POST',
      url: '/v1/connections/qq/web-login/start'
    });
    expect(wlStart.statusCode).toBe(200);
    const wlSessionId = wlStart.json<WebLoginResponseBody>().sessionId;

    const wlGet = await app.inject({
      method: 'GET',
      url: `/v1/connections/qq/web-login/${wlSessionId}`
    });
    expect(wlGet.statusCode).toBe(200);
    expect(wlGet.json<WebLoginResponseBody>().status).toBe('waiting');

    await app.inject({ method: 'DELETE', url: '/v1/connections/qq' });
    const wlAfterDel = await app.inject({
      method: 'GET',
      url: `/v1/connections/qq/web-login/${wlSessionId}`
    });
    expect(wlAfterDel.json<WebLoginResponseBody>().status).toBe('expired');

    const wlStart2 = await app.inject({
      method: 'POST',
      url: '/v1/connections/qq/web-login/start'
    });
    const wlSessionId2 = wlStart2.json<WebLoginResponseBody>().sessionId;
    const wlDel = await app.inject({
      method: 'DELETE',
      url: `/v1/connections/qq/web-login/${wlSessionId2}`
    });
    expect(wlDel.statusCode).toBe(200);
    expect(wlDel.json<WebLoginResponseBody>()).toMatchObject({ ok: true, status: 'expired' });

    await app.close();
    vaultStore.close();
  });

  it('netease 与 qq import-history 兼容 range / cursor / importSessionId / usedFallback 并自动选已连接目标', async () => {
    const cipher = createTestCipher();
    const vaultStore = new SqliteVaultStore({ dbPath: ':memory:', cipher });
    const spotify = createTargetAdapter('spotify');
    const neteaseAdapter = new NeteaseSourceAdapter();
    const qqAdapter = new QqMusicSourceAdapter();

    vi.spyOn(neteaseAdapter, 'fetchHistoryBatch').mockResolvedValue({
      items: [
        {
          platform: 'netease',
          platformTrackId: 'ne-1',
          title: '歌曲1',
          artist: '歌手A',
          album: '专辑A',
          isrc: 'CNABC2400001',
          durationMs: 180_000,
          url: null,
          collectedAt: null
        }
      ],
      nextCursor: '2',
      hasMore: true,
      total: 2
    });
    vi.spyOn(qqAdapter, 'fetchAllLikes').mockResolvedValue({
      items: [
        {
          platform: 'qq',
          platformTrackId: 'qq-1',
          title: '歌曲1',
          artist: '歌手A',
          album: '专辑A',
          isrc: 'CNABC2400001',
          durationMs: 180_000,
          url: null,
          collectedAt: null
        }
      ],
      nextCursor: '1',
      hasMore: true,
      total: 2,
      offset: 0,
      limit: 1
    });

    vaultStore.saveAccount({
      userId: 'local-user',
      platform: 'spotify',
      status: 'connected',
      plaintextCredentials: JSON.stringify({ token: 'sp-ok' })
    });
    vaultStore.saveAccount({
      userId: 'local-user',
      platform: 'netease',
      status: 'connected',
      plaintextCredentials: JSON.stringify({ cookie: 'MUSIC_U=ok', uid: '1', bridgeBaseUrl: 'http://127.0.0.1:3000' })
    });
    vaultStore.saveAccount({
      userId: 'local-user',
      platform: 'qq',
      status: 'connected',
      plaintextCredentials: JSON.stringify({ uin: '1', qmKeyst: 'k', cookie: 'uin=1; qm_keyst=k' })
    });

    const syncPipeline = new SyncPipeline({
      vaultStore,
      trackResolver: new DefaultTrackResolver({ vaultStore }),
      entitlementGate: new OpenSourceEntitlementGate(),
      targetAdapters: { spotify: spotify.adapter }
    });
    const app = createServer({
      vaultStore,
      syncPipeline,
      targetAdapters: { spotify: spotify.adapter },
      neteaseSourceAdapter: neteaseAdapter,
      qqSourceAdapter: qqAdapter,
      logger: false
    });

    // 首页不带 importSessionId：服务端签发不透明会话 ID，绝不回显外部伪造 ID
    const neRes = await app.inject({
      method: 'POST',
      url: '/v1/connections/netease/import-history',
      payload: { range: '3m', cursor: '1', pageSize: 1 }
    });
    expect(neRes.statusCode).toBe(200);
    const neBody = neRes.json<ImportHistoryResponseBody>();
    expect(neBody).toMatchObject({
      importedCount: 1,
      hasMore: true,
      nextCursor: '2',
      usedFallback: true
    });
    expect(neBody.batch?.targetPlatform).toBe('spotify');
    expect(typeof neBody.importSessionId).toBe('string');
    expect(neBody.importSessionId).not.toBe('ne-sess-1');

    // 持服务端签发的会话 ID 续页：正常导入
    const neNextRes = await app.inject({
      method: 'POST',
      url: '/v1/connections/netease/import-history',
      payload: { range: '3m', cursor: '2', importSessionId: neBody.importSessionId, pageSize: 1 }
    });
    expect(neNextRes.statusCode).toBe(200);
    expect(neNextRes.json<ImportHistoryResponseBody>()).toMatchObject({
      importedCount: 1,
      hasMore: true
    });

    // 伪造的 importSessionId：零拉取零写入，直接中止
    const neForgedRes = await app.inject({
      method: 'POST',
      url: '/v1/connections/netease/import-history',
      payload: { range: '3m', cursor: '1', importSessionId: 'ne-sess-1', pageSize: 1 }
    });
    expect(neForgedRes.statusCode).toBe(200);
    expect(neForgedRes.json<ImportHistoryResponseBody>()).toMatchObject({
      status: 'aborted',
      aborted: true,
      importedCount: 0,
      hasMore: false,
      nextCursor: null,
      importSessionId: null
    });

    const qqRes = await app.inject({
      method: 'POST',
      url: '/v1/connections/qq/import-history',
      payload: { range: '3m', cursor: '0', pageSize: 1 }
    });
    expect(qqRes.statusCode).toBe(200);
    const qqBody = qqRes.json<ImportHistoryResponseBody>();
    expect(qqBody).toMatchObject({
      importedCount: 1,
      hasMore: true,
      nextCursor: '1',
      usedFallback: true
    });
    expect(qqBody.batch?.targetPlatform).toBe('spotify');
    expect(typeof qqBody.importSessionId).toBe('string');
    expect(qqBody.importSessionId).not.toBe('qq-sess-1');

    // QQ 伪造会话同样零拉取零写入
    const qqForgedRes = await app.inject({
      method: 'POST',
      url: '/v1/connections/qq/import-history',
      payload: { range: '3m', cursor: '0', importSessionId: 'qq-sess-1', pageSize: 1 }
    });
    expect(qqForgedRes.statusCode).toBe(200);
    expect(qqForgedRes.json<ImportHistoryResponseBody>()).toMatchObject({
      status: 'aborted',
      aborted: true,
      importedCount: 0,
      hasMore: false,
      nextCursor: null,
      importSessionId: null
    });

    await app.close();
    vaultStore.close();
  });
});
