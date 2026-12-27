// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../App';
import type {
  PagedResult,
  PublicConnectionView,
  SyncEvent,
  TrackDetail,
  TrackSummary
} from '../lib/api';

const NOW = Date.now();

const SAMPLE_TRACK_SYNCED: TrackSummary = {
  canonical: {
    id: 'track-uuid-0001',
    userId: 'local-user',
    isrc: 'TWK971601101',
    title: '告白气球',
    artist: '周杰伦',
    album: '周杰伦的床边故事',
    releaseYear: 2016,
    variantKind: 'original',
    createdAt: NOW - 60_000,
    updatedAt: NOW - 30_000,
    deletedAt: null
  },
  sourceItems: [
    {
      id: 'src-1',
      userId: 'local-user',
      canonicalTrackId: 'track-uuid-0001',
      platform: 'qishui',
      role: 'source',
      platformTrackId: 'qs-1001',
      rawTitle: '告白气球',
      rawArtist: '周杰伦',
      rawAlbum: '周杰伦的床边故事',
      rawUrl: null,
      variantKind: 'original',
      syncStatus: 'synced',
      matchReason: null,
      createdAt: NOW - 60_000,
      updatedAt: NOW - 60_000
    }
  ],
  targetItems: [
    {
      id: 'tgt-1',
      userId: 'local-user',
      canonicalTrackId: 'track-uuid-0001',
      platform: 'apple_music',
      role: 'target',
      platformTrackId: '1440857781',
      rawTitle: '告白气球',
      rawArtist: '周杰伦',
      rawAlbum: '周杰伦的床边故事',
      rawUrl: null,
      variantKind: 'original',
      syncStatus: 'synced',
      matchReason: 'ISRC 精确匹配正版专辑',
      createdAt: NOW - 50_000,
      updatedAt: NOW - 30_000
    }
  ],
  aggregateStatus: 'synced',
  hasVariantSource: false
};

const SAMPLE_TRACK_CLIP: TrackSummary = {
  canonical: {
    id: 'track-uuid-0002',
    userId: 'local-user',
    isrc: null,
    title: '晴天（短视频剪辑）',
    artist: '翻唱达人',
    album: null,
    releaseYear: null,
    variantKind: 'unofficial_clip',
    createdAt: NOW - 120_000,
    updatedAt: NOW - 90_000,
    deletedAt: null
  },
  sourceItems: [
    {
      id: 'src-2',
      userId: 'local-user',
      canonicalTrackId: 'track-uuid-0002',
      platform: 'qishui',
      role: 'source',
      platformTrackId: 'qs-1002',
      rawTitle: '晴天（短视频剪辑）',
      rawArtist: '翻唱达人',
      rawAlbum: null,
      rawUrl: null,
      variantKind: 'unofficial_clip',
      syncStatus: 'unavailable',
      matchReason: null,
      createdAt: NOW - 120_000,
      updatedAt: NOW - 120_000
    }
  ],
  targetItems: [],
  aggregateStatus: 'unavailable',
  hasVariantSource: true
};

const SAMPLE_DETAIL: TrackDetail = {
  canonical: SAMPLE_TRACK_SYNCED.canonical,
  sourceItems: SAMPLE_TRACK_SYNCED.sourceItems,
  targetItems: SAMPLE_TRACK_SYNCED.targetItems,
  recentEvents: [
    {
      id: 'evt-detail-1',
      userId: 'local-user',
      canonicalTrackId: 'track-uuid-0001',
      sourcePlatform: 'qishui',
      targetPlatform: 'apple_music',
      resolutionStage: 'deterministic',
      status: 'synced',
      reason: 'ISRC 精确匹配正版专辑',
      modelProvider: null,
      modelId: null,
      inputTokens: 0,
      outputTokens: 0,
      latencyMs: 42,
      createdAt: NOW - 30_000
    }
  ]
};

const SAMPLE_CONNECTIONS: PublicConnectionView[] = [
  {
    id: 'conn-1',
    platform: 'qishui',
    status: 'connected',
    cursor: 'cursor-123',
    lastVerifiedAt: NOW - 120_000,
    hasCredentials: true,
    createdAt: NOW - 86_400_000,
    updatedAt: NOW - 120_000
  },
  {
    id: 'conn-2',
    platform: 'apple_music',
    status: 'expired',
    cursor: null,
    lastVerifiedAt: NOW - 10 * 86_400_000,
    hasCredentials: true,
    createdAt: NOW - 12 * 86_400_000,
    updatedAt: NOW - 86_400_000
  }
];

