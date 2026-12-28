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

  it('回归 P1-2 & P2-5：多用户热重载 LLM 按 userId 严格隔离，未配置用户跳过 L3 不报 Agent 调用失败', async () => {
    const cipher = createTestCipher();
    const store = new SqliteVaultStore({ dbPath: ':memory:', cipher });
    const calledModels: Array<{ userId?: string; modelId: string }> = [];

    const llmGatewayController = createHotReloadLlmGateway({
      vaultStore: store,
      defaultUserId: 'user-b',
      gatewayFactory: (cfg) => ({
        listConfiguredProfiles: () => [
          {
            profileId: 'default-byok',
            provider: cfg.provider,
            modelId: cfg.modelId,
            label: cfg.modelId,
            isLocal: true,
            baseUrl: cfg.baseUrl ?? null
          }
        ],
        completeWithTools: (req) => {
          calledModels.push({ userId: req.userId, modelId: cfg.modelId });
          return Promise.resolve({
            text: JSON.stringify({ action: 'unavailable', reason: 'no match' }),
            toolCalls: [],
            stopReason: 'stop',
            usage: {
              modelProvider: cfg.provider,
              modelId: cfg.modelId,
              inputTokens: 5,
              outputTokens: 3,
              latencyMs: 10
            }
          });
        },
        healthCheck: () =>
          Promise.resolve({
            ok: true,
            provider: cfg.provider,
            modelId: cfg.modelId,
            latencyMs: 10
          })
      })
    });

    const trackResolver = new DefaultTrackResolver({
      vaultStore: store,
      llmGateway: llmGatewayController
    });
    const fakeTarget = {
      id: 'apple_music' as const,
      checkAuth: () => Promise.resolve({ valid: true, accountLabel: 'us', expiresAt: null }),
      searchCatalog: () => Promise.resolve([]),
      addToLibrary: () => Promise.resolve({ added: true, alreadyPresent: false, catalogTrackId: 'am-1' })
    };
    const syncPipeline = new SyncPipeline({
      vaultStore: store,
      trackResolver,
      entitlementGate: new OpenSourceEntitlementGate(),
      targetAdapters: { apple_music: fakeTarget }
    });
    const app = createServer({
      vaultStore: store,
      syncPipeline,
      defaultUserId: 'user-b',
      llmGatewayController
    });

    try {
      // 给两个用户都连接目标账户
      for (const uid of ['user-b', 'user-c', 'user-empty']) {
        store.saveAccount({
          userId: uid,
          platform: 'apple_music',
          status: 'connected',
          plaintextCredentials: '{}',
          now: Date.now()
        });
      }

      // 默认用户 B 配模型 model-b；非默认用户 C 配模型 model-c -> 热切换 model-d
      await app.inject({
        method: 'PATCH',
        url: '/v1/settings/llm',
        headers: { 'x-user-id': 'user-b' },
        payload: { provider: 'openai-compatible', modelId: 'model-b', baseUrl: 'http://127.0.0.1:11434/v1' }
      });
      await app.inject({
        method: 'PATCH',
        url: '/v1/settings/llm',
        headers: { 'x-user-id': 'user-c' },
        payload: { provider: 'openai-compatible', modelId: 'model-c', baseUrl: 'http://127.0.0.1:11434/v1' }
      });
      await app.inject({
        method: 'PATCH',
        url: '/v1/settings/llm',
        headers: { 'x-user-id': 'user-c' },
        payload: { provider: 'openai-compatible', modelId: 'model-d', baseUrl: 'http://127.0.0.1:11434/v1' }
      });

      // 1) user-c 同步未命中曲目必须命中 model-d，而非默认用户 user-b 的 model-b
      const resC = await app.inject({
        method: 'POST',
        url: '/v1/vault/ingest',
        headers: { 'x-user-id': 'user-c' },
        payload: {
          targetPlatform: 'apple_music',
          allowAgentFallback: true,
          items: [
            {
              platform: 'qishui',
              platformTrackId: 'q-c-1',
              title: '未知翻唱',
              artist: '路人甲'
            }
          ]
        }
      });
      expect(resC.statusCode).toBe(200);
      expect(calledModels).toEqual([{ userId: 'user-c', modelId: 'model-d' }]);
      const eventsC = store.listSyncEvents({ userId: 'user-c', limit: 5, offset: 0 }).items;
      expect(eventsC[0]?.modelId).toBe('model-d');

      // 2) 未配置任何 LLM 的 user-empty 必须跳过 L3 停留在 deterministic 且零模型调用、不报 Agent 调用失败
      const resEmpty = await app.inject({
        method: 'POST',
        url: '/v1/vault/ingest',
        headers: { 'x-user-id': 'user-empty' },
        payload: {
          targetPlatform: 'apple_music',
          allowAgentFallback: true,
          items: [
            {
              platform: 'qishui',
              platformTrackId: 'q-e-1',
              title: '无模型曲目',
              artist: '路人乙'
            }
          ]
        }
      });
      expect(resEmpty.statusCode).toBe(200);
      expect(calledModels).toHaveLength(1);
      const eventsEmpty = store.listSyncEvents({ userId: 'user-empty', limit: 5, offset: 0 }).items;
      expect(eventsEmpty[0]?.resolutionStage).toBe('deterministic');
      expect(eventsEmpty[0]?.reason).not.toContain('Agent 服务调用失败');
    } finally {
      await app.close();
      store.close();
    }
  });

  it('回归 P2-4：Anthropic 预设走内置 provider（/v1/messages），不误走 /chat/completions', async () => {
    const { buildLlmGatewayFromConfig } = await import('../llm-config.js');
    const seenUrls: string[] = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = vi.fn((input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      seenUrls.push(url);
      return Promise.resolve(
        new Response(
          JSON.stringify({
            id: 'msg_test',
            type: 'message',
            role: 'assistant',
            model: 'claude-3-5-haiku-latest',
            content: [{ type: 'text', text: 'OK' }],
            stop_reason: 'end_turn',
            usage: { input_tokens: 1, output_tokens: 1 }
          }),
          {
            status: 200,
            headers: { 'content-type': 'application/json' }
          }
        )
      );
    }) ;

    try {
      const gw = buildLlmGatewayFromConfig({
        provider: 'anthropic',
        modelId: 'claude-3-5-haiku-latest',
        baseUrl: 'https://api.anthropic.com',
        apiKey: 'sk-ant-test-key-0001'
      });
      await gw.healthCheck('default-byok');
      expect(seenUrls.some((u) => u.includes('/v1/messages'))).toBe(true);
      expect(seenUrls.some((u) => u.includes('/chat/completions'))).toBe(false);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('回归 L1 扩展契约：qishui/verify 返回延迟、import-history 支持 range=since+since 日期过滤、GET /v1/settings 返回 presets[]', async () => {
    const cipher = createTestCipher();
    const store = new SqliteVaultStore({ dbPath: ':memory:', cipher });
    const trackResolver = new DefaultTrackResolver({ vaultStore: store });
    const fakeQishui = {
      id: 'qishui' as const,
      checkAuth: () => Promise.resolve({ valid: true, accountLabel: 'qs-demo', expiresAt: null }),
      fetchLikesSince: () => Promise.resolve({ items: [], nextCursor: null, hasMore: false }),
      fetchAllLikesPaged: () => Promise.resolve({ items: [], nextCursor: null, hasMore: false }),
      fetchHistoryBatch: () =>
        Promise.resolve({
          items: [
            {
              platform: 'qishui' as const,
              platformTrackId: 'old-1',
              title: '旧歌',
              artist: 'A',
              album: null,
              isrc: null,
              durationMs: 180_000,
              url: null,
              collectedAt: Date.parse('2025-12-01T00:00:00.000Z')
            },
            {
              platform: 'qishui' as const,
              platformTrackId: 'new-1',
              title: '新歌',
              artist: 'B',
              album: null,
              isrc: null,
              durationMs: 180_000,
              url: null,
              collectedAt: Date.parse('2026-06-15T00:00:00.000Z')
            }
          ],
          nextCursor: null,
          hasMore: false,
          total: 2
        })
    };
    const fakeTarget = {
      id: 'apple_music' as const,
      checkAuth: () => Promise.resolve({ valid: true, accountLabel: 'cn', expiresAt: null }),
      searchCatalog: () => Promise.resolve([]),
      addToLibrary: () => Promise.resolve({ added: true, alreadyPresent: false, catalogTrackId: 'am-x' })
    };
    const syncPipeline = new SyncPipeline({
      vaultStore: store,
      trackResolver,
      entitlementGate: new OpenSourceEntitlementGate(),
      targetAdapters: { apple_music: fakeTarget }
    });
    const app = createServer({
      vaultStore: store,
      syncPipeline,
      qishuiSourceAdapter: fakeQishui as unknown as import('../../../adapters/qishui/src/index.js').QishuiSourceAdapter
    });

    try {
      store.saveAccount({
        userId: 'local-user',
        platform: 'qishui',
        status: 'connected',
        plaintextCredentials: JSON.stringify({
          sessionId: 'sid',
          cookie: 'sessionid=sid',
          device: { deviceId: '1', installId: '2', aid: '386088' }
        }),
        now: Date.now()
      });
      store.saveAccount({
        userId: 'local-user',
        platform: 'apple_music',
        status: 'connected',
        plaintextCredentials: '{}',
        now: Date.now()
      });

      const settingsRes = await app.inject({ method: 'GET', url: '/v1/settings' });
      expect(settingsRes.statusCode).toBe(200);
      const settingsJson = settingsRes.json<{ presets: Array<{ id: string }> }>();
      expect(settingsJson.presets.map((p) => p.id)).toEqual([
        'deepseek',
        'openai',
        'gemini',
        'anthropic',
        'ollama',
        'custom'
      ]);

      const verifyRes = await app.inject({ method: 'POST', url: '/v1/connections/qishui/verify' });
      expect(verifyRes.statusCode).toBe(200);
      expect(verifyRes.json<{ valid: boolean; latencyMs: number }>()).toMatchObject({
        valid: true
      });
      expect(typeof verifyRes.json<{ latencyMs: number }>().latencyMs).toBe('number');

      const missingSinceRes = await app.inject({
        method: 'POST',
        url: '/v1/connections/qishui/import-history',
        payload: { range: 'since' }
      });
      expect(missingSinceRes.statusCode).toBe(400);

      const sinceRes = await app.inject({
        method: 'POST',
        url: '/v1/connections/qishui/import-history',
        payload: { range: 'since', since: '2026-06-01', dryRun: true }
      });
      expect(sinceRes.statusCode).toBe(200);
      expect(sinceRes.json<{ importedCount: number; filterMode: string }>()).toMatchObject({
        importedCount: 1,
        filterMode: 'timestamp'
      });
    } finally {
      await app.close();
      store.close();
    }
  });

  it('回归 P1-1：qishui/verify 遇 503/超时不得置为 expired；确证失效码置 expired；正常返回延迟且不泄露 Cookie', async () => {
    const { QishuiSourceAdapter } = await import('../../../adapters/qishui/src/index.js');
    const cipher = createTestCipher();
    const store = new SqliteVaultStore({ dbPath: ':memory:', cipher });
    const trackResolver = new DefaultTrackResolver({ vaultStore: store });
    const secretCookie = 'sessionid=secret_qishui_cookie_value_12345';

    let mode: 'ok' | '503' | 'timeout' | 'expired' = '503';
    const adapter = new QishuiSourceAdapter({
      fetchImpl: () => {
        if (mode === '503') {
          return Promise.resolve(new Response('service unavailable', { status: 503 }));
        }
        if (mode === 'timeout') {
          return Promise.reject(new Error('ETIMEDOUT upstream'));
        }
        if (mode === 'expired') {
          return Promise.resolve(
            new Response(JSON.stringify({ status_code: 1001 }), {
              status: 200,
              headers: { 'content-type': 'application/json' }
            })
          );
        }
        return Promise.resolve(
          new Response(
            JSON.stringify({ status_code: 0, my_info: { id: '123', nickname: '汽水用户' } }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          )
        );
      }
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
      qishuiSourceAdapter: adapter
    });

    try {
      store.saveAccount({
        userId: 'local-user',
        platform: 'qishui',
        status: 'connected',
        plaintextCredentials: JSON.stringify({
          sessionId: 'secret_qishui_cookie_value_12345',
          cookie: secretCookie,
          device: { deviceId: '1', installId: '2', aid: '386088' }
        }),
        now: Date.now()
      });

      // 503 瞬态失败 -> 非 200，账号保持 connected
      mode = '503';
      const res503 = await app.inject({ method: 'POST', url: '/v1/connections/qishui/verify' });
      expect(res503.statusCode).toBe(502);
      expect(store.getAccount('local-user', 'qishui')?.status).toBe('connected');

      // 网络超时瞬态失败 -> 非 200，账号保持 connected
      mode = 'timeout';
      const resTimeout = await app.inject({ method: 'POST', url: '/v1/connections/qishui/verify' });
      expect(resTimeout.statusCode).toBe(502);
      expect(store.getAccount('local-user', 'qishui')?.status).toBe('connected');

      // 正常成功 -> 200 + 非负整数 latencyMs 且不泄露 Cookie
      mode = 'ok';
      const resOk = await app.inject({ method: 'POST', url: '/v1/connections/qishui/verify' });
      expect(resOk.statusCode).toBe(200);
      expect(resOk.body).not.toContain('secret_qishui_cookie_value_12345');
      expect(resOk.json<{ valid: boolean; latencyMs: number }>().valid).toBe(true);
      expect(resOk.json<{ latencyMs: number }>().latencyMs).toBeGreaterThanOrEqual(0);
      expect(store.getAccount('local-user', 'qishui')?.status).toBe('connected');

      // 确证认证失效码 -> 200 valid: false，账号置为 expired
      mode = 'expired';
      const resExpired = await app.inject({ method: 'POST', url: '/v1/connections/qishui/verify' });
      expect(resExpired.statusCode).toBe(200);
      expect(resExpired.json<{ valid: boolean }>().valid).toBe(false);
      expect(store.getAccount('local-user', 'qishui')?.status).toBe('expired');
    } finally {
      await app.close();
      store.close();
    }
  });

  it('回归 P1-2：import-history 严格拒绝不存在日历日与未来日期', async () => {
    const cipher = createTestCipher();
    const store = new SqliteVaultStore({ dbPath: ':memory:', cipher });
    const trackResolver = new DefaultTrackResolver({ vaultStore: store });
    const fetchHistorySpy = vi.fn(() =>
      Promise.resolve({ items: [], nextCursor: null, hasMore: false, total: 0 })
    );
    const fakeQishui = {
      id: 'qishui' as const,
      checkAuth: () => Promise.resolve({ valid: true, accountLabel: 'qs', expiresAt: null }),
      fetchLikesSince: () => Promise.resolve({ items: [], nextCursor: null, hasMore: false }),
      fetchAllLikesPaged: () => Promise.resolve({ items: [], nextCursor: null, hasMore: false }),
      fetchHistoryBatch: fetchHistorySpy
    };
    const fakeTarget = {
      id: 'apple_music' as const,
      checkAuth: () => Promise.resolve({ valid: true, accountLabel: 'cn', expiresAt: null }),
      searchCatalog: () => Promise.resolve([]),
      addToLibrary: () => Promise.resolve({ added: true, alreadyPresent: false, catalogTrackId: 'am-1' })
    };
    const syncPipeline = new SyncPipeline({
      vaultStore: store,
      trackResolver,
      entitlementGate: new OpenSourceEntitlementGate(),
      targetAdapters: { apple_music: fakeTarget }
    });
    const app = createServer({
      vaultStore: store,
      syncPipeline,
      qishuiSourceAdapter: fakeQishui as unknown as import('../../../adapters/qishui/src/index.js').QishuiSourceAdapter
    });

    try {
      store.saveAccount({
        userId: 'local-user',
        platform: 'qishui',
        status: 'connected',
        plaintextCredentials: JSON.stringify({
          sessionId: 'sid',
          cookie: 'sessionid=sid',
          device: { deviceId: '1', installId: '2', aid: '386088' }
        }),
        now: Date.now()
      });

      for (const badDate of ['2026-02-31', '9999-12-31', 'not-a-date']) {
        const badRes = await app.inject({
          method: 'POST',
          url: '/v1/connections/qishui/import-history',
          payload: { range: 'since', since: badDate, dryRun: true }
        });
        expect(badRes.statusCode).toBe(400);
      }
      expect(fetchHistorySpy).not.toHaveBeenCalled();

      const okRes = await app.inject({
        method: 'POST',
        url: '/v1/connections/qishui/import-history',
        payload: { range: 'since', since: '2026-06-01', dryRun: true }
      });
      expect(okRes.statusCode).toBe(200);
      expect(fetchHistorySpy).toHaveBeenCalledTimes(1);
    } finally {
      await app.close();
      store.close();
    }
  });

  it('回归 P1-3 & GET /v1/settings/llm：按 (provider, baseUrl) 严格隔离密钥，杜绝跨服务商串台泄密', async () => {
    const cipher = createTestCipher();
    const store = new SqliteVaultStore({ dbPath: ':memory:', cipher });
    const probedKeys: Array<{ provider: string; baseUrl: string | null | undefined; apiKey: string | null | undefined }> = [];
    const deepseekSecret = 'sk-deepseek-private-key-9988';

    const llmGatewayController = createHotReloadLlmGateway({
      vaultStore: store,
      defaultUserId: 'local-user',
      gatewayFactory: (cfg) => ({
        listConfiguredProfiles: () => [],
        completeWithTools: () =>
          Promise.resolve({
            text: 'OK',
            toolCalls: [],
            stopReason: 'stop',
            usage: { modelProvider: cfg.provider, modelId: cfg.modelId, inputTokens: 1, outputTokens: 1, latencyMs: 1 }
          }),
        healthCheck: () => {
          probedKeys.push({ provider: cfg.provider, baseUrl: cfg.baseUrl, apiKey: cfg.apiKey });
          return Promise.resolve({ ok: true, provider: cfg.provider, modelId: cfg.modelId, latencyMs: 15 });
        }
      })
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
      // 1) 保存 DeepSeek + 密钥
      const saveDs = await app.inject({
        method: 'PATCH',
        url: '/v1/settings/llm',
        payload: {
          provider: 'deepseek',
          baseUrl: 'https://api.deepseek.com/v1',
          modelId: 'deepseek-chat',
          apiKey: deepseekSecret
        }
      });
      expect(saveDs.statusCode).toBe(200);
      expect(saveDs.body).not.toContain(deepseekSecret);

      // 2) 验证对称只读接口 GET /v1/settings/llm
      const getLlm = await app.inject({ method: 'GET', url: '/v1/settings/llm' });
      expect(getLlm.statusCode).toBe(200);
      expect(getLlm.body).not.toContain(deepseekSecret);
      expect(getLlm.json<{ provider: string; hasApiKey: boolean; presets: unknown[] }>()).toMatchObject({
        provider: 'deepseek',
        hasApiKey: true
      });
      expect(Array.isArray(getLlm.json<{ presets: unknown[] }>().presets)).toBe(true);
      expect(typeof getLlm.json<{ updatedAt: number }>().updatedAt).toBe('number');

      // 3) 测试切换到不同 provider (openai) 或不同 baseUrl（省略 apiKey）均不得携带旧 DeepSeek 密钥
      const testOtherProvider = await app.inject({
        method: 'POST',
        url: '/v1/settings/llm/test',
        payload: { provider: 'openai', modelId: 'gpt-4o-mini', baseUrl: 'https://api.openai.com/v1' }
      });
      expect(testOtherProvider.statusCode).toBe(400);

      const testOtherBaseUrl = await app.inject({
        method: 'POST',
        url: '/v1/settings/llm/test',
        payload: { provider: 'deepseek', modelId: 'deepseek-chat', baseUrl: 'https://evil-proxy.example/v1' }
      });
      expect(testOtherBaseUrl.statusCode).toBe(400);

      const testCustomBaseUrl = await app.inject({
        method: 'POST',
        url: '/v1/settings/llm/test',
        payload: { provider: 'custom', modelId: 'my-model', baseUrl: 'http://127.0.0.1:9999/v1' }
      });
      expect(testCustomBaseUrl.statusCode).toBe(200);
      expect(probedKeys.at(-1)?.apiKey ?? null).toBeNull();

      // 4) baseUrl 路径大小写敏感：/TeamA/v1 保存密钥后，对 /teama/v1 调 test/PATCH 省略密钥不得复用旧密钥
      const saveTeamA = await app.inject({
        method: 'PATCH',
        url: '/v1/settings/llm',
        payload: {
          provider: 'deepseek',
          baseUrl: 'https://gateway.example/TeamA/v1',
          modelId: 'deepseek-chat',
          apiKey: deepseekSecret
        }
      });
      expect(saveTeamA.statusCode).toBe(200);

      const testLowerPath = await app.inject({
        method: 'POST',
        url: '/v1/settings/llm/test',
        payload: {
          provider: 'deepseek',
          baseUrl: 'https://gateway.example/teama/v1',
          modelId: 'deepseek-chat'
        }
      });
      expect(testLowerPath.statusCode).toBe(400);

      const patchLowerPath = await app.inject({
        method: 'PATCH',
        url: '/v1/settings/llm',
        payload: {
          provider: 'deepseek',
          baseUrl: 'https://gateway.example/teama/v1',
          modelId: 'deepseek-chat'
        }
      });
      expect(patchLowerPath.statusCode).toBe(200);
      expect(store.getDecryptedLlmSettings('local-user').apiKey).toBeNull();
      expect(store.getDecryptedLlmSettings('local-user').hasApiKey).toBe(false);

      // 5) 验证 /favicon.ico 返回 204（消除 404 控制台噪音）
      const faviconRes = await app.inject({ method: 'GET', url: '/favicon.ico' });
      expect(faviconRes.statusCode).toBe(204);

      // 6) 切换到免密 ollama 保存（省略 apiKey） -> 必须彻底清除原密钥
      const saveOllama = await app.inject({
        method: 'PATCH',
        url: '/v1/settings/llm',
        payload: {
          provider: 'ollama',
          baseUrl: 'http://127.0.0.1:11434/v1',
          modelId: 'qwen2.5:7b'
        }
      });
      expect(saveOllama.statusCode).toBe(200);
      expect(store.getDecryptedLlmSettings('local-user').apiKey).toBeNull();
      expect(store.getDecryptedLlmSettings('local-user').hasApiKey).toBe(false);
    } finally {
      await app.close();
      store.close();
    }
  });
});
