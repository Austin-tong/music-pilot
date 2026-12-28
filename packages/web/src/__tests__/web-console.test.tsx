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
});
