import { randomBytes } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import {
  AppleMusicWebLoginManager,
  type CdpWebSocketLike
} from '../../../adapters/apple-music/src/index.js';
import {
  AesGcmSecretCipher,
  DefaultTrackResolver,
  OpenSourceEntitlementGate,
  SqliteVaultStore,
  SyncPipeline,
  type LlmGateway
} from '../../../core/src/index.js';
import { createHotReloadLlmGateway } from '../llm-config.js';
import { createServer } from '../server.js';

function createTestCipher(): AesGcmSecretCipher {
  return AesGcmSecretCipher.fromBase64Key(randomBytes(32).toString('base64'));
}

class MockWs implements CdpWebSocketLike {
  readyState = 1;
  private readonly handlers = new Map<string, Array<(e?: unknown) => void>>();
  send(): void {
    // no-op
  }
  close(): void {
    this.emit('close', {});
  }
  addEventListener(type: 'open', listener: () => void): void;
  addEventListener(type: 'message', listener: (event: { data: unknown }) => void): void;
  addEventListener(type: 'error', listener: (event: unknown) => void): void;
  addEventListener(type: 'close', listener: () => void): void;
  addEventListener(type: string, listener: ((event: { data: unknown }) => void) | ((event: unknown) => void) | (() => void)): void {
    const arr = this.handlers.get(type) ?? [];
    arr.push(listener as (e?: unknown) => void);
    this.handlers.set(type, arr);
  }
  emit(type: string, event: unknown): void {
    for (const fn of this.handlers.get(type) ?? []) {
      fn(event);
    }
  }
}

