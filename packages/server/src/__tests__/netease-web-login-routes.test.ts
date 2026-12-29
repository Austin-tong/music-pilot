import { afterEach, describe, expect, it } from 'vitest';
import {
  AesGcmSecretCipher,
  DefaultTrackResolver,
  OpenSourceEntitlementGate,
  SqliteVaultStore,
  SyncPipeline
} from '../../../core/src/index.js';
import {
  NeteaseWebLoginManager,
  type NeteaseWebLoginPublicState
} from '../../../adapters/netease/src/index.js';
import { createServer } from '../server.js';

function createTestCipher() {
  return AesGcmSecretCipher.fromBase64Key(
    Buffer.from('0123456789abcdef0123456789abcdef').toString('base64')
  );
}

describe('Netease web-login routes & default embedded settings', () => {
  const closers: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (closers.length > 0) {
      const fn = closers.pop();
      if (fn) await fn();
    }
  });

  function createTestServer() {
    const store = new SqliteVaultStore({
      dbPath: ':memory:',
      cipher: createTestCipher()
    });
    const resolver = new DefaultTrackResolver({ vaultStore: store });
    const syncPipeline = new SyncPipeline({
      vaultStore: store,
      trackResolver: resolver,
      entitlementGate: new OpenSourceEntitlementGate()
    });

    const sessions = new Map<string, { userId: string; state: NeteaseWebLoginPublicState }>();
    let seq = 0;

    const fakeManager = {
      startSession(userId: string) {
        seq += 1;
        const sessionId = `ne-web-${seq}`;
        const state: NeteaseWebLoginPublicState = {
          sessionId,
          status: 'waiting',
          stage: 'awaiting_login',
          message: '请在弹出的网易云音乐窗口完成登录',
          accountLabel: null,
          expiresAt: Date.now() + 60_000
        };
        sessions.set(sessionId, { userId, state });
        return Promise.resolve(state);
      },
      getSession(userId: string, sessionId: string) {
        const entry = sessions.get(sessionId);
        if (!entry || entry.userId !== userId) return null;
        return entry.state;
      },
      cancelSession(userId: string, sessionId: string) {
        const entry = sessions.get(sessionId);
        if (!entry || entry.userId !== userId) return Promise.resolve(null);
        entry.state = { ...entry.state, status: 'expired', stage: 'expired', message: '已取消' };
        return Promise.resolve(entry.state);
      },
      cancelUserSessions(userId: string) {
        for (const entry of sessions.values()) {
          if (entry.userId === userId) {
            entry.state = { ...entry.state, status: 'expired', stage: 'expired', message: '已取消' };
          }
        }
        return Promise.resolve();
      },
      closeAll() {
        sessions.clear();
        return Promise.resolve();
      }
    } as unknown as NeteaseWebLoginManager;

    const app = createServer({
      vaultStore: store,
      syncPipeline,
      neteaseWebLoginManager: fakeManager,
      defaultUserId: 'user-default',
      staticDir: null
    });

    closers.push(async () => {
      await app.close();
      store.close();
    });

    return { app, sessions };
  }

  it('GET /v1/settings 未设置自定义桥时返回 neteaseBridgeUrl: null（默认内置直连）', async () => {
    const { app } = createTestServer();
    const res = await app.inject({ method: 'GET', url: '/v1/settings' });
    expect(res.statusCode).toBe(200);
    expect(res.json<{ neteaseBridgeUrl: string | null }>().neteaseBridgeUrl).toBeNull();
  });

  it('暴露 start / poll / delete web-login 路由且 DELETE /v1/connections/netease 自动清理活跃会话', async () => {
    const { app, sessions } = createTestServer();

    const startRes = await app.inject({
      method: 'POST',
      url: '/v1/connections/netease/web-login/start'
    });
    expect(startRes.statusCode).toBe(200);
    const started = startRes.json<NeteaseWebLoginPublicState>();
    expect(started.status).toBe('waiting');
    expect(started.stage).toBe('awaiting_login');

    const pollRes = await app.inject({
      method: 'GET',
      url: `/v1/connections/netease/web-login/${started.sessionId}`
    });
    expect(pollRes.statusCode).toBe(200);
    expect(pollRes.json<{ status: string }>().status).toBe('waiting');

    // 不存在的会话返回 404
    const missingRes = await app.inject({
      method: 'GET',
      url: '/v1/connections/netease/web-login/does-not-exist'
    });
    expect(missingRes.statusCode).toBe(404);

    // 取消单次会话
    const cancelRes = await app.inject({
      method: 'DELETE',
      url: `/v1/connections/netease/web-login/${started.sessionId}`
    });
    expect(cancelRes.statusCode).toBe(200);
    expect(cancelRes.json<{ ok: boolean; status: string }>().ok).toBe(true);
    expect(cancelRes.json<{ status: string }>().status).toBe('expired');

    // 新会话在 DELETE /v1/connections/netease 时自动取消
    const secondStart = await app.inject({
      method: 'POST',
      url: '/v1/connections/netease/web-login/start'
    });
    const secondId = secondStart.json<NeteaseWebLoginPublicState>().sessionId;
    expect(sessions.get(secondId)?.state.status).toBe('waiting');

    const disconnectRes = await app.inject({
      method: 'DELETE',
      url: '/v1/connections/netease'
    });
    expect(disconnectRes.statusCode).toBe(200);
    expect(sessions.get(secondId)?.state.status).toBe('expired');
  });
});
