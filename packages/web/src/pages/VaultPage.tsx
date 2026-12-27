import { useCallback, useEffect, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight, Disc3, Loader2, Search, X } from 'lucide-react';
import {
  ApiError,
  fetchTracks,
  type PlatformId,
  type SyncStatus,
  type TrackSummary
} from '../lib/api';
import { formatUserFacingMessage, SYNC_FILTER_LABELS } from '../lib/labels';
import { PlatformPill, SyncStatusBadge, VariantBadge } from '../components/Badges';

interface VaultPageProps {
  refreshToken: number;
  onSelectTrack: (trackId: string) => void;
}

const PAGE_SIZE = 20;

export function VaultPage({ refreshToken, onSelectTrack }: VaultPageProps) {
  const [keyword, setKeyword] = useState('');
  const [debouncedKeyword, setDebouncedKeyword] = useState('');
  const [statusFilter, setStatusFilter] = useState<SyncStatus | 'all'>('all');
  const [offset, setOffset] = useState(0);
  const [items, setItems] = useState<TrackSummary[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const requestSeqRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    // 仅当关键词实际变化时才防抖更新并重置页码，避免首次挂载 180ms 后覆盖用户翻页
    if (keyword === debouncedKeyword) {
      return;
    }
    const timer = window.setTimeout(() => {
      setDebouncedKeyword(keyword);
      setOffset(0);
    }, 180);
    return () => window.clearTimeout(timer);
  }, [keyword, debouncedKeyword]);

  const loadTracks = useCallback(async () => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    const seq = ++requestSeqRef.current;

    setLoading(true);
    setError(null);
    try {
      const result = await fetchTracks(
        {
          keyword: debouncedKeyword || undefined,
          status: statusFilter === 'all' ? undefined : statusFilter,
          limit: PAGE_SIZE,
          offset
        },
        controller.signal
      );
      if (seq !== requestSeqRef.current || controller.signal.aborted) {
        return;
      }
      // 筛选或数据变化导致当前页码越界（含结果归零）时自动回退到合法页码
      if (offset > 0 && (result.total === 0 || offset >= result.total)) {
        const lastValidOffset =
          result.total === 0 ? 0 : Math.floor((result.total - 1) / PAGE_SIZE) * PAGE_SIZE;
        setOffset(lastValidOffset);
        return;
      }
      setItems(result.items);
      setTotal(result.total);
    } catch (err) {
      if (
        seq !== requestSeqRef.current ||
        controller.signal.aborted ||
        (err instanceof DOMException && err.name === 'AbortError')
      ) {
        return;
      }
      setError(
        formatUserFacingMessage(
          err instanceof ApiError ? err.message : '无法加载统一音乐库，请检查后端服务状态'
        )
      );
    } finally {
      if (seq === requestSeqRef.current && !controller.signal.aborted) {
        setLoading(false);
      }
    }
  }, [debouncedKeyword, statusFilter, offset]);

  useEffect(() => {
    void loadTracks();
    return () => {
      abortRef.current?.abort();
    };
  }, [loadTracks, refreshToken]);

  const handleStatusChange = (next: SyncStatus | 'all') => {
    setStatusFilter(next);
    setOffset(0);
  };

  const currentPage = Math.floor(offset / PAGE_SIZE) + 1;
  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));

  return (
    <section aria-label="统一音乐库" className="space-y-4">
      {/* 页面标题 */}
      <div className="flex flex-col gap-1 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <h1 className="text-xl font-semibold tracking-tight text-slate-900">统一音乐库</h1>
          <p className="mt-0.5 text-sm text-slate-500">
            以标准资产 ID 锚定的唯一事实源，点击任意曲目查看来源变体与匹配轨迹。
          </p>
        </div>
        <div className="text-xs text-slate-500 tabular-nums" data-testid="vault-total-count">
          共 {total.toLocaleString('zh-CN')} 首曲目
        </div>
      </div>

      {/* 顶部工具条：搜索框 + 状态筛选 */}
      <div className="flex flex-col gap-3 rounded-lg border border-slate-200 bg-white p-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="relative w-full sm:max-w-xs">
          <Search
            className="pointer-events-none absolute top-1/2 left-3 h-4 w-4 -translate-y-1/2 text-slate-400"
            aria-hidden="true"
          />
          <input
            type="search"
            value={keyword}
            onChange={(e) => setKeyword(e.target.value)}
            placeholder="搜索曲名、艺人、专辑或 ISRC…"
            aria-label="搜索曲目"
            data-testid="vault-search-input"
            className="block w-full rounded-md border border-slate-200 bg-slate-50 py-1.5 pr-8 pl-9 text-sm text-slate-900 placeholder:text-slate-400 focus:border-[#0A58CA] focus:bg-white focus:ring-2 focus:ring-blue-100 focus:outline-none"
          />
          {keyword && (
            <button
              type="button"
              onClick={() => setKeyword('')}
              aria-label="清空搜索"
              className="absolute top-1/2 right-2 -translate-y-1/2 rounded p-0.5 text-slate-400 hover:bg-slate-200 hover:text-slate-600"
            >
              <X className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
          )}
        </div>

        <div
          className="flex flex-wrap items-center gap-1.5"
          role="group"
          aria-label="按同步状态筛选"
        >
          {SYNC_FILTER_LABELS.map((filter) => {
            const active = statusFilter === filter.value;
            return (
              <button
                key={filter.value}
                type="button"
                aria-pressed={active}
                data-testid={`vault-filter-${filter.value}`}
                onClick={() => handleStatusChange(filter.value)}
                className={`rounded-md px-2.5 py-1 text-xs font-medium transition-colors ${
                  active
                    ? 'bg-slate-900 text-white'
                    : 'bg-slate-100 text-slate-600 hover:bg-slate-200 hover:text-slate-900'
                }`}
              >
                {filter.label}
              </button>
            );
          })}
        </div>
      </div>

      {/* 主资产列表 */}
      <div className="overflow-hidden rounded-lg border border-slate-200 bg-white">
        {error ? (
          <div className="px-6 py-12 text-center">
            <p className="text-sm text-rose-700">{error}</p>
            <button
              type="button"
              onClick={() => void loadTracks()}
              className="mt-3 rounded-md border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
            >
              重试加载
            </button>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-left text-sm" data-testid="vault-table">
              <thead>
                <tr className="border-b border-slate-200 bg-slate-50/80 text-xs font-medium text-slate-500">
                  <th className="px-4 py-2.5">曲目 / 艺人</th>
                  <th className="hidden px-4 py-2.5 md:table-cell">专辑</th>
                  <th className="px-4 py-2.5">版本</th>
                  <th className="hidden px-4 py-2.5 lg:table-cell">标准资产 ID</th>
                  <th className="hidden px-4 py-2.5 sm:table-cell">来源平台</th>
                  <th className="px-4 py-2.5 text-right">目标状态</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {loading && items.length === 0 ? (
                  <tr>
                    <td colSpan={6} className="px-4 py-14 text-center text-sm text-slate-500">
                      <span className="inline-flex items-center gap-2">
                        <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                        正在加载统一音乐库…
                      </span>
                    </td>
                  </tr>
                ) : items.length === 0 ? (
                  <tr>
                    <td colSpan={6} className="px-4 py-16 text-center">
                      <Disc3 className="mx-auto h-8 w-8 text-slate-300" aria-hidden="true" />
                      <p className="mt-2.5 text-sm font-medium text-slate-700">
                        {debouncedKeyword || statusFilter !== 'all'
                          ? '没有符合当前筛选条件的曲目'
                          : '统一音乐库暂时为空'}
                      </p>
                      <p className="mt-1 text-xs text-slate-500">
                        {debouncedKeyword || statusFilter !== 'all'
                          ? '请尝试调整关键词或切换状态筛选。'
                          : '前往「平台连接」完成授权，或点击右上角「立即同步」导入曲目。'}
                      </p>
                    </td>
                  </tr>
                ) : (
                  items.map((row) => {
                    const sourcePlatforms = Array.from(
                      new Set<PlatformId>(row.sourceItems.map((s) => s.platform))
                    );
                    const assetId = row.canonical.isrc ?? row.canonical.id.slice(0, 12);
                    const isIsrc = Boolean(row.canonical.isrc);
                    return (
                      <tr
                        key={row.canonical.id}
                        tabIndex={0}
                        role="button"
                        aria-label={`查看曲目详情：${row.canonical.title} - ${row.canonical.artist}`}
                        data-testid={`vault-row-${row.canonical.id}`}
                        onClick={() => onSelectTrack(row.canonical.id)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault();
                            onSelectTrack(row.canonical.id);
                          }
                        }}
                        className="group cursor-pointer transition-colors hover:bg-blue-50/40 focus:bg-blue-50/60 focus:outline-none"
                      >
                        <td className="px-4 py-3">
                          <div className="font-medium text-slate-900 group-hover:text-[#0A58CA]">
                            {row.canonical.title}
                          </div>
                          <div className="mt-0.5 text-xs text-slate-500">{row.canonical.artist}</div>
                        </td>
                        <td className="hidden max-w-[200px] truncate px-4 py-3 text-xs text-slate-600 md:table-cell">
                          {row.canonical.album ?? '—'}
                        </td>
                        <td className="px-4 py-3">
                          <VariantBadge kind={row.canonical.variantKind} />
                        </td>
                        <td className="hidden px-4 py-3 lg:table-cell">
                          <span
                            className={`font-mono text-xs tabular-nums ${
                              isIsrc ? 'text-slate-700' : 'text-slate-400'
                            }`}
                            title={isIsrc ? `ISRC: ${row.canonical.isrc}` : `库内 ID: ${row.canonical.id}`}
                          >
                            {assetId}
                          </span>
                        </td>
                        <td className="hidden px-4 py-3 sm:table-cell">
                          <div className="flex flex-wrap gap-1">
                            {sourcePlatforms.length > 0 ? (
                              sourcePlatforms.map((p) => <PlatformPill key={p} platform={p} />)
                            ) : (
                              <span className="text-xs text-slate-400">—</span>
                            )}
                          </div>
                        </td>
                        <td className="px-4 py-3 text-right">
                          <SyncStatusBadge status={row.aggregateStatus} />
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
        )}

        {/* 分页条 */}
        <div className="flex items-center justify-between border-t border-slate-200 bg-slate-50/60 px-4 py-2.5 text-xs text-slate-500">
          <span className="tabular-nums">
            第 {currentPage} / {totalPages} 页 · 共 {total.toLocaleString('zh-CN')} 条
          </span>
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              disabled={offset === 0 || loading}
              onClick={() => setOffset((prev) => Math.max(0, prev - PAGE_SIZE))}
              data-testid="vault-prev-page"
              className="inline-flex items-center gap-1 rounded border border-slate-200 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-45"
            >
              <ChevronLeft className="h-3.5 w-3.5" aria-hidden="true" />
              <span>上一页</span>
            </button>
            <button
              type="button"
              disabled={offset + PAGE_SIZE >= total || loading}
              onClick={() => setOffset((prev) => prev + PAGE_SIZE)}
              data-testid="vault-next-page"
              className="inline-flex items-center gap-1 rounded border border-slate-200 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-45"
            >
              <span>下一页</span>
              <ChevronRight className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
          </div>
        </div>
      </div>
    </section>
  );
}
