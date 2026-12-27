import { useCallback, useEffect, useState } from 'react';
import {
  Activity as ActivityIcon,
  ArrowRight,
  ChevronLeft,
  ChevronRight,
  Loader2,
  RefreshCw
} from 'lucide-react';
import { ApiError, fetchActivity, retryTrack, type SyncEvent } from '../lib/api';
import {
  formatDateTime,
  formatDurationMs,
  formatModelName,
  formatTokens,
  formatUserFacingMessage,
  PLATFORM_LABELS,
  resolveDisplayStage
} from '../lib/labels';
import { ResolutionStageBadge, SyncStatusBadge } from '../components/Badges';

interface ActivityPageProps {
  refreshToken: number;
  onSelectTrack: (trackId: string) => void;
  onNotify: (tone: 'success' | 'error' | 'info', text: string) => void;
  onMutated: () => void;
}

const PAGE_SIZE = 20;

export function ActivityPage({
  refreshToken,
  onSelectTrack,
  onNotify,
  onMutated
}: ActivityPageProps) {
  const [events, setEvents] = useState<SyncEvent[]>([]);
  const [total, setTotal] = useState(0);
  const [offset, setOffset] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [retryingTrackIds, setRetryingTrackIds] = useState<Set<string>>(() => new Set());

  const loadActivity = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const result = await fetchActivity(PAGE_SIZE, offset);
      setEvents(result.items);
      setTotal(result.total);
    } catch (err) {
      setError(
        formatUserFacingMessage(err instanceof ApiError ? err.message : '加载同步动态失败')
      );
    } finally {
      setLoading(false);
    }
  }, [offset]);

  useEffect(() => {
    void loadActivity();
  }, [loadActivity, refreshToken]);

  const handleRetryEvent = async (event: SyncEvent) => {
    const trackId = event.canonicalTrackId;
    if (!trackId || retryingTrackIds.has(trackId)) {
      return;
    }
    setRetryingTrackIds((prev) => {
      const next = new Set(prev);
      next.add(trackId);
      return next;
    });
    try {
      await retryTrack(trackId, {
        targetPlatform: event.targetPlatform ?? 'apple_music',
        allowAgentFallback: true
      });
      onNotify('success', '已重新提交该条曲目的匹配与投递');
      await loadActivity();
      onMutated();
    } catch (err) {
      onNotify(
        'error',
        formatUserFacingMessage(err instanceof ApiError ? err.message : '单条重试失败')
      );
    } finally {
      setRetryingTrackIds((prev) => {
        const next = new Set(prev);
        next.delete(trackId);
        return next;
      });
    }
  };

  const currentPage = Math.floor(offset / PAGE_SIZE) + 1;
  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));

  return (
    <section aria-label="同步动态" className="space-y-4">
      <div className="flex flex-col gap-1 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <h1 className="text-xl font-semibold tracking-tight text-slate-900">同步动态</h1>
          <p className="mt-0.5 text-sm text-slate-500">
            按时间倒序记录每一次曲目解析阶段、匹配理由以及模型耗时与 Token 消耗。
          </p>
        </div>
        <div className="text-xs text-slate-500 tabular-nums" data-testid="activity-total-count">
          共 {total.toLocaleString('zh-CN')} 条记录
        </div>
      </div>

      <div className="overflow-hidden rounded-lg border border-slate-200 bg-white">
        {error ? (
          <div className="px-6 py-12 text-center">
            <p className="text-sm text-rose-700">{error}</p>
            <button
              type="button"
              onClick={() => void loadActivity()}
              className="mt-3 rounded-md border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
            >
              重试加载
            </button>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-left text-sm" data-testid="activity-table">
              <thead>
                <tr className="border-b border-slate-200 bg-slate-50/80 text-xs font-medium text-slate-500">
                  <th className="px-4 py-2.5">时间</th>
                  <th className="px-4 py-2.5">流向 / 关联曲目</th>
                  <th className="px-4 py-2.5">阶段</th>
                  <th className="px-4 py-2.5">结果</th>
                  <th className="hidden px-4 py-2.5 md:table-cell">匹配理由</th>
                  <th className="hidden px-4 py-2.5 lg:table-cell">模型与计量</th>
                  <th className="px-4 py-2.5 text-right">操作</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {loading && events.length === 0 ? (
                  <tr>
                    <td colSpan={7} className="px-4 py-14 text-center text-sm text-slate-500">
                      <span className="inline-flex items-center gap-2">
                        <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                        正在加载同步动态…
                      </span>
                    </td>
                  </tr>
                ) : events.length === 0 ? (
                  <tr>
                    <td colSpan={7} className="px-4 py-16 text-center">
                      <ActivityIcon className="mx-auto h-8 w-8 text-slate-300" aria-hidden="true" />
                      <p className="mt-2.5 text-sm font-medium text-slate-700">暂无同步记录</p>
                      <p className="mt-1 text-xs text-slate-500">
                        触发一次「立即同步」后，解析轨迹与投递结果将实时出现在这里。
                      </p>
                    </td>
                  </tr>
                ) : (
                  events.map((event) => {
                    const stage = resolveDisplayStage(event.resolutionStage, event.reason);
                    const canRetry =
                      Boolean(event.canonicalTrackId) &&
                      (event.status === 'unavailable' || event.status === 'failed');
                    return (
                      <tr key={event.id} className="hover:bg-slate-50/70">
                        <td className="px-4 py-3 font-mono text-xs text-slate-500 whitespace-nowrap tabular-nums">
                          {formatDateTime(event.createdAt)}
                        </td>
                        <td className="px-4 py-3">
                          <div className="flex items-center gap-1.5 text-xs text-slate-700 whitespace-nowrap">
                            <span>{PLATFORM_LABELS[event.sourcePlatform]}</span>
                            <ArrowRight className="h-3 w-3 text-slate-400" aria-hidden="true" />
                            <span>
                              {event.targetPlatform
                                ? PLATFORM_LABELS[event.targetPlatform]
                                : '统一音乐库'}
                            </span>
                          </div>
                          {event.canonicalTrackId ? (
                            <button
                              type="button"
                              onClick={() => onSelectTrack(event.canonicalTrackId!)}
                              className="mt-0.5 font-mono text-[11px] text-[#0A58CA] hover:underline"
                            >
                              查看曲目 {event.canonicalTrackId.slice(0, 8)}
                            </button>
                          ) : (
                            <span className="mt-0.5 block text-[11px] text-slate-400">
                              批次级事件
                            </span>
                          )}
                        </td>
                        <td className="px-4 py-3">
                          <ResolutionStageBadge stage={stage} />
                        </td>
                        <td className="px-4 py-3">
                          <SyncStatusBadge status={event.status} />
                        </td>
                        <td className="hidden max-w-[260px] px-4 py-3 text-xs leading-5 text-slate-600 md:table-cell">
                          {event.reason ? formatUserFacingMessage(event.reason) : '—'}
                        </td>
                        <td className="hidden px-4 py-3 text-[11px] text-slate-500 whitespace-nowrap tabular-nums lg:table-cell">
                          <div className="font-medium text-slate-700">{formatModelName(event)}</div>
                          <div>
                            {formatDurationMs(event.latencyMs)} ·{' '}
                            {formatTokens(event.inputTokens, event.outputTokens)}
                          </div>
                        </td>
                        <td className="px-4 py-3 text-right">
                          {canRetry ? (
                            <button
                              type="button"
                              disabled={
                                event.canonicalTrackId !== null &&
                                retryingTrackIds.has(event.canonicalTrackId)
                              }
                              onClick={() => void handleRetryEvent(event)}
                              data-testid={`activity-retry-${event.id}`}
                              className="inline-flex items-center gap-1 rounded-md border border-slate-300 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-60"
                            >
                              {event.canonicalTrackId !== null &&
                              retryingTrackIds.has(event.canonicalTrackId) ? (
                                <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" />
                              ) : (
                                <RefreshCw className="h-3 w-3" aria-hidden="true" />
                              )}
                              <span>重试</span>
                            </button>
                          ) : (
                            <span className="text-xs text-slate-300">—</span>
                          )}
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
        )}

        <div className="flex items-center justify-between border-t border-slate-200 bg-slate-50/60 px-4 py-2.5 text-xs text-slate-500">
          <span className="tabular-nums">
            第 {currentPage} / {totalPages} 页 · 共 {total.toLocaleString('zh-CN')} 条
          </span>
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              disabled={offset === 0 || loading}
              onClick={() => setOffset((prev) => Math.max(0, prev - PAGE_SIZE))}
              data-testid="activity-prev-page"
              className="inline-flex items-center gap-1 rounded border border-slate-200 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-45"
            >
              <ChevronLeft className="h-3.5 w-3.5" aria-hidden="true" />
              <span>上一页</span>
            </button>
            <button
              type="button"
              disabled={offset + PAGE_SIZE >= total || loading}
              onClick={() => setOffset((prev) => prev + PAGE_SIZE)}
              data-testid="activity-next-page"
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
