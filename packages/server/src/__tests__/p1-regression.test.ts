import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  AesGcmSecretCipher,
  AuthExpiredError,
  DefaultTrackResolver,
  DomainError,
  OpenSourceEntitlementGate,
  SqliteVaultStore,
  SyncPipeline,
  type SourceAdapter,
  type SourceTrackCandidate,
  type TargetAdapter
} from '../../../core/src/index.js';
import {
  AppleMusicWebLoginManager,
  type SpawnedBrowserHandle
} from '../../../adapters/apple-music/src/index.js';
import {
  NeteaseQrLoginClient,
  NeteaseSourceAdapter
} from '../../../adapters/netease/src/index.js';
import {
  QqMusicSourceAdapter,
  QqMusicWebLoginManager,
  QqQrLoginClient,
  type QqSpawnedBrowserHandle
} from '../../../adapters/qq/src/index.js';
import { createServer } from '../server.js';

const USER_ID = 'local-user';

function createCipher() {
  return AesGcmSecretCipher.fromBase64Key(
    Buffer.from('0123456789abcdef0123456789abcdef').toString('base64')
  );
}

function createDeferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function sourceItem(overrides: Partial<SourceTrackCandidate> = {}): SourceTrackCandidate {
  return {
    platform: 'qishui',
    platformTrackId: 'qs-1',
    title: '晴天',
    artist: '周杰伦',
    album: '叶惠美',
    isrc: 'CNZ120300001',
    durationMs: 180_000,
    url: null,
    ...overrides
  };
}

interface TargetHooks {
  onSearch?: (callIndex: number) => Promise<void> | void;
  addImpl?: (callIndex: number, catalogTrackId: string) => Promise<unknown>;
  checkAuthImpl?: (callIndex: number) => Promise<{
    valid: boolean;
    accountLabel: string | null;
    expiresAt: number | null;
    platformUserId?: string | null;
  }>;
}

function createTarget(
  id: 'apple_music' | 'spotify',
  hooks: TargetHooks = {}
): {
  adapter: TargetAdapter;
  addToLibrary: ReturnType<typeof vi.fn>;
  searchCatalog: ReturnType<typeof vi.fn>;
  checkAuth: ReturnType<typeof vi.fn>;
} {
  let searchCalls = 0;
  let addCalls = 0;
  let authCalls = 0;

  const searchCatalog = vi.fn(async (_account: unknown, _query: string) => {
    searchCalls += 1;
    await hooks.onSearch?.(searchCalls);
    return [
      {
        platform: id,
        catalogTrackId: `${id}-catalog-1`,
        title: '晴天',
        artist: '周杰伦',
        album: '叶惠美',
        releaseYear: 2003,
        isrc: 'CNZ120300001',
        url: null,
        variantKind: 'original' as const
      }
    ];
  });

  const addToLibrary = vi.fn(async (_account: unknown, catalogTrackId: string) => {
    addCalls += 1;
    if (hooks.addImpl) {
      return await hooks.addImpl(addCalls, catalogTrackId);
    }
    return { catalogTrackId, added: true, alreadyPresent: false };
  });

  const checkAuth = vi.fn(async () => {
    authCalls += 1;
    if (hooks.checkAuthImpl) {
      return await hooks.checkAuthImpl(authCalls);
    }
    return { valid: true, accountLabel: `${id}-user`, expiresAt: null };
  });

  const adapter: TargetAdapter = {
    id,
    checkAuth,
    searchCatalog,
    addToLibrary: addToLibrary as unknown as TargetAdapter['addToLibrary']
  };

  return { adapter, addToLibrary, searchCatalog, checkAuth };
}

function createSource(
  id: 'qishui' | 'qq' | 'netease',
  fetchImpl?: () => Promise<{ items: SourceTrackCandidate[]; nextCursor: string | null; hasMore: boolean }>
): SourceAdapter {
  const items = [sourceItem({ platform: id, platformTrackId: `${id}-1` })];
  return {
    id,
    checkAuth: vi.fn(() => Promise.resolve({ valid: true, accountLabel: `${id}-user`, expiresAt: null })),
    fetchLikesSince: vi.fn(() =>
      fetchImpl
        ? fetchImpl()
        : Promise.resolve({ items, nextCursor: `${id}-cursor-1`, hasMore: false })
    ),
    fetchAllLikesPaged: vi.fn(() => Promise.resolve({ items, nextCursor: null, hasMore: false }))
  };
}

function createPipeline(vaultStore: SqliteVaultStore, targetAdapters: Record<string, TargetAdapter>) {
  return new SyncPipeline({
    vaultStore,
    trackResolver: new DefaultTrackResolver({ vaultStore }),
    entitlementGate: new OpenSourceEntitlementGate(),
    targetAdapters
  });
}

// ---------------------------------------------------------------------------
// P1-1 失效目标不得推进来源游标（手动 /v1/sync/run + 真正重启同库）
// ---------------------------------------------------------------------------

interface DualTargetRound {
  app: Awaited<ReturnType<typeof createServer>>;
  vaultStore: SqliteVaultStore;
  apple: ReturnType<typeof createTarget>;
  spotify: ReturnType<typeof createTarget>;
}

function createDualTargetRound(dbPath: string, expiredShouldFail: () => boolean, expiredPlatform: 'apple_music' | 'spotify'): DualTargetRound {
  const vaultStore = new SqliteVaultStore({ dbPath, cipher: createCipher() });
  const addImpl = (_callIndex: number, catalogTrackId: string) =>
    expiredShouldFail()
      ? Promise.reject(new AuthExpiredError(expiredPlatform, `${expiredPlatform} token expired`))
      : Promise.resolve({ catalogTrackId, added: true, alreadyPresent: false });

  const apple = createTarget('apple_music', expiredPlatform === 'apple_music' ? { addImpl } : {});
  const spotify = createTarget('spotify', expiredPlatform === 'spotify' ? { addImpl } : {});
  const source = createSource('qishui');
  const syncPipeline = createPipeline(vaultStore, {
    apple_music: apple.adapter,
    spotify: spotify.adapter
  });

  const app = createServer({
    vaultStore,
    syncPipeline,
    sourceAdapters: { qishui: source },
    targetAdapters: { apple_music: apple.adapter, spotify: spotify.adapter },
    logger: false
  });

  return { app, vaultStore, apple, spotify };
}

