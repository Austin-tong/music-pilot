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

    // 4) 历史导入跟随 hasMore + nextCursor 自动翻页直至完成
    const connTab = Array.from(container.querySelectorAll('.desk-top-bar .nav-btn')).find((b) =>
      b.textContent?.includes('平台连接')
    ) as HTMLButtonElement;
    await act(async () => {
      connTab.click();
    });
    await flushPromises();
    const importBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('导入历史我喜欢')
    ) as HTMLButtonElement;
    await act(async () => {
      importBtn.click();
    });
    await flushPromises();
    expect(importCalls).toHaveLength(2);
    expect(importCalls[1]?.cursor).toBe('cur-page-2');
    expect(container.textContent).toContain('3 首');
  });

  it('Apple Music 一键网页登录（无浏览器自动展开手动粘贴 + AI 模型配置表单保存与测活）', async () => {
    let savedLlmPayload: Record<string, unknown> | null = null;
    let currentSettings = {
      autoSyncEnabled: true,
      aiFallbackEnabled: true,
      aiConfigured: false,
      llmConfig: {
        provider: null as string | null,
        baseUrl: null as string | null,
        modelId: null as string | null,
        hasApiKey: false,
        apiKeyHint: null as string | null,
        source: 'none' as 'ui' | 'env' | 'none'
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
        return Promise.resolve(new Response(JSON.stringify({ items: [] }), { status: 200 }));
      }
      if (url === '/v1/settings') {
        return Promise.resolve(new Response(JSON.stringify(currentSettings), { status: 200 }));
      }
      if (url === '/v1/settings/llm/test') {
        return Promise.resolve(
          new Response(
            JSON.stringify({ ok: true, latencyMs: 128, message: '模型连通正常（128 ms）' }),
            { status: 200 }
          )
        );
      }
      if (url === '/v1/settings/llm') {
        savedLlmPayload = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        currentSettings = {
          ...currentSettings,
          aiConfigured: true,
          llmConfig: {
            provider: String(savedLlmPayload['provider'] ?? 'ollama'),
            baseUrl: String(savedLlmPayload['baseUrl'] ?? ''),
            modelId: String(savedLlmPayload['modelId'] ?? ''),
            hasApiKey: false,
            apiKeyHint: null,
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

    // 1) 点击「一键网页登录续期」收到 BROWSER_UNAVAILABLE -> 自动展开手动粘贴凭证表单
    const webLoginBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('一键网页登录续期')
    ) as HTMLButtonElement;
    await act(async () => {
      webLoginBtn.click();
    });
    await flushPromises();
    expect(container.textContent).toContain('未检测到可用图形浏览器');
    expect(container.querySelector('input[placeholder="Developer Token"]')).not.toBeNull();

    // 2) 展开 AI 模型配置区 -> 填写模型 -> 测试连通 -> 保存并启用
    const configBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('配置 AI 模型')
    ) as HTMLButtonElement;
    await act(async () => {
      configBtn.click();
    });
    await flushPromises();

    const modelInput = container.querySelector(
      'input[aria-label="模型名称 (Model ID)"]'
    ) as HTMLInputElement;
    expect(modelInput).not.toBeNull();

    const nativeSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
    await act(async () => {
      nativeSetter?.call(modelInput, 'qwen2.5');
      modelInput.dispatchEvent(new Event('input', { bubbles: true }));
    });

    const testButtons = Array.from(container.querySelectorAll('button')).filter((b) =>
      b.textContent?.includes('测试连通')
    ) as HTMLButtonElement[];
    const testBtn = testButtons.at(-1)!;
    await act(async () => {
      testBtn.click();
    });
    await flushPromises();
    expect(container.textContent).toContain('模型连通正常（128 ms）');

    const saveBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('保存并启用')
    ) as HTMLButtonElement;
    await act(async () => {
      saveBtn.click();
    });
    await flushPromises();
    expect(savedLlmPayload).toMatchObject({
      provider: 'ollama',
      modelId: 'qwen2.5',
      baseUrl: 'http://127.0.0.1:11434/v1'
    });
    expect(container.textContent).toContain('本地模型 · qwen2.5');
  });
});
