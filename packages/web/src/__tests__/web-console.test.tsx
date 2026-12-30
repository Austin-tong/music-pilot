// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../App';
import { VaultView } from '../views/VaultView';
import { MusicPilotApi } from '../lib/api';
import { formatStageLabel, sanitizeErrorMessage } from '../lib/copy';
import type {
  TargetSearchResponse,
  TrackDetail,
  TrackSummary
} from '../lib/types';

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}

function makeTrackSummary(id: string, title: string, status: TrackSummary['aggregateStatus'] = 'synced'): TrackSummary {
  const now = Date.now();
  return {
    canonical: {
      id,
      userId: 'local-user',
      isrc: 'TWA530300403',
      title,
      artist: '周杰伦',
      album: '叶惠美',
      releaseYear: 2003,
      artworkUrl: null,
      variantKind: 'original',
      createdAt: now,
      updatedAt: now,
      deletedAt: null
    },
    sourceItems: [],
    targetItems: [],
    aggregateStatus: status,
    hasVariantSource: false
  };
}

function makeTrackDetail(id: string, title: string, status: 'synced' | 'failed'): TrackDetail {
  const now = Date.now();
  return {
    canonical: {
      id,
      userId: 'local-user',
      isrc: 'TWA530300403',
      title,
      artist: '周杰伦',
      album: '叶惠美',
      releaseYear: 2003,
      artworkUrl: null,
      variantKind: 'original',
      createdAt: now,
      updatedAt: now,
      deletedAt: null
    },
    sourceItems: [
      {
        id: `src-${id}`,
        userId: 'local-user',
        canonicalTrackId: id,
        platform: 'qishui',
        role: 'source',
        platformTrackId: `q-${id}`,
        rawTitle: `${title}（原声版）`,
        rawArtist: '周杰伦',
        rawAlbum: '叶惠美',
        rawUrl: null,
        variantKind: 'original',
        syncStatus: status,
        matchReason: '自动归并至原版',
        createdAt: now,
        updatedAt: now
      }
    ],
    targetItems:
      status === 'synced'
        ? [
            {
              id: `tgt-${id}`,
              userId: 'local-user',
              canonicalTrackId: id,
              platform: 'apple_music',
              role: 'target',
              platformTrackId: `am-${id}`,
              rawTitle: title,
              rawArtist: '周杰伦',
              rawAlbum: '叶惠美',
              rawUrl: `https://music.apple.com/cn/song/${id}`,
              variantKind: 'original',
              syncStatus: 'synced',
              matchReason: '已入库',
              createdAt: now,
              updatedAt: now
            }
          ]
        : [],
    recentEvents: []
  };
}