const SAMPLE_ACTIVITY: SyncEvent[] = [
  {
    id: 'evt-1',
    userId: 'local-user',
    canonicalTrackId: 'track-uuid-0001',
    sourcePlatform: 'qishui',
    targetPlatform: 'apple_music',
    resolutionStage: 'agent',
    status: 'synced',
    reason: 'Agent 确认与正版录音室专辑一致',
    modelProvider: 'openai',
    modelId: 'gpt-4.1-mini',
    inputTokens: 640,
    outputTokens: 120,
    latencyMs: 880,
    createdAt: NOW - 30_000
  },
  {
    id: 'evt-2',
    userId: 'local-user',
    canonicalTrackId: 'track-uuid-0002',
    sourcePlatform: 'qishui',
    targetPlatform: 'apple_music',
    resolutionStage: 'deterministic',
    status: 'unavailable',
    reason: '目标平台暂无正版曲目',
    modelProvider: null,
    modelId: null,
    inputTokens: 0,
    outputTokens: 0,
    latencyMs: 115,
    createdAt: NOW - 90_000
  }
];

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json' }
  });
}

describe('Music Pilot v2 Web Console (L2)', () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    window.history.pushState(null, '', '/');
    fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method ?? 'GET';

      if (url.startsWith('/v1/vault/tracks?') && method === 'GET') {
        const parsed = new URL(url, 'http://127.0.0.1:8730');
        const keyword = parsed.searchParams.get('keyword') ?? '';
        const status = parsed.searchParams.get('status') ?? '';
        let list = [SAMPLE_TRACK_SYNCED, SAMPLE_TRACK_CLIP];
        if (keyword) {
          list = list.filter(
            (item) =>
              item.canonical.title.includes(keyword) ||
              item.canonical.artist.includes(keyword) ||
              (item.canonical.isrc ?? '').includes(keyword)
          );
        }
        if (status) {
          list = list.filter((item) => item.aggregateStatus === status);
        }
        const payload: PagedResult<TrackSummary> = {
          items: list,
          total: list.length,
          limit: 20,
          offset: 0
        };
        return Promise.resolve(jsonResponse(payload));
      }

      if (url === '/v1/vault/tracks/track-uuid-0001' && method === 'GET') {
        return Promise.resolve(jsonResponse(SAMPLE_DETAIL));
      }

      if (url === '/v1/vault/tracks/track-uuid-0001/retry' && method === 'POST') {
        return Promise.resolve(jsonResponse({ status: 'synced' }));
      }

      if (url === '/v1/vault/tracks/track-uuid-0001/rebind' && method === 'POST') {
        return Promise.resolve(jsonResponse({ status: 'synced' }));
      }

      if (url === '/v1/vault/tracks/track-uuid-0002/retry' && method === 'POST') {
        return Promise.resolve(jsonResponse({ status: 'unavailable' }));
      }

      if (url === '/v1/connections' && method === 'GET') {
        return Promise.resolve(jsonResponse({ items: SAMPLE_CONNECTIONS }));
      }

      if (url === '/v1/connections/qishui/qr' && method === 'POST') {
        return Promise.resolve(
          jsonResponse({ error: { code: 'NOT_FOUND', message: '接口不存在' } }, 404)
        );
      }

      if (url.startsWith('/v1/activity?') && method === 'GET') {
        const payload: PagedResult<SyncEvent> = {
          items: SAMPLE_ACTIVITY,
          total: SAMPLE_ACTIVITY.length,
          limit: 20,
          offset: 0
        };
        return Promise.resolve(jsonResponse(payload));
      }

      if (url === '/v1/sync/run' && method === 'POST') {
        return Promise.resolve(
          jsonResponse({
            status: 'completed',
            batches: [{ total: 2, synced: 2 }]
          })
        );
      }

      return Promise.resolve(
        jsonResponse({ error: { code: 'NOT_FOUND', message: 'mock not found' } }, 404)
      );
    });

    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('渲染 Vault 首页并以人类语言展示变体与状态（不泄露 unofficial_clip）', async () => {
    render(<App />);

    expect(await screen.findByText('告白气球')).toBeInTheDocument();
    expect(screen.getByText('TWK971601101')).toBeInTheDocument();
    expect(screen.getByText('剪辑/变体')).toBeInTheDocument();
    expect(document.body.textContent).not.toContain('unofficial_clip');
  });

  it('支持 Vault 关键词搜索与状态筛选', async () => {
    const user = userEvent.setup();
    render(<App />);

    await screen.findByText('告白气球');

    await user.click(screen.getByTestId('vault-filter-unavailable'));
    await waitFor(() => {
      expect(screen.queryByText('告白气球')).not.toBeInTheDocument();
      expect(screen.getByText('晴天（短视频剪辑）')).toBeInTheDocument();
    });

    await user.click(screen.getByTestId('vault-filter-all'));
    const searchInput = screen.getByTestId('vault-search-input');
    await user.type(searchInput, '周杰伦');

    await waitFor(() => {
      expect(screen.getByText('告白气球')).toBeInTheDocument();
      expect(screen.queryByText('晴天（短视频剪辑）')).not.toBeInTheDocument();
    });
  });

  it('点击曲目行打开右侧详情抽屉，并支持重试与手动换绑', async () => {
    const user = userEvent.setup();
    render(<App />);

    const row = await screen.findByTestId('vault-row-track-uuid-0001');
    await user.click(row);

    const drawer = await screen.findByTestId('track-detail-drawer');
    expect(within(drawer).getAllByText('ISRC 精确匹配正版专辑').length).toBeGreaterThan(0);

    // 重试调用
    await user.click(within(drawer).getByTestId('drawer-retry-button'));
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        '/v1/vault/tracks/track-uuid-0001/retry',
        expect.objectContaining({ method: 'POST' })
      );
    });

    // 换绑返回 failed 时绝不误报成功、保持表单打开
    await user.click(within(drawer).getByTestId('drawer-rebind-toggle'));
    await user.type(within(drawer).getByTestId('rebind-catalog-id-input'), '999888777');
    await user.click(within(drawer).getByTestId('rebind-submit-button'));

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        '/v1/vault/tracks/track-uuid-0001/rebind',
        expect.objectContaining({
          method: 'POST',
          body: expect.stringContaining('"targetCatalogId":"999888777"') as string
        })
      );
    });
  });

  it('回归 #1/#3：抽屉快速切换 A->B 时丢弃过期响应，并重置目标平台默认值', async () => {
    const trackADeferred: { resolve?: (value: Response) => void } = {};
    const trackADetail: TrackDetail = {
      ...SAMPLE_DETAIL,
      canonical: { ...SAMPLE_TRACK_SYNCED.canonical, id: 'track-uuid-0001', title: '曲目A-旧' },
      targetItems: [
        {
          ...SAMPLE_TRACK_SYNCED.targetItems[0]!,
          platform: 'spotify'
        }
      ]
    };
    const trackBDetail: TrackDetail = {
      canonical: SAMPLE_TRACK_CLIP.canonical,
      sourceItems: SAMPLE_TRACK_CLIP.sourceItems,
      targetItems: [],
      recentEvents: []
    };

    vi.stubGlobal(
      'fetch',
      vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        const method = init?.method ?? 'GET';
        if (url.startsWith('/v1/vault/tracks?')) {
          return Promise.resolve(
            jsonResponse({
              items: [SAMPLE_TRACK_SYNCED, SAMPLE_TRACK_CLIP],
              total: 2,
              limit: 20,
              offset: 0
            })
          );
        }
        if (url === '/v1/vault/tracks/track-uuid-0001' && method === 'GET') {
          return new Promise<Response>((resolve) => {
            trackADeferred.resolve = resolve;
          });
        }
        if (url === '/v1/vault/tracks/track-uuid-0002' && method === 'GET') {
          return Promise.resolve(jsonResponse(trackBDetail));
        }
        if (url.endsWith('/retry') && method === 'POST') {
          return Promise.resolve(jsonResponse({ status: 'synced' }));
        }
        return Promise.resolve(jsonResponse({ error: { code: 'NOT_FOUND', message: 'not found' } }, 404));
      })
    );

    const user = userEvent.setup();
    render(<App />);

    await screen.findByTestId('vault-row-track-uuid-0001');
    await user.click(screen.getByTestId('vault-row-track-uuid-0001'));
    await user.click(screen.getByTestId('vault-row-track-uuid-0002'));

    const drawer = await screen.findByTestId('track-detail-drawer');
    expect((await within(drawer).findAllByText('晴天（短视频剪辑）')).length).toBeGreaterThan(0);

    // 迟到的旧曲目 A 响应不得覆盖当前 B
    trackADeferred.resolve?.(jsonResponse(trackADetail));
    await waitFor(() => {
      expect(within(drawer).queryByText('曲目A-旧')).not.toBeInTheDocument();
      expect(within(drawer).getAllByText('晴天（短视频剪辑）').length).toBeGreaterThan(0);
    });

    // 无目标映射的 B 默认目标平台应为 apple_music
    await user.click(within(drawer).getByTestId('drawer-rebind-toggle'));
    expect(within(drawer).getByTestId('rebind-platform-select')).toHaveValue('apple_music');
  });

  it('回归 #2/#9/#10：换绑失败不误报成功，错误文案不裸露 apple_music，全站统一使用「已同步」', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        const method = init?.method ?? 'GET';
        if (url.startsWith('/v1/vault/tracks?')) {
          return Promise.resolve(
            jsonResponse({
              items: [SAMPLE_TRACK_SYNCED],
              total: 1,
              limit: 20,
              offset: 0
            })
          );
        }
        if (url === '/v1/vault/tracks/track-uuid-0001' && method === 'GET') {
          return Promise.resolve(jsonResponse(SAMPLE_DETAIL));
        }
        if (url === '/v1/vault/tracks/track-uuid-0001/rebind' && method === 'POST') {
          return Promise.resolve(
            jsonResponse({
              status: 'failed',
              targetCatalogTrackId: null,
              reason: '目标平台 apple_music 写入失败，请稍后重试'
            })
          );
        }
        return Promise.resolve(jsonResponse({ error: { code: 'NOT_FOUND', message: 'not found' } }, 404));
      })
    );

    const user = userEvent.setup();
    render(<App />);

    expect(await screen.findByText('告白气球')).toBeInTheDocument();
    expect(document.body.textContent).not.toContain('已入库');
    expect(screen.getByTestId('status-badge-synced')).toHaveTextContent('已同步');

    await user.click(screen.getByTestId('vault-row-track-uuid-0001'));
    const drawer = await screen.findByTestId('track-detail-drawer');
    await user.click(within(drawer).getByTestId('drawer-rebind-toggle'));
    await user.type(within(drawer).getByTestId('rebind-catalog-id-input'), '111222333');
    await user.click(within(drawer).getByTestId('rebind-submit-button'));

    const toast = await screen.findByTestId('toast-container');
    expect(toast).toHaveTextContent('目标平台 Apple Music 写入失败，请稍后重试');
    expect(toast.textContent).not.toContain('apple_music');
    expect(toast.textContent).not.toContain('已将');
    expect(within(drawer).getByTestId('drawer-rebind-form')).toBeInTheDocument();
  });

  it('回归 #4/#6/#11：Vault 筛选防竞态、越界页码自动回退且挂载 180ms 后不重置翻页', async () => {
    const slowOldFilterDeferred: { resolve?: (value: Response) => void } = {};
    const pageOffsets: number[] = [];

    vi.stubGlobal(
      'fetch',
      vi.fn((input: RequestInfo | URL) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        const parsed = new URL(url, 'http://127.0.0.1:8730');
        const offset = Number(parsed.searchParams.get('offset') ?? '0');
        const status = parsed.searchParams.get('status') ?? '';
        pageOffsets.push(offset);

        if (status === 'failed') {
          return new Promise<Response>((resolve) => {
            slowOldFilterDeferred.resolve = resolve;
          });
        }
        if (status === 'unavailable') {
          return Promise.resolve(
            jsonResponse({
              items: offset === 0 ? [SAMPLE_TRACK_CLIP] : [],
              total: 1,
              limit: 20,
              offset
            })
          );
        }
        return Promise.resolve(
          jsonResponse({
            items: [SAMPLE_TRACK_SYNCED],
            total: 40,
            limit: 20,
            offset
          })
        );
      })
    );

    const user = userEvent.setup();
    render(<App />);

    await screen.findByText('告白气球');
    // 等待超过 180ms 后翻到第 2 页，不应被防抖重置回 offset=0
    await new Promise((r) => setTimeout(r, 220));
    await user.click(screen.getByTestId('vault-next-page'));
    await waitFor(() => {
      expect(screen.getByText(/第 2 \/ 2 页/)).toBeInTheDocument();
    });

    // 触发慢旧筛选 failed，紧接着切到 unavailable（结果少于第 2 页时自动回退第 1 页）
    await user.click(screen.getByTestId('vault-filter-failed'));
    await user.click(screen.getByTestId('vault-filter-unavailable'));

    expect(await screen.findByText('晴天（短视频剪辑）')).toBeInTheDocument();
    slowOldFilterDeferred.resolve?.(
      jsonResponse({
        items: [{ ...SAMPLE_TRACK_SYNCED, canonical: { ...SAMPLE_TRACK_SYNCED.canonical, id: 'old-id', title: '过期筛选结果' } }],
        total: 1,
        limit: 20,
        offset: 0
      })
    );
    await waitFor(() => {
      expect(screen.queryByText('过期筛选结果')).not.toBeInTheDocument();
      expect(screen.getByText('晴天（短视频剪辑）')).toBeInTheDocument();
    });
    expect(pageOffsets).toContain(20);
  });

  it('回归：总数从 40 缩减至 0 且位于第 2 页时自动回退到 offset=0', async () => {
    const requestedOffsets: number[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn((input: RequestInfo | URL) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        const parsed = new URL(url, 'http://127.0.0.1:8730');
        const offset = Number(parsed.searchParams.get('offset') ?? '0');
        const status = parsed.searchParams.get('status') ?? '';
        requestedOffsets.push(offset);

        if (status === 'pending') {
          return Promise.resolve(jsonResponse({ items: [], total: 0, limit: 20, offset }));
        }
        return Promise.resolve(
          jsonResponse({ items: [SAMPLE_TRACK_SYNCED], total: 40, limit: 20, offset })
        );
      })
    );

    const user = userEvent.setup();
    render(<App />);

    await screen.findByText('告白气球');
    await user.click(screen.getByTestId('vault-next-page'));
    await waitFor(() => {
      expect(screen.getByText(/第 2 \/ 2 页/)).toBeInTheDocument();
    });

    await user.click(screen.getByTestId('vault-filter-pending'));
    await waitFor(() => {
      expect(screen.getByText(/第 1 \/ 1 页 · 共 0 条/)).toBeInTheDocument();
    });
    expect(requestedOffsets.at(-1)).toBe(0);
  });

  it('回归 #5/#12：动态页并发重试防重复提交且浏览器后退自动关闭详情抽屉', async () => {
    let retryCallsForTrackA = 0;
    const retryADeferred: { resolve?: (value: Response) => void } = {};
    const activityWithDupTrack: SyncEvent[] = [
      {
        ...SAMPLE_ACTIVITY[1]!,
        id: 'evt-a1',
        canonicalTrackId: 'track-uuid-0002',
        status: 'failed'
      },
      {
        ...SAMPLE_ACTIVITY[1]!,
        id: 'evt-a2',
        canonicalTrackId: 'track-uuid-0002',
        status: 'unavailable'
      },
      {
        ...SAMPLE_ACTIVITY[0]!,
        id: 'evt-b1',
        canonicalTrackId: 'track-uuid-0001',
        status: 'failed'
      }
    ];

    vi.stubGlobal(
      'fetch',
      vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        const method = init?.method ?? 'GET';
        if (url.startsWith('/v1/vault/tracks?')) {
          return Promise.resolve(
            jsonResponse({ items: [SAMPLE_TRACK_SYNCED], total: 1, limit: 20, offset: 0 })
          );
        }
        if (url === '/v1/vault/tracks/track-uuid-0001' && method === 'GET') {
          return Promise.resolve(jsonResponse(SAMPLE_DETAIL));
        }
        if (url.startsWith('/v1/activity?')) {
          return Promise.resolve(
            jsonResponse({ items: activityWithDupTrack, total: 3, limit: 20, offset: 0 })
          );
        }
        if (url === '/v1/vault/tracks/track-uuid-0002/retry' && method === 'POST') {
          retryCallsForTrackA += 1;
          return new Promise<Response>((resolve) => {
            retryADeferred.resolve = resolve;
          });
        }
        if (url === '/v1/vault/tracks/track-uuid-0001/retry' && method === 'POST') {
          return new Promise<Response>(() => {
            // 保持挂起模拟并发
          });
        }
        return Promise.resolve(jsonResponse({ error: { code: 'NOT_FOUND', message: 'not found' } }, 404));
      })
    );

    const user = userEvent.setup();
    render(<App />);

    // 先打开抽屉，再模拟浏览器后退到 /activity，抽屉应自动关闭
    await user.click(await screen.findByTestId('vault-row-track-uuid-0001'));
    expect(await screen.findByTestId('track-detail-drawer')).toBeInTheDocument();
    window.history.pushState(null, '', '/activity');
    window.dispatchEvent(new PopStateEvent('popstate'));
    await waitFor(() => {
      expect(screen.queryByTestId('track-detail-drawer')).not.toBeInTheDocument();
    });

    // 动态页并发点击 A -> B，A 的另一条重试按钮也应保持禁用，不能再次发送 POST
    const btnA1 = await screen.findByTestId('activity-retry-evt-a1');
    const btnA2 = screen.getByTestId('activity-retry-evt-a2');
    const btnB1 = screen.getByTestId('activity-retry-evt-b1');
    await user.click(btnA1);
    await user.click(btnB1);
    expect(btnA2).toBeDisabled();
    expect(retryCallsForTrackA).toBe(1);
    retryADeferred.resolve?.(jsonResponse({ status: 'synced' }));
  });

  it('支持导航至平台连接页，不泄露凭据并优雅提示尚未合入的扫码接口', async () => {
    const user = userEvent.setup();
    render(<App />);

    await user.click(screen.getByTestId('nav-connections'));

    expect(await screen.findByTestId('connection-card-qishui')).toBeInTheDocument();
    expect(screen.getByTestId('connection-card-apple_music')).toBeInTheDocument();
    expect(screen.getByTestId('connection-card-spotify')).toBeInTheDocument();
    expect(screen.getByTestId('connection-card-netease')).toBeInTheDocument();
    expect(screen.getByTestId('connection-card-qq')).toBeInTheDocument();

    // 过期预警文案存在，且不出现任何加密密文或敏感字段名
    expect(screen.getByText(/当前授权已过期/)).toBeInTheDocument();
    expect(document.body.textContent).not.toContain('encryptedCredentials');
    expect(document.body.textContent).not.toContain('v1:');

    // 汽水扫码弹窗在 404 时优雅提示
    await user.click(screen.getByTestId('connect-qishui-button'));
    const modal = await screen.findByTestId('qishui-auth-modal');
    await user.click(within(modal).getByTestId('qishui-start-qr-button'));
    expect(await within(modal).findByText(/等待 PR-3 合入/)).toBeInTheDocument();
  });

  it('支持导航至同步动态页并触发单条重试与顶部立即同步', async () => {
    const user = userEvent.setup();
    render(<App />);

    await user.click(screen.getByTestId('nav-activity'));
    expect(await screen.findByText('Agent 确认与正版录音室专辑一致')).toBeInTheDocument();
    expect(screen.getByText('gpt-4.1-mini')).toBeInTheDocument();

    await user.click(screen.getByTestId('activity-retry-evt-2'));
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        '/v1/vault/tracks/track-uuid-0002/retry',
        expect.objectContaining({ method: 'POST' })
      );
    });

    await user.click(screen.getByTestId('sync-now-button'));
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        '/v1/sync/run',
        expect.objectContaining({ method: 'POST' })
      );
      expect(screen.getByTestId('toast-container')).toHaveTextContent('同步完成');
    });
  });
});
