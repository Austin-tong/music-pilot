import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import {
  Clock,
  Disc3,
  Link2,
  Loader2,
  RefreshCw,
  Repeat2,
  Sparkles,
  X
} from 'lucide-react';
import {
  ApiError,
  fetchTrackDetail,
  rebindTrack,
  retryTrack,
  type PlatformId,
  type TrackDetail
} from '../lib/api';
import {
  formatDateTime,
  formatDurationMs,
  formatModelName,
  formatTokens,
  formatUserFacingMessage,
  PLATFORM_LABELS,
  resolveDisplayStage
} from '../lib/labels';
import { PlatformPill, ResolutionStageBadge, SyncStatusBadge, VariantBadge } from './Badges';

interface TrackDetailDrawerProps {
  trackId: string | null;
  onClose: () => void;
  onMutated: () => void;
  onNotify: (tone: 'success' | 'error' | 'info', text: string) => void;
}

const TARGET_PLATFORM_OPTIONS: PlatformId[] = ['apple_music', 'spotify'];

export function TrackDetailDrawer({
  trackId,
  onClose,
  onMutated,
  onNotify
}: TrackDetailDrawerProps) {
  const [detail, setDetail] = useState<TrackDetail | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [retrying, setRetrying] = useState(false);
  const [showRebindForm, setShowRebindForm] = useState(false);
  const [rebindPlatform, setRebindPlatform] = useState<PlatformId>('apple_music');
  const [rebindCatalogId, setRebindCatalogId] = useState('');
  const [rebindReason, setRebindReason] = useState('');
  const [submittingRebind, setSubmittingRebind] = useState(false);
  const [rebindError, setRebindError] = useState<string | null>(null);
  const requestSeqRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);

  const loadDetail = useCallback(async (id: string) => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    const seq = ++requestSeqRef.current;

    setLoading(true);
    setError(null);
    try {
      const data = await fetchTrackDetail(id, controller.signal);
      if (seq !== requestSeqRef.current || controller.signal.aborted) {
        return;
      }
      setDetail(data);
      const defaultPlatform = data.targetItems[0]?.platform ?? 'apple_music';
      setRebindPlatform(defaultPlatform);
    } catch (err) {
      if (
        seq !== requestSeqRef.current ||
        controller.signal.aborted ||
        (err instanceof DOMException && err.name === 'AbortError')
      ) {
        return;
      }
      setError(
        formatUserFacingMessage(err instanceof ApiError ? err.message : '加载曲目详情失败')
      );
    } finally {
      if (seq === requestSeqRef.current && !controller.signal.aborted) {
        setLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    abortRef.current?.abort();
    requestSeqRef.current += 1;
    setDetail(null);
    setError(null);
    setShowRebindForm(false);
    setRebindPlatform('apple_music');
    setRebindCatalogId('');
    setRebindReason('');
    setRebindError(null);

    if (!trackId) {
      setLoading(false);
      return;
    }

    void loadDetail(trackId);
    return () => {
      abortRef.current?.abort();
    };
  }, [trackId, loadDetail]);

  useEffect(() => {
    if (!trackId) {
      return;
    }
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [trackId, onClose]);

  if (!trackId) {
    return null;
  }

  // 严格保证渲染和操作仅针对当前选中的 trackId，避免任何竞态旧数据残留
  const activeDetail = detail && detail.canonical.id === trackId ? detail : null;
  const defaultTargetPlatform: PlatformId = activeDetail?.targetItems[0]?.platform ?? 'apple_music';

  const handleRetry = async () => {
    if (!activeDetail) {
      return;
    }
    const currentTrackId = activeDetail.canonical.id;
    const currentTitle = activeDetail.canonical.title;
    setRetrying(true);
    try {
      await retryTrack(currentTrackId, {
        targetPlatform: defaultTargetPlatform,
        allowAgentFallback: true
      });
      onNotify('success', `已触发「${currentTitle}」重新匹配`);
      await loadDetail(currentTrackId);
      onMutated();
    } catch (err) {
      onNotify(
        'error',
        formatUserFacingMessage(err instanceof ApiError ? err.message : '重新匹配失败')
      );
    } finally {
      setRetrying(false);
    }
  };

  const handleRebindSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!activeDetail) {
      return;
    }
    const catalogId = rebindCatalogId.trim();
    if (!catalogId) {
      setRebindError('请输入目标平台曲目 ID');
      return;
    }
    const currentTrackId = activeDetail.canonical.id;
    const currentTitle = activeDetail.canonical.title;
    setSubmittingRebind(true);
    setRebindError(null);
    try {
      const outcome = await rebindTrack(currentTrackId, {
        targetPlatform: rebindPlatform,
        targetCatalogId: catalogId,
        rawTitle: activeDetail.canonical.title,
        rawArtist: activeDetail.canonical.artist,
        rawAlbum: activeDetail.canonical.album,
        matchReason: rebindReason.trim() || '控制台手动换绑目标曲目'
      });

      if (outcome.status && outcome.status !== 'synced') {
        const failureMsg = formatUserFacingMessage(
          outcome.reason?.trim() || '目标平台写入失败，请稍后重试'
        );
        setRebindError(failureMsg);
        onNotify('error', failureMsg);
        return;
      }

      const resolvedCatalogId = outcome.targetCatalogTrackId ?? catalogId;
      onNotify(
        'success',
        `已将「${currentTitle}」手动换绑到 ${PLATFORM_LABELS[rebindPlatform]} (${resolvedCatalogId})`
      );
      setShowRebindForm(false);
      setRebindPlatform(defaultTargetPlatform);
      setRebindCatalogId('');
      setRebindReason('');
      await loadDetail(currentTrackId);
      onMutated();
    } catch (err) {
      const msg = formatUserFacingMessage(err instanceof ApiError ? err.message : '手动换绑失败');
      setRebindError(msg);
      onNotify('error', msg);
    } finally {
      setSubmittingRebind(false);
    }
  };

  const latestEvent = activeDetail?.recentEvents[0] ?? null;

  return (
    <div
      className="fixed inset-0 z-40 flex justify-end bg-slate-900/25"
      onClick={onClose}
      role="presentation"
    >
      <aside
        role="dialog"
        aria-modal="true"
        aria-label="曲目详情与纠偏"
        data-testid="track-detail-drawer"
        className="flex h-full w-full max-w-[520px] flex-col border-l border-slate-200 bg-white shadow-xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-start justify-between border-b border-slate-200 px-6 py-4">
          <div className="min-w-0 pr-4">
            <p className="text-xs font-medium text-slate-500">权威曲目资产详情</p>
            <h2 className="mt-1 truncate text-lg font-semibold text-slate-900">
              {activeDetail?.canonical.title ?? '加载中…'}
            </h2>
            {activeDetail && (
              <p className="mt-0.5 truncate text-sm text-slate-600">
                {activeDetail.canonical.artist}
                {activeDetail.canonical.album ? ` · ${activeDetail.canonical.album}` : ''}
              </p>
            )}
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="关闭详情抽屉"
            data-testid="drawer-close-button"
            className="rounded-md p-1.5 text-slate-400 hover:bg-slate-100 hover:text-slate-700"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>

        <div className="flex-1 overflow-y-auto px-6 py-5">
          {loading && !activeDetail && (
            <div className="flex items-center justify-center gap-2 py-16 text-sm text-slate-500">
              <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
              <span>正在读取曲目详情…</span>
            </div>
          )}

          {error && (
            <div className="rounded-lg border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-800">
              {error}
            </div>
          )}

          {activeDetail && (
            <div className="space-y-6">
              {/* 权威资产元数据 */}
              <section className="rounded-lg border border-slate-200 bg-slate-50/70 p-4">
                <div className="flex flex-wrap items-center gap-2">
                  <VariantBadge kind={activeDetail.canonical.variantKind} />
                  {activeDetail.targetItems[0] && (
                    <SyncStatusBadge status={activeDetail.targetItems[0].syncStatus} />
                  )}
                  {activeDetail.canonical.releaseYear && (
                    <span className="text-xs text-slate-500 tabular-nums">
                      {activeDetail.canonical.releaseYear} 年发行
                    </span>
                  )}
                </div>
                <dl className="mt-3 grid grid-cols-1 gap-2 text-xs sm:grid-cols-2">
                  <div>
                    <dt className="text-slate-500">标准资产 ID（ISRC）</dt>
                    <dd className="mt-0.5 font-mono text-slate-900 tabular-nums">
                      {activeDetail.canonical.isrc ?? '待补齐'}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-slate-500">库内 ID</dt>
                    <dd
                      className="mt-0.5 truncate font-mono text-slate-700"
                      title={activeDetail.canonical.id}
                    >
                      {activeDetail.canonical.id}
                    </dd>
                  </div>
                </dl>
              </section>

              {/* 低摩擦操作区 */}
              <section className="space-y-3">
                <div className="flex flex-wrap items-center gap-2.5">
                  <button
                    type="button"
                    onClick={() => void handleRetry()}
                    disabled={retrying}
                    data-testid="drawer-retry-button"
                    className="inline-flex items-center gap-1.5 rounded-md border border-slate-300 bg-white px-3 py-1.5 text-sm font-medium text-slate-800 shadow-2xs transition-colors hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-60"
                  >
                    {retrying ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                    ) : (
                      <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
                    )}
                    <span>重新匹配 / 重试</span>
                  </button>

                  <button
                    type="button"
                    onClick={() => {
                      setShowRebindForm((prev) => {
                        if (prev) {
                          setRebindPlatform(defaultTargetPlatform);
                        }
                        return !prev;
                      });
                      setRebindError(null);
                    }}
                    data-testid="drawer-rebind-toggle"
                    aria-expanded={showRebindForm}
                    className="inline-flex items-center gap-1.5 rounded-md bg-[#0A58CA] px-3 py-1.5 text-sm font-medium text-white shadow-2xs transition-colors hover:bg-[#084298]"
                  >
                    <Repeat2 className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>手动换绑目标曲目</span>
                  </button>
                </div>

                {showRebindForm && (
                  <form
                    onSubmit={(e) => void handleRebindSubmit(e)}
                    data-testid="drawer-rebind-form"
                    className="space-y-3 rounded-lg border border-blue-200 bg-blue-50/40 p-4"
                  >
                    <div>
                      <label
                        htmlFor="rebind-platform"
                        className="block text-xs font-medium text-slate-700"
                      >
                        目标平台
                      </label>
                      <select
                        id="rebind-platform"
                        value={rebindPlatform}
                        onChange={(e) => setRebindPlatform(e.target.value as PlatformId)}
                        data-testid="rebind-platform-select"
                        className="mt-1 block w-full rounded-md border border-slate-300 bg-white px-3 py-1.5 text-sm text-slate-900 focus:border-[#0A58CA] focus:ring-2 focus:ring-blue-100 focus:outline-none"
                      >
                        {TARGET_PLATFORM_OPTIONS.map((platform) => (
                          <option key={platform} value={platform}>
                            {PLATFORM_LABELS[platform]}
                          </option>
                        ))}
                      </select>
                    </div>

                    <div>
                      <label
                        htmlFor="rebind-catalog-id"
                        className="block text-xs font-medium text-slate-700"
                      >
                        目标曲目 ID
                      </label>
                      <input
                        id="rebind-catalog-id"
                        type="text"
                        value={rebindCatalogId}
                        onChange={(e) => setRebindCatalogId(e.target.value)}
                        placeholder="例如：1440857781"
                        data-testid="rebind-catalog-id-input"
                        className="mt-1 block w-full rounded-md border border-slate-300 bg-white px-3 py-1.5 font-mono text-sm text-slate-900 placeholder:font-sans placeholder:text-slate-400 focus:border-[#0A58CA] focus:ring-2 focus:ring-blue-100 focus:outline-none"
                      />
                    </div>

                    <div>
                      <label
                        htmlFor="rebind-reason"
                        className="block text-xs font-medium text-slate-700"
                      >
                        备注说明（可选）
                      </label>
                      <input
                        id="rebind-reason"
                        type="text"
                        value={rebindReason}
                        onChange={(e) => setRebindReason(e.target.value)}
                        placeholder="例如：更换为官方母带重制版"
                        className="mt-1 block w-full rounded-md border border-slate-300 bg-white px-3 py-1.5 text-sm text-slate-900 placeholder:text-slate-400 focus:border-[#0A58CA] focus:ring-2 focus:ring-blue-100 focus:outline-none"
                      />
                    </div>

                    {rebindError && (
                      <p className="text-xs text-rose-700" role="alert">
                        {rebindError}
                      </p>
                    )}

                    <div className="flex items-center justify-end gap-2 pt-1">
                      <button
                        type="button"
                        onClick={() => {
                          setShowRebindForm(false);
                          setRebindPlatform(defaultTargetPlatform);
                          setRebindError(null);
                        }}
                        className="rounded-md px-3 py-1.5 text-xs font-medium text-slate-600 hover:bg-slate-200/70"
                      >
                        取消
                      </button>
                      <button
                        type="submit"
                        disabled={submittingRebind}
                        data-testid="rebind-submit-button"
                        className="inline-flex items-center gap-1.5 rounded-md bg-[#0A58CA] px-3 py-1.5 text-xs font-medium text-white hover:bg-[#084298] disabled:opacity-60"
                      >
                        {submittingRebind && (
                          <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" />
                        )}
                        <span>确认换绑</span>
                      </button>
                    </div>
                  </form>
                )}
              </section>

              {/* 来源平台记录 */}
              <section>
                <h3 className="flex items-center gap-1.5 text-xs font-semibold tracking-wide text-slate-500">
                  <Link2 className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>来源平台记录（{activeDetail.sourceItems.length}）</span>
                </h3>
                {activeDetail.sourceItems.length === 0 ? (
                  <p className="mt-2 rounded-lg border border-dashed border-slate-200 px-3 py-3 text-xs text-slate-500">
                    暂无来源记录
                  </p>
                ) : (
                  <ul className="mt-2 space-y-2">
                    {activeDetail.sourceItems.map((item) => (
                      <li
                        key={item.id}
                        className="rounded-lg border border-slate-200 bg-white px-3.5 py-2.5"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <PlatformPill platform={item.platform} />
                          <VariantBadge kind={item.variantKind} />
                        </div>
                        <p className="mt-2 text-sm font-medium text-slate-900">{item.rawTitle}</p>
                        <p className="text-xs text-slate-500">
                          {item.rawArtist}
                          {item.rawAlbum ? ` · ${item.rawAlbum}` : ''}
                        </p>
                        <p className="mt-1 font-mono text-[11px] text-slate-400">
                          ID: {item.platformTrackId}
                        </p>
                      </li>
                    ))}
                  </ul>
                )}
              </section>

              {/* 目标平台投递记录 */}
              <section>
                <h3 className="flex items-center gap-1.5 text-xs font-semibold tracking-wide text-slate-500">
                  <Disc3 className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>目标平台投递（{activeDetail.targetItems.length}）</span>
                </h3>
                {activeDetail.targetItems.length === 0 ? (
                  <p className="mt-2 rounded-lg border border-dashed border-slate-200 px-3 py-3 text-xs text-slate-500">
                    尚未产生目标平台投递记录
                  </p>
                ) : (
                  <ul className="mt-2 space-y-2">
                    {activeDetail.targetItems.map((item) => (
                      <li
                        key={item.id}
                        className="rounded-lg border border-slate-200 bg-white px-3.5 py-2.5"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <PlatformPill platform={item.platform} />
                          <SyncStatusBadge status={item.syncStatus} />
                        </div>
                        <p className="mt-2 text-sm font-medium text-slate-900">{item.rawTitle}</p>
                        <p className="text-xs text-slate-500">
                          {item.rawArtist}
                          {item.rawAlbum ? ` · ${item.rawAlbum}` : ''}
                        </p>
                        <p className="mt-1 font-mono text-[11px] text-slate-400">
                          目标 ID: {item.platformTrackId}
                        </p>
                        {item.matchReason && (
                          <div className="mt-2 rounded-md bg-slate-50 px-2.5 py-1.5 text-xs text-slate-700">
                            <span className="font-medium text-slate-900">匹配理由：</span>
                            {formatUserFacingMessage(item.matchReason)}
                          </div>
                        )}
                      </li>
                    ))}
                  </ul>
                )}
              </section>

              {/* 最近解析轨迹 */}
              <section>
                <h3 className="flex items-center gap-1.5 text-xs font-semibold tracking-wide text-slate-500">
                  <Sparkles className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>最近解析轨迹与消耗</span>
                </h3>
                {!latestEvent ? (
                  <p className="mt-2 rounded-lg border border-dashed border-slate-200 px-3 py-3 text-xs text-slate-500">
                    暂无解析事件
                  </p>
                ) : (
                  <ul className="mt-2 space-y-2">
                    {activeDetail.recentEvents.slice(0, 5).map((event) => {
                      const stage = resolveDisplayStage(event.resolutionStage, event.reason);
                      return (
                        <li
                          key={event.id}
                          className="rounded-lg border border-slate-200 bg-white px-3.5 py-2.5 text-xs"
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="flex items-center gap-1.5">
                              <ResolutionStageBadge stage={stage} />
                              <SyncStatusBadge status={event.status} />
                            </div>
                            <span className="inline-flex items-center gap-1 text-slate-400 tabular-nums">
                              <Clock className="h-3 w-3" aria-hidden="true" />
                              {formatDateTime(event.createdAt)}
                            </span>
                          </div>
                          {event.reason && (
                            <p className="mt-1.5 leading-5 text-slate-700">
                              {formatUserFacingMessage(event.reason)}
                            </p>
                          )}
                          <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-slate-500 tabular-nums">
                            <span>模型：{formatModelName(event)}</span>
                            <span>耗时：{formatDurationMs(event.latencyMs)}</span>
                            <span>消耗：{formatTokens(event.inputTokens, event.outputTokens)}</span>
                          </div>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </section>
            </div>
          )}
        </div>
      </aside>
    </div>
  );
}
