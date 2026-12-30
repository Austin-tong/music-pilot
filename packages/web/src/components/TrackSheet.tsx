import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiError, type MusicPilotApi } from '../lib/api';
import {
  formatPlatformName,
  formatStageLabel,
  formatVariantLabel,
  isAttentionStatus,
  sanitizeErrorMessage,
  TARGET_PLATFORMS,
  toTargetPlatformAlias
} from '../lib/copy';
import { buildTargetSearchUrl, formatRelativeTime } from '../lib/format';
import type {
  SyncStatus,
  TargetPlatformId,
  TargetSearchCandidate,
  TrackDetail
} from '../lib/types';
import { CoverArt } from './CoverArt';
import { CloseIcon, ExternalIcon } from './Icons';
import { StatusBadge } from './StatusBadge';

interface TrackSheetProps {
  api: MusicPilotApi;
  trackId: string | null;
  detail: TrackDetail | null;
  loading: boolean;
  error: string | null;
  connectedTargets?: TargetPlatformId[];
  initialOpenRebind?: boolean;
  initialRebindTarget?: TargetPlatformId;
  onClose: () => void;
  onRetry: (trackId: string, targetPlatform: TargetPlatformId) => Promise<void>;
  onRebind: (
    trackId: string,
    candidate: TargetSearchCandidate,
    targetPlatform: TargetPlatformId
  ) => Promise<boolean>;
}

function getAggregateStatus(detail: TrackDetail): SyncStatus {
  if (detail.targetItems.some((item) => item.syncStatus === 'synced')) return 'synced';
  if (detail.targetItems.some((item) => item.syncStatus === 'failed')) return 'failed';
  if (detail.targetItems.some((item) => item.syncStatus === 'unavailable')) return 'unavailable';
  if (detail.sourceItems.some((item) => item.syncStatus === 'unavailable')) return 'unavailable';
  if (detail.sourceItems.some((item) => item.syncStatus === 'failed')) return 'failed';
  if (detail.sourceItems.some((item) => item.syncStatus === 'suppressed')) return 'suppressed';
  return 'pending';
}

