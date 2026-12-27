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

    // 手动换绑调用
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