async function flushPromises(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

describe('L1 暖光液态玻璃 Web 控制台核心交互', () => {
  let container: HTMLDivElement;
  let root: Root;

  let originalLocalStorageDescriptor: PropertyDescriptor | undefined;

  beforeEach(() => {
    globalThis.IS_REACT_ACT_ENVIRONMENT = true;
    originalLocalStorageDescriptor = Object.getOwnPropertyDescriptor(window, 'localStorage');
    const store = new Map<string, string>();
    const memoryStorage: Storage = {
      get length() {
        return store.size;
      },
      clear: () => store.clear(),
      getItem: (key: string) => store.get(key) ?? null,
      key: (index: number) => Array.from(store.keys())[index] ?? null,
      removeItem: (key: string) => {
        store.delete(key);
      },
      setItem: (key: string, value: string) => {
        store.set(key, String(value));
      }
    };
    Object.defineProperty(window, 'localStorage', {
      configurable: true,
      writable: true,
      value: memoryStorage
    });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root?.unmount();
    });
    container?.remove();
    if (originalLocalStorageDescriptor) {
      Object.defineProperty(window, 'localStorage', originalLocalStorageDescriptor);
    }
    vi.restoreAllMocks();
  });

  it('人话文案映射与错误脱敏：绝不暴露内部枚举', () => {
    expect(formatStageLabel('cache')).toBe('复用记忆');
    expect(formatStageLabel('deterministic')).toBe('精确直配');
    expect(formatStageLabel('agent')).toBe('AI 识别');
    expect(formatStageLabel('cache', '手动替代为「晴天」')).toBe('手动替代');
    expect(sanitizeErrorMessage('未连接 apple_music: ACCOUNT_NOT_CONNECTED')).toBe(
      '未连接 Apple Music: 目标平台尚未连接'
    );
  });

  it('401 口令解锁浮层：未登录自动弹出并在提交正确口令后刷新音乐库', async () => {
    let authed = false;
    const fetchImpl = vi.fn().mockImplementation((input: RequestInfo | URL) => {
      const url = String(input);
      if (url.startsWith('/v1/auth/status')) {
        return Promise.resolve(
          new Response(JSON.stringify({ authEnabled: true, authenticated: authed, mode: 'password' }), {
            status: 200
          })
        );
      }
      if (url.startsWith('/v1/auth/login')) {
        authed = true;
        return Promise.resolve(
          new Response(JSON.stringify({ authenticated: true, expiresAt: null }), { status: 200 })
        );
      }
      if (url.startsWith('/v1/vault/tracks')) {
        return Promise.resolve(
          new Response(
            JSON.stringify({ items: [makeTrackSummary('t1', '晴天')], total: 1, limit: 30, offset: 0 }),
            { status: 200 }
          )
        );
      }
      if (url.startsWith('/v1/activity')) {
        return Promise.resolve(
          new Response(JSON.stringify({ items: [], total: 0, limit: 50, offset: 0 }), { status: 200 })
        );
      }
      if (url.startsWith('/v1/connections')) {
        return Promise.resolve(new Response(JSON.stringify({ items: [] }), { status: 200 }));
      }
      if (url.startsWith('/v1/settings')) {
        return Promise.resolve(
          new Response(
            JSON.stringify({ autoSyncEnabled: true, aiFallbackEnabled: true, aiConfigured: false }),
            { status: 200 }
          )
        );
      }
      return Promise.resolve(new Response(JSON.stringify({}), { status: 200 }));
    });

    const api = new MusicPilotApi({ fetchImpl });
    await act(async () => {
      root.render(<App apiOverride={api} />);
    });
    await flushPromises();

    expect(container.textContent).toContain('解锁音乐库控制台');

    const input = container.querySelector('input[type="password"]') as HTMLInputElement;
    const form = container.querySelector('form') as HTMLFormElement;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      setter?.call(input, 'my-secret');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    await flushPromises();

    expect(container.textContent).not.toContain('解锁音乐库控制台');
    expect(container.textContent).toContain('晴天');
  });

  it('详情折叠、换绑搜索与竞态守卫：旧详情响应绝不覆盖新选曲目', async () => {
    let resolveSlowA!: (res: Response) => void;
    const slowAPromise = new Promise<Response>((resolve) => {
      resolveSlowA = resolve;
    });

    const searchPayload: TargetSearchResponse = {
      platform: 'apple_music',
      query: '晴天 周杰伦',
      items: [
        {
          platformTrackId: 'am-999',
          title: '晴天 (2003 录音室原版)',
          artist: '周杰伦',
          album: '叶惠美',
          releaseYear: 2003,
          isrc: 'TWA530300403',
          artworkUrl: null,
          rawUrl: 'https://music.apple.com/cn/song/999',
          variantKind: 'original'
        }
      ]
    };

    const rebindSpy = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          platform: 'qishui',
          platformTrackId: 'q-t2',
          canonicalTrackId: 't2',
          resolutionStage: 'cache',
          status: 'synced',
          targetCatalogTrackId: 'am-999',
          reason: '手动替代',
          skippedWrite: false
        }),
        { status: 200 }
      )
    );

    const fetchImpl = vi.fn().mockImplementation((input: RequestInfo | URL) => {
      const url = String(input);
      if (url.startsWith('/v1/auth/status')) {
        return Promise.resolve(
          new Response(JSON.stringify({ authEnabled: false, authenticated: true, mode: 'none' }), {
            status: 200
          })
        );
      }
      if (url.startsWith('/v1/vault/tracks/t1')) {
        return slowAPromise;
      }
      if (url.startsWith('/v1/vault/tracks/t2/rebind')) {
        return rebindSpy();
      }
      if (url.startsWith('/v1/vault/tracks/t2')) {
        return Promise.resolve(
          new Response(JSON.stringify(makeTrackDetail('t2', '悬溺', 'failed')), { status: 200 })
        );
      }
      if (url.startsWith('/v1/vault/tracks')) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              items: [makeTrackSummary('t1', '晴天', 'synced'), makeTrackSummary('t2', '悬溺', 'failed')],
              total: 2,
              limit: 30,
              offset: 0
            }),
            { status: 200 }
          )
        );
      }
      if (url.startsWith('/v1/targets/apple-music/search')) {
        return Promise.resolve(new Response(JSON.stringify(searchPayload), { status: 200 }));
      }
      if (url.startsWith('/v1/activity')) {
        return Promise.resolve(
          new Response(JSON.stringify({ items: [], total: 0, limit: 50, offset: 0 }), { status: 200 })
        );
      }
      if (url.startsWith('/v1/connections')) {
        return Promise.resolve(new Response(JSON.stringify({ items: [] }), { status: 200 }));
      }
      if (url.startsWith('/v1/settings')) {
        return Promise.resolve(
          new Response(
            JSON.stringify({ autoSyncEnabled: true, aiFallbackEnabled: true, aiConfigured: true }),
            { status: 200 }
          )
        );
      }
      return Promise.resolve(new Response(JSON.stringify({}), { status: 200 }));
    });

    const api = new MusicPilotApi({ fetchImpl });
    await act(async () => {
      root.render(<App apiOverride={api} />);
    });
    await flushPromises();

    // 快速依次点击 t1（慢）和 t2（快，failed 自动展开）
    const rows = Array.from(container.querySelectorAll('.song-row')) as HTMLButtonElement[];
    await act(async () => {
      rows[0]?.click();
      rows[1]?.click();
    });
    await flushPromises();

    // 迟到的 t1 响应到达，不应覆盖当前展示的 t2
    resolveSlowA(
      new Response(JSON.stringify(makeTrackDetail('t1', '晴天', 'synced')), { status: 200 })
    );
    await flushPromises();

    const dialog = container.querySelector('[role="dialog"]') as HTMLElement;
    expect(dialog.textContent).toContain('悬溺');
    expect(dialog.textContent).toContain('不对？挑一首替代');

    // 点击「不对？挑一首替代」触发 /v1/targets/apple-music/search 并一键「选这首」
    const rebindBtn = Array.from(dialog.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('不对？挑一首替代')
    );
    await act(async () => {
      rebindBtn?.click();
    });
    await flushPromises();

    expect(dialog.textContent).toContain('晴天 (2003 录音室原版)');
    const pickBtn = Array.from(dialog.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('选这首')
    );
    await act(async () => {
      pickBtn?.click();
    });
    await flushPromises();

    expect(rebindSpy).toHaveBeenCalledTimes(1);
  });

  it('Escape 关闭详情 Sheet 与 P1 回归：重试防旧闭包串歌、手动同步汇报失败计数、历史导入分页拉完', async () => {
    let resolveSlowRetryT2!: (res: Response) => void;
    const slowRetryT2Promise = new Promise<Response>((resolve) => {
      resolveSlowRetryT2 = resolve;
    });
    const retryCalls: string[] = [];
    const importCalls: Array<{ page?: number; cursor?: string | null }> = [];

    const fetchImpl = vi.fn().mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith('/v1/auth/status')) {
        return Promise.resolve(
          new Response(JSON.stringify({ authEnabled: false, authenticated: true, mode: 'none' }), {
            status: 200
          })
        );
      }
      if (url.startsWith('/v1/vault/tracks/t2/retry')) {
        retryCalls.push('t2');
        return slowRetryT2Promise;
      }
      if (url.startsWith('/v1/vault/tracks/t1/retry')) {
        retryCalls.push('t1');
        return Promise.resolve(
          new Response(
            JSON.stringify({
              platform: 'qishui',
              platformTrackId: 'q-t1',
              canonicalTrackId: 't1',
              resolutionStage: 'agent',
              status: 'synced',
              targetCatalogTrackId: 'am-1',
              reason: '重试成功',
              skippedWrite: false
            }),
            { status: 200 }
          )
        );
      }
      if (url.startsWith('/v1/vault/tracks/t1')) {
        return Promise.resolve(
          new Response(JSON.stringify(makeTrackDetail('t1', '晴天', 'failed')), { status: 200 })
        );
      }
      if (url.startsWith('/v1/vault/tracks/t2')) {
        return Promise.resolve(
          new Response(JSON.stringify(makeTrackDetail('t2', '悬溺', 'failed')), { status: 200 })
        );
      }
      if (url.startsWith('/v1/vault/tracks')) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              items: [makeTrackSummary('t1', '晴天', 'failed'), makeTrackSummary('t2', '悬溺', 'failed')],
              total: 2,
              limit: 30,
              offset: 0
            }),
            { status: 200 }
          )
        );
      }
      if (url.startsWith('/v1/sync/run')) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              status: 'completed',
              batches: [{ total: 3, synced: 2, skipped: 0, unavailable: 0, failed: 1 }]
            }),
            { status: 200 }
          )
        );
      }
      if (url.startsWith('/v1/connections/qishui/import-history')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          page?: number;
          cursor?: string | null;
        };
        importCalls.push(body);
        if (importCalls.length === 1) {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                page: 1,
                pageSize: 50,
                importedCount: 2,
                filterMode: 'timestamp',
                nextCursor: 'cur-page-2',
                hasMore: true,
                total: 3,
                batch: { total: 2, synced: 2, failed: 0, unavailable: 0 }
              }),
              { status: 200 }
            )
          );
        }
        return Promise.resolve(
          new Response(
            JSON.stringify({
              page: 1,
              pageSize: 50,
              importedCount: 1,
              filterMode: 'timestamp',
              nextCursor: null,
              hasMore: false,
              total: 3,
              batch: { total: 1, synced: 1, failed: 0, unavailable: 0 }
            }),
            { status: 200 }
          )
        );
      }
      if (url.startsWith('/v1/activity')) {
        return Promise.resolve(
          new Response(JSON.stringify({ items: [], total: 0, limit: 50, offset: 0 }), { status: 200 })
        );
      }
      if (url.startsWith('/v1/connections')) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              items: [
                {
                  id: 'c1',
                  platform: 'qishui',
                  status: 'connected',
                  cursor: null,
                  lastVerifiedAt: Date.now(),
                  hasCredentials: true,
                  createdAt: Date.now(),
                  updatedAt: Date.now()
                }
              ]
            }),
            { status: 200 }
          )
        );
      }
      if (url.startsWith('/v1/settings')) {
        return Promise.resolve(
          new Response(
            JSON.stringify({ autoSyncEnabled: true, aiFallbackEnabled: true, aiConfigured: true }),
            { status: 200 }
          )
        );
      }
      return Promise.resolve(new Response(JSON.stringify({}), { status: 200 }));
    });

    const api = new MusicPilotApi({ fetchImpl });
    await act(async () => {
      root.render(<App apiOverride={api} />);
    });
    await flushPromises();

    // 1) 手动同步存在 failed > 0 时明确提示失败条数，绝不误报「库已最新」
    const syncBtn = container.querySelector('.sync-pill') as HTMLButtonElement;
    await act(async () => {
      syncBtn.click();
    });
    await flushPromises();
    expect(container.textContent).toContain('成功 2 首，失败 1 首');
    expect(container.textContent).not.toContain('已是最新');

    // 2) 打开 t2 -> 发起慢重试 -> 切到 t1 -> t2 迟到返回不覆盖 t1，再次重试命中 t1
    const rows = Array.from(container.querySelectorAll('.song-row')) as HTMLButtonElement[];
    await act(async () => {
      rows[1]?.click();
    });
    await flushPromises();
    const t2RetryBtn = Array.from(container.querySelectorAll('[role="dialog"] button')).find((b) =>
      b.textContent?.includes('让 AI 重试')
    ) as HTMLButtonElement;
    await act(async () => {
      t2RetryBtn.click();
    });
    await act(async () => {
      rows[0]?.click();
    });
    await flushPromises();

    resolveSlowRetryT2(
      new Response(
        JSON.stringify({
          platform: 'qishui',
          platformTrackId: 'q-t2',
          canonicalTrackId: 't2',
          resolutionStage: 'agent',
          status: 'synced',
          targetCatalogTrackId: 'am-2',
          reason: '重试成功',
          skippedWrite: false
        }),
        { status: 200 }
      )
    );
    await flushPromises();

    expect(container.querySelector('[role="dialog"]')?.textContent).toContain('晴天');
    const t1RetryBtn = Array.from(container.querySelectorAll('[role="dialog"] button')).find((b) =>
      b.textContent?.includes('让 AI 重试')
    ) as HTMLButtonElement;
    await act(async () => {
      t1RetryBtn.click();
    });
    await flushPromises();
    expect(retryCalls).toEqual(['t2', 't1']);

    // 3) 按 Escape 关闭详情 Sheet
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    });
    expect(container.querySelector('[role="dialog"]')).toBeNull();

    // 4) 历史导入切换至「全部历史」并跟随 hasMore + nextCursor 自动翻页直至完成
    const connTab = Array.from(container.querySelectorAll('.desk-top-bar .nav-btn')).find((b) =>
      b.textContent?.includes('平台连接')
    ) as HTMLButtonElement;
    await act(async () => {
      connTab.click();
    });
    await flushPromises();
    const allRadio = Array.from(container.querySelectorAll('button[role="radio"]')).find((b) =>
      b.textContent?.includes('全部历史')
    ) as HTMLButtonElement;
    await act(async () => {
      allRadio.click();
    });
    await flushPromises();
    const importBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('开始导入全部历史')
    ) as HTMLButtonElement;
    await act(async () => {
      importBtn.click();
    });
    await flushPromises();
    expect(importCalls).toHaveLength(2);
    expect(importCalls[1]?.cursor).toBe('cur-page-2');
    expect(container.textContent).toContain('3 首');
  });

  it('L1 扩展定稿：对称平台卡双端 verify、无占位卡、指定日期同步、AI 开关强联动、密钥保密防串台与 Apple 无浏览器降级', async () => {
    const verifyCalls: string[] = [];
    const importPayloads: Array<Record<string, unknown>> = [];
    const savedLlmPayloads: Array<Record<string, unknown>> = [];
    let currentSettings = {
      autoSyncEnabled: true,
      aiFallbackEnabled: false,
      aiConfigured: false,
      llmConfig: {
        provider: null as string | null,
        baseUrl: null as string | null,
        modelId: null as string | null,
        hasApiKey: false,
        apiKeyHint: null as string | null,
        source: 'none' as 'ui' | 'database' | 'env' | 'none'
      }
    };

    const fetchImpl = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === '/v1/auth/status') {
        return Promise.resolve(
          new Response(JSON.stringify({ authEnabled: false, authenticated: true, mode: 'local' }), {
            status: 200
          })
        );
      }
      if (url.startsWith('/v1/vault/tracks')) {
        return Promise.resolve(
          new Response(JSON.stringify({ items: [], total: 0, limit: 30, offset: 0 }), { status: 200 })
        );
      }
      if (url.startsWith('/v1/activity')) {
        return Promise.resolve(
          new Response(JSON.stringify({ items: [], total: 0, limit: 50, offset: 0 }), { status: 200 })
        );
      }
      if (url === '/v1/connections') {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              items: [
                {
                  id: 'c-qs',
                  platform: 'qishui',
                  status: 'connected',
                  cursor: null,
                  lastVerifiedAt: Date.now(),
                  hasCredentials: true,
                  createdAt: Date.now(),
                  updatedAt: Date.now()
                },
                {
                  id: 'c-am',
                  platform: 'apple_music',
                  status: 'connected',
                  cursor: null,
                  lastVerifiedAt: Date.now(),
                  hasCredentials: true,
                  createdAt: Date.now(),
                  updatedAt: Date.now()
                }
              ]
            }),
            { status: 200 }
          )
        );
      }
      if (url === '/v1/connections/qishui/verify') {
        verifyCalls.push('qishui');
        return Promise.resolve(
          new Response(
            JSON.stringify({ valid: true, accountLabel: 'qs-user', latencyMs: 112, connection: null }),
            { status: 200 }
          )
        );
      }
      if (url === '/v1/connections/apple-music/verify') {
        verifyCalls.push('apple_music');
        return Promise.resolve(
          new Response(
            JSON.stringify({ valid: true, accountLabel: 'cn', latencyMs: 138, connection: null }),
            { status: 200 }
          )
        );
      }
      if (url === '/v1/connections/qishui/import-history') {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        importPayloads.push(body);
        return Promise.resolve(
          new Response(
            JSON.stringify({
              page: 1,
              pageSize: 50,
              importedCount: 2,
              filterMode: 'timestamp',
              nextCursor: null,
              hasMore: false,
              total: 2,
              batch: null
            }),
            { status: 200 }
          )
        );
      }
      if (url === '/v1/settings' && (!init?.method || init.method === 'GET')) {
        return Promise.resolve(new Response(JSON.stringify(currentSettings), { status: 200 }));
      }
      if (url === '/v1/settings' && init?.method === 'PATCH') {
        const patch = JSON.parse(String(init.body ?? '{}')) as Record<string, unknown>;
        if (typeof patch['aiFallbackEnabled'] === 'boolean') {
          currentSettings = { ...currentSettings, aiFallbackEnabled: patch['aiFallbackEnabled'] };
        }
        if (typeof patch['autoSyncEnabled'] === 'boolean') {
          currentSettings = { ...currentSettings, autoSyncEnabled: patch['autoSyncEnabled'] };
        }
        return Promise.resolve(new Response(JSON.stringify(currentSettings), { status: 200 }));
      }
      if (url === '/v1/settings/llm/test') {
        return Promise.resolve(
          new Response(
            JSON.stringify({ ok: true, latencyMs: 94, message: '本机 Ollama 响应正常' }),
            { status: 200 }
          )
        );
      }
      if (url === '/v1/settings/llm') {
        const payload = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        savedLlmPayloads.push(payload);
        const clear = payload['clearApiKey'] === true;
        currentSettings = {
          ...currentSettings,
          aiConfigured: true,
          llmConfig: {
            provider: String(payload['provider'] ?? 'deepseek'),
            baseUrl: payload['baseUrl'] ? String(payload['baseUrl']) : null,
            modelId: String(payload['modelId'] ?? 'deepseek-chat'),
            hasApiKey: !clear && payload['provider'] !== 'ollama',
            apiKeyHint: !clear && payload['provider'] !== 'ollama' ? 'sk-...1234' : null,
            source: 'ui'
          }
        };
        return Promise.resolve(new Response(JSON.stringify(currentSettings), { status: 200 }));
      }
      if (url === '/v1/connections/apple-music/web-login/start') {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              error: {
                code: 'BROWSER_UNAVAILABLE',
                message: '当前环境未检测到可用的图形浏览器'
              }
            }),
            { status: 503 }
          )
        );
      }
      return Promise.resolve(new Response(JSON.stringify({}), { status: 200 }));
    });

    const api = new MusicPilotApi({ fetchImpl });
    await act(async () => {
      root.render(<App apiOverride={api} />);
    });
    await flushPromises();

    // 切到平台连接页
    const connTab = Array.from(container.querySelectorAll('.desk-top-bar .nav-btn')).find((b) =>
      b.textContent?.includes('平台连接')
    ) as HTMLButtonElement;
    await act(async () => {
      connTab.click();
    });
    await flushPromises();

    // 1) Phase 1b 五平台分组已落地，无「即将支持」占位卡
    expect(container.textContent).not.toContain('即将支持');
    expect(container.textContent).toContain('我常听的平台');
    expect(container.textContent).toContain('同步到的目标库');
    expect(container.textContent).toContain('Spotify');

    // 2) 对称平台卡：汽水音乐 + Apple Music 均提供「测试连通」并各自调用 verify
    const verifyBtns = Array.from(container.querySelectorAll('button')).filter((b) =>
      b.textContent?.trim() === '测试连通'
    ) as HTMLButtonElement[];
    expect(verifyBtns).toHaveLength(2);
    await act(async () => {
      verifyBtns[0]?.click();
    });
    await flushPromises();
    await act(async () => {
      verifyBtns[1]?.click();
    });
    await flushPromises();
    expect(verifyCalls).toEqual(['qishui', 'apple_music']);

    // 3) 历史红心同步起点：「从指定日期起」传递 range: 'since' 与 since: YYYY-MM-DD
    const sinceRadio = Array.from(container.querySelectorAll('button[role="radio"]')).find((b) =>
      b.textContent?.includes('从指定日期起')
    ) as HTMLButtonElement;
    await act(async () => {
      sinceRadio.click();
    });
    await flushPromises();
    const dateInput = container.querySelector('input[type="date"]') as HTMLInputElement;
    expect(dateInput).not.toBeNull();
    const nativeSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
    await act(async () => {
      nativeSetter?.call(dateInput, '2026-06-01');
      dateInput.dispatchEvent(new Event('change', { bubbles: true }));
    });
    const backfillBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('立即补同步')
    ) as HTMLButtonElement;
    await act(async () => {
      backfillBtn.click();
    });
    await flushPromises();
    expect(importPayloads[0]).toMatchObject({ range: 'since', since: '2026-06-01' });

    // 4) AI 开关关闭态：隐藏 AI 模型服务摘要行；未配置首次打开自动弹出 Sheet
    expect(container.textContent).not.toContain('AI 模型服务');
    const aiSwitch = container.querySelector('button[role="switch"][aria-label="AI 智能版本识别"]') as HTMLButtonElement;
    await act(async () => {
      aiSwitch.click();
    });
    await flushPromises();
    expect(container.querySelector('[role="dialog"]')?.textContent).toContain('配置 AI 智能匹配模型');

    // 选择 DeepSeek -> 校验必填密钥失败保留输入 -> 填入密钥并保存
    const modelInput = container.querySelector('input[aria-label="模型名称 (Model ID)"]') as HTMLInputElement;
    await act(async () => {
      nativeSetter?.call(modelInput, 'deepseek-chat');
      modelInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const saveBtn = Array.from(container.querySelectorAll('[role="dialog"] button[type="submit"]'))[0] as HTMLButtonElement;
    await act(async () => {
      saveBtn.click();
    });
    await flushPromises();
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('访问密钥');
    expect(modelInput.value).toBe('deepseek-chat');

    const keyInput = container.querySelector('input[aria-label="API Key"]') as HTMLInputElement;
    await act(async () => {
      nativeSetter?.call(keyInput, 'sk-deepseek-1234');
      keyInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      saveBtn.click();
    });
    await flushPromises();
    expect(savedLlmPayloads[0]).toMatchObject({
      provider: 'deepseek',
      modelId: 'deepseek-chat',
      apiKey: 'sk-deepseek-1234'
    });
    expect(container.textContent).toContain('DeepSeek · deepseek-chat');

    // 再次打开 AI Sheet：显示绿色已加密锁；切换到 OpenAI 时绝不复用锁态（防串台）
    const editModelBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('更换或测试模型')
    ) as HTMLButtonElement;
    await act(async () => {
      editModelBtn.click();
    });
    await flushPromises();
    expect(container.querySelector('[role="dialog"]')?.textContent).toContain('已加密保存（安全隐藏）');

    const openaiRadio = Array.from(container.querySelectorAll('[role="dialog"] button[role="radio"]')).find((b) =>
      b.textContent?.includes('OpenAI')
    ) as HTMLButtonElement;
    await act(async () => {
      openaiRadio.click();
    });
    await flushPromises();
    expect(container.querySelector('[role="dialog"]')?.textContent).not.toContain('已加密保存（安全隐藏）');
    expect(container.querySelector('[role="dialog"] input[aria-label="API Key"]')).not.toBeNull();

    // 切回 DeepSeek -> 点「清除」 -> 点「撤销清除」恢复锁态 -> 关闭
    const deepseekRadio = Array.from(container.querySelectorAll('[role="dialog"] button[role="radio"]')).find((b) =>
      b.textContent?.includes('DeepSeek')
    ) as HTMLButtonElement;
    await act(async () => {
      deepseekRadio.click();
    });
    await flushPromises();
    const clearBtn = Array.from(container.querySelectorAll('[role="dialog"] button')).find((b) =>
      b.textContent?.trim() === '清除'
    ) as HTMLButtonElement;
    await act(async () => {
      clearBtn.click();
    });
    await flushPromises();
    expect(container.querySelector('[role="dialog"]')?.textContent).toContain('撤销清除');
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    });
    await flushPromises();

    // 5) Apple Music Sheet（已连接状态主按钮文案为「重新登录」）：BROWSER_UNAVAILABLE 自动展开手动配置
    const amOpenBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('重新登录')
    ) as HTMLButtonElement;
    await act(async () => {
      amOpenBtn.click();
    });
    await flushPromises();
    const amStartBtn = Array.from(container.querySelectorAll('[role="dialog"] button')).find((b) =>
      b.textContent?.includes('一键打开网页登录')
    ) as HTMLButtonElement;
    await act(async () => {
      amStartBtn.click();
    });
    await flushPromises();
    expect(container.querySelector('[role="dialog"]')?.textContent).toContain('当前服务器无法弹出浏览器');
    expect(container.querySelector('[role="dialog"] input[placeholder="Developer Token"]')).not.toBeNull();
  });

  it('手机端 390px：Apple Music 引导复制链接到电脑，汽水提供「保存二维码到相册」与 3 步指引', async () => {
    const originalMatchMedia = window.matchMedia;
    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
      matches: query.includes('640px'),
      media: query,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn()
    }));

    const fetchImpl = vi.fn((input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/v1/auth/status') {
        return Promise.resolve(new Response(JSON.stringify({ authEnabled: false, authenticated: true, mode: 'local' }), { status: 200 }));
      }
      if (url.startsWith('/v1/vault/tracks')) {
        return Promise.resolve(new Response(JSON.stringify({ items: [], total: 0, limit: 30, offset: 0 }), { status: 200 }));
      }
      if (url.startsWith('/v1/activity')) {
        return Promise.resolve(new Response(JSON.stringify({ items: [], total: 0, limit: 50, offset: 0 }), { status: 200 }));
      }
      if (url === '/v1/connections') {
        return Promise.resolve(new Response(JSON.stringify({ items: [] }), { status: 200 }));
      }
      if (url === '/v1/settings') {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              autoSyncEnabled: true,
              aiFallbackEnabled: false,
              aiConfigured: false,
              neteaseBridgeUrl: 'http://127.0.0.1:4099'
            }),
            { status: 200 }
          )
        );
      }
      if (url === '/v1/connections/qishui/qr/start') {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              sessionId: 'qr-mob-1',
              qrUrl: 'https://api.qishui.com/qr/1',
              qrImageDataUrl: 'data:image/png;base64,iVBORw0KGgo=',
              expiresAt: Date.now() + 120_000
            }),
            { status: 200 }
          )
        );
      }
      return Promise.resolve(new Response(JSON.stringify({}), { status: 200 }));
    });

    try {
      const api = new MusicPilotApi({ fetchImpl });
      await act(async () => {
        root.render(<App apiOverride={api} />);
      });
      await flushPromises();
      const connTab = Array.from(container.querySelectorAll('.desk-top-bar .nav-btn')).find((b) =>
        b.textContent?.includes('平台连接')
      ) as HTMLButtonElement;
      await act(async () => {
        connTab.click();
      });
      await flushPromises();

      // Apple Music 手机端 Sheet 显示「复制本页链接到电脑」
      const amCard = Array.from(container.querySelectorAll('article')).find((a) =>
        a.textContent?.includes('Apple Music')
      ) as HTMLElement;
      const amBtn = amCard.querySelector('button') as HTMLButtonElement;
      await act(async () => {
        amBtn.click();
      });
      await flushPromises();
      expect(container.querySelector('[role="dialog"]')?.textContent).toContain('复制本页链接到电脑');
      await act(async () => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
      });
      await flushPromises();

      // 汽水手机端 Sheet（未连接状态文案为「连接」）显示「保存二维码到相册」与 3 步指引
      const qsCard = Array.from(container.querySelectorAll('article')).find((a) =>
        a.textContent?.includes('汽水音乐')
      ) as HTMLElement;
      const qsBtn = qsCard.querySelector('button') as HTMLButtonElement;
      await act(async () => {
        qsBtn.click();
      });
      await flushPromises();
      const qsDialog = container.querySelector('[role="dialog"]')?.textContent ?? '';
      expect(qsDialog).toContain('保存二维码到相册');
      expect(qsDialog).toContain('点右下角「相册」选刚存的图完成确认');
    } finally {
      window.matchMedia = originalMatchMedia;
    }
  });

  it('回归：汽水扫码返回 failed（如 2046）时显示「扫码未完成」而非「二维码已过期」，桌面提示每 5 秒自动检测', async () => {
    vi.useFakeTimers();
    const fetchImpl = vi.fn((input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/v1/auth/status') {
        return Promise.resolve(
          new Response(JSON.stringify({ authEnabled: false, authenticated: true, mode: 'local' }), {
            status: 200
          })
        );
      }
      if (url.startsWith('/v1/vault/tracks')) {
        return Promise.resolve(
          new Response(JSON.stringify({ items: [], total: 0, limit: 30, offset: 0 }), { status: 200 })
        );
      }
      if (url.startsWith('/v1/activity')) {
        return Promise.resolve(
          new Response(JSON.stringify({ items: [], total: 0, limit: 50, offset: 0 }), { status: 200 })
        );
      }
      if (url === '/v1/connections') {
        return Promise.resolve(new Response(JSON.stringify({ items: [] }), { status: 200 }));
      }
      if (url === '/v1/settings') {
        return Promise.resolve(
          new Response(
            JSON.stringify({ autoSyncEnabled: true, aiFallbackEnabled: false, aiConfigured: false }),
            { status: 200 }
          )
        );
      }
      if (url === '/v1/connections/qishui/qr/start') {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              sessionId: 'qs-sess-2046',
              qrUrl: 'https://api.qishui.com/qr/2046',
              qrImageDataUrl: 'data:image/png;base64,iVBORw0KGgo=',
              expiresAt: Date.now() + 180_000
            }),
            { status: 200 }
          )
        );
      }
      if (url === '/v1/connections/qishui/qr/qs-sess-2046') {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              status: 'failed',
              message: '汽水触发了风控二次验证（2046），已固定本机设备指纹，请等待约 1 分钟后点击重新生成二维码再试'
            }),
            { status: 200 }
          )
        );
      }
      return Promise.resolve(new Response(JSON.stringify({}), { status: 200 }));
    });

    try {
      const api = new MusicPilotApi({ fetchImpl });
      await act(async () => {
        root.render(<App apiOverride={api} />);
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10);
      });

      const connTab = Array.from(container.querySelectorAll('.desk-top-bar .nav-btn')).find((b) =>
        b.textContent?.includes('平台连接')
      ) as HTMLButtonElement;
      await act(async () => {
        connTab.click();
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10);
      });

      const qsBtn = Array.from(container.querySelectorAll('button')).find((b) =>
        b.textContent?.trim() === '连接' || b.textContent?.includes('扫码连接')
      ) as HTMLButtonElement;
      await act(async () => {
        qsBtn.click();
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10);
      });

      const initialDialog = container.querySelector('[role="dialog"]')?.textContent ?? '';
      expect(initialDialog).toContain('每 5 秒自动检测');

      await act(async () => {
        await vi.advanceTimersByTimeAsync(5_100);
      });

      const failedDialog = container.querySelector('[role="dialog"]')?.textContent ?? '';
      expect(failedDialog).toContain('扫码未完成');
      expect(failedDialog).toContain('2046');
      expect(failedDialog).not.toContain('二维码已过期');
    } finally {
      vi.useRealTimers();
    }
  });

  it('汽水手动 Cookie 兜底：默认折叠不暴露 2046、遇 2046 自动展开暖黄提示条、失败保留输入、成功关闭并弹 Toast', async () => {
    vi.useFakeTimers();
    let connectCallCount = 0;
    let lastPostedBody: string | null = null;

    const fetchImpl = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === '/v1/auth/status') {
        return Promise.resolve(
          new Response(JSON.stringify({ authEnabled: false, authenticated: true, mode: 'local' }), {
            status: 200
          })
        );
      }
      if (url.startsWith('/v1/vault/tracks')) {
        return Promise.resolve(
          new Response(JSON.stringify({ items: [], total: 0, limit: 30, offset: 0 }), { status: 200 })
        );
      }
      if (url.startsWith('/v1/activity')) {
        return Promise.resolve(
          new Response(JSON.stringify({ items: [], total: 0, limit: 50, offset: 0 }), { status: 200 })
        );
      }
      if (url === '/v1/connections') {
        return Promise.resolve(new Response(JSON.stringify({ items: [] }), { status: 200 }));
      }
      if (url === '/v1/settings') {
        return Promise.resolve(
          new Response(
            JSON.stringify({ autoSyncEnabled: true, aiFallbackEnabled: false, aiConfigured: false }),
            { status: 200 }
          )
        );
      }
      if (url === '/v1/connections/qishui/qr/start') {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              sessionId: 'qs-sess-fallback-2046',
              qrUrl: 'https://api.qishui.com/qr/2046',
              qrImageDataUrl: 'data:image/png;base64,iVBORw0KGgo=',
              expiresAt: Date.now() + 180_000
            }),
            { status: 200 }
          )
        );
      }
      if (url === '/v1/connections/qishui/qr/qs-sess-fallback-2046') {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              status: 'failed',
              message: '汽水触发风控二次验证（2046）'
            }),
            { status: 200 }
          )
        );
      }
      if (url === '/v1/connections/qishui' && init?.method === 'POST') {
        connectCallCount += 1;
        lastPostedBody = typeof init.body === 'string' ? init.body : null;
        if (connectCallCount === 1) {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                error: {
                  code: 'AUTH_EXPIRED',
                  message: '汽水音乐凭证无效或已过期，请检查后重新粘贴'
                }
              }),
              { status: 401 }
            )
          );
        }
        return Promise.resolve(
          new Response(
            JSON.stringify({
              connection: {
                id: 'acc-qs-1',
                platform: 'qishui',
                status: 'connected',
                cursor: 'cursor-1',
                lastVerifiedAt: Date.now(),
                updatedAt: Date.now()
              },
              accountLabel: '测试用户',
              baselineEstablished: true
            }),
            { status: 200 }
          )
        );
      }
      return Promise.resolve(new Response(JSON.stringify({}), { status: 200 }));
    });

    try {
      const api = new MusicPilotApi({ fetchImpl });
      await act(async () => {
        root.render(<App apiOverride={api} />);
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10);
      });

      const connTab = Array.from(container.querySelectorAll('.desk-top-bar .nav-btn')).find((b) =>
        b.textContent?.includes('平台连接')
      ) as HTMLButtonElement;
      await act(async () => {
        connTab.click();
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10);
      });

      const qsBtn = Array.from(container.querySelectorAll('button')).find((b) =>
        b.textContent?.trim() === '连接' || b.textContent?.includes('扫码连接')
      ) as HTMLButtonElement;
      await act(async () => {
        qsBtn.click();
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10);
      });

      // 1. 默认折叠且未出错时不暴露 2046
      const initialDialog = container.querySelector('[role="dialog"]')?.textContent ?? '';
      expect(initialDialog).toContain('高级：扫码触发安全验证？手动填入凭证 ▾');
      expect(initialDialog).not.toContain('2046');
      expect(container.querySelector('#qishui-manual-cookie')).toBeNull();

      // 2. 收到 2046 失败响应自动展开暖黄提示条
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5_100);
      });
      const expandedDialog = container.querySelector('[role="dialog"]')?.textContent ?? '';
      expect(expandedDialog).toContain('高级：扫码触发安全验证？手动填入凭证 ▴');
      expect(expandedDialog).toContain('扫码触发了平台二次验证');
      expect(expandedDialog).toContain(
        '汽水音乐风控拦截了本次扫码（错误码 2046），可稍后重试扫码，或在下方粘贴手动凭证完成连接。'
      );
      expect(expandedDialog).toContain('手动粘贴汽水音乐登录凭证');
      expect(expandedDialog).toContain('支持整段 Cookie 或仅 sessionid=...，仅加密保存、绝不回显明文');

      // 3. 提交无效凭证失败：保留用户输入并在表单下方内联报错
      const input = container.querySelector('#qishui-manual-cookie') as HTMLInputElement;
      const submitBtn = Array.from(container.querySelectorAll('[role="dialog"] button')).find((b) =>
        b.textContent?.includes('验证并保存')
      ) as HTMLButtonElement;

      await act(async () => {
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
        setter?.call(input, 'sessionid=bad_cookie');
        input.dispatchEvent(new Event('input', { bubbles: true }));
      });
      await act(async () => {
        submitBtn.click();
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10);
      });
      expect(input.value).toBe('sessionid=bad_cookie');
      expect(container.querySelector('[role="dialog"]')?.textContent).toContain(
        '汽水音乐凭证无效或已过期，请检查后重新粘贴'
      );

      // 4. 提交有效凭证成功：调用 POST /v1/connections/qishui、关闭 Sheet 并弹 Toast
      await act(async () => {
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
        setter?.call(input, 'sessionid=good_cookie');
        input.dispatchEvent(new Event('input', { bubbles: true }));
      });
      await act(async () => {
        submitBtn.click();
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10);
      });
      expect(connectCallCount).toBe(2);
      expect(lastPostedBody).toBe(JSON.stringify({ cookie: 'sessionid=good_cookie' }));
      expect(container.querySelector('[role="dialog"]')).toBeNull();
      expect(container.textContent).toContain('汽水音乐凭证已验证并保存');
    } finally {
      vi.useRealTimers();
    }
  });

  it('回归 P1-1：管理员认证开启时 401 AUTH_EXPIRED 不弹解锁遮罩并保留输入，对照 401 UNAUTHORIZED 正常弹出解锁遮罩', async () => {
    let nextQishuiCode: 'AUTH_EXPIRED' | 'UNAUTHORIZED' = 'AUTH_EXPIRED';
    const originalFetch = globalThis.fetch;

    const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === '/v1/auth/status') {
        return Promise.resolve(
          new Response(
            JSON.stringify({ authEnabled: true, authenticated: true, mode: 'password' }),
            { status: 200 }
          )
        );
      }
      if (url.startsWith('/v1/vault/tracks')) {
        return Promise.resolve(
          new Response(JSON.stringify({ items: [], total: 0, limit: 30, offset: 0 }), { status: 200 })
        );
      }
      if (url.startsWith('/v1/activity')) {
        return Promise.resolve(
          new Response(JSON.stringify({ items: [], total: 0, limit: 50, offset: 0 }), { status: 200 })
        );
      }
      if (url === '/v1/connections') {
        return Promise.resolve(new Response(JSON.stringify({ items: [] }), { status: 200 }));
      }
      if (url === '/v1/settings') {
        return Promise.resolve(
          new Response(
            JSON.stringify({ autoSyncEnabled: true, aiFallbackEnabled: false, aiConfigured: false }),
            { status: 200 }
          )
        );
      }
      if (url === '/v1/connections/qishui/qr/start') {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              sessionId: 'qs-sess-auth-check',
              qrUrl: 'https://api.qishui.com/qr/auth-check',
              qrImageDataUrl: 'data:image/png;base64,iVBORw0KGgo=',
              expiresAt: Date.now() + 180_000
            }),
            { status: 200 }
          )
        );
      }
      if (url === '/v1/connections/qishui' && init?.method === 'POST') {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              error: {
                code: nextQishuiCode,
                message:
                  nextQishuiCode === 'AUTH_EXPIRED'
                    ? '汽水音乐凭证无效或已过期，请检查后重新粘贴'
                    : '未授权访问，请先登录'
              }
            }),
            { status: 401 }
          )
        );
      }
      return Promise.resolve(new Response(JSON.stringify({}), { status: 200 }));
    });

    globalThis.fetch = fetchMock as unknown as typeof fetch;
    try {
      await act(async () => {
        root.render(<App />);
      });
      await flushPromises();

      const connTab = Array.from(container.querySelectorAll('.desk-top-bar .nav-btn')).find((b) =>
        b.textContent?.includes('平台连接')
      ) as HTMLButtonElement;
      await act(async () => {
        connTab.click();
      });
      await flushPromises();

      const qsBtn = Array.from(container.querySelectorAll('button')).find((b) =>
        b.textContent?.trim() === '连接' || b.textContent?.includes('扫码连接')
      ) as HTMLButtonElement;
      await act(async () => {
        qsBtn.click();
      });
      await flushPromises();

      // 手动展开兜底表单
      const toggleBtn = Array.from(container.querySelectorAll('[role="dialog"] button')).find((b) =>
        b.textContent?.includes('高级：扫码触发安全验证？手动填入凭证')
      ) as HTMLButtonElement;
      await act(async () => {
        toggleBtn.click();
      });
      await flushPromises();

      const input = container.querySelector('#qishui-manual-cookie') as HTMLInputElement;
      const submitBtn = Array.from(container.querySelectorAll('[role="dialog"] button')).find((b) =>
        b.textContent?.includes('验证并保存')
      ) as HTMLButtonElement;

      await act(async () => {
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
        setter?.call(input, 'sessionid=wrong_platform_cookie');
        input.dispatchEvent(new Event('input', { bubbles: true }));
      });

      // 1. 401 AUTH_EXPIRED：不弹解锁遮罩，保留输入并内联红色报错
      nextQishuiCode = 'AUTH_EXPIRED';
      await act(async () => {
        submitBtn.click();
      });
      await flushPromises();
      expect(container.querySelector('input[type="password"]#admin-password')).toBeNull();
      expect(container.textContent).not.toContain('解锁音乐库控制台');
      expect(input.value).toBe('sessionid=wrong_platform_cookie');
      expect(container.querySelector('[role="dialog"]')?.textContent).toContain(
        '汽水音乐凭证无效或已过期，请检查后重新粘贴'
      );

      // 2. 对照 401 UNAUTHORIZED：正常弹出管理员解锁遮罩
      nextQishuiCode = 'UNAUTHORIZED';
      await act(async () => {
        submitBtn.click();
      });
      await flushPromises();
      expect(container.textContent).toContain('解锁音乐库控制台');
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('汽水手动 Cookie 409 冲突原位恢复：保留已填凭证、加载防连点、错误内联提示与成功 toast', async () => {
    const originalFetch = globalThis.fetch;
    let qishuiStatus: 'expired' | 'connected' = 'expired';
    let lastConnectBody: Record<string, unknown> | null = null;
    let resolveRecovery!: (res: Response) => void;
    let recoveryMode: 'hold' | 'fail' = 'fail';

    globalThis.fetch = vi.fn().mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith('/v1/auth/status')) {
        return Promise.resolve(
          new Response(JSON.stringify({ authEnabled: false, authenticated: true, mode: 'none' }), { status: 200 })
        );
      }
      if (url.startsWith('/v1/vault/tracks')) {
        return Promise.resolve(
          new Response(JSON.stringify({ items: [], total: 0, limit: 30, offset: 0 }), { status: 200 })
        );
      }
      if (url.startsWith('/v1/activity')) {
        return Promise.resolve(
          new Response(JSON.stringify({ items: [], total: 0, limit: 50, offset: 0 }), { status: 200 })
        );
      }
      if (url.startsWith('/v1/settings')) {
        return Promise.resolve(
          new Response(
            JSON.stringify({ autoSyncEnabled: true, aiFallbackEnabled: true, aiConfigured: false }),
            { status: 200 }
          )
        );
      }
      if (url === '/v1/connections') {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              items: [
                {
                  id: 'qs-1',
                  platform: 'qishui',
                  status: qishuiStatus,
                  cursor: 'old',
                  lastVerifiedAt: null,
                  hasCredentials: true,
                  createdAt: 1,
                  updatedAt: 2
                }
              ]
            }),
            { status: 200 }
          )
        );
      }
      if (url === '/v1/connections/qishui/qr/start') {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              sessionId: 'qs-qr-1',
              qrUrl: 'https://example.test/qr',
              qrImageDataUrl: null,
              expiresAt: Date.now() + 60_000
            }),
            { status: 200 }
          )
        );
      }
      if (url === '/v1/connections/qishui' && init?.method === 'POST') {
        lastConnectBody = JSON.parse(String(init.body ?? '{}')) as Record<string, unknown>;
        if (!lastConnectBody['recoveryStrategy']) {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                error: {
                  code: 'ACCOUNT_IDENTITY_UNVERIFIED',
                  message: '原汽水凭据已失效，无法确认进度归属，已保留原绑定'
                }
              }),
              { status: 409 }
            )
          );
        }
        if (recoveryMode === 'fail') {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                error: {
                  code: 'RECOVERY_TOKEN_INVALID',
                  message: '本次登录确认已失效，请重新扫码或重新点击保存'
                }
              }),
              { status: 409 }
            )
          );
        }
        return new Promise<Response>((resolve) => {
          resolveRecovery = resolve;
        });
      }
      return Promise.resolve(new Response(JSON.stringify({}), { status: 200 }));
    });

    try {
      await act(async () => {
        root.render(<App />);
      });
      await flushPromises();

      const connTab = Array.from(container.querySelectorAll('.desk-top-bar .nav-btn')).find((b) =>
        b.textContent?.includes('平台连接')
      ) as HTMLButtonElement;
      await act(async () => {
        connTab.click();
      });
      await flushPromises();

      const qsCard = Array.from(container.querySelectorAll('article.card')).find((a) =>
        a.querySelector('strong')?.textContent?.trim() === '汽水音乐'
      ) as HTMLElement;
      const qsBtn = qsCard.querySelector('button') as HTMLButtonElement;
      await act(async () => {
        qsBtn.click();
      });
      await flushPromises();

      const toggleBtn = Array.from(container.querySelectorAll('[role="dialog"] button')).find((b) =>
        b.textContent?.includes('高级：扫码触发安全验证？手动填入凭证')
      ) as HTMLButtonElement;
      await act(async () => {
        toggleBtn.click();
      });
      await flushPromises();

      const input = container.querySelector('#qishui-manual-cookie') as HTMLInputElement;
      await act(async () => {
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
        setter?.call(input, 'sessionid=legacy_recovery_cookie');
        input.dispatchEvent(new Event('input', { bubbles: true }));
      });

      const submitBtn = Array.from(container.querySelectorAll('[role="dialog"] button')).find((b) =>
        b.textContent?.includes('验证并保存')
      ) as HTMLButtonElement;
      await act(async () => {
        submitBtn.click();
      });
      await flushPromises();

      // 原位出现暖黄提示区，Sheet 不关闭且保留凭证
      const dialog = container.querySelector('[role="dialog"]');
      expect(dialog).not.toBeNull();
      expect(dialog?.textContent).toContain('需要确认本次登录的汽水账号');
      expect(dialog?.textContent).toContain('只同步之后新点的红心，不倒灌历史收藏');
      expect((container.querySelector('#qishui-manual-cookie') as HTMLInputElement).value).toBe(
        'sessionid=legacy_recovery_cookie'
      );

      // 失败态：展示内联红框并保留凭证、按钮恢复可点
      const resetBtn = Array.from(dialog!.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('从现在重新开始连接')
      ) as HTMLButtonElement;
      const keepBtn = Array.from(dialog!.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('确认是原账号，继续原进度')
      ) as HTMLButtonElement;
      await act(async () => {
        resetBtn.click();
      });
      await flushPromises();
      expect(dialog?.querySelector('.notice-box.notice-err[role="alert"]')?.textContent).toContain(
        '本次登录确认已失效，请重新扫码或重新点击保存'
      );
      expect(resetBtn.disabled).toBe(false);
      expect(keepBtn.disabled).toBe(false);

      // 加载中 + 成功态
      recoveryMode = 'hold';
      await act(async () => {
        resetBtn.click();
      });
      expect(resetBtn.disabled).toBe(true);
      expect(keepBtn.disabled).toBe(true);
      expect(resetBtn.textContent).toContain('正在恢复连接...');
      expect(lastConnectBody).toEqual({
        cookie: 'sessionid=legacy_recovery_cookie',
        recoveryStrategy: 'reset_baseline'
      });

      qishuiStatus = 'connected';
      await act(async () => {
        resolveRecovery(
          new Response(
            JSON.stringify({
              connection: {
                id: 'qs-1',
                platform: 'qishui',
                status: 'connected',
                cursor: 'new-base',
                lastVerifiedAt: Date.now(),
                hasCredentials: true,
                createdAt: 1,
                updatedAt: 3
              },
              accountLabel: '测试用户',
              baselineEstablished: true,
              recoveryStrategy: 'reset_baseline'
            }),
            { status: 200 }
          )
        );
      });
      await flushPromises();

      // Sheet 关闭并弹出成功 Toast
      expect(container.querySelector('[role="dialog"]')).toBeNull();
      expect(container.textContent).toContain('汽水音乐已重新连接，将从现在开始同步新红心');
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('已连接汽水 Sheet 底部低调断开连接：主卡片无断开按钮，内联确认后回未连接并切回初次扫码视图', async () => {
    const originalFetch = globalThis.fetch;
    let connected = true;
    let deletedCalled = false;

    globalThis.fetch = vi.fn().mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith('/v1/auth/status')) {
        return Promise.resolve(
          new Response(JSON.stringify({ authEnabled: false, authenticated: true, mode: 'none' }), { status: 200 })
        );
      }
      if (url.startsWith('/v1/vault/tracks')) {
        return Promise.resolve(
          new Response(JSON.stringify({ items: [], total: 0, limit: 30, offset: 0 }), { status: 200 })
        );
      }
      if (url.startsWith('/v1/activity')) {
        return Promise.resolve(
          new Response(JSON.stringify({ items: [], total: 0, limit: 50, offset: 0 }), { status: 200 })
        );
      }
      if (url.startsWith('/v1/settings')) {
        return Promise.resolve(
          new Response(
            JSON.stringify({ autoSyncEnabled: true, aiFallbackEnabled: true, aiConfigured: false }),
            { status: 200 }
          )
        );
      }
      if (url === '/v1/connections') {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              items: connected
                ? [
                    {
                      id: 'qs-1',
                      platform: 'qishui',
                      status: 'connected',
                      cursor: 'base-1',
                      lastVerifiedAt: Date.now(),
                      hasCredentials: true,
                      createdAt: 1,
                      updatedAt: 2
                    }
                  ]
                : []
            }),
            { status: 200 }
          )
        );
      }
      if (url === '/v1/connections/qishui/qr/start') {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              sessionId: 'qs-qr-new',
              qrUrl: 'https://example.test/qr',
              qrImageDataUrl: null,
              expiresAt: Date.now() + 60_000
            }),
            { status: 200 }
          )
        );
      }
      if (url === '/v1/connections/qishui' && init?.method === 'DELETE') {
        deletedCalled = true;
        connected = false;
        return Promise.resolve(
          new Response(JSON.stringify({ ok: true, disconnected: true, platform: 'qishui' }), {
            status: 200
          })
        );
      }
      return Promise.resolve(new Response(JSON.stringify({}), { status: 200 }));
    });

    try {
      await act(async () => {
        root.render(<App />);
      });
      await flushPromises();

      const connTab = Array.from(container.querySelectorAll('.desk-top-bar .nav-btn')).find((b) =>
        b.textContent?.includes('平台连接')
      ) as HTMLButtonElement;
      await act(async () => {
        connTab.click();
      });
      await flushPromises();

      // 主卡片不得出现断开按钮
      expect(container.textContent).not.toContain('断开当前汽水账号');

      const renewBtn = Array.from(container.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('扫码续期')
      ) as HTMLButtonElement;
      await act(async () => {
        renewBtn.click();
      });
      await flushPromises();

      const dialog = container.querySelector('[role="dialog"]')!;
      const disconnectEntry = Array.from(dialog.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('断开当前汽水账号')
      ) as HTMLButtonElement;
      expect(disconnectEntry).toBeDefined();

      await act(async () => {
        disconnectEntry.click();
      });
      await flushPromises();

      expect(dialog.textContent).toContain('断开后将暂停自动同步，已入库歌曲不会删除');

      const confirmBtn = Array.from(dialog.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('确认断开')
      ) as HTMLButtonElement;
      await act(async () => {
        confirmBtn.click();
      });
      await flushPromises();

      expect(deletedCalled).toBe(true);
      // Sheet 原位保持打开，切回干净初次扫码视图且不再显示断开按钮
      expect(container.querySelector('[role="dialog"]')).not.toBeNull();
      expect(container.querySelector('[role="dialog"]')?.textContent).not.toContain('断开当前汽水账号');
      // 主卡片状态刷新为未连接
      expect(container.textContent).toContain('未连接');
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('汽水扫码 409 冲突原位恢复：携带短期确认令牌免二次扫码，选择继续原进度', async () => {
    vi.useFakeTimers();
    const originalFetch = globalThis.fetch;
    let lastConnectBody: Record<string, unknown> | null = null;

    globalThis.fetch = vi.fn().mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith('/v1/auth/status')) {
        return Promise.resolve(
          new Response(JSON.stringify({ authEnabled: false, authenticated: true, mode: 'none' }), { status: 200 })
        );
      }
      if (url.startsWith('/v1/vault/tracks')) {
        return Promise.resolve(
          new Response(JSON.stringify({ items: [], total: 0, limit: 30, offset: 0 }), { status: 200 })
        );
      }
      if (url.startsWith('/v1/activity')) {
        return Promise.resolve(
          new Response(JSON.stringify({ items: [], total: 0, limit: 50, offset: 0 }), { status: 200 })
        );
      }
      if (url.startsWith('/v1/settings')) {
        return Promise.resolve(
          new Response(
            JSON.stringify({ autoSyncEnabled: true, aiFallbackEnabled: true, aiConfigured: false }),
            { status: 200 }
          )
        );
      }
      if (url === '/v1/connections') {
        return Promise.resolve(
          new Response(JSON.stringify({ items: [] }), { status: 200 })
        );
      }
      if (url === '/v1/connections/qishui/qr/start') {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              sessionId: 'qs-qr-409',
              qrUrl: 'https://example.test/qr',
              qrImageDataUrl: null,
              expiresAt: Date.now() + 60_000
            }),
            { status: 200 }
          )
        );
      }
      if (url === '/v1/connections/qishui/qr/qs-qr-409') {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              error: {
                code: 'ACCOUNT_IDENTITY_UNVERIFIED',
                message: '原汽水凭据已失效，无法确认进度归属，已保留原绑定',
                recoveryToken: 'opaque-qr-token-123'
              }
            }),
            { status: 409 }
          )
        );
      }
      if (url === '/v1/connections/qishui' && init?.method === 'POST') {
        lastConnectBody = JSON.parse(String(init.body ?? '{}')) as Record<string, unknown>;
        return Promise.resolve(
          new Response(
            JSON.stringify({
              connection: {
                id: 'qs-1',
                platform: 'qishui',
                status: 'connected',
                cursor: 'old-anchor',
                lastVerifiedAt: Date.now(),
                hasCredentials: true,
                createdAt: 1,
                updatedAt: 3
              },
              accountLabel: '原账号',
              baselineEstablished: true,
              recoveryStrategy: 'keep_progress'
            }),
            { status: 200 }
          )
        );
      }
      return Promise.resolve(new Response(JSON.stringify({}), { status: 200 }));
    });

    try {
      await act(async () => {
        root.render(<App />);
      });
      await act(async () => {
        await Promise.resolve();
      });

      const connTab = Array.from(container.querySelectorAll('.desk-top-bar .nav-btn')).find((b) =>
        b.textContent?.includes('平台连接')
      ) as HTMLButtonElement;
      await act(async () => {
        connTab.click();
        await Promise.resolve();
      });

      const qsBtn = Array.from(container.querySelectorAll('button')).find((b) =>
        b.textContent?.trim() === '连接' || b.textContent?.includes('扫码连接')
      ) as HTMLButtonElement;
      await act(async () => {
        qsBtn.click();
        await Promise.resolve();
      });

      await act(async () => {
        await vi.advanceTimersByTimeAsync(5_000);
      });

      const dialog = container.querySelector('[role="dialog"]');
      expect(dialog?.textContent).toContain('需要确认本次登录的汽水账号');

      const keepBtn = Array.from(dialog!.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('确认是原账号，继续原进度')
      ) as HTMLButtonElement;
      await act(async () => {
        keepBtn.click();
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(lastConnectBody).toEqual({
        recoveryToken: 'opaque-qr-token-123',
        recoveryStrategy: 'keep_progress'
      });
      expect(container.querySelector('[role="dialog"]')).toBeNull();
      expect(container.textContent).toContain('汽水音乐已恢复连接，继续同步原有进度');
    } finally {
      vi.useRealTimers();
      globalThis.fetch = originalFetch;
    }
  });

  it('P1-3 + P3：迟到扫码轮询不得替换手动 A 恢复对象；扫码 409 只显示待确认态且刷新清空恢复区', async () => {
    vi.useFakeTimers();
    const originalFetch = globalThis.fetch;
    let pollCount = 0;
    let resolveDelayedPoll!: (res: Response) => void;
    let lastConnectBody: Record<string, unknown> | null = null;
    let nextPollMode: 'hold_409' | 'immediate_409' = 'hold_409';

    globalThis.fetch = vi.fn().mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith('/v1/auth/status')) {
        return Promise.resolve(
          new Response(JSON.stringify({ authEnabled: false, authenticated: true, mode: 'none' }), { status: 200 })
        );
      }
      if (url.startsWith('/v1/vault/tracks')) {
        return Promise.resolve(
          new Response(JSON.stringify({ items: [], total: 0, limit: 30, offset: 0 }), { status: 200 })
        );
      }
      if (url.startsWith('/v1/activity')) {
        return Promise.resolve(
          new Response(JSON.stringify({ items: [], total: 0, limit: 50, offset: 0 }), { status: 200 })
        );
      }
      if (url.startsWith('/v1/settings')) {
        return Promise.resolve(
          new Response(
            JSON.stringify({ autoSyncEnabled: true, aiFallbackEnabled: true, aiConfigured: false }),
            { status: 200 }
          )
        );
      }
      if (url === '/v1/connections') {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              items: [
                {
                  id: 'qs-exp',
                  platform: 'qishui',
                  status: 'expired',
                  cursor: 'old-anchor',
                  lastVerifiedAt: null,
                  hasCredentials: true,
                  createdAt: 1,
                  updatedAt: 2
                }
              ]
            }),
            { status: 200 }
          )
        );
      }
      if (url === '/v1/connections/qishui/qr/start') {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              sessionId: 'qs-qr-race',
              qrUrl: 'https://example.test/qr',
              qrImageDataUrl: null,
              expiresAt: Date.now() + 60_000
            }),
            { status: 200 }
          )
        );
      }
      if (url === '/v1/connections/qishui/qr/qs-qr-race') {
        pollCount += 1;
        if (nextPollMode === 'hold_409') {
          return new Promise<Response>((resolve) => {
            resolveDelayedPoll = resolve;
          });
        }
        return Promise.resolve(
          new Response(
            JSON.stringify({
              error: {
                code: 'ACCOUNT_IDENTITY_UNVERIFIED',
                message: '原汽水凭据已失效，无法确认进度归属，已保留原绑定',
                recoveryToken: 'qr-token-b'
              }
            }),
            { status: 409 }
          )
        );
      }
      if (url === '/v1/connections/qishui' && init?.method === 'POST') {
        lastConnectBody = JSON.parse(String(init.body ?? '{}')) as Record<string, unknown>;
        if (!lastConnectBody['recoveryStrategy']) {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                error: {
                  code: 'ACCOUNT_IDENTITY_UNVERIFIED',
                  message: '原汽水凭据已失效，无法确认进度归属，已保留原绑定'
                }
              }),
              { status: 409 }
            )
          );
        }
        return Promise.resolve(
          new Response(
            JSON.stringify({
              connection: {
                id: 'qs-exp',
                platform: 'qishui',
                status: 'connected',
                cursor: 'old-anchor',
                lastVerifiedAt: Date.now(),
                hasCredentials: true,
                createdAt: 1,
                updatedAt: 3
              },
              accountLabel: '账号A',
              baselineEstablished: true,
              recoveryStrategy: lastConnectBody['recoveryStrategy']
            }),
            { status: 200 }
          )
        );
      }
      return Promise.resolve(new Response(JSON.stringify({}), { status: 200 }));
    });

    try {
      await act(async () => {
        root.render(<App />);
      });
      await act(async () => {
        await Promise.resolve();
      });

      const connTab = Array.from(container.querySelectorAll('.desk-top-bar .nav-btn')).find((b) =>
        b.textContent?.includes('平台连接')
      ) as HTMLButtonElement;
      await act(async () => {
        connTab.click();
        await Promise.resolve();
      });

      // P2：主卡片不得有断开按钮，expired 态打开弹窗底部应有断开入口
      expect(container.textContent).not.toContain('断开当前汽水账号');

      const qsCard = Array.from(container.querySelectorAll('article.card')).find((a) =>
        a.querySelector('strong')?.textContent?.trim() === '汽水音乐'
      ) as HTMLElement;
      const qsBtn = qsCard.querySelector('button') as HTMLButtonElement;
      await act(async () => {
        qsBtn.click();
        await Promise.resolve();
      });

      const dialog = container.querySelector('[role="dialog"]')!;
      expect(dialog.textContent).toContain('断开当前汽水账号');

      // 发出首次扫码轮询（挂起）
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5_000);
      });
      expect(pollCount).toBe(1);

      // 展开手动并提交 A，获得 409
      const toggleBtn = Array.from(dialog.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('高级：扫码触发安全验证？手动填入凭证')
      ) as HTMLButtonElement;
      await act(async () => {
        toggleBtn.click();
      });
      const input = container.querySelector('#qishui-manual-cookie') as HTMLInputElement;
      await act(async () => {
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
        setter?.call(input, 'sessionid=manual_a');
        input.dispatchEvent(new Event('input', { bubbles: true }));
      });
      const submitBtn = Array.from(dialog.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('验证并保存')
      ) as HTMLButtonElement;
      await act(async () => {
        submitBtn.click();
        await Promise.resolve();
        await Promise.resolve();
      });

      // 此时放行迟到的旧扫码轮询（返回 B 的 409）
      await act(async () => {
        resolveDelayedPoll(
          new Response(
            JSON.stringify({
              error: {
                code: 'ACCOUNT_IDENTITY_UNVERIFIED',
                message: '原汽水凭据已失效',
                recoveryToken: 'late-qr-token-b'
              }
            }),
            { status: 409 }
          )
        );
        await Promise.resolve();
        await Promise.resolve();
      });

      // 不会续排新轮询
      await act(async () => {
        await vi.advanceTimersByTimeAsync(6_000);
      });
      expect(pollCount).toBe(1);

      // 点击「确认是原账号，继续原进度」必须提交手动 A 而非 B 的 recoveryToken
      const keepBtn = Array.from(dialog.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('确认是原账号，继续原进度')
      ) as HTMLButtonElement;
      await act(async () => {
        keepBtn.click();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(lastConnectBody).toEqual({
        cookie: 'sessionid=manual_a',
        recoveryStrategy: 'keep_progress'
      });

      // P3：重新打开弹窗，扫码收到 409 显示「待确认账号」而非「扫码未完成」；刷新清空旧恢复区
      nextPollMode = 'immediate_409';
      await act(async () => {
        qsBtn.click();
        await Promise.resolve();
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5_000);
      });
      const dialog2 = container.querySelector('[role="dialog"]')!;
      expect(dialog2.textContent).toContain('待确认账号');
      expect(dialog2.textContent).not.toContain('扫码未完成');
      expect(dialog2.textContent).not.toContain('重新生成二维码');
      expect(dialog2.textContent).toContain('需要确认本次登录的汽水账号');

      const refreshBtn = Array.from(dialog2.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('刷新二维码')
      ) as HTMLButtonElement;
      await act(async () => {
        refreshBtn.click();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(dialog2.textContent).not.toContain('需要确认本次登录的汽水账号');
    } finally {
      vi.useRealTimers();
      globalThis.fetch = originalFetch;
    }
  });

  it('P3 手机端扫码 pending_recovery 态：隐藏保存二维码步骤并提供刷新按钮清空旧恢复区', async () => {
    vi.useFakeTimers();
    const originalFetch = globalThis.fetch;
    const originalMatchMedia = window.matchMedia;
    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
      matches: query.includes('max-width'),
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn()
    })) as unknown as typeof window.matchMedia;

    globalThis.fetch = vi.fn().mockImplementation((input: RequestInfo | URL) => {
      const url = String(input);
      if (url.startsWith('/v1/auth/status')) {
        return Promise.resolve(
          new Response(JSON.stringify({ authEnabled: false, authenticated: true, mode: 'none' }), { status: 200 })
        );
      }
      if (url.startsWith('/v1/vault/tracks')) {
        return Promise.resolve(
          new Response(JSON.stringify({ items: [], total: 0, limit: 30, offset: 0 }), { status: 200 })
        );
      }
      if (url.startsWith('/v1/activity')) {
        return Promise.resolve(
          new Response(JSON.stringify({ items: [], total: 0, limit: 50, offset: 0 }), { status: 200 })
        );
      }
      if (url.startsWith('/v1/settings')) {
        return Promise.resolve(
          new Response(
            JSON.stringify({ autoSyncEnabled: true, aiFallbackEnabled: true, aiConfigured: false }),
            { status: 200 }
          )
        );
      }
      if (url === '/v1/connections') {
        return Promise.resolve(new Response(JSON.stringify({ items: [] }), { status: 200 }));
      }
      if (url === '/v1/connections/qishui/qr/start') {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              sessionId: 'qs-qr-mob',
              qrUrl: 'https://example.test/qr',
              qrImageDataUrl: null,
              expiresAt: Date.now() + 60_000
            }),
            { status: 200 }
          )
        );
      }
      if (url === '/v1/connections/qishui/qr/qs-qr-mob') {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              error: {
                code: 'ACCOUNT_IDENTITY_UNVERIFIED',
                message: '原汽水凭据已失效',
                recoveryToken: 'mob-token-1'
              }
            }),
            { status: 409 }
          )
        );
      }
      return Promise.resolve(new Response(JSON.stringify({}), { status: 200 }));
    });

    try {
      await act(async () => {
        root.render(<App />);
      });
      await act(async () => {
        await Promise.resolve();
      });

      const connTab = Array.from(container.querySelectorAll('.desk-top-bar .nav-btn')).find((b) =>
        b.textContent?.includes('平台连接')
      ) as HTMLButtonElement;
      await act(async () => {
        connTab.click();
        await Promise.resolve();
      });

      const qsBtn = Array.from(container.querySelectorAll('button')).find((b) =>
        b.textContent?.trim() === '连接' || b.textContent?.includes('相册存码连接')
      ) as HTMLButtonElement;
      await act(async () => {
        qsBtn.click();
        await Promise.resolve();
      });

      await act(async () => {
        await vi.advanceTimersByTimeAsync(5_000);
      });

      const dialog = container.querySelector('[role="dialog"]')!;
      expect(dialog.textContent).toContain('需要确认本次登录的汽水账号');
      expect(dialog.textContent).not.toContain('保存二维码到相册');
      expect(dialog.textContent).not.toContain('点上方按钮把二维码存进相册');

      const refreshBtn = Array.from(dialog.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('刷新二维码')
      ) as HTMLButtonElement;
      expect(refreshBtn).toBeDefined();
      await act(async () => {
        refreshBtn.click();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(dialog.textContent).not.toContain('需要确认本次登录的汽水账号');
    } finally {
      window.matchMedia = originalMatchMedia;
      vi.useRealTimers();
      globalThis.fetch = originalFetch;
    }
  });

  it('最近红心入库横向滚动（正向）：头部插入新同步曲目时重置到最左侧（支持 scrollTo 与 scrollLeft 兜底）', async () => {
    const initialTracks = [makeTrackSummary('t1', '晴天'), makeTrackSummary('t2', '悬溺')];
    const nextTracks = [makeTrackSummary('t0', '七里香'), ...initialTracks];
    const baseProps = {
      total: 2,
      attentionCount: 0,
      loading: false,
      loadingMore: false,
      hasMore: false,
      searchInput: '',
      filter: 'all' as const,
      onSearchInputChange: vi.fn(),
      onClearSearch: vi.fn(),
      onFilterChange: vi.fn(),
      onSelectTrack: vi.fn(),
      onLoadMore: vi.fn()
    };

    // 1) 环境提供 scrollTo 时优先平滑滚回最左侧
    await act(async () => {
      root.render(<VaultView {...baseProps} tracks={initialTracks} recentTracks={initialTracks} />);
    });
    const strip = container.querySelector('.h-strip') as HTMLDivElement;
    expect(strip).not.toBeNull();
    strip.scrollLeft = 180;
    const scrollToSpy = vi.fn();
    strip.scrollTo = scrollToSpy;

    await act(async () => {
      root.render(<VaultView {...baseProps} tracks={nextTracks} recentTracks={nextTracks} total={3} />);
    });
    expect(scrollToSpy).toHaveBeenCalledTimes(1);
    expect(scrollToSpy).toHaveBeenCalledWith({ left: 0, behavior: 'smooth' });

    // 2) 不支持 scrollTo 时（如默认 jsdom）兜底将 scrollLeft 归零
    await act(async () => {
      root.unmount();
    });
    root = createRoot(container);
    await act(async () => {
      root.render(<VaultView {...baseProps} tracks={initialTracks} recentTracks={initialTracks} />);
    });
    const fallbackStrip = container.querySelector('.h-strip') as HTMLDivElement;
    fallbackStrip.scrollLeft = 180;
    Reflect.set(fallbackStrip, 'scrollTo', undefined);

    await act(async () => {
      root.render(<VaultView {...baseProps} tracks={nextTracks} recentTracks={nextTracks} total={3} />);
    });
    expect(fallbackStrip.scrollLeft).toBe(0);
  });

  it('最近红心入库横向滚动（负向对照）：首曲 ID 未变时重渲染不重置用户横向滚动位置', async () => {
    const initialTracks = [makeTrackSummary('t1', '晴天'), makeTrackSummary('t2', '悬溺')];
    const clonedSameHead = [
      makeTrackSummary('t1', '晴天'),
      makeTrackSummary('t2', '悬溺'),
      makeTrackSummary('t3', '稻香')
    ];
    const baseProps = {
      total: 2,
      attentionCount: 0,
      loading: false,
      loadingMore: false,
      hasMore: false,
      searchInput: '',
      filter: 'all' as const,
      onSearchInputChange: vi.fn(),
      onClearSearch: vi.fn(),
      onFilterChange: vi.fn(),
      onSelectTrack: vi.fn(),
      onLoadMore: vi.fn()
    };

    await act(async () => {
      root.render(<VaultView {...baseProps} tracks={initialTracks} recentTracks={initialTracks} />);
    });
    const strip = container.querySelector('.h-strip') as HTMLDivElement;
    strip.scrollLeft = 180;
    const scrollToSpy = vi.fn();
    strip.scrollTo = scrollToSpy;

    // 模拟点击打开详情 Sheet / 轮询返回相同首曲 ID 的新数组引用
    await act(async () => {
      root.render(
        <VaultView
          {...baseProps}
          tracks={clonedSameHead}
          recentTracks={clonedSameHead}
          total={3}
          onSelectTrack={vi.fn()}
        />
      );
    });
    expect(scrollToSpy).not.toHaveBeenCalled();
    expect(strip.scrollLeft).toBe(180);
  });

  it('Phase 1b 错误脱敏：映射 qq、BRIDGE_UNAVAILABLE、BROWSER_UNAVAILABLE', () => {
    expect(sanitizeErrorMessage('qq login failed: BRIDGE_UNAVAILABLE')).toBe(
      'QQ 音乐 login failed: 网易云连接服务暂未就绪'
    );
    expect(sanitizeErrorMessage('BROWSER_UNAVAILABLE')).toBe('当前环境无法弹出登录窗口');
  });

  it('Phase 1b 平台连接分组、按钮权重克制与主卡片无断开按钮', async () => {
    const now = Date.now();
    const connections = [
      {
        id: 'c-qs',
        platform: 'qishui' as const,
        status: 'connected' as const,
        cursor: null,
        lastVerifiedAt: now,
        hasCredentials: true,
        createdAt: now,
        updatedAt: now
      },
      {
        id: 'c-ne',
        platform: 'netease' as const,
        status: 'expired' as const,
        cursor: null,
        lastVerifiedAt: now,
        hasCredentials: true,
        createdAt: now,
        updatedAt: now
      },
      {
        id: 'c-am',
        platform: 'apple_music' as const,
        status: 'connected' as const,
        cursor: null,
        lastVerifiedAt: now,
        hasCredentials: true,
        createdAt: now,
        updatedAt: now
      }
    ];
    const fetchImpl = vi.fn((input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/v1/auth/status') {
        return Promise.resolve(new Response(JSON.stringify({ authEnabled: false, authenticated: true, mode: 'local' }), { status: 200 }));
      }
      if (url.startsWith('/v1/vault/tracks')) {
        return Promise.resolve(new Response(JSON.stringify({ items: [], total: 0, limit: 30, offset: 0 }), { status: 200 }));
      }
      if (url.startsWith('/v1/activity')) {
        return Promise.resolve(new Response(JSON.stringify({ items: [], total: 0, limit: 50, offset: 0 }), { status: 200 }));
      }
      if (url === '/v1/connections') {
        return Promise.resolve(new Response(JSON.stringify({ items: connections }), { status: 200 }));
      }
      if (url === '/v1/settings') {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              autoSyncEnabled: true,
              aiFallbackEnabled: false,
              aiConfigured: false,
              neteaseBridgeUrl: 'http://127.0.0.1:4099'
            }),
            { status: 200 }
          )
        );
      }
      return Promise.resolve(new Response(JSON.stringify({}), { status: 200 }));
    });

    const api = new MusicPilotApi({ fetchImpl });
    await act(async () => {
      root.render(<App apiOverride={api} />);
    });
    await flushPromises();

    // 移动端顶栏副标题：1 对 1 -> 汽水 → Apple Music
    expect(container.querySelector('.mob-route-btn')?.textContent).toBe('汽水 → Apple Music');

    // 点击顶栏副标题直达平台连接页
    await act(async () => {
      (container.querySelector('.mob-route-btn') as HTMLButtonElement).click();
    });
    await flushPromises();

    expect(container.textContent).toContain('我常听的平台');
    expect(container.textContent).toContain('同步到的目标库');
    expect(container.textContent).not.toContain('断开');

    const getCard = (name: string) =>
      Array.from(container.querySelectorAll('article.card')).find((a) =>
        a.querySelector('strong')?.textContent?.trim() === name
      ) as HTMLElement;

    // 已连接汽水：双 .btn-sec
    const qsBtns = Array.from(getCard('汽水音乐').querySelectorAll('button'));
    expect(qsBtns).toHaveLength(2);
    expect(qsBtns[0]?.className).toContain('btn-sec');
    expect(qsBtns[1]?.className).toContain('btn-sec');

    // 已过期网易云：主按钮 .btn-pri + 测试连通 .btn-sec
    const neBtns = Array.from(getCard('网易云音乐').querySelectorAll('button'));
    expect(neBtns).toHaveLength(2);
    expect(neBtns[0]?.className).toContain('btn-pri');
    expect(neBtns[0]?.textContent).toContain('去续期');
    expect(neBtns[1]?.className).toContain('btn-sec');

    // 未连接 QQ（同组已有汽水已连）：单枚 .btn-sec「连接」
    const qqBtns = Array.from(getCard('QQ 音乐').querySelectorAll('button'));
    expect(qqBtns).toHaveLength(1);
    expect(qqBtns[0]?.className).toContain('btn-sec');
    expect(qqBtns[0]?.textContent?.trim()).toBe('连接');

    // 未连接 Spotify（同组已有 Apple Music 已连）：单枚 .btn-sec「连接」
    const spBtns = Array.from(getCard('Spotify').querySelectorAll('button'));
    expect(spBtns).toHaveLength(1);
    expect(spBtns[0]?.className).toContain('btn-sec');
    expect(spBtns[0]?.textContent?.trim()).toBe('连接');
  });

  it('Phase 1b Spotify OAuth2：未配 Client ID 引导保存、授权发起与回跳成功/取消处理', async () => {
    let spotifyClientId: string | null = null;
    const patchCalls: Array<Record<string, unknown>> = [];
    const callbackCalls: Array<Record<string, unknown>> = [];

    const fetchImpl = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === '/v1/auth/status') {
        return Promise.resolve(new Response(JSON.stringify({ authEnabled: false, authenticated: true, mode: 'local' }), { status: 200 }));
      }
      if (url.startsWith('/v1/vault/tracks')) {
        return Promise.resolve(new Response(JSON.stringify({ items: [], total: 0, limit: 30, offset: 0 }), { status: 200 }));
      }
      if (url.startsWith('/v1/activity')) {
        return Promise.resolve(new Response(JSON.stringify({ items: [], total: 0, limit: 50, offset: 0 }), { status: 200 }));
      }
      if (url === '/v1/connections') {
        return Promise.resolve(new Response(JSON.stringify({ items: [] }), { status: 200 }));
      }
      if (url === '/v1/settings' && init?.method === 'PATCH') {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>;
        patchCalls.push(body);
        spotifyClientId = String(body.spotifyClientId ?? '');
        return Promise.resolve(
          new Response(
            JSON.stringify({ autoSyncEnabled: true, aiFallbackEnabled: false, aiConfigured: false, spotifyClientId }),
            { status: 200 }
          )
        );
      }
      if (url === '/v1/settings') {
        return Promise.resolve(
          new Response(
            JSON.stringify({ autoSyncEnabled: true, aiFallbackEnabled: false, aiConfigured: false, spotifyClientId }),
            { status: 200 }
          )
        );
      }
      if (url === '/v1/connections/spotify/oauth/callback') {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        callbackCalls.push(body);
        return Promise.resolve(
          new Response(
            JSON.stringify({
              connection: {
                id: 'c-sp',
                platform: 'spotify',
                status: 'connected',
                cursor: null,
                lastVerifiedAt: Date.now(),
                hasCredentials: true,
                createdAt: Date.now(),
                updatedAt: Date.now()
              }
            }),
            { status: 200 }
          )
        );
      }
      return Promise.resolve(new Response(JSON.stringify({}), { status: 200 }));
    });

    // 1) 首屏隐藏 Client ID -> 展开「高级：使用自有 Spotify 开发者应用」-> 保存 Client ID
    const api = new MusicPilotApi({ fetchImpl });
    await act(async () => {
      root.render(<App apiOverride={api} />);
    });
    await flushPromises();
    await act(async () => {
      (container.querySelector('.mob-route-btn') as HTMLButtonElement).click();
    });
    await flushPromises();

    const spCard = Array.from(container.querySelectorAll('article.card')).find((a) =>
      a.querySelector('strong')?.textContent?.trim() === 'Spotify'
    ) as HTMLElement;
    await act(async () => {
      (spCard.querySelector('button') as HTMLButtonElement).click();
    });
    await flushPromises();
    // 首屏默认隐藏 Client ID 与回调地址，展示一键网页登录主按钮
    expect(container.querySelector('#spotify-client-id')).toBeNull();
    expect(container.querySelector('[role="dialog"]')?.textContent).toContain('一键打开网页登录');

    const advToggle = Array.from(container.querySelectorAll('[role="dialog"] button')).find((b) =>
      b.textContent?.includes('高级：使用自有 Spotify 开发者应用')
    ) as HTMLButtonElement;
    await act(async () => {
      advToggle.click();
    });
    await flushPromises();
    expect(container.querySelector('[role="dialog"]')?.textContent).toContain('付费会员方可创建开发者应用且个人模式限 5 人');
    const cidInput = container.querySelector('#spotify-client-id') as HTMLInputElement;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
    await act(async () => {
      setter?.call(cidInput, 'my-spotify-client-id');
      cidInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      (container.querySelector('[role="dialog"] button[type="submit"]') as HTMLButtonElement).click();
    });
    await flushPromises();
    expect(patchCalls[0]).toEqual({ spotifyClientId: 'my-spotify-client-id' });
    expect(container.querySelector('[role="dialog"]')?.textContent).toContain('前往 Spotify 官方授权');

    // 2) 回跳成功：携带 ?code=abc&state=xyz -> 清理 URL + 调 callback + Toast
    await act(async () => {
      root.unmount();
    });
    root = createRoot(container);
    window.history.replaceState({}, '', '/?code=abc&state=xyz');
    await act(async () => {
      root.render(<App apiOverride={api} />);
    });
    await flushPromises();
    expect(callbackCalls[0]).toEqual({ code: 'abc', state: 'xyz' });
    expect(window.location.search).toBe('');
    expect(container.textContent).toContain('Spotify 已连接，将自动同步正版曲目');

    // 3) 回跳取消：携带 ?error=access_denied -> 清理 URL + 自动打开 Sheet 并展开高级区 + 错误条
    await act(async () => {
      root.unmount();
    });
    root = createRoot(container);
    window.history.replaceState({}, '', '/?error=access_denied');
    await act(async () => {
      root.render(<App apiOverride={api} />);
    });
    await flushPromises();
    expect(window.location.search).toBe('');
    expect(container.querySelector('[role="dialog"]')?.textContent).toContain('已取消 Spotify 官方授权，随时可重新连接');
    expect(container.querySelector('#spotify-client-id')).not.toBeNull();
  });

  it('Phase 1b QQ 音乐桌面切换与手机存码 + 网易云 BRIDGE_UNAVAILABLE 自动展开 + 多来源导入与多目标 TrackSheet', async () => {
    const now = Date.now();
    const deleteCalls: string[] = [];
    const importCalls: string[] = [];
    const searchCalls: string[] = [];
    const rebindCalls: Array<Record<string, unknown>> = [];
    const connections = [
      { id: 'c-qs', platform: 'qishui' as const, status: 'connected' as const, cursor: null, lastVerifiedAt: now, hasCredentials: true, createdAt: now, updatedAt: now },
      { id: 'c-ne', platform: 'netease' as const, status: 'connected' as const, cursor: null, lastVerifiedAt: now, hasCredentials: true, createdAt: now, updatedAt: now },
      { id: 'c-am', platform: 'apple_music' as const, status: 'connected' as const, cursor: null, lastVerifiedAt: now, hasCredentials: true, createdAt: now, updatedAt: now },
      { id: 'c-sp', platform: 'spotify' as const, status: 'connected' as const, cursor: null, lastVerifiedAt: now, hasCredentials: true, createdAt: now, updatedAt: now }
    ];

    const multiTrack = makeTrackSummary('mt1', '稻香', 'synced');
    const multiDetail: TrackDetail = {
      ...makeTrackDetail('mt1', '稻香', 'synced'),
      targetItems: [
        {
          id: 'tgt-am', userId: 'local-user', canonicalTrackId: 'mt1', platform: 'apple_music', role: 'target',
          platformTrackId: 'am-1', rawTitle: '稻香', rawArtist: '周杰伦', rawAlbum: '魔杰座',
          rawUrl: 'https://music.apple.com/cn/song/1', variantKind: 'original', syncStatus: 'synced',
          matchReason: '已入库', createdAt: now, updatedAt: now
        },
        {
          id: 'tgt-sp', userId: 'local-user', canonicalTrackId: 'mt1', platform: 'spotify', role: 'target',
          platformTrackId: 'sp-1', rawTitle: '稻香', rawArtist: '周杰伦', rawAlbum: '魔杰座',
          rawUrl: null, variantKind: 'original', syncStatus: 'unavailable',
          matchReason: '暂无正版', createdAt: now, updatedAt: now
        }
      ]
    };

    const fetchImpl = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (init?.method === 'DELETE') {
        deleteCalls.push(url);
        return Promise.resolve(new Response(JSON.stringify({ ok: true, disconnected: true }), { status: 200 }));
      }
      if (url === '/v1/auth/status') {
        return Promise.resolve(new Response(JSON.stringify({ authEnabled: false, authenticated: true, mode: 'local' }), { status: 200 }));
      }
      if (url.startsWith('/v1/vault/tracks/mt1/rebind')) {
        rebindCalls.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
        return Promise.resolve(
          new Response(
            JSON.stringify({
              platform: 'spotify', platformTrackId: 'sp-alt', canonicalTrackId: 'mt1',
              resolutionStage: 'cache', status: 'synced', targetCatalogTrackId: 'sp-alt',
              reason: '手动替代', skippedWrite: false
            }),
            { status: 200 }
          )
        );
      }
      if (url.startsWith('/v1/vault/tracks/mt1')) {
        return Promise.resolve(new Response(JSON.stringify(multiDetail), { status: 200 }));
      }
      if (url.startsWith('/v1/vault/tracks')) {
        return Promise.resolve(new Response(JSON.stringify({ items: [multiTrack], total: 1, limit: 30, offset: 0 }), { status: 200 }));
      }
      if (url.startsWith('/v1/targets/')) {
        searchCalls.push(url);
        return Promise.resolve(
          new Response(
            JSON.stringify({
              platform: 'spotify', query: '稻香 周杰伦',
              items: [{ platformTrackId: 'sp-alt', title: '稻香 (Official)', artist: '周杰伦', album: '魔杰座', releaseYear: 2008, isrc: null, artworkUrl: null, rawUrl: null, variantKind: 'original' }]
            }),
            { status: 200 }
          )
        );
      }
      if (url.startsWith('/v1/activity')) {
        return Promise.resolve(new Response(JSON.stringify({ items: [], total: 0, limit: 50, offset: 0 }), { status: 200 }));
      }
      if (url === '/v1/connections') {
        return Promise.resolve(new Response(JSON.stringify({ items: connections }), { status: 200 }));
      }
      if (url === '/v1/settings') {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              autoSyncEnabled: true,
              aiFallbackEnabled: false,
              aiConfigured: false,
              neteaseBridgeUrl: 'http://127.0.0.1:4099'
            }),
            { status: 200 }
          )
        );
      }
      if (url.includes('/import-history')) {
        importCalls.push(url);
        return Promise.resolve(
          new Response(JSON.stringify({ page: 1, pageSize: 50, importedCount: 3, filterMode: 'all', nextCursor: null, hasMore: false, total: 3 }), { status: 200 })
        );
      }
      if (url === '/v1/connections/qq/web-login/start') {
        return Promise.resolve(
          new Response(JSON.stringify({ error: { code: 'BROWSER_UNAVAILABLE', message: 'BROWSER_UNAVAILABLE' } }), { status: 400 })
        );
      }
      if (url === '/v1/connections/qq/qr/start') {
        return Promise.resolve(
          new Response(JSON.stringify({ sessionId: 'qq-qr-1', qrUrl: 'https://y.qq.com/qr', qrImageDataUrl: 'data:image/png;base64,AA==', expiresAt: now + 60_000 }), { status: 200 })
        );
      }
      if (url === '/v1/connections/netease/qr/start') {
        return Promise.resolve(
          new Response(JSON.stringify({ error: { code: 'BRIDGE_UNAVAILABLE', message: 'BRIDGE_UNAVAILABLE' } }), { status: 502 })
        );
      }
      return Promise.resolve(new Response(JSON.stringify({}), { status: 200 }));
    });

    const api = new MusicPilotApi({ fetchImpl });
    await act(async () => {
      root.render(<App apiOverride={api} />);
    });
    await flushPromises();

    // 移动端顶栏副标题：2 个来源 → 2 个目标
    expect(container.querySelector('.mob-route-btn')?.textContent).toBe('2 个来源 → 2 个目标');

    // 打开多目标 TrackSheet：显示 2 行目标曲库状态条，Spotify 点击「挑替代」显式标注并搜索 spotify
    const songRow = container.querySelector('.song-row') as HTMLButtonElement;
    await act(async () => {
      songRow.click();
    });
    await flushPromises();
    expect(container.querySelector('.target-status-list')?.textContent).toContain('Apple Music');
    expect(container.querySelector('.target-status-list')?.textContent).toContain('Spotify');
    const pickAltBtn = Array.from(container.querySelectorAll('.target-status-row button')).find((b) =>
      b.textContent?.trim() === '挑替代'
    ) as HTMLButtonElement;
    await act(async () => {
      pickAltBtn.click();
    });
    await flushPromises();
    expect(container.querySelector('.target-rebind-banner')?.textContent).toContain('正在为 Spotify 挑选替代曲目');
    expect(searchCalls[0]).toContain('/v1/targets/spotify/search');
    const chooseBtn = Array.from(container.querySelectorAll('.cand-row button')).find((b) =>
      b.textContent?.trim() === '选这首'
    ) as HTMLButtonElement;
    await act(async () => {
      chooseBtn.click();
    });
    await flushPromises();
    expect(rebindCalls[0]).toMatchObject({ targetPlatform: 'spotify', targetCatalogId: 'sp-alt' });

    // 切到平台连接页
    await act(async () => {
      (container.querySelector('.mob-route-btn') as HTMLButtonElement).click();
    });
    await flushPromises();

    // 多来源历史导入：显示来源切换胶囊，切换到网易云后独立选择「全部历史」并调 netease/import-history
    const neteasePill = Array.from(container.querySelectorAll('.source-pill')).find((b) =>
      b.textContent?.includes('网易云音乐')
    ) as HTMLButtonElement;
    await act(async () => {
      neteasePill.click();
    });
    await flushPromises();
    const allHistoryRadio = Array.from(container.querySelectorAll('button[role="radio"]')).find((b) =>
      b.textContent?.trim() === '全部历史'
    ) as HTMLButtonElement;
    await act(async () => {
      allHistoryRadio.click();
    });
    await flushPromises();
    const importBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('开始导入网易云音乐全部历史')
    ) as HTMLButtonElement;
    expect(importBtn).toBeDefined();
    await act(async () => {
      importBtn.click();
    });
    await flushPromises();
    expect(importCalls[0]).toBe('/v1/connections/netease/import-history');

    // 网易云 Sheet：默认停在桌面「一键网页登录（推荐）」，切换「手机扫码登录」后若自定义桥返回 BRIDGE_UNAVAILABLE 自动展开高级设置
    const neCard = Array.from(container.querySelectorAll('article.card')).find((a) =>
      a.querySelector('strong')?.textContent?.trim() === '网易云音乐'
    ) as HTMLElement;
    await act(async () => {
      (neCard.querySelector('button') as HTMLButtonElement).click();
    });
    await flushPromises();
    expect(container.querySelector('#netease-bridge-url')).toBeNull();
    expect(container.querySelector('[role="dialog"]')?.textContent).toContain('一键网页登录（推荐）');
    expect(container.querySelector('[role="dialog"]')?.textContent).toContain('手机扫码登录');
    const neQrTab = Array.from(container.querySelectorAll('[role="dialog"] [role="radio"]')).find((b) =>
      b.textContent?.includes('手机扫码登录')
    ) as HTMLButtonElement;
    await act(async () => {
      neQrTab.click();
    });
    await flushPromises();
    expect(container.querySelector('[role="dialog"]')?.textContent).toContain('无法连上自定义连接桥');
    expect(container.querySelector('#netease-bridge-url')).not.toBeNull();
    // 底部断开按钮 + 原位确认条
    const neDisconnectBtn = Array.from(container.querySelectorAll('[role="dialog"] button')).find((b) =>
      b.textContent?.includes('断开当前网易云音乐账号')
    ) as HTMLButtonElement;
    await act(async () => {
      neDisconnectBtn.click();
    });
    await flushPromises();
    const confirmDisconnectBtn = Array.from(container.querySelectorAll('[role="dialog"] button')).find((b) =>
      b.textContent?.trim() === '确认断开'
    ) as HTMLButtonElement;
    await act(async () => {
      confirmDisconnectBtn.click();
    });
    await flushPromises();
    expect(deleteCalls).toContain('/v1/connections/netease');

    // 关闭网易云 Sheet，打开 QQ 音乐 Sheet -> 测试 BROWSER_UNAVAILABLE 提示 & 切扫码
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    });
    await flushPromises();
    const qqCard = Array.from(container.querySelectorAll('article.card')).find((a) =>
      a.querySelector('strong')?.textContent?.trim() === 'QQ 音乐'
    ) as HTMLElement;
    await act(async () => {
      (qqCard.querySelector('button') as HTMLButtonElement).click();
    });
    await flushPromises();
    const qqWebBtn = Array.from(container.querySelectorAll('[role="dialog"] button')).find((b) =>
      b.textContent?.includes('一键打开网页登录')
    ) as HTMLButtonElement;
    await act(async () => {
      qqWebBtn.click();
    });
    await flushPromises();
    expect(container.querySelector('[role="dialog"]')?.textContent).toContain('当前服务器无法弹出浏览器');
    const qqQrRadio = Array.from(container.querySelectorAll('[role="dialog"] button[role="radio"]')).find((b) =>
      b.textContent?.includes('扫码登录')
    ) as HTMLButtonElement;
    await act(async () => {
      qqQrRadio.click();
    });
    await flushPromises();
    expect(container.querySelector('[role="dialog"] img[alt="QQ 音乐登录二维码"]')).not.toBeNull();
  });

  it('Phase 1b Apple Music 与 Spotify Sheet 底部低调断开账号', async () => {
    const now = Date.now();
    const deleteCalls: string[] = [];
    const fetchImpl = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (init?.method === 'DELETE') {
        deleteCalls.push(url);
        return Promise.resolve(new Response(JSON.stringify({ ok: true, disconnected: true }), { status: 200 }));
      }
      if (url === '/v1/auth/status') {
        return Promise.resolve(new Response(JSON.stringify({ authEnabled: false, authenticated: true, mode: 'local' }), { status: 200 }));
      }
      if (url.startsWith('/v1/vault/tracks')) {
        return Promise.resolve(new Response(JSON.stringify({ items: [], total: 0, limit: 30, offset: 0 }), { status: 200 }));
      }
      if (url.startsWith('/v1/activity')) {
        return Promise.resolve(new Response(JSON.stringify({ items: [], total: 0, limit: 50, offset: 0 }), { status: 200 }));
      }
      if (url === '/v1/connections') {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              items: [
                { id: 'c-am', platform: 'apple_music', status: 'connected', cursor: null, lastVerifiedAt: now, hasCredentials: true, createdAt: now, updatedAt: now },
                { id: 'c-sp', platform: 'spotify', status: 'connected', cursor: null, lastVerifiedAt: now, hasCredentials: true, createdAt: now, updatedAt: now }
              ]
            }),
            { status: 200 }
          )
        );
      }
      if (url === '/v1/settings') {
        return Promise.resolve(
          new Response(JSON.stringify({ autoSyncEnabled: true, aiFallbackEnabled: false, aiConfigured: false, spotifyClientId: 'cid-1' }), { status: 200 })
        );
      }
      return Promise.resolve(new Response(JSON.stringify({}), { status: 200 }));
    });

    const api = new MusicPilotApi({ fetchImpl });
    await act(async () => {
      root.render(<App apiOverride={api} />);
    });
    await flushPromises();
    await act(async () => {
      (container.querySelector('.mob-route-btn') as HTMLButtonElement).click();
    });
    await flushPromises();

    // Apple Music 断开
    const amCard = Array.from(container.querySelectorAll('article.card')).find((a) =>
      a.querySelector('strong')?.textContent?.trim() === 'Apple Music'
    ) as HTMLElement;
    await act(async () => {
      (amCard.querySelector('button') as HTMLButtonElement).click();
    });
    await flushPromises();
    await act(async () => {
      (Array.from(container.querySelectorAll('[role="dialog"] button')).find((b) =>
        b.textContent?.includes('断开当前 Apple Music 账号')
      ) as HTMLButtonElement).click();
    });
    await flushPromises();
    await act(async () => {
      (Array.from(container.querySelectorAll('[role="dialog"] button')).find((b) =>
        b.textContent?.trim() === '确认断开'
      ) as HTMLButtonElement).click();
    });
    await flushPromises();

    // 关闭 Apple Music，打开 Spotify 断开
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    });
    await flushPromises();
    const spCard = Array.from(container.querySelectorAll('article.card')).find((a) =>
      a.querySelector('strong')?.textContent?.trim() === 'Spotify'
    ) as HTMLElement;
    await act(async () => {
      (spCard.querySelector('button') as HTMLButtonElement).click();
    });
    await flushPromises();
    await act(async () => {
      (Array.from(container.querySelectorAll('[role="dialog"] button')).find((b) =>
        b.textContent?.includes('断开当前 Spotify 账号')
      ) as HTMLButtonElement).click();
    });
    await flushPromises();
    await act(async () => {
      (Array.from(container.querySelectorAll('[role="dialog"] button')).find((b) =>
        b.textContent?.trim() === '确认断开'
      ) as HTMLButtonElement).click();
    });
    await flushPromises();

    expect(deleteCalls).toEqual(['/v1/connections/apple-music', '/v1/connections/spotify']);
  });

  it('回归 P1-1 & P1-2：ActivityView 透传 targetPlatform=spotify 重试与换绑；TrackSheet 无 target item 时回落最新事件状态', async () => {
    const now = Date.now();
    const retryCalls: Array<Record<string, unknown>> = [];
    const searchCalls: string[] = [];
    const rebindCalls: Array<Record<string, unknown>> = [];
    const connections = [
      { id: 'c-am', platform: 'apple_music' as const, status: 'connected' as const, cursor: null, lastVerifiedAt: now, hasCredentials: true, createdAt: now, updatedAt: now },
      { id: 'c-sp', platform: 'spotify' as const, status: 'connected' as const, cursor: null, lastVerifiedAt: now, hasCredentials: true, createdAt: now, updatedAt: now }
    ];
    const spEvent = {
      id: 'ev-sp-1',
      userId: 'local-user',
      canonicalTrackId: 't-sp',
      sourcePlatform: 'qishui' as const,
      targetPlatform: 'spotify' as const,
      resolutionStage: 'deterministic' as const,
      status: 'unavailable' as const,
      reason: 'Spotify 暂未收录此版本',
      modelProvider: null,
      modelId: null,
      inputTokens: 0,
      outputTokens: 0,
      latencyMs: 120,
      createdAt: now
    };
    const trackDetailNoSpItem: TrackDetail = {
      ...makeTrackDetail('t-sp', '夜曲', 'synced'),
      recentEvents: [spEvent]
    };

    const fetchImpl = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === '/v1/auth/status') {
        return Promise.resolve(new Response(JSON.stringify({ authEnabled: false, authenticated: true, mode: 'local' }), { status: 200 }));
      }
      if (url === '/v1/vault/tracks/t-sp/retry') {
        retryCalls.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
        return Promise.resolve(
          new Response(
            JSON.stringify({
              platform: 'spotify', platformTrackId: 'sp-retry', canonicalTrackId: 't-sp',
              resolutionStage: 'agent', status: 'unavailable', targetCatalogTrackId: null,
              reason: '暂无正版', skippedWrite: true
            }),
            { status: 200 }
          )
        );
      }
      if (url === '/v1/vault/tracks/t-sp/rebind') {
        rebindCalls.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
        return Promise.resolve(
          new Response(
            JSON.stringify({
              platform: 'spotify', platformTrackId: 'sp-alt-2', canonicalTrackId: 't-sp',
              resolutionStage: 'cache', status: 'synced', targetCatalogTrackId: 'sp-alt-2',
              reason: '手动替代', skippedWrite: false
            }),
            { status: 200 }
          )
        );
      }
      if (url === '/v1/vault/tracks/t-sp') {
        return Promise.resolve(new Response(JSON.stringify(trackDetailNoSpItem), { status: 200 }));
      }
      if (url.startsWith('/v1/vault/tracks')) {
        return Promise.resolve(new Response(JSON.stringify({ items: [makeTrackSummary('t-sp', '夜曲', 'synced')], total: 1, limit: 30, offset: 0 }), { status: 200 }));
      }
      if (url.startsWith('/v1/targets/')) {
        searchCalls.push(url);
        return Promise.resolve(
          new Response(
            JSON.stringify({
              platform: 'spotify', query: '夜曲 周杰伦',
              items: [{ platformTrackId: 'sp-alt-2', title: '夜曲', artist: '周杰伦', album: '十一月的萧邦', releaseYear: 2005, isrc: null, artworkUrl: null, rawUrl: null, variantKind: 'original' }]
            }),
            { status: 200 }
          )
        );
      }
      if (url.startsWith('/v1/activity')) {
        return Promise.resolve(new Response(JSON.stringify({ items: [spEvent], total: 1, limit: 50, offset: 0 }), { status: 200 }));
      }
      if (url === '/v1/connections') {
        return Promise.resolve(new Response(JSON.stringify({ items: connections }), { status: 200 }));
      }
      if (url === '/v1/settings') {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              autoSyncEnabled: true,
              aiFallbackEnabled: false,
              aiConfigured: false,
              neteaseBridgeUrl: 'http://127.0.0.1:4099'
            }),
            { status: 200 }
          )
        );
      }
      return Promise.resolve(new Response(JSON.stringify({}), { status: 200 }));
    });

    const api = new MusicPilotApi({ fetchImpl });
    await act(async () => {
      root.render(<App apiOverride={api} />);
    });
    await flushPromises();

    // 切到同步动态页，点击 Spotify 失败事件的「让 AI 重试」应传 targetPlatform: 'spotify'
    const activityTab = Array.from(container.querySelectorAll('.desk-top-bar .nav-btn')).find((b) =>
      b.textContent?.includes('同步动态')
    ) as HTMLButtonElement;
    await act(async () => {
      activityTab.click();
    });
    await flushPromises();
    const retryBtn = Array.from(container.querySelectorAll('article.card button')).find((b) =>
      b.textContent?.trim() === '让 AI 重试'
    ) as HTMLButtonElement;
    await act(async () => {
      retryBtn.click();
    });
    await flushPromises();
    expect(retryCalls[0]).toEqual({ targetPlatform: 'spotify' });

    // 点击「挑一首替代」打开 TrackSheet：即使没有 Spotify targetItem，也回落显示「暂无正版」+ 修复按钮，且搜索/换绑均走 spotify
    const rebindOpenBtn = Array.from(container.querySelectorAll('article.card button')).find((b) =>
      b.textContent?.trim() === '挑一首替代'
    ) as HTMLButtonElement;
    await act(async () => {
      rebindOpenBtn.click();
    });
    await flushPromises();

    const targetRows = Array.from(container.querySelectorAll('.target-status-row'));
    const spRow = targetRows.find((r) => r.textContent?.includes('Spotify')) as HTMLElement;
    expect(spRow.textContent).toContain('暂无正版');
    expect(spRow.textContent).toContain('重试');
    expect(spRow.textContent).toContain('挑替代');
    expect(container.querySelector('.target-rebind-banner')?.textContent).toContain('正在为 Spotify 挑选替代曲目');
    expect(searchCalls[0]).toContain('/v1/targets/spotify/search');

    const pickBtn = Array.from(container.querySelectorAll('.cand-row button')).find((b) =>
      b.textContent?.trim() === '选这首'
    ) as HTMLButtonElement;
    await act(async () => {
      pickBtn.click();
    });
    await flushPromises();
    expect(rebindCalls[0]).toMatchObject({ targetPlatform: 'spotify', targetCatalogId: 'sp-alt-2' });
  });

  it('回归 P1-3：QQ 一键网页登录启动中切扫码/按 Esc 取消、迟到 start 补发 DELETE 且回切按钮不锁死', async () => {
    const deleteCalls: string[] = [];
    let resolveStart: ((res: Response) => void) | null = null;
    const fetchImpl = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (init?.method === 'DELETE') {
        deleteCalls.push(url);
        return Promise.resolve(new Response(JSON.stringify({ ok: true }), { status: 200 }));
      }
      if (url === '/v1/auth/status') {
        return Promise.resolve(new Response(JSON.stringify({ authEnabled: false, authenticated: true, mode: 'local' }), { status: 200 }));
      }
      if (url.startsWith('/v1/vault/tracks')) {
        return Promise.resolve(new Response(JSON.stringify({ items: [], total: 0, limit: 30, offset: 0 }), { status: 200 }));
      }
      if (url.startsWith('/v1/activity')) {
        return Promise.resolve(new Response(JSON.stringify({ items: [], total: 0, limit: 50, offset: 0 }), { status: 200 }));
      }
      if (url === '/v1/connections') {
        return Promise.resolve(new Response(JSON.stringify({ items: [] }), { status: 200 }));
      }
      if (url === '/v1/settings') {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              autoSyncEnabled: true,
              aiFallbackEnabled: false,
              aiConfigured: false,
              neteaseBridgeUrl: 'http://127.0.0.1:4099'
            }),
            { status: 200 }
          )
        );
      }
      if (url === '/v1/connections/qq/web-login/start') {
        return new Promise<Response>((resolve) => {
          resolveStart = resolve;
        });
      }
      if (url === '/v1/connections/qq/qr/start') {
        return Promise.resolve(
          new Response(
            JSON.stringify({ sessionId: 'qq-qr-late', qrUrl: 'https://y.qq.com/qr', qrImageDataUrl: 'data:image/png;base64,AA==', expiresAt: Date.now() + 60_000 }),
            { status: 200 }
          )
        );
      }
      return Promise.resolve(new Response(JSON.stringify({}), { status: 200 }));
    });

    const api = new MusicPilotApi({ fetchImpl });
    await act(async () => {
      root.render(<App apiOverride={api} />);
    });
    await flushPromises();
    await act(async () => {
      (container.querySelector('.mob-route-btn') as HTMLButtonElement).click();
    });
    await flushPromises();

    // 打开 QQ 音乐 Sheet，点击一键网页登录（挂起）
    const qqCard = Array.from(container.querySelectorAll('article.card')).find((a) =>
      a.querySelector('strong')?.textContent?.trim() === 'QQ 音乐'
    ) as HTMLElement;
    await act(async () => {
      (qqCard.querySelector('button') as HTMLButtonElement).click();
    });
    await flushPromises();
    const startBtn = Array.from(container.querySelectorAll('[role="dialog"] button')).find((b) =>
      b.textContent?.includes('一键打开网页登录')
    ) as HTMLButtonElement;
    await act(async () => {
      startBtn.click();
    });

    // 启动中切到「扫码登录」
    const qrRadio = Array.from(container.querySelectorAll('[role="dialog"] button[role="radio"]')).find((b) =>
      b.textContent?.includes('扫码登录')
    ) as HTMLButtonElement;
    await act(async () => {
      qrRadio.click();
    });
    await flushPromises();

    // 迟到的 startQqWebLogin 返回 sessionId -> 必须补发 DELETE 取消
    expect(resolveStart).not.toBeNull();
    await act(async () => {
      resolveStart!(
        new Response(
          JSON.stringify({ sessionId: 'qq-late-1', status: 'waiting', message: 'waiting', expiresAt: Date.now() + 60_000 }),
          { status: 200 }
        )
      );
    });
    await flushPromises();
    expect(deleteCalls).toContain('/v1/connections/qq/web-login/qq-late-1');

    // 回切「一键网页登录（推荐）」：按钮绝不能被锁死
    const webRadio = Array.from(container.querySelectorAll('[role="dialog"] button[role="radio"]')).find((b) =>
      b.textContent?.includes('一键网页登录')
    ) as HTMLButtonElement;
    await act(async () => {
      webRadio.click();
    });
    await flushPromises();
    const restartedBtn = Array.from(container.querySelectorAll('[role="dialog"] button')).find((b) =>
      b.textContent?.includes('一键打开网页登录')
    ) as HTMLButtonElement;
    expect(restartedBtn.disabled).toBe(false);

    // 再启动一次并在按 Esc 关闭后迟到返回 -> 同样补发 DELETE
    await act(async () => {
      restartedBtn.click();
    });
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    });
    await flushPromises();
    await act(async () => {
      resolveStart!(
        new Response(
          JSON.stringify({ sessionId: 'qq-late-2', status: 'waiting', message: 'waiting', expiresAt: Date.now() + 60_000 }),
          { status: 200 }
        )
      );
    });
    await flushPromises();
    expect(deleteCalls).toContain('/v1/connections/qq/web-login/qq-late-2');
  });

  it('回归 P2：复制 Spotify 回调地址保留未保存 Client ID；关闭网易云弹窗后慢 PATCH 不重启轮询', async () => {
    const neteaseQrCalls: string[] = [];
    let resolvePatchSettings: ((res: Response) => void) | null = null;
    const fetchImpl = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === '/v1/auth/status') {
        return Promise.resolve(new Response(JSON.stringify({ authEnabled: false, authenticated: true, mode: 'local' }), { status: 200 }));
      }
      if (url.startsWith('/v1/vault/tracks')) {
        return Promise.resolve(new Response(JSON.stringify({ items: [], total: 0, limit: 30, offset: 0 }), { status: 200 }));
      }
      if (url.startsWith('/v1/activity')) {
        return Promise.resolve(new Response(JSON.stringify({ items: [], total: 0, limit: 50, offset: 0 }), { status: 200 }));
      }
      if (url === '/v1/connections') {
        return Promise.resolve(new Response(JSON.stringify({ items: [] }), { status: 200 }));
      }
      if (url === '/v1/settings' && init?.method === 'PATCH') {
        return new Promise<Response>((resolve) => {
          resolvePatchSettings = resolve;
        });
      }
      if (url === '/v1/settings') {
        return Promise.resolve(
          new Response(JSON.stringify({ autoSyncEnabled: true, aiFallbackEnabled: false, aiConfigured: false, spotifyClientId: null }), { status: 200 })
        );
      }
      if (url === '/v1/connections/netease/qr/start') {
        neteaseQrCalls.push(url);
        return Promise.resolve(
          new Response(JSON.stringify({ error: { code: 'BRIDGE_UNAVAILABLE', message: 'BRIDGE_UNAVAILABLE' } }), { status: 502 })
        );
      }
      return Promise.resolve(new Response(JSON.stringify({}), { status: 200 }));
    });

    const api = new MusicPilotApi({ fetchImpl });
    await act(async () => {
      root.render(<App apiOverride={api} />);
    });
    await flushPromises();
    await act(async () => {
      (container.querySelector('.mob-route-btn') as HTMLButtonElement).click();
    });
    await flushPromises();

    // 1) Spotify 展开高级折叠区 -> 填写未保存 Client ID -> 点「复制回调地址」触发 Toast 重渲染 -> Client ID 必须保留
    const spCard = Array.from(container.querySelectorAll('article.card')).find((a) =>
      a.querySelector('strong')?.textContent?.trim() === 'Spotify'
    ) as HTMLElement;
    await act(async () => {
      (spCard.querySelector('button') as HTMLButtonElement).click();
    });
    await flushPromises();
    const advBtn = Array.from(container.querySelectorAll('[role="dialog"] button')).find((b) =>
      b.textContent?.includes('高级：使用自有 Spotify 开发者应用')
    ) as HTMLButtonElement;
    await act(async () => {
      advBtn.click();
    });
    await flushPromises();
    const cidInput = container.querySelector('#spotify-client-id') as HTMLInputElement;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
    await act(async () => {
      setter?.call(cidInput, 'unsaved-client-id-123');
      cidInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const copyBtn = Array.from(container.querySelectorAll('[role="dialog"] button')).find((b) =>
      b.textContent?.includes('复制回调地址')
    ) as HTMLButtonElement;
    await act(async () => {
      copyBtn.click();
    });
    await flushPromises();
    expect((container.querySelector('#spotify-client-id') as HTMLInputElement).value).toBe(
      'unsaved-client-id-123'
    );

    // 关闭 Spotify 弹窗
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    });
    await flushPromises();

    // 2) 打开网易云弹窗 -> 切到扫码并展开高级设置 -> 保存服务地址（PATCH 挂起）-> 关闭弹窗 -> PATCH 返回后不得重启扫码轮询
    const neCard = Array.from(container.querySelectorAll('article.card')).find((a) =>
      a.querySelector('strong')?.textContent?.trim() === '网易云音乐'
    ) as HTMLElement;
    await act(async () => {
      (neCard.querySelector('button') as HTMLButtonElement).click();
    });
    await flushPromises();
    const neQrTab = Array.from(container.querySelectorAll('[role="dialog"] [role="radio"]')).find((b) =>
      b.textContent?.includes('手机扫码登录')
    ) as HTMLButtonElement;
    await act(async () => {
      neQrTab.click();
    });
    await flushPromises();
    if (!container.querySelector('#netease-bridge-url')) {
      const advBtn = Array.from(container.querySelectorAll('[role="dialog"] button')).find((b) =>
        b.textContent?.includes('高级设置')
      ) as HTMLButtonElement;
      await act(async () => {
        advBtn.click();
      });
      await flushPromises();
    }
    const qrCallsBeforeSave = neteaseQrCalls.length;
    const bridgeInput = container.querySelector('#netease-bridge-url') as HTMLInputElement;
    await act(async () => {
      setter?.call(bridgeInput, 'http://127.0.0.1:4000');
      bridgeInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const saveBridgeBtn = Array.from(container.querySelectorAll('[role="dialog"] button')).find((b) =>
      b.textContent?.includes('保存并重连')
    ) as HTMLButtonElement;
    await act(async () => {
      saveBridgeBtn.click();
    });
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    });
    await flushPromises();
    expect(resolvePatchSettings).not.toBeNull();
    await act(async () => {
      resolvePatchSettings!(
        new Response(
          JSON.stringify({ autoSyncEnabled: true, aiFallbackEnabled: false, aiConfigured: false, neteaseBridgeUrl: 'http://127.0.0.1:4000' }),
          { status: 200 }
        )
      );
    });
    await flushPromises();
    expect(neteaseQrCalls.length).toBe(qrCallsBeforeSave);
  });

  it('回归 P2：慢 PATCH 期间 Esc 关闭后重开，网易云「保存并重连」不锁死', async () => {
    let resolvePatchSettings: ((res: Response) => void) | null = null;
    const neteaseQrCalls: string[] = [];
    const fetchImpl = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === '/v1/auth/status') {
        return Promise.resolve(new Response(JSON.stringify({ authEnabled: false, authenticated: true, mode: 'local' }), { status: 200 }));
      }
      if (url.startsWith('/v1/vault/tracks')) {
        return Promise.resolve(new Response(JSON.stringify({ items: [], total: 0, limit: 30, offset: 0 }), { status: 200 }));
      }
      if (url.startsWith('/v1/activity')) {
        return Promise.resolve(new Response(JSON.stringify({ items: [], total: 0, limit: 50, offset: 0 }), { status: 200 }));
      }
      if (url === '/v1/connections') {
        return Promise.resolve(new Response(JSON.stringify({ items: [] }), { status: 200 }));
      }
      if (url === '/v1/settings' && init?.method === 'PATCH') {
        return new Promise<Response>((resolve) => {
          resolvePatchSettings = resolve;
        });
      }
      if (url === '/v1/settings') {
        return Promise.resolve(
          new Response(JSON.stringify({ autoSyncEnabled: true, aiFallbackEnabled: false, aiConfigured: false, neteaseBridgeUrl: null }), { status: 200 })
        );
      }
      if (url === '/v1/connections/netease/qr/start') {
        neteaseQrCalls.push(url);
        return Promise.resolve(
          new Response(JSON.stringify({ error: { code: 'BRIDGE_UNAVAILABLE', message: 'BRIDGE_UNAVAILABLE' } }), { status: 502 })
        );
      }
      return Promise.resolve(new Response(JSON.stringify({}), { status: 200 }));
    });

    const api = new MusicPilotApi({ fetchImpl });
    await act(async () => {
      root.render(<App apiOverride={api} />);
    });
    await flushPromises();
    await act(async () => {
      (container.querySelector('.mob-route-btn') as HTMLButtonElement).click();
    });
    await flushPromises();

    const openNeteaseSheet = async () => {
      const neCard = Array.from(container.querySelectorAll('article.card')).find((a) =>
        a.querySelector('strong')?.textContent?.trim() === '网易云音乐'
      ) as HTMLElement;
      await act(async () => {
        (neCard.querySelector('button') as HTMLButtonElement).click();
      });
      await flushPromises();
      if (!container.querySelector('#netease-bridge-url')) {
        const advBtn = Array.from(container.querySelectorAll('[role="dialog"] button')).find((b) =>
          b.textContent?.includes('高级设置')
        ) as HTMLButtonElement;
        await act(async () => {
          advBtn.click();
        });
        await flushPromises();
      }
    };
    const findSaveBridgeBtn = () =>
      Array.from(container.querySelectorAll('[role="dialog"] button')).find((b) =>
        b.textContent?.includes('保存并重连') || b.textContent?.includes('保存中')
      ) as HTMLButtonElement;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;

    await openNeteaseSheet();
    const bridgeInput = container.querySelector('#netease-bridge-url') as HTMLInputElement;
    await act(async () => {
      setter?.call(bridgeInput, 'http://127.0.0.1:4000');
      bridgeInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      findSaveBridgeBtn().click();
    });
    await flushPromises();
    // 保存进行中：按钮进入保存中且禁用
    expect(findSaveBridgeBtn().textContent).toContain('保存中');
    expect(findSaveBridgeBtn().disabled).toBe(true);

    // 慢 PATCH 挂起期间按 Esc 关闭
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    });
    await flushPromises();
    expect(container.querySelector('[role="dialog"]')).toBeNull();

    // 重新打开：按钮不得停留在「保存中」禁用态
    await openNeteaseSheet();
    expect(findSaveBridgeBtn().textContent).toContain('保存并重连');
    expect(findSaveBridgeBtn().disabled).toBe(false);

    // 迟到的 PATCH 返回后也不得把按钮重新锁死，也不得重启扫码轮询
    const qrCallsAfterReopen = neteaseQrCalls.length;
    expect(resolvePatchSettings).not.toBeNull();
    await act(async () => {
      resolvePatchSettings!(
        new Response(
          JSON.stringify({ autoSyncEnabled: true, aiFallbackEnabled: false, aiConfigured: false, neteaseBridgeUrl: 'http://127.0.0.1:4000' }),
          { status: 200 }
        )
      );
    });
    await flushPromises();
    expect(findSaveBridgeBtn().textContent).toContain('保存并重连');
    expect(findSaveBridgeBtn().disabled).toBe(false);
    expect(neteaseQrCalls.length).toBe(qrCallsAfterReopen);
  });

  it('回归 P2：网易云正常保存并重连完成后「保存并重连」按钮复位可点', async () => {
    const patchCalls: string[] = [];
    const neteaseQrCalls: string[] = [];
    const fetchImpl = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === '/v1/auth/status') {
        return Promise.resolve(new Response(JSON.stringify({ authEnabled: false, authenticated: true, mode: 'local' }), { status: 200 }));
      }
      if (url.startsWith('/v1/vault/tracks')) {
        return Promise.resolve(new Response(JSON.stringify({ items: [], total: 0, limit: 30, offset: 0 }), { status: 200 }));
      }
      if (url.startsWith('/v1/activity')) {
        return Promise.resolve(new Response(JSON.stringify({ items: [], total: 0, limit: 50, offset: 0 }), { status: 200 }));
      }
      if (url === '/v1/connections') {
        return Promise.resolve(new Response(JSON.stringify({ items: [] }), { status: 200 }));
      }
      if (url === '/v1/settings' && init?.method === 'PATCH') {
        patchCalls.push(url);
        return Promise.resolve(
          new Response(JSON.stringify({ autoSyncEnabled: true, aiFallbackEnabled: false, aiConfigured: false, neteaseBridgeUrl: 'http://127.0.0.1:4000' }), { status: 200 })
        );
      }
      if (url === '/v1/settings') {
        return Promise.resolve(
          new Response(JSON.stringify({ autoSyncEnabled: true, aiFallbackEnabled: false, aiConfigured: false, neteaseBridgeUrl: null }), { status: 200 })
        );
      }
      if (url === '/v1/connections/netease/qr/start') {
        neteaseQrCalls.push(url);
        return Promise.resolve(
          new Response(
            JSON.stringify({
              sessionId: 'ne-session-1',
              qrUrl: 'https://example.invalid/qr',
              qrImageDataUrl: null,
              expiresAt: Date.now() + 60_000
            }),
            { status: 200 }
          )
        );
      }
      return Promise.resolve(new Response(JSON.stringify({}), { status: 200 }));
    });

    const api = new MusicPilotApi({ fetchImpl });
    await act(async () => {
      root.render(<App apiOverride={api} />);
    });
    await flushPromises();
    await act(async () => {
      (container.querySelector('.mob-route-btn') as HTMLButtonElement).click();
    });
    await flushPromises();

    const neCard = Array.from(container.querySelectorAll('article.card')).find((a) =>
      a.querySelector('strong')?.textContent?.trim() === '网易云音乐'
    ) as HTMLElement;
    await act(async () => {
      (neCard.querySelector('button') as HTMLButtonElement).click();
    });
    await flushPromises();
    const neQrTab = Array.from(container.querySelectorAll('[role="dialog"] [role="radio"]')).find((b) =>
      b.textContent?.includes('手机扫码登录')
    ) as HTMLButtonElement;
    await act(async () => {
      neQrTab.click();
    });
    await flushPromises();
    if (!container.querySelector('#netease-bridge-url')) {
      const advBtn = Array.from(container.querySelectorAll('[role="dialog"] button')).find((b) =>
        b.textContent?.includes('高级设置')
      ) as HTMLButtonElement;
      await act(async () => {
        advBtn.click();
      });
      await flushPromises();
    }

    const findSaveBridgeBtn = () =>
      Array.from(container.querySelectorAll('[role="dialog"] button')).find((b) =>
        b.textContent?.includes('保存并重连') || b.textContent?.includes('保存中')
      ) as HTMLButtonElement;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;

    const qrCallsBeforeSave = neteaseQrCalls.length;
    const bridgeInput = container.querySelector('#netease-bridge-url') as HTMLInputElement;
    await act(async () => {
      setter?.call(bridgeInput, 'http://127.0.0.1:4000');
      bridgeInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      findSaveBridgeBtn().click();
    });
    await flushPromises();

    // 保存 + 重连走完：startQr 已重新取码，且按钮复位可点
    expect(patchCalls.length).toBe(1);
    expect(neteaseQrCalls.length).toBe(qrCallsBeforeSave + 1);
    expect(findSaveBridgeBtn().textContent).toContain('保存并重连');
    expect(findSaveBridgeBtn().disabled).toBe(false);

    // 再次点击仍然可用（不再被残留的 saving 状态拦截）
    await act(async () => {
      findSaveBridgeBtn().click();
    });
    await flushPromises();
    expect(patchCalls.length).toBe(2);
    expect(findSaveBridgeBtn().textContent).toContain('保存并重连');
    expect(findSaveBridgeBtn().disabled).toBe(false);
  });

  it('Spotify 一键网页登录：默认主路径进度条/取消、BROWSER_UNAVAILABLE 自动展开高级区、手机端复制链接', async () => {
    let returnUnavailable = false;
    const cancelCalls: string[] = [];

    const fetchImpl = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === '/v1/auth/status') {
        return Promise.resolve(new Response(JSON.stringify({ authEnabled: false, authenticated: true, mode: 'local' }), { status: 200 }));
      }
      if (url.startsWith('/v1/vault/tracks')) {
        return Promise.resolve(new Response(JSON.stringify({ items: [], total: 0, limit: 30, offset: 0 }), { status: 200 }));
      }
      if (url.startsWith('/v1/activity')) {
        return Promise.resolve(new Response(JSON.stringify({ items: [], total: 0, limit: 50, offset: 0 }), { status: 200 }));
      }
      if (url === '/v1/connections') {
        return Promise.resolve(new Response(JSON.stringify({ items: [] }), { status: 200 }));
      }
      if (url === '/v1/settings') {
        return Promise.resolve(new Response(JSON.stringify({ autoSyncEnabled: true, aiFallbackEnabled: false, aiConfigured: false, spotifyClientId: null }), { status: 200 }));
      }
      if (url === '/v1/connections/spotify/web-login/start' && init?.method === 'POST') {
        if (returnUnavailable) {
          return Promise.resolve(
            new Response(
              JSON.stringify({ error: { code: 'BROWSER_UNAVAILABLE', message: 'BROWSER_UNAVAILABLE' } }),
              { status: 502 }
            )
          );
        }
        return Promise.resolve(
          new Response(
            JSON.stringify({
              sessionId: 'sp-web-1',
              status: 'waiting',
              message: '请在弹出的 Spotify 网页完成登录',
              market: null,
              accountLabel: null,
              expiresAt: Date.now() + 180_000,
              tokenExpiresAt: null
            }),
            { status: 200 }
          )
        );
      }
      if (url === '/v1/connections/spotify/web-login/sp-web-1' && init?.method === 'DELETE') {
        cancelCalls.push(url);
        return Promise.resolve(
          new Response(
            JSON.stringify({
              ok: true,
              sessionId: 'sp-web-1',
              status: 'expired',
              message: '已取消网页登录',
              market: null,
              accountLabel: null,
              expiresAt: Date.now() + 180_000,
              tokenExpiresAt: null
            }),
            { status: 200 }
          )
        );
      }
      return Promise.resolve(new Response(JSON.stringify({}), { status: 200 }));
    });

    const api = new MusicPilotApi({ fetchImpl });

    // 1) 桌面端：启动一键网页登录 -> 展示进度条 -> 点击取消调用 DELETE
    await act(async () => {
      root.render(<App apiOverride={api} />);
    });
    await flushPromises();
    await act(async () => {
      (container.querySelector('.mob-route-btn') as HTMLButtonElement).click();
    });
    await flushPromises();
    const openSp = () => {
      const spCard = Array.from(container.querySelectorAll('article.card')).find((a) =>
        a.querySelector('strong')?.textContent?.trim() === 'Spotify'
      ) as HTMLElement;
      (spCard.querySelector('button') as HTMLButtonElement).click();
    };
    await act(async () => {
      openSp();
    });
    await flushPromises();

    expect(container.querySelector('#spotify-client-id')).toBeNull();
    const startBtn = Array.from(container.querySelectorAll('[role="dialog"] button')).find((b) =>
      b.textContent?.includes('一键打开网页登录')
    ) as HTMLButtonElement;
    await act(async () => {
      startBtn.click();
    });
    await flushPromises();
    expect(container.querySelector('[role="dialog"]')?.textContent).toContain('请在弹出的 Spotify 网页完成登录');
    expect(container.querySelector('.step-dots')).not.toBeNull();

    const cancelBtn = Array.from(container.querySelectorAll('[role="dialog"] button')).find((b) =>
      b.textContent?.trim() === '取消'
    ) as HTMLButtonElement;
    await act(async () => {
      cancelBtn.click();
    });
    await flushPromises();
    expect(cancelCalls).toEqual(['/v1/connections/spotify/web-login/sp-web-1']);
    expect(container.querySelector('[role="dialog"]')?.textContent).toContain('未完成 Spotify 网页登录，随时可重新打开尝试');

    // 2) 无头环境 BROWSER_UNAVAILABLE -> 暖黄提示并自动展开高级区
    returnUnavailable = true;
    const retryBtn = Array.from(container.querySelectorAll('[role="dialog"] button')).find((b) =>
      b.textContent?.includes('一键打开网页登录')
    ) as HTMLButtonElement;
    await act(async () => {
      retryBtn.click();
    });
    await flushPromises();
    expect(container.querySelector('[role="dialog"]')?.textContent).toContain('当前环境无法弹出登录窗口');
    expect(container.querySelector('#spotify-client-id')).not.toBeNull();

    // 3) 390px 手机端：主按钮为「复制本页链接到电脑」且首屏隐藏 Client ID
    const origMatchMedia = window.matchMedia;
    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
      matches: query.includes('640px'),
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn()
    }));
    try {
      await act(async () => {
        root.unmount();
      });
      root = createRoot(container);
      await act(async () => {
        root.render(<App apiOverride={api} />);
      });
      await flushPromises();
      await act(async () => {
        (container.querySelector('.mob-route-btn') as HTMLButtonElement).click();
      });
      await flushPromises();
      await act(async () => {
        openSp();
      });
      await flushPromises();
      expect(container.querySelector('[role="dialog"]')?.textContent).toContain('复制本页链接到电脑');
      expect(container.querySelector('#spotify-client-id')).toBeNull();
    } finally {
      window.matchMedia = origMatchMedia;
    }
  });

  it('回归(Codex review 145e8a1)：启动中取消/Esc 补发 DELETE 且解锁重试、等待中复制不中断轮询、无 clipboard 诚实提示', async () => {
    const deleteCalls: string[] = [];
    const pollCalls: string[] = [];
    const deferredStart: { resolve: ((res: Response) => void) | null } = { resolve: null };
    let delayStart = true;
    let startSeq = 0;

    const fetchImpl = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === '/v1/auth/status') {
        return Promise.resolve(new Response(JSON.stringify({ authEnabled: false, authenticated: true, mode: 'local' }), { status: 200 }));
      }
      if (url.startsWith('/v1/vault/tracks')) {
        return Promise.resolve(new Response(JSON.stringify({ items: [], total: 0, limit: 30, offset: 0 }), { status: 200 }));
      }
      if (url.startsWith('/v1/activity')) {
        return Promise.resolve(new Response(JSON.stringify({ items: [], total: 0, limit: 50, offset: 0 }), { status: 200 }));
      }
      if (url === '/v1/connections') {
        return Promise.resolve(new Response(JSON.stringify({ items: [] }), { status: 200 }));
      }
      if (url === '/v1/settings') {
        return Promise.resolve(new Response(JSON.stringify({ autoSyncEnabled: true, aiFallbackEnabled: false, aiConfigured: false, spotifyClientId: null }), { status: 200 }));
      }
      if (url === '/v1/connections/spotify/web-login/start' && init?.method === 'POST') {
        startSeq += 1;
        const sid = `sp-race-${startSeq}`;
        const response = new Response(
          JSON.stringify({
            sessionId: sid,
            status: 'waiting',
            message: '请在弹出的 Spotify 网页完成登录',
            market: null,
            accountLabel: null,
            expiresAt: Date.now() + 180_000,
            tokenExpiresAt: null
          }),
          { status: 200 }
        );
        if (delayStart) {
          delayStart = false;
          return new Promise<Response>((resolve) => {
            deferredStart.resolve = () => resolve(response);
          });
        }
        return Promise.resolve(response);
      }
      if (url.startsWith('/v1/connections/spotify/web-login/') && init?.method === 'DELETE') {
        deleteCalls.push(url);
        return Promise.resolve(
          new Response(
            JSON.stringify({
              ok: true,
              sessionId: url.split('/').pop(),
              status: 'expired',
              message: '已取消网页登录',
              market: null,
              accountLabel: null,
              expiresAt: Date.now() + 180_000,
              tokenExpiresAt: null
            }),
            { status: 200 }
          )
        );
      }
      if (url.startsWith('/v1/connections/spotify/web-login/')) {
        pollCalls.push(url);
        return Promise.resolve(
          new Response(
            JSON.stringify({
              sessionId: url.split('/').pop(),
              status: 'waiting',
              message: '请在弹出的 Spotify 网页完成登录',
              market: null,
              accountLabel: null,
              expiresAt: Date.now() + 180_000,
              tokenExpiresAt: null
            }),
            { status: 200 }
          )
        );
      }
      return Promise.resolve(new Response(JSON.stringify({}), { status: 200 }));
    });

    const api = new MusicPilotApi({ fetchImpl });
    await act(async () => {
      root.render(<App apiOverride={api} />);
    });
    await flushPromises();
    await act(async () => {
      (container.querySelector('.mob-route-btn') as HTMLButtonElement).click();
    });
    await flushPromises();

    const openSp = () => {
      const spCard = Array.from(container.querySelectorAll('article.card')).find((a) =>
        a.querySelector('strong')?.textContent?.trim() === 'Spotify'
      ) as HTMLElement;
      (spCard.querySelector('button') as HTMLButtonElement).click();
    };
    await act(async () => {
      openSp();
    });
    await flushPromises();

    // 1) 启动中点「取消」：按钮立即可重试，且迟到响应返回后立刻补发 DELETE
    const startBtn = Array.from(container.querySelectorAll('[role="dialog"] button')).find((b) =>
      b.textContent?.includes('一键打开网页登录')
    ) as HTMLButtonElement;
    await act(async () => {
      startBtn.click();
    });
    const cancelBtn = Array.from(container.querySelectorAll('[role="dialog"] button')).find((b) =>
      b.textContent?.trim() === '取消'
    ) as HTMLButtonElement;
    await act(async () => {
      cancelBtn.click();
    });
    const retryBtn = Array.from(container.querySelectorAll('[role="dialog"] button')).find((b) =>
      b.textContent?.includes('一键打开网页登录')
    ) as HTMLButtonElement;
    expect(retryBtn.disabled).toBe(false);

    // 释放迟到的 start 响应 -> 必须补发 DELETE /sp-race-1
    await act(async () => {
      deferredStart.resolve?.(new Response('{}', { status: 200 }));
    });
    await flushPromises();
    expect(deleteCalls).toContain('/v1/connections/spotify/web-login/sp-race-1');

    // 2) 等待期间展开高级区点击「复制回调地址」触发 Toast 重渲染 -> 轮询绝不中断
    vi.useFakeTimers();
    try {
      await act(async () => {
        retryBtn.click();
      });
      await Promise.resolve();
      await Promise.resolve();

      const advBtn = Array.from(container.querySelectorAll('[role="dialog"] button')).find((b) =>
        b.textContent?.includes('高级：使用自有 Spotify 开发者应用')
      ) as HTMLButtonElement;
      await act(async () => {
        advBtn.click();
      });
      const copyRedirectBtn = Array.from(container.querySelectorAll('[role="dialog"] button')).find((b) =>
        b.textContent?.includes('复制回调地址')
      ) as HTMLButtonElement;
      await act(async () => {
        copyRedirectBtn.click();
      });
      await Promise.resolve();

      await act(async () => {
        vi.advanceTimersByTime(2_100);
      });
      await Promise.resolve();
      await Promise.resolve();
      expect(pollCalls).toContain('/v1/connections/spotify/web-login/sp-race-2');
    } finally {
      vi.useRealTimers();
    }

    // 3) 等待中按 Esc 关闭弹窗 -> 立即发送 DELETE /sp-race-2
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    });
    await flushPromises();
    expect(deleteCalls).toContain('/v1/connections/spotify/web-login/sp-race-2');

    // 4) 移动端无 navigator.clipboard 时：execCommand 返回 false 不得误报「已复制」
    const origMatchMedia = window.matchMedia;
    const origClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    const origExecCommand = document.execCommand;
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: undefined });
    document.execCommand = vi.fn(() => false);
    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
      matches: query.includes('640px'),
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn()
    }));
    try {
      await act(async () => {
        root.unmount();
      });
      root = createRoot(container);
      await act(async () => {
        root.render(<App apiOverride={api} />);
      });
      await flushPromises();
      await act(async () => {
        (container.querySelector('.mob-route-btn') as HTMLButtonElement).click();
      });
      await flushPromises();
      await act(async () => {
        openSp();
      });
      await flushPromises();

      const copyUrlBtn = Array.from(container.querySelectorAll('[role="dialog"] button')).find((b) =>
        b.textContent?.includes('复制本页链接到电脑')
      ) as HTMLButtonElement;
      await act(async () => {
        copyUrlBtn.click();
      });
      await flushPromises();
      expect(copyUrlBtn.textContent).not.toContain('已复制本页链接');
      expect(container.textContent).toContain('请长按地址栏复制本页链接到电脑打开');
    } finally {
      window.matchMedia = origMatchMedia;
      document.execCommand = origExecCommand;
      if (origClipboard) {
        Object.defineProperty(navigator, 'clipboard', origClipboard);
      } else {
        Object.defineProperty(navigator, 'clipboard', { configurable: true, value: undefined });
      }
    }
  });

  it('回归 T2：历史导入按来源独立状态与安全串行队列（切 Tab 保留进度、可排队可取消、绝不并发）', async () => {
    let resolveQishuiPage1!: (res: Response) => void;
    let resolveQishuiPage2!: (res: Response) => void;
    let resolveQqPage1!: (res: Response) => void;

    const qishuiPage1 = new Promise<Response>((resolve) => {
      resolveQishuiPage1 = resolve;
    });
    const qishuiPage2 = new Promise<Response>((resolve) => {
      resolveQishuiPage2 = resolve;
    });
    const qqPage1 = new Promise<Response>((resolve) => {
      resolveQqPage1 = resolve;
    });

    const inFlight: string[] = [];
    let maxConcurrent = 0;
    const importOrder: Array<{ platform: string; range?: string; since?: string; page?: number }> = [];

    const fetchImpl = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === '/v1/auth/status') {
        return Promise.resolve(
          new Response(JSON.stringify({ authEnabled: false, authenticated: true, mode: 'local' }), {
            status: 200
          })
        );
      }
      if (url.startsWith('/v1/vault/tracks')) {
        return Promise.resolve(
          new Response(JSON.stringify({ items: [], total: 0, limit: 30, offset: 0 }), { status: 200 })
        );
      }
      if (url.startsWith('/v1/activity')) {
        return Promise.resolve(
          new Response(JSON.stringify({ items: [], total: 0, limit: 50, offset: 0 }), { status: 200 })
        );
      }
      if (url === '/v1/connections') {
        const now = Date.now();
        return Promise.resolve(
          new Response(
            JSON.stringify({
              items: [
                {
                  id: 'c-qs',
                  platform: 'qishui',
                  status: 'connected',
                  cursor: null,
                  lastVerifiedAt: now,
                  hasCredentials: true,
                  createdAt: now,
                  updatedAt: now
                },
                {
                  id: 'c-ne',
                  platform: 'netease',
                  status: 'connected',
                  cursor: null,
                  lastVerifiedAt: now,
                  hasCredentials: true,
                  createdAt: now,
                  updatedAt: now
                },
                {
                  id: 'c-qq',
                  platform: 'qq',
                  status: 'connected',
                  cursor: null,
                  lastVerifiedAt: now,
                  hasCredentials: true,
                  createdAt: now,
                  updatedAt: now
                }
              ]
            }),
            { status: 200 }
          )
        );
      }
      if (url === '/v1/settings') {
        return Promise.resolve(
          new Response(
            JSON.stringify({ autoSyncEnabled: true, aiFallbackEnabled: false, aiConfigured: false }),
            { status: 200 }
          )
        );
      }
      const match = url.match(/^\/v1\/connections\/([^/]+)\/import-history$/);
      if (match) {
        const platform = match[1]!;
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          range?: string;
          since?: string;
          page?: number;
          cursor?: string | null;
        };
        importOrder.push({ platform, range: body.range, since: body.since, page: body.page });
        inFlight.push(platform);
        maxConcurrent = Math.max(maxConcurrent, inFlight.length);

        const wrap = (promise: Promise<Response>) =>
          promise.finally(() => {
            const idx = inFlight.indexOf(platform);
            if (idx >= 0) inFlight.splice(idx, 1);
          });

        if (platform === 'qishui' && !body.cursor) {
          return wrap(qishuiPage1);
        }
        if (platform === 'qishui' && body.cursor === 'qs-cur-2') {
          return wrap(qishuiPage2);
        }
        if (platform === 'qq') {
          return wrap(qqPage1);
        }
        return wrap(
          Promise.resolve(
            new Response(
              JSON.stringify({
                page: 1,
                pageSize: 50,
                importedCount: 1,
                filterMode: 'timestamp',
                nextCursor: null,
                hasMore: false,
                total: 1,
                batch: null
              }),
              { status: 200 }
            )
          )
        );
      }
      return Promise.resolve(new Response(JSON.stringify({}), { status: 200 }));
    });

    const api = new MusicPilotApi({ fetchImpl });
    await act(async () => {
      root.render(<App apiOverride={api} />);
    });
    await flushPromises();

    // 进入平台连接页并切到「全部历史」
    const connTab = Array.from(container.querySelectorAll('.desk-top-bar .nav-btn')).find((b) =>
      b.textContent?.includes('平台连接')
    ) as HTMLButtonElement;
    await act(async () => {
      connTab.click();
    });
    await flushPromises();

    const allRadio = Array.from(container.querySelectorAll('button[role="radio"]')).find((b) =>
      b.textContent?.includes('全部历史')
    ) as HTMLButtonElement;
    await act(async () => {
      allRadio.click();
    });
    await flushPromises();

    const getSourcePill = (label: string) =>
      Array.from(container.querySelectorAll('.source-pill')).find((b) =>
        b.textContent?.includes(label)
      ) as HTMLButtonElement;

    const getActionBtn = () =>
      Array.from(container.querySelectorAll('button.btn-sec')).find((b) => {
        const text = b.textContent ?? '';
        return (
          text.includes('开始导入') ||
          text.includes('立即补同步') ||
          text.includes('导入中') ||
          text.includes('加入导入队列') ||
          text.includes('取消排队')
        );
      }) as HTMLButtonElement;

    // 1) 汽水开始导入（挂起）
    await act(async () => {
      getActionBtn().click();
    });
    await flushPromises();

    expect(getSourcePill('汽水音乐').textContent).toContain('导入中');
    expect(getActionBtn().disabled).toBe(true);
    expect(getActionBtn().textContent).toContain('导入中');
    expect(container.textContent).toContain('汽水音乐正在导入第 1 批...');

    const clickAllHistory = async () => {
      const radio = Array.from(container.querySelectorAll('button[role="radio"]')).find((b) =>
        b.textContent?.includes('全部历史')
      ) as HTMLButtonElement;
      await act(async () => {
        radio.click();
      });
      await flushPromises();
    };

    // 2) 切到网易云 Tab 并选择「全部历史」（按平台独立 syncScope）：按钮必须可点击，显示加入导入队列（绝不显示禁用态「导入中...」）
    await act(async () => {
      getSourcePill('网易云音乐').click();
    });
    await flushPromises();
    await clickAllHistory();

    expect(getActionBtn().disabled).toBe(false);
    expect(getActionBtn().textContent).toContain('加入导入队列（等待汽水音乐完成）');

    // 点击加入队列
    await act(async () => {
      getActionBtn().click();
    });
    await flushPromises();

    expect(getSourcePill('网易云音乐').textContent).toContain('已排队');
    expect(getActionBtn().disabled).toBe(false);
    expect(getActionBtn().textContent).toBe('取消排队');
    expect(container.textContent).toContain('已加入队列，等待汽水音乐导入完成后自动开始');

    // 3) 切到 QQ 音乐 Tab 并选择「全部历史」：仍可排队（不并发发请求）
    await act(async () => {
      getSourcePill('QQ 音乐').click();
    });
    await flushPromises();
    await clickAllHistory();

    expect(getActionBtn().disabled).toBe(false);
    expect(getActionBtn().textContent).toContain('加入导入队列（等待汽水音乐完成）');
    await act(async () => {
      getActionBtn().click();
    });
    await flushPromises();

    expect(getSourcePill('QQ 音乐').textContent).toContain('已排队');
    expect(importOrder).toHaveLength(1);
    expect(maxConcurrent).toBe(1);

    // 4) 切回网易云取消排队：不影响汽水运行，QQ 保持排队
    await act(async () => {
      getSourcePill('网易云音乐').click();
    });
    await flushPromises();
    await act(async () => {
      getActionBtn().click();
    });
    await flushPromises();

    expect(getSourcePill('网易云音乐').textContent).not.toContain('已排队');
    expect(getSourcePill('QQ 音乐').textContent).toContain('已排队');
    expect(getSourcePill('汽水音乐').textContent).toContain('导入中');

    // 5) 汽水第 1 页返回（hasMore: true）：切回汽水验证实时进度更新
    await act(async () => {
      resolveQishuiPage1(
        new Response(
          JSON.stringify({
            page: 1,
            pageSize: 50,
            importedCount: 50,
            filterMode: 'timestamp',
            nextCursor: 'qs-cur-2',
            hasMore: true,
            total: 80,
            batch: { total: 50, synced: 50, failed: 0, unavailable: 0 }
          }),
          { status: 200 }
        )
      );
    });
    await flushPromises();

    await act(async () => {
      getSourcePill('汽水音乐').click();
    });
    await flushPromises();

    expect(getActionBtn().disabled).toBe(true);
    expect(getActionBtn().textContent).toContain('导入中（已处理 50 首）...');
    expect(container.textContent).toContain('汽水音乐正在导入第 2 批，已处理 50 首...');

    // 6) 汽水第 2 页完成：自动按序启动队列中的 QQ 音乐，绝不并发
    await act(async () => {
      resolveQishuiPage2(
        new Response(
          JSON.stringify({
            page: 2,
            pageSize: 50,
            importedCount: 30,
            filterMode: 'timestamp',
            nextCursor: null,
            hasMore: false,
            total: 80,
            batch: { total: 30, synced: 30, failed: 0, unavailable: 0 }
          }),
          { status: 200 }
        )
      );
    });
    await flushPromises();

    // 切回汽水仍保留最终完成提示，同时 QQ 已自动开始导入
    expect(container.textContent).toContain('已按「全部历史」导入 80 首');
    expect(getSourcePill('QQ 音乐').textContent).toContain('导入中');
    expect(importOrder.map((c) => c.platform)).toEqual(['qishui', 'qishui', 'qq']);
    expect(maxConcurrent).toBe(1);

    // 7) QQ 音乐完成后，切换 Tab 回看 QQ 与汽水提示均完好保留
    await act(async () => {
      resolveQqPage1(
        new Response(
          JSON.stringify({
            page: 1,
            pageSize: 50,
            importedCount: 12,
            filterMode: 'timestamp',
            nextCursor: null,
            hasMore: false,
            total: 12,
            batch: { total: 12, synced: 12, failed: 0, unavailable: 0 }
          }),
          { status: 200 }
        )
      );
    });
    await flushPromises();

    expect(getSourcePill('QQ 音乐').textContent).not.toContain('导入中');
    expect(container.textContent).toContain('已按「全部历史」导入 80 首');

    await act(async () => {
      getSourcePill('QQ 音乐').click();
    });
    await flushPromises();
    expect(container.textContent).toContain('已按「全部历史」导入 12 首');
  });

  it('回归 Bug F：TrackSheet 点击「选这首」仅目标按钮显示「同步中...」并提示正在写入，成功后收起选择区、更新为「已同步」并弹 Toast，失败保留候选列表', async () => {
    let resolveRebind!: (res: Response) => void;
    let rebindCallCount = 0;
    const searchPayload: TargetSearchResponse = {
      platform: 'apple_music',
      query: '晴天 周杰伦',
      items: [
        {
          platformTrackId: 'am-1',
          title: '晴天 (原版)',
          artist: '周杰伦',
          album: '叶惠美',
          releaseYear: 2003,
          isrc: 'TWA530300403',
          artworkUrl: null,
          rawUrl: 'https://music.apple.com/cn/song/1',
          variantKind: 'original'
        },
        {
          platformTrackId: 'am-2',
          title: '晴天 (Live)',
          artist: '周杰伦',
          album: '地表最强',
          releaseYear: 2019,
          isrc: 'TWA530300404',
          artworkUrl: null,
          rawUrl: 'https://music.apple.com/cn/song/2',
          variantKind: 'live'
        }
      ]
    };

    const fetchImpl = vi.fn().mockImplementation((input: RequestInfo | URL) => {
      const url = String(input);
      if (url.startsWith('/v1/auth/status')) {
        return Promise.resolve(
          new Response(JSON.stringify({ authEnabled: false, authenticated: true, mode: 'none' }), { status: 200 })
        );
      }
      if (url.startsWith('/v1/vault/tracks/t1/rebind')) {
        rebindCallCount += 1;
        if (rebindCallCount === 1) {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                platform: 'qishui',
                platformTrackId: 'q-t1',
                canonicalTrackId: 't1',
                resolutionStage: 'cache',
                status: 'failed',
                targetCatalogTrackId: 'am-1',
                reason: '写入暂时失败',
                skippedWrite: false
              }),
              { status: 200 }
            )
          );
        }
        return new Promise<Response>((resolve) => {
          resolveRebind = resolve;
        });
      }
      if (url.startsWith('/v1/vault/tracks/t1')) {
        const status = rebindCallCount >= 2 ? 'synced' : 'failed';
        return Promise.resolve(
          new Response(JSON.stringify(makeTrackDetail('t1', '晴天', status)), { status: 200 })
        );
      }
      if (url.startsWith('/v1/vault/tracks')) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              items: [makeTrackSummary('t1', '晴天', rebindCallCount >= 2 ? 'synced' : 'failed')],
              total: 1,
              limit: 30,
              offset: 0
            }),
            { status: 200 }
          )
        );
      }
      if (url.startsWith('/v1/targets/apple-music/search')) {
        return Promise.resolve(new Response(JSON.stringify(searchPayload), { status: 200 }));
      }
      if (url.startsWith('/v1/activity')) {
        return Promise.resolve(
          new Response(JSON.stringify({ items: [], total: 0, limit: 50, offset: 0 }), { status: 200 })
        );
      }
      if (url.startsWith('/v1/connections')) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              items: [
                {
                  id: 'conn-am',
                  platform: 'apple_music',
                  status: 'connected',
                  cursor: null,
                  lastVerifiedAt: Date.now(),
                  hasCredentials: true,
                  createdAt: Date.now(),
                  updatedAt: Date.now()
                }
              ]
            }),
            { status: 200 }
          )
        );
      }
      if (url.startsWith('/v1/settings')) {
        return Promise.resolve(
          new Response(
            JSON.stringify({ autoSyncEnabled: true, aiFallbackEnabled: true, aiConfigured: true }),
            { status: 200 }
          )
        );
      }
      return Promise.resolve(new Response(JSON.stringify({}), { status: 200 }));
    });

    const api = new MusicPilotApi({ fetchImpl });
    await act(async () => {
      root.render(<App apiOverride={api} />);
    });
    await flushPromises();

    await act(async () => {
      (container.querySelector('.song-row') as HTMLButtonElement).click();
    });
    await flushPromises();

    const dialog = container.querySelector('[role="dialog"]') as HTMLElement;
    const toggleRebindBtn = Array.from(dialog.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('不对？挑一首替代')
    ) as HTMLButtonElement;
    await act(async () => {
      toggleRebindBtn.click();
    });
    await flushPromises();

    // 第一次点击失败：保留候选列表并展示脱敏错误提示
    let candBtns = Array.from(dialog.querySelectorAll('.cand-row button')) as HTMLButtonElement[];
    expect(candBtns.length).toBe(2);
    await act(async () => {
      candBtns[0]!.click();
    });
    await flushPromises();

    expect(dialog.textContent).toContain('晴天 (原版)');
    expect(dialog.textContent).toContain('未能写入 Apple Music');
    candBtns = Array.from(dialog.querySelectorAll('.cand-row button')) as HTMLButtonElement[];
    expect(candBtns[0]!.disabled).toBe(false);
    expect(candBtns[0]!.textContent).toBe('选这首');

    // 第二次点击（hang）：只有被点的按钮显示「同步中...」，另一按钮安静禁用，顶部显示「正在写入 Apple Music...」
    await act(async () => {
      candBtns[1]!.click();
    });
    expect(dialog.textContent).toContain('正在写入 Apple Music...');
    candBtns = Array.from(dialog.querySelectorAll('.cand-row button')) as HTMLButtonElement[];
    expect(candBtns[0]!.disabled).toBe(true);
    expect(candBtns[0]!.textContent).toBe('选这首');
    expect(candBtns[1]!.disabled).toBe(true);
    expect(candBtns[1]!.textContent).toBe('同步中...');
    expect(candBtns[1]!.getAttribute('aria-busy')).toBe('true');

    // 完成提交：收起选择区、更新目标状态为「已同步」、弹成功 Toast
    await act(async () => {
      resolveRebind(
        new Response(
          JSON.stringify({
            platform: 'qishui',
            platformTrackId: 'q-t1',
            canonicalTrackId: 't1',
            resolutionStage: 'cache',
            status: 'synced',
            targetCatalogTrackId: 'am-2',
            reason: '手动替代为「晴天 (Live)」',
            skippedWrite: false
          }),
          { status: 200 }
        )
      );
    });
    await flushPromises();

    expect(container.querySelector('.toast-float')?.textContent).toContain('已同步到 Apple Music');
    expect(dialog.querySelectorAll('.cand-row').length).toBe(0);
    expect(dialog.textContent).toContain('已同步');
  });

  it('回归 Bug G：历史红心同步起点按来源平台持久化到 localStorage，重新挂载后恢复且切换平台互不串台', async () => {
    const now = Date.now();
    const makeFetch = () =>
      vi.fn().mockImplementation((input: RequestInfo | URL) => {
        const url = String(input);
        if (url.startsWith('/v1/auth/status')) {
          return Promise.resolve(
            new Response(JSON.stringify({ authEnabled: false, authenticated: true, mode: 'none' }), { status: 200 })
          );
        }
        if (url.startsWith('/v1/connections/qishui/import-history')) {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                page: 1,
                pageSize: 50,
                importedCount: 3,
                filterMode: 'timestamp',
                nextCursor: null,
                hasMore: false,
                total: 3,
                batch: { synced: 3, failed: 0, unavailable: 0 }
              }),
              { status: 200 }
            )
          );
        }
        if (url.startsWith('/v1/connections')) {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                items: [
                  {
                    id: 'conn-qs',
                    platform: 'qishui',
                    status: 'connected',
                    cursor: null,
                    lastVerifiedAt: now,
                    hasCredentials: true,
                    createdAt: now,
                    updatedAt: now
                  },
                  {
                    id: 'conn-ne',
                    platform: 'netease',
                    status: 'connected',
                    cursor: null,
                    lastVerifiedAt: now,
                    hasCredentials: true,
                    createdAt: now,
                    updatedAt: now
                  }
                ]
              }),
              { status: 200 }
            )
          );
        }
        if (url.startsWith('/v1/vault/tracks')) {
          return Promise.resolve(
            new Response(JSON.stringify({ items: [], total: 0, limit: 30, offset: 0 }), { status: 200 })
          );
        }
        if (url.startsWith('/v1/activity')) {
          return Promise.resolve(
            new Response(JSON.stringify({ items: [], total: 0, limit: 50, offset: 0 }), { status: 200 })
          );
        }
        if (url.startsWith('/v1/settings')) {
          return Promise.resolve(
            new Response(
              JSON.stringify({ autoSyncEnabled: true, aiFallbackEnabled: false, aiConfigured: false }),
              { status: 200 }
            )
          );
        }
        return Promise.resolve(new Response(JSON.stringify({}), { status: 200 }));
      });

    const api1 = new MusicPilotApi({ fetchImpl: makeFetch() });
    await act(async () => {
      root.render(<App apiOverride={api1} />);
    });
    await flushPromises();
    await act(async () => {
      (container.querySelector('.mob-route-btn') as HTMLButtonElement).click();
    });
    await flushPromises();

    // 在汽水音乐上改为「从指定日期起」+ 2026-01-01 并执行一次导入
    const sinceRadio = Array.from(container.querySelectorAll('[aria-label="同步起点"] button')).find((b) =>
      b.textContent?.includes('从指定日期起')
    ) as HTMLButtonElement;
    await act(async () => {
      sinceRadio.click();
    });
    const dateInput = container.querySelector('#since-date') as HTMLInputElement;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
    await act(async () => {
      setter?.call(dateInput, '2026-01-01');
      dateInput.dispatchEvent(new Event('change', { bubbles: true }));
    });
    const importBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('立即补同步汽水音乐')
    ) as HTMLButtonElement;
    await act(async () => {
      importBtn.click();
    });
    await flushPromises();
    expect(container.textContent).toContain('已按「2026-01-01 起」导入 3 首');

    // 切换到网易云音乐：应显示网易云独立的默认状态（仅从现在开始），不串台汽水的日期
    const neTab = Array.from(container.querySelectorAll('[aria-label="历史导入来源"] button')).find((b) =>
      b.textContent?.includes('网易云音乐')
    ) as HTMLButtonElement;
    await act(async () => {
      neTab.click();
    });
    const neNowRadio = Array.from(container.querySelectorAll('[aria-label="同步起点"] button')).find((b) =>
      b.textContent?.includes('仅从现在开始')
    ) as HTMLButtonElement;
    expect(neNowRadio.getAttribute('aria-checked')).toBe('true');

    // 模拟刷新页面（卸载并重新挂载）：仍保持选中网易云「仅从现在开始」，切回汽水完整恢复 2026-01-01 与上次导入提示
    await act(async () => {
      root.unmount();
    });
    root = createRoot(container);
    const api2 = new MusicPilotApi({ fetchImpl: makeFetch() });
    await act(async () => {
      root.render(<App apiOverride={api2} />);
    });
    await flushPromises();
    await act(async () => {
      (container.querySelector('.mob-route-btn') as HTMLButtonElement).click();
    });
    await flushPromises();

    const neTabAfter = Array.from(container.querySelectorAll('[aria-label="历史导入来源"] button')).find((b) =>
      b.textContent?.includes('网易云音乐')
    ) as HTMLButtonElement;
    expect(neTabAfter.getAttribute('aria-checked')).toBe('true');

    const qsTabAfter = Array.from(container.querySelectorAll('[aria-label="历史导入来源"] button')).find((b) =>
      b.textContent?.includes('汽水音乐')
    ) as HTMLButtonElement;
    await act(async () => {
      qsTabAfter.click();
    });

    const qsSinceRadioAfter = Array.from(container.querySelectorAll('[aria-label="同步起点"] button')).find((b) =>
      b.textContent?.includes('从指定日期起')
    ) as HTMLButtonElement;
    expect(qsSinceRadioAfter.getAttribute('aria-checked')).toBe('true');
    expect((container.querySelector('#since-date') as HTMLInputElement).value).toBe('2026-01-01');
    expect(container.textContent).toContain('已按「2026-01-01 起」导入 3 首');
  });

  it('回归 Bug B：切换筛选/清空搜索不触发 bootstrap 重拉风暴，同步后全部红心列表稳定展示，ActivityView 优先显示后端真实歌名', async () => {
    const sampleTracks = Array.from({ length: 6 }, (_, i) =>
      makeTrackSummary(`t-${i + 1}`, `收藏歌曲 ${i + 1}`, i === 0 ? 'failed' : 'synced')
    );
    let authStatusCalls = 0;

    const fetchImpl = vi.fn().mockImplementation((input: RequestInfo | URL) => {
      const url = String(input);
      if (url.startsWith('/v1/auth/status')) {
        authStatusCalls += 1;
        return Promise.resolve(
          new Response(JSON.stringify({ authEnabled: false, authenticated: true, mode: 'none' }), { status: 200 })
        );
      }
      if (url.startsWith('/v1/sync/run')) {
        return Promise.resolve(
          new Response(
            JSON.stringify({ status: 'ok', batches: [{ synced: 6, skipped: 6, unavailable: 0, failed: 0 }] }),
            { status: 200 }
          )
        );
      }
      if (url.startsWith('/v1/vault/tracks')) {
        const sp = new URLSearchParams(url.split('?')[1] ?? '');
        const status = sp.get('status');
        const keyword = sp.get('keyword') ?? '';
        let filtered = sampleTracks;
        if (status) {
          filtered = filtered.filter((t) => t.aggregateStatus === status);
        }
        if (keyword) {
          filtered = filtered.filter((t) => t.canonical.title.includes(keyword));
        }
        return Promise.resolve(
          new Response(
            JSON.stringify({ items: filtered, total: filtered.length, limit: 30, offset: 0 }),
            { status: 200 }
          )
        );
      }
      if (url.startsWith('/v1/activity')) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              items: [
                {
                  id: 'ev-1',
                  userId: 'local-user',
                  canonicalTrackId: 'missing-from-list',
                  trackTitle: '后端直返真实歌名',
                  sourcePlatform: 'qishui',
                  targetPlatform: 'apple_music',
                  resolutionStage: 'deterministic',
                  status: 'synced',
                  reason: '已精确匹配写入',
                  modelProvider: null,
                  modelId: null,
                  inputTokens: 0,
                  outputTokens: 0,
                  latencyMs: 12,
                  createdAt: Date.now()
                }
              ],
              total: 1,
              limit: 50,
              offset: 0
            }),
            { status: 200 }
          )
        );
      }
      if (url.startsWith('/v1/connections')) {
        return Promise.resolve(new Response(JSON.stringify({ items: [] }), { status: 200 }));
      }
      if (url.startsWith('/v1/settings')) {
        return Promise.resolve(
          new Response(
            JSON.stringify({ autoSyncEnabled: true, aiFallbackEnabled: true, aiConfigured: true }),
            { status: 200 }
          )
        );
      }
      return Promise.resolve(new Response(JSON.stringify({}), { status: 200 }));
    });

    const api = new MusicPilotApi({ fetchImpl });
    await act(async () => {
      root.render(<App apiOverride={api} />);
    });
    await flushPromises();

    expect(authStatusCalls).toBe(1);
    expect(container.querySelectorAll('.song-row').length).toBe(6);
    expect(container.textContent).toContain('6 首红心收藏');
    expect(container.textContent).toContain('需留意 (1)');

    // 输入搜索再清空，不应反复触发 /v1/auth/status，清空后立刻恢复全部 6 首且无空态闪烁
    const searchInput = container.querySelector('input[aria-label="搜索音乐库"]') as HTMLInputElement;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
    await act(async () => {
      setter?.call(searchInput, '不存在的歌');
      searchInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 260));
    });
    await flushPromises();
    expect(container.textContent).toContain('没有找到相关歌曲');

    await act(async () => {
      setter?.call(searchInput, '');
      searchInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await flushPromises();
    expect(authStatusCalls).toBe(1);
    expect(container.querySelectorAll('.song-row').length).toBe(6);

    // 切换「需留意」再触发「立即同步」：不应重拉 /v1/auth/status，且「需留意」胶囊始终可见
    const attentionBtn = Array.from(container.querySelectorAll('button.seg-pill')).find((b) =>
      b.textContent?.includes('需留意')
    ) as HTMLButtonElement;
    await act(async () => {
      attentionBtn.click();
    });
    await flushPromises();
    expect(authStatusCalls).toBe(1);
    expect(container.querySelectorAll('.song-row').length).toBe(1);

    const allBtn = Array.from(container.querySelectorAll('button.seg-pill')).find((b) =>
      b.textContent?.trim() === '全部'
    ) as HTMLButtonElement;
    await act(async () => {
      allBtn.click();
    });
    await flushPromises();
    const syncBtn = container.querySelector('.sync-pill') as HTMLButtonElement;
    await act(async () => {
      syncBtn.click();
    });
    await flushPromises();
    expect(container.querySelectorAll('.song-row').length).toBe(6);
    expect(container.querySelectorAll('.h-card').length).toBe(6);

    // 切到同步动态，确认优先展示后端直返真实歌名而非「同步曲目」兜底
    const activityTab = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('同步动态')
    ) as HTMLButtonElement;
    await act(async () => {
      activityTab.click();
    });
    await flushPromises();
    expect(container.textContent).toContain('后端直返真实歌名');
    expect(container.textContent).not.toContain('同步曲目');
    expect(container.textContent).toContain('汽水音乐 → Apple Music');
  });

  it('超千首 21 页历史导入：首轮跑满 20 页保留游标与会话，二次点击从 p21 续导直至尾页并清零', async () => {
    const importCalls: Array<{
      range?: string;
      page?: number;
      pageSize?: number;
      cursor?: string;
      importSessionId?: string;
    }> = [];
    const sessionId = 'sess-qs-21p';
    const createdAt = 1_700_000_000_000;

    const fetchImpl = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === '/v1/auth/status') {
        return Promise.resolve(
          Response.json({ authEnabled: false, authenticated: true, mode: 'local' })
        );
      }
      if (url.startsWith('/v1/vault/tracks')) {
        return Promise.resolve(Response.json({ items: [], total: 0, limit: 30, offset: 0 }));
      }
      if (url.startsWith('/v1/activity')) {
        return Promise.resolve(Response.json({ items: [], total: 0, limit: 50, offset: 0 }));
      }
      if (url.startsWith('/v1/connections/qishui/import-history')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          range?: string;
          page?: number;
          pageSize?: number;
          cursor?: string;
          importSessionId?: string;
        };
        importCalls.push(body);
        const page = Number(body.cursor?.slice(1) ?? 1);
        const hasMore = page < 21;
        return Promise.resolve(
          Response.json({
            page,
            pageSize: 50,
            importedCount: 50,
            total: 1050,
            filterMode: 'timestamp',
            nextCursor: hasMore ? `p${page + 1}` : null,
            importSessionId: hasMore ? sessionId : null,
            hasMore,
            batch: { total: 50, synced: 50, failed: 0, unavailable: 0 }
          })
        );
      }
      if (url.startsWith('/v1/connections')) {
        return Promise.resolve(
          Response.json({
            items: [
              {
                id: 'conn-qs-1',
                platform: 'qishui',
                status: 'connected',
                cursor: null,
                lastVerifiedAt: createdAt,
                hasCredentials: true,
                createdAt,
                updatedAt: createdAt
              }
            ]
          })
        );
      }
      if (url.startsWith('/v1/settings')) {
        return Promise.resolve(
          Response.json({ autoSyncEnabled: true, aiFallbackEnabled: true, aiConfigured: true })
        );
      }
      return Promise.resolve(Response.json({}));
    });

    const api = new MusicPilotApi({ fetchImpl });
    await act(async () => {
      root.render(<App apiOverride={api} />);
    });
    await flushPromises();

    const connTab = Array.from(container.querySelectorAll('.desk-top-bar .nav-btn')).find((b) =>
      b.textContent?.includes('平台连接')
    ) as HTMLButtonElement;
    await act(async () => {
      connTab.click();
    });
    await flushPromises();

    const allRadio = Array.from(container.querySelectorAll('button[role="radio"]')).find((b) =>
      b.textContent?.includes('全部历史')
    ) as HTMLButtonElement;
    await act(async () => {
      allRadio.click();
    });
    await flushPromises();

    // 第 1 轮：点击开始导入全部历史，跑满 20 页（1000 首）后保留续传游标 p21 与 importSessionId
    const startBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('开始导入全部历史')
    ) as HTMLButtonElement;
    await act(async () => {
      startBtn.click();
    });
    await flushPromises();

    expect(importCalls).toHaveLength(20);
    expect(importCalls[0]?.cursor).toBeUndefined();
    expect(importCalls[0]?.importSessionId).toBeUndefined();
    expect(importCalls[1]?.cursor).toBe('p2');
    expect(importCalls[1]?.importSessionId).toBe(sessionId);
    expect(importCalls[19]?.cursor).toBe('p20');
    expect(importCalls[19]?.importSessionId).toBe(sessionId);
    expect(container.textContent).toContain('已导入 1000 首');
    expect(container.textContent).toContain('继续导入下一页');

    // 确认 localStorage 已保存续传进度且不含敏感字段
    const savedRaw = window.localStorage.getItem('music-pilot.history-import-preferences.v1');
    expect(savedRaw).toBeTruthy();
    const saved = JSON.parse(savedRaw ?? '{}') as {
      bySource?: { qishui?: { resumeState?: { nextCursor?: string; importSessionId?: string } } };
    };
    expect(saved.bySource?.qishui?.resumeState?.nextCursor).toBe('p21');
    expect(saved.bySource?.qishui?.resumeState?.importSessionId).toBe(sessionId);

    // 第 2 轮：再次点击继续导入，必须直接请求 p21 并原样回传 importSessionId
    const continueBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('继续导入全部历史')
    ) as HTMLButtonElement;
    expect(continueBtn).toBeDefined();
    await act(async () => {
      continueBtn.click();
    });
    await flushPromises();

    expect(importCalls).toHaveLength(21);
    expect(importCalls[20]?.cursor).toBe('p21');
    expect(importCalls[20]?.importSessionId).toBe(sessionId);
    expect(container.textContent).toContain('1050 首');

    // 到达尾页 hasMore === false 后，自动清零续传进度
    const clearedRaw = window.localStorage.getItem('music-pilot.history-import-preferences.v1');
    const cleared = JSON.parse(clearedRaw ?? '{}') as {
      bySource?: { qishui?: { resumeState?: unknown } };
    };
    expect(cleared.bySource?.qishui?.resumeState).toBeNull();
    const resetBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('开始导入全部历史')
    );
    expect(resetBtn).toBeDefined();
  });

  it('importSessionId 跨页原样回传；切换范围、换号断开与 409 会话失效均自动清零旧续传游标', async () => {
    const importCalls: Array<{
      range?: string;
      page?: number;
      cursor?: string;
      importSessionId?: string;
    }> = [];
    let currentConn: {
      id: string;
      platform: 'qishui';
      status: 'connected' | 'disconnected';
      cursor: null;
      lastVerifiedAt: number;
      hasCredentials: boolean;
      createdAt: number;
      updatedAt: number;
    } = {
      id: 'conn-a',
      platform: 'qishui',
      status: 'connected',
      cursor: null,
      lastVerifiedAt: 1_700_000_000_000,
      hasCredentials: true,
      createdAt: 1_700_000_000_000,
      updatedAt: 1_700_000_000_000
    };
    let roundSessionId = 'sess-guard-a';
    let failNextWith409 = false;

    const fetchImpl = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === '/v1/auth/status') {
        return Promise.resolve(
          Response.json({ authEnabled: false, authenticated: true, mode: 'local' })
        );
      }
      if (url.startsWith('/v1/vault/tracks')) {
        return Promise.resolve(Response.json({ items: [], total: 0, limit: 30, offset: 0 }));
      }
      if (url.startsWith('/v1/activity')) {
        return Promise.resolve(Response.json({ items: [], total: 0, limit: 50, offset: 0 }));
      }
      if (url.startsWith('/v1/connections/qishui/import-history')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          range?: string;
          page?: number;
          cursor?: string;
          importSessionId?: string;
        };
        importCalls.push(body);
        if (failNextWith409) {
          failNextWith409 = false;
          return Promise.resolve(
            Response.json(
              {
                error: {
                  code: 'IMPORT_SESSION_MISMATCH',
                  message: '导入会话已失效，请重新开始'
                }
              },
              { status: 409 }
            )
          );
        }
        const page = Number(body.cursor?.slice(1) ?? 1);
        const hasMore = page < 21;
        return Promise.resolve(
          Response.json({
            page,
            pageSize: 50,
            importedCount: 50,
            total: 1050,
            filterMode: 'timestamp',
            nextCursor: hasMore ? `p${page + 1}` : null,
            importSessionId: hasMore ? roundSessionId : null,
            hasMore,
            batch: { total: 50, synced: 50, failed: 0, unavailable: 0 }
          })
        );
      }
      if (url.startsWith('/v1/connections')) {
        return Promise.resolve(Response.json({ items: [currentConn] }));
      }
      if (url.startsWith('/v1/settings')) {
        return Promise.resolve(
          Response.json({ autoSyncEnabled: true, aiFallbackEnabled: true, aiConfigured: true })
        );
      }
      return Promise.resolve(Response.json({}));
    });

    const api = new MusicPilotApi({ fetchImpl });
    await act(async () => {
      root.render(<App apiOverride={api} />);
    });
    await flushPromises();

    const connTab = Array.from(container.querySelectorAll('.desk-top-bar .nav-btn')).find((b) =>
      b.textContent?.includes('平台连接')
    ) as HTMLButtonElement;
    await act(async () => {
      connTab.click();
    });
    await flushPromises();

    const clickRadio = async (label: string) => {
      const radio = Array.from(container.querySelectorAll('button[role="radio"]')).find((b) =>
        b.textContent?.includes(label)
      ) as HTMLButtonElement;
      await act(async () => {
        radio.click();
      });
      await flushPromises();
    };

    const readResumeState = () => {
      const raw = window.localStorage.getItem('music-pilot.history-import-preferences.v1');
      const parsed = JSON.parse(raw ?? '{}') as {
        bySource?: { qishui?: { resumeState?: { nextCursor?: string; importSessionId?: string } | null } };
      };
      return parsed.bySource?.qishui?.resumeState ?? null;
    };

    // 1) 首轮跑满 20 页：断言第 2~20 次请求均原样回传首批 importSessionId（删除 api.ts 序列化字段必须打红）
    await clickRadio('全部历史');
    await act(async () => {
      const btn = Array.from(container.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('开始导入全部历史')
      ) as HTMLButtonElement;
      btn.click();
    });
    await flushPromises();

    expect(importCalls).toHaveLength(20);
    for (let idx = 1; idx < 20; idx += 1) {
      expect(importCalls[idx]?.importSessionId).toBe('sess-guard-a');
      expect(importCalls[idx]?.cursor).toBe(`p${idx + 1}`);
    }
    expect(readResumeState()?.nextCursor).toBe('p21');
    expect(readResumeState()?.importSessionId).toBe('sess-guard-a');

    // 2) 切换同步范围后，旧续传游标立即清零
    await clickRadio('从指定日期起');
    expect(readResumeState()).toBeNull();

    // 3) 再次跑满 20 页后，后端返回 409 IMPORT_SESSION_MISMATCH 必须清零旧游标与会话
    await clickRadio('全部历史');
    roundSessionId = 'sess-guard-b';
    importCalls.length = 0;
    await act(async () => {
      const btn = Array.from(container.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('开始导入全部历史')
      ) as HTMLButtonElement;
      btn.click();
    });
    await flushPromises();
    expect(readResumeState()?.importSessionId).toBe('sess-guard-b');

    failNextWith409 = true;
    await act(async () => {
      const btn = Array.from(container.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('继续导入全部历史')
      ) as HTMLButtonElement;
      btn.click();
    });
    await flushPromises();
    expect(importCalls[importCalls.length - 1]?.cursor).toBe('p21');
    expect(importCalls[importCalls.length - 1]?.importSessionId).toBe('sess-guard-b');
    expect(readResumeState()).toBeNull();

    // 4) 模拟预存旧账号游标，挂载新账号绑定（conn-b）时自动清零，绝不串号透传
    window.localStorage.setItem(
      'music-pilot.history-import-preferences.v1',
      JSON.stringify({
        selectedSource: 'qishui',
        bySource: {
          qishui: {
            syncScope: 'all',
            sinceDate: '2026-01-01',
            lastImportHint: null,
            resumeState: {
              bindingKey: 'conn-a:1700000000000',
              syncScope: 'all',
              sinceDate: '',
              nextCursor: 'p21',
              nextPage: 1,
              importSessionId: 'stale-sess-a',
              processedCount: 1000
            }
          }
        }
      })
    );
    currentConn = {
      ...currentConn,
      id: 'conn-b',
      createdAt: 1_700_000_099_000,
      updatedAt: 1_700_000_099_000
    };
    await act(async () => {
      root.unmount();
    });
    root = createRoot(container);
    await act(async () => {
      root.render(<App apiOverride={api} />);
    });
    await flushPromises();
    const connTab2 = Array.from(container.querySelectorAll('.desk-top-bar .nav-btn')).find((b) =>
      b.textContent?.includes('平台连接')
    ) as HTMLButtonElement;
    await act(async () => {
      connTab2.click();
    });
    await flushPromises();

    expect(readResumeState()).toBeNull();
    importCalls.length = 0;
    roundSessionId = 'sess-guard-c';
    await act(async () => {
      const btn = Array.from(container.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('开始导入全部历史')
      ) as HTMLButtonElement;
      btn.click();
    });
    await flushPromises();
    expect(importCalls[0]?.cursor).toBeUndefined();
    expect(importCalls[0]?.importSessionId).toBeUndefined();
    expect(importCalls[1]?.importSessionId).toBe('sess-guard-c');
  });
});