export function TrackSheet({
  api,
  trackId,
  detail,
  loading,
  error,
  connectedTargets = ['apple_music'],
  initialOpenRebind = false,
  initialRebindTarget,
  onClose,
  onRetry,
  onRebind
}: TrackSheetProps) {
  const effectiveTargets: TargetPlatformId[] =
    connectedTargets.length > 0 ? connectedTargets : ['apple_music'];
  const isMultiTarget = effectiveTargets.length >= 2;
  const defaultSingleTarget: TargetPlatformId = initialRebindTarget ?? effectiveTargets[0] ?? 'apple_music';

  const [accOpen, setAccOpen] = useState(false);
  const [rebindOpen, setRebindOpen] = useState(false);
  const [rebindTarget, setRebindTarget] = useState<TargetPlatformId>(defaultSingleTarget);
  const [rebindQuery, setRebindQuery] = useState('');
  const [candidates, setCandidates] = useState<TargetSearchCandidate[]>([]);
  const [searchLoading, setSearchLoading] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [actionBusy, setActionBusy] = useState(false);
  const [rebindingCandidateId, setRebindingCandidateId] = useState<string | null>(null);
  const [rebindError, setRebindError] = useState<string | null>(null);

  const searchReqIdRef = useRef(0);
  const searchAbortRef = useRef<AbortController | null>(null);
  const isComposingRef = useRef(false);
  const prevTrackIdRef = useRef<string | null>(null);

  const runCandidateSearch = useCallback(
    async (query: string, targetPlatform: TargetPlatformId) => {
      const trimmed = query.trim();
      searchAbortRef.current?.abort();
      if (!trimmed) {
        setCandidates([]);
        setSearchError(null);
        setSearchLoading(false);
        return;
      }

      const reqId = ++searchReqIdRef.current;
      const controller = new AbortController();
      searchAbortRef.current = controller;
      setSearchLoading(true);
      setSearchError(null);
      const targetName = formatPlatformName(targetPlatform);

      try {
        const res = await api.searchTargetCatalog(
          toTargetPlatformAlias(targetPlatform),
          trimmed,
          10,
          controller.signal
        );
        if (reqId !== searchReqIdRef.current) {
          return;
        }
        setCandidates(res.items);
      } catch (err) {
        if (err instanceof DOMException && err.name === 'AbortError') {
          return;
        }
        if (reqId !== searchReqIdRef.current) {
          return;
        }
        setCandidates([]);
        setSearchError(
          err instanceof ApiError
            ? sanitizeErrorMessage(err.message, `搜索 ${targetName} 曲库失败`)
            : `搜索 ${targetName} 曲库失败，请稍后重试`
        );
      } finally {
        if (reqId === searchReqIdRef.current) {
          setSearchLoading(false);
        }
      }
    },
    [api]
  );

  // 每次打开新曲目时重置折叠与换绑状态（仅失败/暂无正版自动展开）
  useEffect(() => {
    if (!trackId) {
      prevTrackIdRef.current = null;
      searchAbortRef.current?.abort();
      return;
    }
    if (prevTrackIdRef.current !== trackId) {
      prevTrackIdRef.current = trackId;
      setAccOpen(initialOpenRebind);
      setRebindOpen(initialOpenRebind);
      setRebindTarget(defaultSingleTarget);
      setRebindQuery('');
      setCandidates([]);
      setSearchError(null);
      setActionBusy(false);
      setRebindingCandidateId(null);
      setRebindError(null);
    }
  }, [trackId, initialOpenRebind, defaultSingleTarget]);

  // 详情 Sheet 打开时监听 Escape 键自动关闭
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
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [trackId, onClose]);

  useEffect(() => {
    if (!detail || prevTrackIdRef.current !== detail.canonical.id) {
      return;
    }
    const status = getAggregateStatus(detail);
    if (initialOpenRebind) {
      setAccOpen(true);
      setRebindOpen(true);
      const nextTarget = initialRebindTarget ?? effectiveTargets[0] ?? 'apple_music';
      setRebindTarget(nextTarget);
      const defaultQ = `${detail.canonical.title} ${detail.canonical.artist}`.trim();
      setRebindQuery(defaultQ);
      void runCandidateSearch(defaultQ, nextTarget);
    } else if (isAttentionStatus(status)) {
      setAccOpen(true);
    }
  }, [detail, initialOpenRebind, initialRebindTarget, runCandidateSearch]);

  useEffect(() => {
    return () => {
      searchAbortRef.current?.abort();
    };
  }, []);

  if (!trackId) {
    return null;
  }

  const openRebindForTarget = (targetPlatform: TargetPlatformId) => {
    setAccOpen(true);
    setRebindOpen(true);
    setRebindTarget(targetPlatform);
    setRebindError(null);
    if (detail) {
      const q = rebindQuery.trim() || `${detail.canonical.title} ${detail.canonical.artist}`.trim();
      setRebindQuery(q);
      void runCandidateSearch(q, targetPlatform);
    }
  };

  const handleToggleRebind = () => {
    const next = !rebindOpen;
    setRebindOpen(next);
    setRebindError(null);
    if (next && detail) {
      const nextTarget = effectiveTargets[0] ?? 'apple_music';
      setRebindTarget(nextTarget);
      const q = rebindQuery.trim() || `${detail.canonical.title} ${detail.canonical.artist}`.trim();
      setRebindQuery(q);
      void runCandidateSearch(q, nextTarget);
    }
  };

  const handleRetryClick = async (targetPlatform: TargetPlatformId = defaultSingleTarget) => {
    if (!detail || actionBusy) return;
    setActionBusy(true);
    try {
      await onRetry(detail.canonical.id, targetPlatform);
    } finally {
      setActionBusy(false);
    }
  };

  const handlePickCandidate = async (candidate: TargetSearchCandidate) => {
    if (!detail || actionBusy) return;
    const targetName = formatPlatformName(rebindTarget);
    setActionBusy(true);
    setRebindingCandidateId(candidate.platformTrackId);
    setRebindError(null);
    try {
      const ok = await onRebind(detail.canonical.id, candidate, rebindTarget);
      if (ok) {
        setRebindOpen(false);
        setRebindError(null);
      } else {
        setRebindError(`未能写入 ${targetName}，请换一首或稍后重试`);
      }
    } catch (err) {
      setRebindError(
        err instanceof ApiError
          ? sanitizeErrorMessage(err.message, `写入 ${targetName} 失败，请重试`)
          : `写入 ${targetName} 失败，请换一首或稍后重试`
      );
    } finally {
      setActionBusy(false);
      setRebindingCandidateId(null);
    }
  };

  const status = detail ? getAggregateStatus(detail) : 'pending';
  const latestEvent = detail?.recentEvents[0];
  const stageLabel = latestEvent
    ? formatStageLabel(latestEvent.resolutionStage, latestEvent.reason)
    : '精确直配';
  const variantLabel = detail ? formatVariantLabel(detail.canonical.variantKind) : null;
  const singleTargetPlatform: TargetPlatformId = effectiveTargets[0] ?? 'apple_music';
  const singleTargetItem = detail?.targetItems.find((item) => item.platform === singleTargetPlatform);
  const singleTargetName = formatPlatformName(singleTargetPlatform);
  const openUrl = detail
    ? singleTargetItem?.rawUrl ??
      buildTargetSearchUrl(singleTargetPlatform, detail.canonical.title, detail.canonical.artist)
    : '#';
  const rebindTargetName = formatPlatformName(rebindTarget);
  const orderedMultiTargets = TARGET_PLATFORMS.filter((t) => effectiveTargets.includes(t));

  return (
    <div
      className="sheet-bg"
      role="dialog"
      aria-modal="true"
      aria-label="歌曲详情"
      onClick={onClose}
    >
      <div className="sheet glass" onClick={(event) => event.stopPropagation()}>
        <div className="sheet-handle" />

        {loading && !detail ? (
          <div className="empty-state">正在读取歌曲详情...</div>
        ) : error && !detail ? (
          <div>
            <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
              <button type="button" className="close-btn" onClick={onClose} aria-label="关闭">
                <CloseIcon />
              </button>
            </div>
            <div className="inline-error">{sanitizeErrorMessage(error, '未能加载歌曲详情')}</div>
          </div>
        ) : detail ? (
          <>
            <div style={{ display: 'flex', alignItems: 'center', gap: 13, marginBottom: 14 }}>
              <CoverArt src={detail.canonical.artworkUrl} alt={detail.canonical.title} size="sheet" />
              <div style={{ flex: 1, minWidth: 0 }}>
                <div
                  style={{
                    fontSize: 17,
                    fontWeight: 700,
                    letterSpacing: '-0.015em',
                    color: 'var(--mp-fg-primary)'
                  }}
                >
                  {detail.canonical.title}
                </div>
                <div style={{ fontSize: 12, color: 'var(--mp-fg-muted)', marginTop: 2 }}>
                  {detail.canonical.artist}
                  {detail.canonical.album ? ` · 《${detail.canonical.album}》` : ''}
                  {detail.canonical.releaseYear ? ` (${detail.canonical.releaseYear})` : ''}
                </div>
                {variantLabel ? (
                  <span className="variant-tag" style={{ display: 'inline-block', marginTop: 4 }}>
                    {variantLabel}
                  </span>
                ) : null}
              </div>
              <button type="button" className="close-btn" onClick={onClose} aria-label="关闭">
                <CloseIcon />
              </button>
            </div>

            {isMultiTarget ? (
              <div className="target-status-list" aria-label="目标曲库状态">
                {orderedMultiTargets.map((targetPlatform) => {
                  const targetItem = detail.targetItems.find((item) => item.platform === targetPlatform);
                  const latestTargetEvent = !targetItem
                    ? detail.recentEvents
                        .filter((ev) => ev.targetPlatform === targetPlatform)
                        .sort((a, b) => b.createdAt - a.createdAt)[0]
                    : undefined;
                  const rowStatus: SyncStatus =
                    targetItem?.syncStatus ?? latestTargetEvent?.status ?? 'pending';
                  const rowUrl =
                    targetItem?.rawUrl ??
                    buildTargetSearchUrl(targetPlatform, detail.canonical.title, detail.canonical.artist);
                  const rowNeedsAttention = isAttentionStatus(rowStatus);
                  return (
                    <div key={targetPlatform} className="target-status-row">
                      <div className="target-status-left">
                        <span className="target-status-name">{formatPlatformName(targetPlatform)}</span>
                        <StatusBadge status={rowStatus} />
                      </div>
                      <div className="target-status-right">
                        {rowNeedsAttention ? (
                          <>
                            <button
                              type="button"
                              className="btn-pri btn-sm"
                              disabled={actionBusy}
                              onClick={() => void handleRetryClick(targetPlatform)}
                            >
                              重试
                            </button>
                            <button
                              type="button"
                              className="btn-sec btn-sm"
                              disabled={actionBusy}
                              onClick={() => openRebindForTarget(targetPlatform)}
                            >
                              挑替代
                            </button>
                          </>
                        ) : (
                          <a
                            className="btn-sec btn-sm"
                            href={rowUrl}
                            target="_blank"
                            rel="noopener noreferrer"
                          >
                            <span>打开 ↗</span>
                          </a>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            ) : (
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 8,
                  flexWrap: 'wrap'
                }}
              >
                <StatusBadge status={status} />
                <a
                  className="btn-pri btn-pri-main"
                  href={openUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  <ExternalIcon />
                  <span>在 {singleTargetName} 打开</span>
                </a>
              </div>
            )}

            <div className="acc-box">
              <button
                type="button"
                className="acc-head"
                onClick={() => setAccOpen((prev) => !prev)}
                aria-expanded={accOpen}
              >
                <span>
                  同步与归属详情（来自 {detail.sourceItems.length} 条点赞 · {stageLabel}）
                </span>
                <span style={{ color: 'var(--mp-fg-muted)', flexShrink: 0 }}>
                  {accOpen ? '收起 ▴' : '展开 ▾'}
                </span>
              </button>

              {accOpen ? (
                <div className="acc-body">
                  {detail.canonical.isrc ? (
                    <div
                      style={{
                        display: 'flex',
                        justifyContent: 'space-between',
                        padding: '6px 0',
                        borderBottom: '1px solid rgba(28,25,23,0.07)'
                      }}
                    >
                      <span style={{ color: 'var(--mp-fg-muted)' }}>正版曲目 ISRC</span>
                      <span className="mono" style={{ fontWeight: 500 }}>
                        {detail.canonical.isrc}
                      </span>
                    </div>
                  ) : null}

                  <div
                    style={{
                      padding: '8px 0',
                      borderBottom: '1px solid rgba(28,25,23,0.07)'
                    }}
                  >
                    <div
                      style={{
                        color: 'var(--mp-fg-muted)',
                        fontWeight: 600,
                        marginBottom: 6
                      }}
                    >
                      你的原始点赞来源
                    </div>
                    {detail.sourceItems.length === 0 ? (
                      <div style={{ fontSize: 11.5, color: 'var(--mp-fg-muted)' }}>
                        暂无关联来源记录
                      </div>
                    ) : (
                      detail.sourceItems.map((src) => (
                        <div key={src.id} className="src-card">
                          <div style={{ fontWeight: 600, fontSize: 12 }}>
                            {src.rawTitle}{' '}
                            <span style={{ fontWeight: 400, color: 'var(--mp-fg-muted)' }}>
                              · {formatPlatformName(src.platform)} (
                              {formatRelativeTime(src.createdAt)})
                            </span>
                          </div>
                          {src.matchReason ? (
                            <div
                              style={{
                                fontSize: 11.5,
                                color: 'var(--mp-fg-secondary)',
                                marginTop: 2
                              }}
                            >
                              {sanitizeErrorMessage(src.matchReason, '')}
                            </div>
                          ) : null}
                        </div>
                      ))
                    )}
                  </div>

                  {!isMultiTarget ? (
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, paddingTop: 10 }}>
                      <button
                        type="button"
                        className={status === 'failed' ? 'btn-pri btn-sm' : 'btn-sec btn-sm'}
                        disabled={actionBusy}
                        onClick={() => void handleRetryClick(singleTargetPlatform)}
                      >
                        {actionBusy ? '处理中...' : '让 AI 重试'}
                      </button>
                      <button
                        type="button"
                        className="btn-sec btn-sm"
                        disabled={actionBusy}
                        onClick={handleToggleRebind}
                      >
                        不对？挑一首替代
                      </button>
                    </div>
                  ) : null}

                  {rebindOpen ? (
                    <div
                      style={{
                        marginTop: 10,
                        paddingTop: 10,
                        borderTop: '1px dashed rgba(28,25,23,0.16)'
                      }}
                    >
                      {isMultiTarget ? (
                        <div className="target-rebind-banner" role="status">
                          <span>正在为 {rebindTargetName} 挑选替代曲目</span>
                        </div>
                      ) : null}
                      <div
                        style={{
                          fontSize: 11.5,
                          color: 'var(--mp-fg-secondary)',
                          marginBottom: 6
                        }}
                      >
                        以下是从 {rebindTargetName} 曲库搜出的相似备选，也可输入关键词重搜：
                      </div>
                      <form
                        onSubmit={(event) => {
                          event.preventDefault();
                          void runCandidateSearch(rebindQuery, rebindTarget);
                        }}
                        style={{ display: 'flex', gap: 6 }}
                      >
                        <input
                          type="text"
                          className="input-pill"
                          placeholder={`搜索 ${rebindTargetName} 曲名或歌手...`}
                          value={rebindQuery}
                          onCompositionStart={() => {
                            isComposingRef.current = true;
                          }}
                          onCompositionEnd={(event) => {
                            isComposingRef.current = false;
                            const value = event.currentTarget.value;
                            setRebindQuery(value);
                            void runCandidateSearch(value, rebindTarget);
                          }}
                          onChange={(event) => {
                            const value = event.target.value;
                            setRebindQuery(value);
                            if (!isComposingRef.current) {
                              void runCandidateSearch(value, rebindTarget);
                            }
                          }}
                        />
                        <button type="submit" className="btn-sec btn-sm" disabled={searchLoading}>
                          搜索
                        </button>
                      </form>

                      {rebindingCandidateId ? (
                        <div className="target-rebind-banner cand-status-banner" role="status" aria-live="polite">
                          <span>正在写入 {rebindTargetName}...</span>
                        </div>
                      ) : null}
                      {rebindError ? (
                        <div className="inline-error" role="alert">
                          {rebindError}
                        </div>
                      ) : null}
                      {searchLoading ? (
                        <div
                          style={{
                            fontSize: 11.5,
                            color: 'var(--mp-fg-muted)',
                            padding: '10px 2px'
                          }}
                        >
                          正在检索 {rebindTargetName} 正版曲库...
                        </div>
                      ) : searchError ? (
                        <div className="inline-error">{searchError}</div>
                      ) : candidates.length === 0 ? (
                        <div
                          style={{
                            fontSize: 11.5,
                            color: 'var(--mp-fg-muted)',
                            padding: '10px 2px'
                          }}
                        >
                          未搜到匹配候选，可换个关键词试试
                        </div>
                      ) : (
                        candidates.map((cand) => {
                          const isSubmittingThis = rebindingCandidateId === cand.platformTrackId;
                          return (
                            <div
                              key={cand.platformTrackId}
                              className={`cand-row${isSubmittingThis ? ' is-busy' : ''}`}
                            >
                              <CoverArt src={cand.artworkUrl} alt={cand.title} size="sm" />
                              <div style={{ flex: 1, minWidth: 0 }}>
                                <div
                                  style={{
                                    fontWeight: 600,
                                    fontSize: 12,
                                    whiteSpace: 'nowrap',
                                    overflow: 'hidden',
                                    textOverflow: 'ellipsis'
                                  }}
                                >
                                  {cand.title}
                                </div>
                                <div
                                  className="mono"
                                  style={{
                                    fontSize: 10.5,
                                    color: 'var(--mp-fg-muted)',
                                    whiteSpace: 'nowrap',
                                    overflow: 'hidden',
                                    textOverflow: 'ellipsis'
                                  }}
                                >
                                  {cand.artist}
                                  {cand.album ? ` · ${cand.album}` : ''}
                                  {cand.releaseYear ? ` · ${cand.releaseYear}` : ''}
                                  {cand.isrc ? ` · ${cand.isrc}` : ''}
                                </div>
                              </div>
                              <button
                                type="button"
                                className={`btn-pri btn-sm${isSubmittingThis ? ' cand-btn-busy' : ''}`}
                                disabled={actionBusy}
                                aria-busy={isSubmittingThis || undefined}
                                onClick={() => void handlePickCandidate(cand)}
                              >
                                {isSubmittingThis ? '同步中...' : '选这首'}
                              </button>
                            </div>
                          );
                        })
                      )}
                    </div>
                  ) : null}
                </div>
              ) : null}
            </div>
          </>
        ) : null}
      </div>
    </div>
  );
}