describe('LLM 加密热重载配置与 Apple Music 一键网页登录 HTTP 路由', () => {
  it('PATCH /v1/settings/llm 加密落库、绝不回显明文、留空保留原密钥、热生效并支持 test 探活', async () => {
    const cipher = createTestCipher();
    const store = new SqliteVaultStore({ dbPath: ':memory:', cipher });
    const createdConfigs: Array<{ provider: string; modelId: string; apiKey?: string | null }> = [];
    const secretKey = 'sk-super-secret-live-key-9876';

    const llmGatewayController = createHotReloadLlmGateway({
      vaultStore: store,
      defaultUserId: 'local-user',
      gatewayFactory: (cfg) => {
        createdConfigs.push({ provider: cfg.provider, modelId: cfg.modelId, apiKey: cfg.apiKey });
        const fake: LlmGateway = {
          listConfiguredProfiles: () => [
            {
              profileId: 'default-byok',
              provider: cfg.provider,
              modelId: cfg.modelId,
              label: cfg.modelId,
              isLocal: !cfg.apiKey,
              baseUrl: cfg.baseUrl ?? null
            }
          ],
          completeWithTools: () =>
            Promise.resolve({
              text: 'OK',
              toolCalls: [],
              stopReason: 'stop',
              usage: {
                modelProvider: cfg.provider,
                modelId: cfg.modelId,
                inputTokens: 4,
                outputTokens: 2,
                latencyMs: 12
              }
            }),
          healthCheck: () =>
            Promise.resolve(
              cfg.modelId === 'bad-model'
                ? {
                    ok: false,
                    provider: cfg.provider,
                    modelId: cfg.modelId,
                    latencyMs: 88,
                    message: `unauthorized with ${cfg.apiKey ?? ''}`
                  }
                : {
                    ok: true,
                    provider: cfg.provider,
                    modelId: cfg.modelId,
                    latencyMs: 42
                  }
            )
        };
        return fake;
      }
    });

    const trackResolver = new DefaultTrackResolver({
      vaultStore: store,
      llmGateway: llmGatewayController
    });
    const syncPipeline = new SyncPipeline({
      vaultStore: store,
      trackResolver,
      entitlementGate: new OpenSourceEntitlementGate(),
      targetAdapters: {}
    });
    const app = createServer({
      vaultStore: store,
      syncPipeline,
      llmGatewayController
    });

    try {
      // 初始未配置
      const initialRes = await app.inject({ method: 'GET', url: '/v1/settings' });
      expect(initialRes.statusCode).toBe(200);
      expect(initialRes.json()).toMatchObject({
        aiConfigured: false,
        llmConfig: {
          provider: null,
          modelId: null,
          hasApiKey: false,
          apiKeyHint: null,
          source: 'none'
        }
      });

      // 保存带密钥配置
      const patchRes = await app.inject({
        method: 'PATCH',
        url: '/v1/settings/llm',
        payload: {
          provider: 'openai',
          baseUrl: 'https://api.openai.com/v1',
          modelId: 'gpt-4o-mini',
          apiKey: secretKey
        }
      });
      expect(patchRes.statusCode).toBe(200);
      expect(patchRes.body).not.toContain(secretKey);
      expect(patchRes.json()).toMatchObject({
        aiConfigured: true,
        llmConfig: {
          provider: 'openai',
          baseUrl: 'https://api.openai.com/v1',
          modelId: 'gpt-4o-mini',
          hasApiKey: true,
          apiKeyHint: 'sk-...9876',
          source: 'ui'
        }
      });

      // 验证存储层已加密且可热生效
      const decrypted = store.getDecryptedLlmSettings('local-user');
      expect(decrypted.apiKey).toBe(secretKey);
      expect(llmGatewayController.hasConfiguredGateway('local-user')).toBe(true);
      expect(llmGatewayController.listConfiguredProfiles()[0]?.modelId).toBe('gpt-4o-mini');

      // 修改模型但传空 apiKey（未传 clearApiKey），应保留原密钥
      const updateModelRes = await app.inject({
        method: 'PATCH',
        url: '/v1/settings/llm',
        payload: {
          provider: 'openai',
          baseUrl: 'https://api.openai.com/v1',
          modelId: 'gpt-4.1-mini',
          apiKey: ''
        }
      });
      expect(updateModelRes.statusCode).toBe(200);
      expect(updateModelRes.json()).toMatchObject({
        llmConfig: {
          modelId: 'gpt-4.1-mini',
          hasApiKey: true,
          apiKeyHint: 'sk-...9876'
        }
      });
      expect(store.getDecryptedLlmSettings('local-user').apiKey).toBe(secretKey);

      // 测试连通（成功）
      const testOkRes = await app.inject({
        method: 'POST',
        url: '/v1/settings/llm/test',
        payload: {
          provider: 'openai',
          baseUrl: 'https://api.openai.com/v1',
          modelId: 'gpt-4.1-mini'
        }
      });
      expect(testOkRes.statusCode).toBe(200);
      expect(testOkRes.json()).toMatchObject({
        ok: true,
        latencyMs: 42
      });
      expect(createdConfigs.at(-1)?.apiKey).toBe(secretKey);

      // 测试连通（失败场景必须脱敏密钥）
      const testFailRes = await app.inject({
        method: 'POST',
        url: '/v1/settings/llm/test',
        payload: {
          provider: 'openai',
          modelId: 'bad-model',
          apiKey: secretKey
        }
      });
      expect(testFailRes.statusCode).toBe(200);
      expect(testFailRes.json<{ ok: boolean }>().ok).toBe(false);
      expect(testFailRes.body).not.toContain(secretKey);
    } finally {
      await app.close();
      store.close();
    }
  });

  it('Apple Music 一键网页登录路由：无浏览器返回 503 BROWSER_UNAVAILABLE，正常捕获后加密落库并返回 confirmed', async () => {
    const cipher = createTestCipher();
    const store = new SqliteVaultStore({ dbPath: ':memory:', cipher });
    const trackResolver = new DefaultTrackResolver({ vaultStore: store });
    const syncPipeline = new SyncPipeline({
      vaultStore: store,
      trackResolver,
      entitlementGate: new OpenSourceEntitlementGate(),
      targetAdapters: {}
    });

    const unavailableManager = new AppleMusicWebLoginManager({
      detectBrowser: () => null
    });

    const appNoBrowser = createServer({
      vaultStore: store,
      syncPipeline,
      appleMusicWebLoginManager: unavailableManager
    });
    try {
      const res = await appNoBrowser.inject({
        method: 'POST',
        url: '/v1/connections/apple-music/web-login/start'
      });
      expect(res.statusCode).toBe(503);
      expect(res.json<{ error: { code: string } }>().error.code).toBe('BROWSER_UNAVAILABLE');
    } finally {
      await appNoBrowser.close();
    }

    const ws = new MockWs();
    const closeSpy = vi.fn(() => Promise.resolve());
    const liveManager = new AppleMusicWebLoginManager({
      detectBrowser: () => '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      launchBrowser: vi.fn(() =>
        Promise.resolve({ pid: 9001, wsEndpoint: 'ws://127.0.0.1:9001/browser', close: closeSpy })
      ),
      createWebSocket: () => ws,
      nudgeDelayMs: 0,
      checkAuth: vi.fn(() => Promise.resolve({ valid: true, accountLabel: 'us', expiresAt: null })),
      onConfirmed: (userId, credentials) => {
        const now = Date.now();
        store.saveAccount({
          userId,
          platform: 'apple_music',
          status: 'connected',
          plaintextCredentials: JSON.stringify(credentials),
          cursor: null,
          lastVerifiedAt: now,
          now
        });
      }
    });

    const appLive = createServer({
      vaultStore: store,
      syncPipeline,
      appleMusicWebLoginManager: liveManager
    });
    try {
      const startRes = await appLive.inject({
        method: 'POST',
        url: '/v1/connections/apple-music/web-login/start'
      });
      expect(startRes.statusCode).toBe(200);
      const startBody = startRes.json<{ sessionId: string; status: string }>();
      const { sessionId } = startBody;
      expect(startBody.status).toBe('waiting');

      ws.emit('open', {});
      ws.emit('message', {
        data: JSON.stringify({
          method: 'Network.requestWillBeSent',
          params: {
            request: {
              url: 'https://amp-api.music.apple.com/v1/catalog/us/songs/1',
              headers: {
                Authorization: 'Bearer route_dev_tok',
                'Music-User-Token': 'route_mut_tok'
              }
            }
          }
        })
      });

      await vi.waitFor(async () => {
        const pollRes = await appLive.inject({
          method: 'GET',
          url: `/v1/connections/apple-music/web-login/${sessionId}`
        });
        expect(pollRes.statusCode).toBe(200);
        expect(pollRes.json<{ status: string }>().status).toBe('confirmed');
        expect(pollRes.body).not.toContain('route_dev_tok');
        expect(pollRes.body).not.toContain('route_mut_tok');
      });

      const saved = store.getAccount('local-user', 'apple_music');
      expect(saved?.status).toBe('connected');
      expect(saved?.credentials).toContain('"storefront":"us"');
      expect(closeSpy).toHaveBeenCalledTimes(1);
    } finally {
      await appLive.close();
      store.close();
    }
  });
});