async function runDualTargetScenario(expiredPlatform: 'apple_music' | 'spotify'): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'mp-p1-dual-'));
  const dbPath = join(dir, 'vault.db');
  let expiredShouldFail = true;

  try {
    // 第 1 轮：失效方 401，健康方正常投递
    const round1 = createDualTargetRound(dbPath, () => expiredShouldFail, expiredPlatform);
    round1.vaultStore.saveAccount({
      userId: USER_ID,
      platform: 'qishui',
      status: 'connected',
      plaintextCredentials: JSON.stringify({ sessionId: 'qs' }),
      cursor: 'c0'
    });
    round1.vaultStore.saveAccount({
      userId: USER_ID,
      platform: 'apple_music',
      status: 'connected',
      plaintextCredentials: JSON.stringify({ token: 'am' })
    });
    round1.vaultStore.saveAccount({
      userId: USER_ID,
      platform: 'spotify',
      status: 'connected',
      plaintextCredentials: JSON.stringify({ token: 'sp' })
    });

    const healthy1 = expiredPlatform === 'apple_music' ? round1.spotify : round1.apple;
    const expired1 = expiredPlatform === 'apple_music' ? round1.apple : round1.spotify;

    const res1 = await round1.app.inject({ method: 'POST', url: '/v1/sync/run', payload: {} });
    expect(res1.statusCode).toBe(200);
    expect(expired1.addToLibrary).toHaveBeenCalledTimes(1);
    expect(healthy1.addToLibrary).toHaveBeenCalledTimes(1);
    expect(round1.vaultStore.getAccount(USER_ID, expiredPlatform)?.status).toBe('expired');
    expect(round1.vaultStore.getAccount(USER_ID, 'qishui')?.cursor).toBe('c0');

    await round1.app.close();
    round1.vaultStore.close();

    // 第 2 轮：真正重启同库，失效方仍绑定 -> 游标继续冻结，健康方幂等不重复投递
    const round2 = createDualTargetRound(dbPath, () => expiredShouldFail, expiredPlatform);
    const healthy2 = expiredPlatform === 'apple_music' ? round2.spotify : round2.apple;
    const expired2 = expiredPlatform === 'apple_music' ? round2.apple : round2.spotify;

    const res2 = await round2.app.inject({ method: 'POST', url: '/v1/sync/run', payload: {} });
    expect(res2.statusCode).toBe(200);
    expect(round2.vaultStore.getAccount(USER_ID, 'qishui')?.cursor).toBe('c0');
    expect(healthy2.addToLibrary).not.toHaveBeenCalled();
    expect(expired2.addToLibrary).not.toHaveBeenCalled();

    await round2.app.close();
    round2.vaultStore.close();

    // 第 3 轮：重连失效方 -> 补投 1 次且游标推进，健康方仍幂等
    expiredShouldFail = false;
    const round3 = createDualTargetRound(dbPath, () => expiredShouldFail, expiredPlatform);
    const healthy3 = expiredPlatform === 'apple_music' ? round3.spotify : round3.apple;
    const expired3 = expiredPlatform === 'apple_music' ? round3.apple : round3.spotify;
    round3.vaultStore.saveAccount({
      userId: USER_ID,
      platform: expiredPlatform,
      status: 'connected',
      plaintextCredentials: JSON.stringify({ token: 'fresh' })
    });

    const res3 = await round3.app.inject({ method: 'POST', url: '/v1/sync/run', payload: {} });
    expect(res3.statusCode).toBe(200);
    expect(expired3.addToLibrary).toHaveBeenCalledTimes(1);
    expect(healthy3.addToLibrary).not.toHaveBeenCalled();
    expect(round3.vaultStore.getAccount(USER_ID, 'qishui')?.cursor).toBe('qishui-cursor-1');

    await round3.app.close();
    round3.vaultStore.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('P1-1 失效目标存在时严禁推进来源游标', () => {
  it('Apple Music 失效：两轮（含真正重启）游标冻结，重连后补投并推进', async () => {
    await runDualTargetScenario('apple_music');
  });

  it('交换失效方为 Spotify：同样两轮冻结，重连后补投并推进', async () => {
    await runDualTargetScenario('spotify');
  });

  it('主动 DELETE 失效方后游标可正常推进', async () => {
    const vaultStore = new SqliteVaultStore({ dbPath: ':memory:', cipher: createCipher() });
    const apple = createTarget('apple_music', {
      addImpl: () => Promise.reject(new AuthExpiredError('apple_music', 'expired'))
    });
    const spotify = createTarget('spotify');
    const source = createSource('qishui');
    const syncPipeline = createPipeline(vaultStore, {
      apple_music: apple.adapter,
      spotify: spotify.adapter
    });
    const app = createServer({
      vaultStore,
      syncPipeline,
      sourceAdapters: { qishui: source },
      targetAdapters: { apple_music: apple.adapter, spotify: spotify.adapter },
      logger: false
    });

    vaultStore.saveAccount({
      userId: USER_ID,
      platform: 'qishui',
      status: 'connected',
      plaintextCredentials: JSON.stringify({ sessionId: 'qs' }),
      cursor: 'c0'
    });
    vaultStore.saveAccount({
      userId: USER_ID,
      platform: 'apple_music',
      status: 'connected',
      plaintextCredentials: JSON.stringify({ token: 'am' })
    });
    vaultStore.saveAccount({
      userId: USER_ID,
      platform: 'spotify',
      status: 'connected',
      plaintextCredentials: JSON.stringify({ token: 'sp' })
    });

    const first = await app.inject({ method: 'POST', url: '/v1/sync/run', payload: {} });
    expect(first.statusCode).toBe(200);
    expect(vaultStore.getAccount(USER_ID, 'qishui')?.cursor).toBe('c0');

    const del = await app.inject({ method: 'DELETE', url: '/v1/connections/apple-music' });
    expect(del.statusCode).toBe(200);

    const second = await app.inject({ method: 'POST', url: '/v1/sync/run', payload: {} });
    expect(second.statusCode).toBe(200);
    expect(vaultStore.getAccount(USER_ID, 'qishui')?.cursor).toBe('qishui-cursor-1');
    expect(spotify.addToLibrary).toHaveBeenCalledTimes(1);

    await app.close();
    vaultStore.close();
  });

  it('Apple 初始 expired + Spotify connected -> 挂起 QQ 拉取 -> 重连 Apple 成功：本轮冻结游标，下一轮补投', async () => {
    const vaultStore = new SqliteVaultStore({ dbPath: ':memory:', cipher: createCipher() });
    const gate = createDeferred();
    let fetchCalls = 0;
    const apple = createTarget('apple_music');
    const spotify = createTarget('spotify');
    const source = createSource('qq', async () => {
      fetchCalls += 1;
      await gate.promise;
      return {
        items: [sourceItem({ platform: 'qq', platformTrackId: 'qq-1' })],
        nextCursor: 'qq-cursor-1',
        hasMore: false
      };
    });
    const syncPipeline = createPipeline(vaultStore, {
      apple_music: apple.adapter,
      spotify: spotify.adapter
    });
    const app = createServer({
      vaultStore,
      syncPipeline,
      sourceAdapters: { qq: source },
      targetAdapters: { apple_music: apple.adapter, spotify: spotify.adapter },
      logger: false
    });

    vaultStore.saveAccount({
      userId: USER_ID,
      platform: 'qq',
      status: 'connected',
      plaintextCredentials: JSON.stringify({ uin: '1', qmKeyst: 'k' }),
      cursor: 'q0'
    });
    vaultStore.saveAccount({
      userId: USER_ID,
      platform: 'apple_music',
      status: 'expired',
      plaintextCredentials: JSON.stringify({ token: 'am' })
    });
    vaultStore.saveAccount({
      userId: USER_ID,
      platform: 'spotify',
      status: 'connected',
      plaintextCredentials: JSON.stringify({ token: 'sp' })
    });

    const pending = app.inject({ method: 'POST', url: '/v1/sync/run', payload: {} });
    await vi.waitFor(() => {
      expect(fetchCalls).toBe(1);
    });

    // 拉取挂起期间重连原 expired 的 Apple 目标（本轮已无法投递）
    const reconnect = await app.inject({
      method: 'POST',
      url: '/v1/connections/apple-music',
      payload: { developerToken: 'dev-token', mediaUserToken: 'media-user-token', storefront: 'cn' }
    });
    expect(reconnect.statusCode).toBe(200);
    expect(vaultStore.getAccount(USER_ID, 'apple_music')?.status).toBe('connected');

    gate.resolve();
    const first = await pending;
    expect(first.statusCode).toBe(200);
    expect(spotify.addToLibrary).toHaveBeenCalledTimes(1);
    expect(apple.addToLibrary).not.toHaveBeenCalled();
    expect(vaultStore.getAccount(USER_ID, 'qq')?.cursor).toBe('q0');

    // 下一轮：Apple 补投 1 次后才推进游标，Spotify 幂等不重复
    const second = await app.inject({ method: 'POST', url: '/v1/sync/run', payload: {} });
    expect(second.statusCode).toBe(200);
    expect(apple.addToLibrary).toHaveBeenCalledTimes(1);
    expect(spotify.addToLibrary).toHaveBeenCalledTimes(1);
    expect(vaultStore.getAccount(USER_ID, 'qq')?.cursor).toBe('qq-cursor-1');

    await app.close();
    vaultStore.close();
  });
});

// ---------------------------------------------------------------------------
// P1-2 目标在来源拉取期间失效：来源账号绝不误标 expired
// ---------------------------------------------------------------------------

describe('P1-2 来源拉取期间目标失效不得误伤来源账号', () => {
  it('挂起 QQ 拉取 -> Apple verify 变 expired -> 放行：QQ 保持 connected、Spotify 投递 1 次、游标不推进', async () => {
    const vaultStore = new SqliteVaultStore({ dbPath: ':memory:', cipher: createCipher() });
    const gate = createDeferred();
    let fetchCalls = 0;
    const apple = createTarget('apple_music', {
      checkAuthImpl: () => Promise.resolve({ valid: false, accountLabel: null, expiresAt: null })
    });
    const spotify = createTarget('spotify');
    const source = createSource('qq', async () => {
      fetchCalls += 1;
      await gate.promise;
      return { items: [sourceItem({ platform: 'qq', platformTrackId: 'qq-1' })], nextCursor: 'qq-cursor-1', hasMore: false };
    });
    const syncPipeline = createPipeline(vaultStore, {
      apple_music: apple.adapter,
      spotify: spotify.adapter
    });
    const app = createServer({
      vaultStore,
      syncPipeline,
      sourceAdapters: { qq: source },
      targetAdapters: { apple_music: apple.adapter, spotify: spotify.adapter },
      logger: false
    });

    vaultStore.saveAccount({
      userId: USER_ID,
      platform: 'qq',
      status: 'connected',
      plaintextCredentials: JSON.stringify({ uin: '1', qmKeyst: 'k' }),
      cursor: 'q0'
    });
    vaultStore.saveAccount({
      userId: USER_ID,
      platform: 'apple_music',
      status: 'connected',
      plaintextCredentials: JSON.stringify({ token: 'am' })
    });
    vaultStore.saveAccount({
      userId: USER_ID,
      platform: 'spotify',
      status: 'connected',
      plaintextCredentials: JSON.stringify({ token: 'sp' })
    });

    const pending = app.inject({ method: 'POST', url: '/v1/sync/run', payload: {} });
    await vi.waitFor(() => {
      expect(fetchCalls).toBe(1);
    });

    // 拉取挂起期间，Apple verify 判定授权失效
    const verifyRes = await app.inject({ method: 'POST', url: '/v1/connections/apple-music/verify' });
    expect(verifyRes.statusCode).toBe(200);
    expect(vaultStore.getAccount(USER_ID, 'apple_music')?.status).toBe('expired');

    gate.resolve();
    const res = await pending;
    expect(res.statusCode).toBe(200);

    expect(vaultStore.getAccount(USER_ID, 'qq')?.status).toBe('connected');
    expect(vaultStore.getAccount(USER_ID, 'qq')?.cursor).toBe('q0');
    expect(spotify.addToLibrary).toHaveBeenCalledTimes(1);
    expect(apple.addToLibrary).not.toHaveBeenCalled();

    await app.close();
    vaultStore.close();
  });
});

// ---------------------------------------------------------------------------
// P1-3 DELETE 后在途连接请求严禁复活绑定
// ---------------------------------------------------------------------------

describe('P1-3 DELETE 后在途连接请求零复活', () => {
  it('Apple Music 直连校验途中 DELETE：返回 409 且不落库', async () => {
    const vaultStore = new SqliteVaultStore({ dbPath: ':memory:', cipher: createCipher() });
    const gate = createDeferred();
    const apple = createTarget('apple_music', {
      checkAuthImpl: async () => {
        await gate.promise;
        return { valid: true, accountLabel: 'am-user', expiresAt: null };
      }
    });
    const syncPipeline = createPipeline(vaultStore, { apple_music: apple.adapter });
    const app = createServer({
      vaultStore,
      syncPipeline,
      targetAdapters: { apple_music: apple.adapter },
      logger: false
    });

    const pending = app.inject({
      method: 'POST',
      url: '/v1/connections/apple-music',
      payload: { developerToken: 'd', mediaUserToken: 'm', storefront: 'us' }
    });
    await vi.waitFor(() => {
      expect(apple.checkAuth).toHaveBeenCalledTimes(1);
    });

    const del = await app.inject({ method: 'DELETE', url: '/v1/connections/apple-music' });
    expect(del.statusCode).toBe(200);

    gate.resolve();
    const res = await pending;
    expect(res.statusCode).toBe(409);
    expect(vaultStore.getAccount(USER_ID, 'apple_music')).toBeNull();

    await app.close();
    vaultStore.close();
  });

  it('Spotify 直连校验途中 DELETE 并立即换绑：返回 409 且保留新凭据', async () => {
    const vaultStore = new SqliteVaultStore({ dbPath: ':memory:', cipher: createCipher() });
    const gate = createDeferred();
    const spotify = createTarget('spotify', {
      checkAuthImpl: async () => {
        await gate.promise;
        return { valid: true, accountLabel: 'sp-user', expiresAt: null };
      }
    });
    const syncPipeline = createPipeline(vaultStore, { spotify: spotify.adapter });
    const app = createServer({
      vaultStore,
      syncPipeline,
      targetAdapters: { spotify: spotify.adapter },
      logger: false
    });

    const pending = app.inject({
      method: 'POST',
      url: '/v1/connections/spotify',
      payload: {
        clientId: 'cid',
        clientSecret: 'secret',
        accessToken: 'stale-token',
        refreshToken: 'stale-refresh',
        expiresAt: Date.now() + 3_600_000
      }
    });
    await vi.waitFor(() => {
      expect(spotify.checkAuth).toHaveBeenCalledTimes(1);
    });

    await app.inject({ method: 'DELETE', url: '/v1/connections/spotify' });
    vaultStore.saveAccount({
      userId: USER_ID,
      platform: 'spotify',
      status: 'connected',
      plaintextCredentials: JSON.stringify({ accessToken: 'rebound-token' })
    });

    gate.resolve();
    const res = await pending;
    expect(res.statusCode).toBe(409);

    const account = vaultStore.getAccount(USER_ID, 'spotify');
    expect(account?.status).toBe('connected');
    expect(account?.credentials).toContain('rebound-token');
    expect(account?.credentials).not.toContain('stale-token');

    await app.close();
    vaultStore.close();
  });

  it('网易云 verifyCookie 途中 DELETE：返回 409 且不落库', async () => {
    const vaultStore = new SqliteVaultStore({ dbPath: ':memory:', cipher: createCipher() });
    const neteaseAdapter = new NeteaseSourceAdapter();
    const gate = createDeferred();
    const verifyCookieSpy = vi.spyOn(neteaseAdapter, 'verifyCookie').mockImplementation(async () => {
      await gate.promise;
      return { uid: '100', nickname: '网易用户', bridgeBaseUrl: 'http://127.0.0.1:3000' };
    });
    const syncPipeline = createPipeline(vaultStore, {});
    const app = createServer({
      vaultStore,
      syncPipeline,
      sourceAdapters: { netease: neteaseAdapter },
      neteaseSourceAdapter: neteaseAdapter,
      logger: false
    });

    const pending = app.inject({
      method: 'POST',
      url: '/v1/connections/netease',
      payload: { cookie: 'MUSIC_U=abc', bridgeBaseUrl: 'http://127.0.0.1:3000' }
    });
    await vi.waitFor(() => {
      expect(verifyCookieSpy).toHaveBeenCalledTimes(1);
    });

    await app.inject({ method: 'DELETE', url: '/v1/connections/netease' });

    gate.resolve();
    const res = await pending;
    expect(res.statusCode).toBe(409);
    expect(vaultStore.getAccount(USER_ID, 'netease')).toBeNull();

    await app.close();
    vaultStore.close();
  });

  it('QQ 直连校验途中空绑定 DELETE：返回 409 且不落库', async () => {
    const vaultStore = new SqliteVaultStore({ dbPath: ':memory:', cipher: createCipher() });
    const qqAdapter = new QqMusicSourceAdapter();
    const gate = createDeferred();
    const checkAuthSpy = vi.spyOn(qqAdapter, 'checkAuth').mockImplementation(async () => {
      await gate.promise;
      return { valid: true, accountLabel: 'QQ 用户', expiresAt: null };
    });
    const syncPipeline = createPipeline(vaultStore, {});
    const app = createServer({
      vaultStore,
      syncPipeline,
      sourceAdapters: { qq: qqAdapter },
      qqSourceAdapter: qqAdapter,
      logger: false
    });

    const pending = app.inject({
      method: 'POST',
      url: '/v1/connections/qq',
      payload: { uin: '123456', qmKeyst: 'keyst' }
    });
    await vi.waitFor(() => {
      expect(checkAuthSpy).toHaveBeenCalledTimes(1);
    });

    // 空绑定 DELETE 同样必须递增连接代次
    const del = await app.inject({ method: 'DELETE', url: '/v1/connections/qq' });
    expect(del.statusCode).toBe(200);

    gate.resolve();
    const res = await pending;
    expect(res.statusCode).toBe(409);
    expect(vaultStore.getAccount(USER_ID, 'qq')).toBeNull();

    await app.close();
    vaultStore.close();
  });

  it('Spotify OAuth callback 换取令牌途中 DELETE：返回 409 且不落库', async () => {
    const vaultStore = new SqliteVaultStore({ dbPath: ':memory:', cipher: createCipher() });
    const spotify = createTarget('spotify');
    const gate = createDeferred();
    const oauthFetch = vi.fn(async () => {
      await gate.promise;
      return new Response(
        JSON.stringify({
          access_token: 'sp-access',
          refresh_token: 'sp-refresh',
          expires_in: 3600,
          token_type: 'Bearer'
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    });
    const syncPipeline = createPipeline(vaultStore, { spotify: spotify.adapter });
    const app = createServer({
      vaultStore,
      syncPipeline,
      targetAdapters: { spotify: spotify.adapter },
      spotifyOauthFetch: oauthFetch,
      logger: false
    });

    const startRes = await app.inject({
      method: 'POST',
      url: '/v1/connections/spotify/oauth/start',
      payload: { clientId: 'cid', clientSecret: 'secret' }
    });
    expect(startRes.statusCode).toBe(200);
    const { state } = startRes.json<{ state: string }>();

    const pending = app.inject({
      method: 'POST',
      url: '/v1/connections/spotify/oauth/callback',
      payload: { state, code: 'valid-code' }
    });
    await vi.waitFor(() => {
      expect(oauthFetch).toHaveBeenCalledTimes(1);
    });

    await app.inject({ method: 'DELETE', url: '/v1/connections/spotify' });

    gate.resolve();
    const res = await pending;
    expect(res.statusCode).toBe(409);
    expect(vaultStore.getAccount(USER_ID, 'spotify')).toBeNull();

    await app.close();
    vaultStore.close();
  });

  it('QQ 扫码 poll 途中 DELETE：返回 stale 且不复活绑定', async () => {
    const vaultStore = new SqliteVaultStore({ dbPath: ':memory:', cipher: createCipher() });
    const qqAdapter = new QqMusicSourceAdapter();
    const gate = createDeferred();
    const qrClient = {
      startQrLogin: vi.fn(() =>
        Promise.resolve({
          sessionId: 'qq-qr-1',
          qrsig: 'sig',
          qrImageDataUrl: null,
          qrUrl: null,
          jar: new Map<string, string>(),
          createdAt: Date.now(),
          expiresAt: Date.now() + 60_000,
          lastPolledAt: 0
        })
      ),
      pollQrLogin: vi.fn(async () => {
        await gate.promise;
        return {
          status: 'confirmed' as const,
          message: 'ok',
          credentials: {
            uin: '123456',
            qmKeyst: 'keyst',
            cookie: 'uin=123456; qm_keyst=keyst',
            platformUserId: '123456',
            nickname: 'QQ 用户',
            expiresAt: null
          }
        };
      })
    };
    const syncPipeline = createPipeline(vaultStore, {});
    const app = createServer({
      vaultStore,
      syncPipeline,
      sourceAdapters: { qq: qqAdapter },
      qqSourceAdapter: qqAdapter,
      qqQrClient: qrClient as unknown as QqQrLoginClient,
      logger: false
    });

    const startRes = await app.inject({ method: 'POST', url: '/v1/connections/qq/qr/start' });
    expect(startRes.statusCode).toBe(200);
    const { sessionId } = startRes.json<{ sessionId: string }>();

    const pending = app.inject({ method: 'GET', url: `/v1/connections/qq/qr/${sessionId}` });
    await vi.waitFor(() => {
      expect(qrClient.pollQrLogin).toHaveBeenCalledTimes(1);
    });

    await app.inject({ method: 'DELETE', url: '/v1/connections/qq' });

    gate.resolve();
    const res = await pending;
    expect(res.statusCode).toBe(200);
    expect(res.json<{ stale?: boolean }>().stale).toBe(true);
    expect(vaultStore.getAccount(USER_ID, 'qq')).toBeNull();

    await app.close();
    vaultStore.close();
  });

  it('网易云扫码 poll 途中 DELETE：返回 stale 且不复活绑定', async () => {
    const vaultStore = new SqliteVaultStore({ dbPath: ':memory:', cipher: createCipher() });
    const neteaseAdapter = new NeteaseSourceAdapter();
    vi.spyOn(neteaseAdapter, 'verifyCookie').mockResolvedValue({
      uid: '100',
      nickname: '网易用户',
      bridgeBaseUrl: 'http://127.0.0.1:3000'
    });
    const gate = createDeferred();
    const qrClient = {
      startQrLogin: vi.fn(() =>
        Promise.resolve({
          sessionId: 'ne-qr-1',
          unikey: 'unikey',
          bridgeBaseUrl: 'http://127.0.0.1:3000',
          qrUrl: null,
          qrImageDataUrl: null,
          createdAt: Date.now(),
          expiresAt: Date.now() + 60_000,
          cooldownUntil: 0
        })
      ),
      pollQrLogin: vi.fn(async () => {
        await gate.promise;
        return {
          status: 'confirmed' as const,
          message: 'ok',
          cookie: 'MUSIC_U=abc',
          bridgeBaseUrl: 'http://127.0.0.1:3000'
        };
      })
    };
    const syncPipeline = createPipeline(vaultStore, {});
    const app = createServer({
      vaultStore,
      syncPipeline,
      sourceAdapters: { netease: neteaseAdapter },
      neteaseSourceAdapter: neteaseAdapter,
      neteaseQrClient: qrClient as unknown as NeteaseQrLoginClient,
      logger: false
    });

    const startRes = await app.inject({ method: 'POST', url: '/v1/connections/netease/qr/start' });
    expect(startRes.statusCode).toBe(200);
    const { sessionId } = startRes.json<{ sessionId: string }>();

    const pending = app.inject({ method: 'GET', url: `/v1/connections/netease/qr/${sessionId}` });
    await vi.waitFor(() => {
      expect(qrClient.pollQrLogin).toHaveBeenCalledTimes(1);
    });

    await app.inject({ method: 'DELETE', url: '/v1/connections/netease' });

    gate.resolve();
    const res = await pending;
    expect(res.statusCode).toBe(200);
    expect(res.json<{ stale?: boolean }>().stale).toBe(true);
    expect(vaultStore.getAccount(USER_ID, 'netease')).toBeNull();

    await app.close();
    vaultStore.close();
  });

  it('Apple 网页登录启动途中 DELETE：立即关闭浏览器句柄并返回取消态', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mp-p1-apple-web-'));
    const vaultStore = new SqliteVaultStore({ dbPath: ':memory:', cipher: createCipher() });
    const gate = createDeferred();
    const closeSpy = vi.fn(() => Promise.resolve());
    const handle: SpawnedBrowserHandle = {
      pid: 4242,
      wsEndpoint: 'ws://127.0.0.1:9222/devtools/browser/fake',
      isAlive: () => true,
      close: closeSpy
    };
    const manager = new AppleMusicWebLoginManager({
      dataDir: dir,
      detectBrowser: () => '/fake/chrome',
      launchBrowser: async () => {
        await gate.promise;
        return handle;
      }
    });
    const syncPipeline = createPipeline(vaultStore, {});
    const app = createServer({
      vaultStore,
      syncPipeline,
      appleMusicWebLoginManager: manager,
      logger: false
    });

    try {
      const pending = app.inject({
        method: 'POST',
        url: '/v1/connections/apple-music/web-login/start'
      });
      // 等待会话登记完成（浏览器启动挂起中）
      await new Promise((resolve) => setTimeout(resolve, 10));

      const del = await app.inject({ method: 'DELETE', url: '/v1/connections/apple-music' });
      expect(del.statusCode).toBe(200);

      gate.resolve();
      const res = await pending;
      expect(res.statusCode).toBe(200);
      expect(res.json<{ status: string }>().status).toBe('expired');
      expect(closeSpy).toHaveBeenCalledTimes(1);
      expect(vaultStore.getAccount(USER_ID, 'apple_music')).toBeNull();
    } finally {
      await app.close();
      vaultStore.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('QQ 网页登录启动途中 DELETE：立即关闭浏览器句柄并返回取消态', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mp-p1-qq-web-'));
    const vaultStore = new SqliteVaultStore({ dbPath: ':memory:', cipher: createCipher() });
    const gate = createDeferred();
    const closeSpy = vi.fn(() => Promise.resolve());
    const handle: QqSpawnedBrowserHandle = {
      pid: 4343,
      wsEndpoint: 'ws://127.0.0.1:9223/devtools/browser/fake',
      isAlive: () => true,
      close: closeSpy
    };
    const manager = new QqMusicWebLoginManager({
      dataDir: dir,
      detectBrowser: () => '/fake/chrome',
      launchBrowser: async () => {
        await gate.promise;
        return handle;
      }
    });
    const syncPipeline = createPipeline(vaultStore, {});
    const app = createServer({
      vaultStore,
      syncPipeline,
      qqWebLoginManager: manager,
      logger: false
    });

    try {
      const pending = app.inject({ method: 'POST', url: '/v1/connections/qq/web-login/start' });

      // 等待会话登记完成（启动中）
      await new Promise((resolve) => setTimeout(resolve, 10));

      const del = await app.inject({ method: 'DELETE', url: '/v1/connections/qq' });
      expect(del.statusCode).toBe(200);

      gate.resolve();
      const res = await pending;
      expect(res.statusCode).toBe(200);
      expect(res.json<{ status: string }>().status).toBe('expired');
      expect(closeSpy).toHaveBeenCalledTimes(1);
      expect(vaultStore.getAccount(USER_ID, 'qq')).toBeNull();
    } finally {
      await app.close();
      vaultStore.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// P1-5 QQ / 网易云历史导入串号防护
// ---------------------------------------------------------------------------

describe('P1-5 历史导入会话必须绑定当前来源绑定', () => {
  it('网易云原位换绑后持旧 importSessionId 续页：零拉取零写入', async () => {
    const vaultStore = new SqliteVaultStore({ dbPath: ':memory:', cipher: createCipher() });
    const neteaseAdapter = new NeteaseSourceAdapter();
    const spotify = createTarget('spotify');
    const fetchBatch = vi.spyOn(neteaseAdapter, 'fetchHistoryBatch').mockResolvedValue({
      items: [
        {
          platform: 'netease',
          platformTrackId: 'ne-1',
          title: '晴天',
          artist: '周杰伦',
          album: '叶惠美',
          isrc: 'CNZ120300001',
          durationMs: 180_000,
          url: null,
          collectedAt: null
        }
      ],
      nextCursor: '2',
      hasMore: true,
      total: 2
    });
    vi.spyOn(neteaseAdapter, 'verifyCookie').mockResolvedValue({
      uid: '200',
      nickname: '新用户',
      bridgeBaseUrl: 'http://127.0.0.1:3000'
    });

    const syncPipeline = createPipeline(vaultStore, { spotify: spotify.adapter });
    const app = createServer({
      vaultStore,
      syncPipeline,
      targetAdapters: { spotify: spotify.adapter },
      neteaseSourceAdapter: neteaseAdapter,
      logger: false
    });

    vaultStore.saveAccount({
      userId: USER_ID,
      platform: 'netease',
      status: 'connected',
      plaintextCredentials: JSON.stringify({
        cookie: 'MUSIC_U=old',
        uid: '100',
        bridgeBaseUrl: 'http://127.0.0.1:3000'
      })
    });
    vaultStore.saveAccount({
      userId: USER_ID,
      platform: 'spotify',
      status: 'connected',
      plaintextCredentials: JSON.stringify({ token: 'sp' })
    });

    const first = await app.inject({
      method: 'POST',
      url: '/v1/connections/netease/import-history',
      payload: { pageSize: 1 }
    });
    expect(first.statusCode).toBe(200);
    const firstBody = first.json<{ importSessionId: string | null; importedCount: number }>();
    expect(firstBody.importedCount).toBe(1);
    const staleSessionId = firstBody.importSessionId;
    expect(typeof staleSessionId).toBe('string');

    // 原位换绑（同一行 id，凭据变更）
    const rebind = await app.inject({
      method: 'POST',
      url: '/v1/connections/netease',
      payload: { cookie: 'MUSIC_U=new', bridgeBaseUrl: 'http://127.0.0.1:3000' }
    });
    expect(rebind.statusCode).toBe(200);

    const fetchCallsBefore = fetchBatch.mock.calls.length;
    const stale = await app.inject({
      method: 'POST',
      url: '/v1/connections/netease/import-history',
      payload: { pageSize: 1, importSessionId: staleSessionId }
    });
    expect(stale.statusCode).toBe(200);
    expect(stale.json<Record<string, unknown>>()).toMatchObject({
      status: 'aborted',
      aborted: true,
      importedCount: 0,
      hasMore: false,
      nextCursor: null,
      importSessionId: null
    });
    expect(fetchBatch.mock.calls.length).toBe(fetchCallsBefore);
    expect(spotify.addToLibrary).toHaveBeenCalledTimes(1);

    await app.close();
    vaultStore.close();
  });

  it('QQ DELETE 重连后持旧 importSessionId 续页：零拉取零写入', async () => {
    const vaultStore = new SqliteVaultStore({ dbPath: ':memory:', cipher: createCipher() });
    const qqAdapter = new QqMusicSourceAdapter();
    const spotify = createTarget('spotify');
    const fetchAll = vi.spyOn(qqAdapter, 'fetchAllLikes').mockResolvedValue({
      items: [
        {
          platform: 'qq',
          platformTrackId: 'qq-1',
          title: '晴天',
          artist: '周杰伦',
          album: '叶惠美',
          isrc: 'CNZ120300001',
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

    const syncPipeline = createPipeline(vaultStore, { spotify: spotify.adapter });
    const app = createServer({
      vaultStore,
      syncPipeline,
      targetAdapters: { spotify: spotify.adapter },
      qqSourceAdapter: qqAdapter,
      logger: false
    });

    vaultStore.saveAccount({
      userId: USER_ID,
      platform: 'qq',
      status: 'connected',
      plaintextCredentials: JSON.stringify({ uin: '1', qmKeyst: 'k', cookie: 'uin=1; qm_keyst=k' })
    });
    vaultStore.saveAccount({
      userId: USER_ID,
      platform: 'spotify',
      status: 'connected',
      plaintextCredentials: JSON.stringify({ token: 'sp' })
    });

    const first = await app.inject({
      method: 'POST',
      url: '/v1/connections/qq/import-history',
      payload: { pageSize: 1 }
    });
    expect(first.statusCode).toBe(200);
    const staleSessionId = first.json<{ importSessionId: string | null }>().importSessionId;
    expect(typeof staleSessionId).toBe('string');

    await app.inject({ method: 'DELETE', url: '/v1/connections/qq' });
    vaultStore.saveAccount({
      userId: USER_ID,
      platform: 'qq',
      status: 'connected',
      plaintextCredentials: JSON.stringify({ uin: '2', qmKeyst: 'k2', cookie: 'uin=2; qm_keyst=k2' })
    });

    const fetchCallsBefore = fetchAll.mock.calls.length;
    const stale = await app.inject({
      method: 'POST',
      url: '/v1/connections/qq/import-history',
      payload: { pageSize: 1, importSessionId: staleSessionId }
    });
    expect(stale.statusCode).toBe(200);
    expect(stale.json<Record<string, unknown>>()).toMatchObject({
      status: 'aborted',
      aborted: true,
      importedCount: 0
    });
    expect(fetchAll.mock.calls.length).toBe(fetchCallsBefore);
    expect(spotify.addToLibrary).toHaveBeenCalledTimes(1);

    await app.close();
    vaultStore.close();
  });

  it('QQ 取页期间 DELETE 来源：aborted、零新增权威曲目、零投递', async () => {
    const vaultStore = new SqliteVaultStore({ dbPath: ':memory:', cipher: createCipher() });
    const qqAdapter = new QqMusicSourceAdapter();
    const spotify = createTarget('spotify');
    vi.spyOn(qqAdapter, 'fetchAllLikes').mockImplementation(() => {
      vaultStore.deleteAccount?.(USER_ID, 'qq');
      return Promise.resolve({
        items: [
          {
            platform: 'qq',
            platformTrackId: 'qq-1',
            title: '晴天',
            artist: '周杰伦',
            album: '叶惠美',
            isrc: 'CNZ120300001',
            durationMs: 180_000,
            url: null,
            collectedAt: null
          }
        ],
        nextCursor: '1',
        hasMore: false,
        total: 1,
        offset: 0,
        limit: 1
      });
    });

    const syncPipeline = createPipeline(vaultStore, { spotify: spotify.adapter });
    const app = createServer({
      vaultStore,
      syncPipeline,
      targetAdapters: { spotify: spotify.adapter },
      qqSourceAdapter: qqAdapter,
      logger: false
    });

    vaultStore.saveAccount({
      userId: USER_ID,
      platform: 'qq',
      status: 'connected',
      plaintextCredentials: JSON.stringify({ uin: '1', qmKeyst: 'k', cookie: 'uin=1; qm_keyst=k' })
    });
    vaultStore.saveAccount({
      userId: USER_ID,
      platform: 'spotify',
      status: 'connected',
      plaintextCredentials: JSON.stringify({ token: 'sp' })
    });

    const res = await app.inject({
      method: 'POST',
      url: '/v1/connections/qq/import-history',
      payload: { pageSize: 1 }
    });
    expect(res.statusCode).toBe(200);
    expect(res.json<Record<string, unknown>>()).toMatchObject({
      status: 'aborted',
      aborted: true,
      importedCount: 0,
      hasMore: false
    });
    expect(spotify.addToLibrary).not.toHaveBeenCalled();
    expect(vaultStore.queryTracks({ userId: USER_ID, limit: 50, offset: 0 }).total).toBe(0);

    await app.close();
    vaultStore.close();
  });

  it('网易云目标目录搜索期间 DELETE 来源：aborted、零新增权威曲目、零投递', async () => {
    const vaultStore = new SqliteVaultStore({ dbPath: ':memory:', cipher: createCipher() });
    const neteaseAdapter = new NeteaseSourceAdapter();
    const spotify = createTarget('spotify', {
      onSearch: () => {
        vaultStore.deleteAccount?.(USER_ID, 'netease');
      }
    });
    vi.spyOn(neteaseAdapter, 'fetchHistoryBatch').mockResolvedValue({
      items: [
        {
          platform: 'netease',
          platformTrackId: 'ne-1',
          title: '晴天',
          artist: '周杰伦',
          album: '叶惠美',
          isrc: 'CNZ120300001',
          durationMs: 180_000,
          url: null,
          collectedAt: null
        }
      ],
      nextCursor: '2',
      hasMore: false,
      total: 1
    });

    const syncPipeline = createPipeline(vaultStore, { spotify: spotify.adapter });
    const app = createServer({
      vaultStore,
      syncPipeline,
      targetAdapters: { spotify: spotify.adapter },
      neteaseSourceAdapter: neteaseAdapter,
      logger: false
    });

    vaultStore.saveAccount({
      userId: USER_ID,
      platform: 'netease',
      status: 'connected',
      plaintextCredentials: JSON.stringify({
        cookie: 'MUSIC_U=ok',
        uid: '100',
        bridgeBaseUrl: 'http://127.0.0.1:3000'
      })
    });
    vaultStore.saveAccount({
      userId: USER_ID,
      platform: 'spotify',
      status: 'connected',
      plaintextCredentials: JSON.stringify({ token: 'sp' })
    });

    const res = await app.inject({
      method: 'POST',
      url: '/v1/connections/netease/import-history',
      payload: { pageSize: 1 }
    });
    expect(res.statusCode).toBe(200);
    expect(res.json<Record<string, unknown>>()).toMatchObject({
      status: 'aborted',
      aborted: true,
      importedCount: 0
    });
    expect(spotify.addToLibrary).not.toHaveBeenCalled();
    expect(vaultStore.queryTracks({ userId: USER_ID, limit: 50, offset: 0 }).total).toBe(0);

    await app.close();
    vaultStore.close();
  });
});

// ---------------------------------------------------------------------------
// P2 脱敏与上游错误分类
// ---------------------------------------------------------------------------

describe('P2 账号标签脱敏与上游错误不得误判过期', () => {
  it('网易云上游 503/超时：抛 UPSTREAM_ERROR，账号状态与时间戳保持不变', async () => {
    const vaultStore = new SqliteVaultStore({ dbPath: ':memory:', cipher: createCipher() });
    const neteaseAdapter = new NeteaseSourceAdapter();
    vi.spyOn(neteaseAdapter, 'checkAuth').mockRejectedValue(
      new DomainError('UPSTREAM_ERROR', '网易云账号校验服务暂不可用')
    );
    const syncPipeline = createPipeline(vaultStore, {});
    const app = createServer({
      vaultStore,
      syncPipeline,
      sourceAdapters: { netease: neteaseAdapter },
      neteaseSourceAdapter: neteaseAdapter,
      logger: false
    });

    const saved = vaultStore.saveAccount({
      userId: USER_ID,
      platform: 'netease',
      status: 'connected',
      plaintextCredentials: JSON.stringify({
        cookie: 'MUSIC_U=ok',
        uid: '100',
        bridgeBaseUrl: 'http://127.0.0.1:3000'
      }),
      lastVerifiedAt: 1_000,
      now: 1_000
    });

    const res = await app.inject({ method: 'POST', url: '/v1/connections/netease/verify' });
    expect(res.statusCode).toBeGreaterThanOrEqual(500);

    const account = vaultStore.getAccount(USER_ID, 'netease');
    expect(account?.status).toBe('connected');
    expect(account?.lastVerifiedAt).toBe(saved.lastVerifiedAt);

    await app.close();
    vaultStore.close();
  });

  it('网易云 verify 无昵称时 accountLabel 返回 null，绝不回传完整账号 ID', async () => {
    const vaultStore = new SqliteVaultStore({ dbPath: ':memory:', cipher: createCipher() });
    const neteaseAdapter = new NeteaseSourceAdapter();
    vi.spyOn(neteaseAdapter, 'checkAuth').mockResolvedValue({
      valid: true,
      accountLabel: null,
      expiresAt: null
    });
    const syncPipeline = createPipeline(vaultStore, {});
    const app = createServer({
      vaultStore,
      syncPipeline,
      sourceAdapters: { netease: neteaseAdapter },
      neteaseSourceAdapter: neteaseAdapter,
      logger: false
    });

    vaultStore.saveAccount({
      userId: USER_ID,
      platform: 'netease',
      status: 'connected',
      plaintextCredentials: JSON.stringify({
        cookie: 'MUSIC_U=ok',
        uid: '1234567890',
        bridgeBaseUrl: 'http://127.0.0.1:3000'
      })
    });

    const res = await app.inject({ method: 'POST', url: '/v1/connections/netease/verify' });
    expect(res.statusCode).toBe(200);
    const body = res.json<{ accountLabel: string | null }>();
    expect(body.accountLabel).toBeNull();
    expect(JSON.stringify(body)).not.toContain('1234567890');

    await app.close();
    vaultStore.close();
  });

  it('PATCH /v1/settings 拒绝包含用户名/密码/查询参数/片段的网易云桥地址', async () => {
    const vaultStore = new SqliteVaultStore({ dbPath: ':memory:', cipher: createCipher() });
    const syncPipeline = createPipeline(vaultStore, {});
    const app = createServer({ vaultStore, syncPipeline, logger: false });

    const rejected = [
      'http://user:pass@127.0.0.1:3000',
      'http://127.0.0.1:3000/?cookie=MUSIC_U%3Dabc',
      'http://127.0.0.1:3000/#token=abc'
    ];
    for (const url of rejected) {
      const res = await app.inject({
        method: 'PATCH',
        url: '/v1/settings',
        payload: { neteaseBridgeUrl: url }
      });
      expect(res.statusCode).toBe(400);
    }

    const ok = await app.inject({
      method: 'PATCH',
      url: '/v1/settings',
      payload: { neteaseBridgeUrl: 'http://127.0.0.1:3000' }
    });
    expect(ok.statusCode).toBe(200);
    expect(vaultStore.getUserSettings(USER_ID).neteaseBridgeUrl).toBe('http://127.0.0.1:3000');

    await app.close();
    vaultStore.close();
  });
});

// ---------------------------------------------------------------------------
// P1-3 收口：qr/start 必须复核连接代次（挂起 startQrLogin 期间 DELETE 不得登记会话）
// ---------------------------------------------------------------------------

describe('P1-3 qr/start 启动期间连接代次变化严禁登记会话', () => {
  it('QQ startQrLogin 挂起期间空绑定 DELETE：返回 409、会话未登记、无法 poll 复活', async () => {
    const vaultStore = new SqliteVaultStore({ dbPath: ':memory:', cipher: createCipher() });
    const qqAdapter = new QqMusicSourceAdapter();
    const gate = createDeferred();
    const qrClient = {
      startQrLogin: vi.fn(async () => {
        await gate.promise;
        return {
          sessionId: 'qq-qr-epoch',
          qrsig: 'sig',
          qrImageDataUrl: null,
          qrUrl: null,
          jar: new Map<string, string>(),
          createdAt: Date.now(),
          expiresAt: Date.now() + 60_000,
          lastPolledAt: 0
        };
      }),
      pollQrLogin: vi.fn(() => Promise.resolve({ status: 'pending' as const, message: 'pending' }))
    };
    const syncPipeline = createPipeline(vaultStore, {});
    const app = createServer({
      vaultStore,
      syncPipeline,
      sourceAdapters: { qq: qqAdapter },
      qqSourceAdapter: qqAdapter,
      qqQrClient: qrClient as unknown as QqQrLoginClient,
      logger: false
    });

    const pending = app.inject({ method: 'POST', url: '/v1/connections/qq/qr/start' });
    await vi.waitFor(() => {
      expect(qrClient.startQrLogin).toHaveBeenCalledTimes(1);
    });

    // 空绑定 DELETE 同样递增连接代次
    const del = await app.inject({ method: 'DELETE', url: '/v1/connections/qq' });
    expect(del.statusCode).toBe(200);

    gate.resolve();
    const res = await pending;
    expect(res.statusCode).toBe(409);

    // 会话未登记：poll 必须 404，绝不复活绑定
    const poll = await app.inject({ method: 'GET', url: '/v1/connections/qq/qr/qq-qr-epoch' });
    expect(poll.statusCode).toBe(404);
    expect(qrClient.pollQrLogin).not.toHaveBeenCalled();
    expect(vaultStore.getAccount(USER_ID, 'qq')).toBeNull();

    await app.close();
    vaultStore.close();
  });

  it('网易云 startQrLogin 挂起期间空绑定 DELETE：返回 409、会话未登记、无法 poll 复活', async () => {
    const vaultStore = new SqliteVaultStore({ dbPath: ':memory:', cipher: createCipher() });
    const neteaseAdapter = new NeteaseSourceAdapter();
    const gate = createDeferred();
    const qrClient = {
      startQrLogin: vi.fn(async () => {
        await gate.promise;
        return {
          sessionId: 'ne-qr-epoch',
          unikey: 'unikey',
          bridgeBaseUrl: 'http://127.0.0.1:3000',
          qrUrl: null,
          qrImageDataUrl: null,
          createdAt: Date.now(),
          expiresAt: Date.now() + 60_000,
          cooldownUntil: 0
        };
      }),
      pollQrLogin: vi.fn(() => Promise.resolve({ status: 'pending' as const, message: 'pending' }))
    };
    const syncPipeline = createPipeline(vaultStore, {});
    const app = createServer({
      vaultStore,
      syncPipeline,
      sourceAdapters: { netease: neteaseAdapter },
      neteaseSourceAdapter: neteaseAdapter,
      neteaseQrClient: qrClient as unknown as NeteaseQrLoginClient,
      logger: false
    });

    const pending = app.inject({ method: 'POST', url: '/v1/connections/netease/qr/start' });
    await vi.waitFor(() => {
      expect(qrClient.startQrLogin).toHaveBeenCalledTimes(1);
    });

    const del = await app.inject({ method: 'DELETE', url: '/v1/connections/netease' });
    expect(del.statusCode).toBe(200);

    gate.resolve();
    const res = await pending;
    expect(res.statusCode).toBe(409);

    const poll = await app.inject({
      method: 'GET',
      url: '/v1/connections/netease/qr/ne-qr-epoch'
    });
    expect(poll.statusCode).toBe(404);
    expect(qrClient.pollQrLogin).not.toHaveBeenCalled();
    expect(vaultStore.getAccount(USER_ID, 'netease')).toBeNull();

    await app.close();
    vaultStore.close();
  });
});

// ---------------------------------------------------------------------------
// P1-6 收口：不经 DELETE 直接 POST 换绑不同目标账号不得被旧 synced 状态假成功跳过
// ---------------------------------------------------------------------------

describe('P1-6 直接换绑不同目标账号必须轮换绑定实例', () => {
  it('Spotify A 同步 -> 同账号刷新幂等 -> 直接 POST 换绑 B：B 实际投递 1 次，权威曲目不重复', async () => {
    const vaultStore = new SqliteVaultStore({ dbPath: ':memory:', cipher: createCipher() });
    let platformUserId = 'spotify-user-A';
    const spotify = createTarget('spotify', {
      checkAuthImpl: () =>
        Promise.resolve({
          valid: true,
          accountLabel: platformUserId,
          platformUserId,
          expiresAt: null
        })
    });
    const source = createSource('qishui');
    const syncPipeline = createPipeline(vaultStore, { spotify: spotify.adapter });
    const app = createServer({
      vaultStore,
      syncPipeline,
      sourceAdapters: { qishui: source },
      targetAdapters: { spotify: spotify.adapter },
      logger: false
    });

    vaultStore.saveAccount({
      userId: USER_ID,
      platform: 'qishui',
      status: 'connected',
      plaintextCredentials: JSON.stringify({ sessionId: 'qs' }),
      cursor: null
    });

    const connect = async (userId: string, accessToken: string): Promise<string> => {
      platformUserId = userId;
      const res = await app.inject({
        method: 'POST',
        url: '/v1/connections/spotify',
        payload: {
          clientId: 'client-1',
          accessToken,
          refreshToken: `refresh-${accessToken}`,
          expiresAt: Date.now() + 3_600_000
        }
      });
      expect(res.statusCode).toBe(200);
      return res.json<{ connection: { id: string } }>().connection.id;
    };

    const runSync = async (): Promise<void> => {
      const res = await app.inject({ method: 'POST', url: '/v1/sync/run', payload: {} });
      expect(res.statusCode).toBe(200);
    };

    // 1) 绑定 A 并同步：A 实际投递 1 次
    const idA = await connect('spotify-user-A', 'token-a1');
    await runSync();
    expect(spotify.addToLibrary).toHaveBeenCalledTimes(1);

    // 2) 同账号 A 刷新 accessToken：不得轮换绑定行，再同步必须幂等跳过
    const idA2 = await connect('spotify-user-A', 'token-a2');
    expect(idA2).toBe(idA);
    await runSync();
    expect(spotify.addToLibrary).toHaveBeenCalledTimes(1);

    // 3) 不经 DELETE 直接换绑不同账号 B：必须轮换绑定行主键
    const idB = await connect('spotify-user-B', 'token-b1');
    expect(idB).not.toBe(idA);
    await runSync();
    // B 首次必须真正调用 addToLibrary（A/B 合计 2 次）
    expect(spotify.addToLibrary).toHaveBeenCalledTimes(2);

    // 4) B 同账号刷新后再同步：幂等跳过
    const idB2 = await connect('spotify-user-B', 'token-b2');
    expect(idB2).toBe(idB);
    await runSync();
    expect(spotify.addToLibrary).toHaveBeenCalledTimes(2);

    const tracks = vaultStore.queryTracks({ userId: USER_ID, limit: 50, offset: 0 });
    expect(tracks.total).toBe(1);

    await app.close();
    vaultStore.close();
  });
});
