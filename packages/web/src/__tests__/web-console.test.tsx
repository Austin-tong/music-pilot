// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../App';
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

  beforeEach(() => {
    globalThis.IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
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

    // 1) 无占位平台卡（彻底移除 Spotify / 网易云 / QQ 即将支持）
    expect(container.textContent).not.toContain('即将支持');
    expect(container.textContent).not.toContain('Spotify');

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
    const aiSwitch = container.querySelector('button[role="switch"][aria-label="AI 疑难翻唱识别"]') as HTMLButtonElement;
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
          new Response(JSON.stringify({ autoSyncEnabled: true, aiFallbackEnabled: false, aiConfigured: false }), { status: 200 })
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
      const amBtn = Array.from(container.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('查看登录方式')
      ) as HTMLButtonElement;
      await act(async () => {
        amBtn.click();
      });
      await flushPromises();
      expect(container.querySelector('[role="dialog"]')?.textContent).toContain('复制本页链接到电脑');
      await act(async () => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
      });
      await flushPromises();

      // 汽水手机端 Sheet（未连接状态文案为「相册存码连接」）显示「保存二维码到相册」与 3 步指引
      const qsBtn = Array.from(container.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('相册存码连接')
      ) as HTMLButtonElement;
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
        b.textContent?.includes('扫码连接')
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
        b.textContent?.includes('扫码连接')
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
        b.textContent?.includes('扫码连接')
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
});
