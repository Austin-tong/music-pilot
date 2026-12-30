import { StatusBadge } from '../components/StatusBadge';
import {
  formatPlatformName,
  formatStageLabel,
  isAttentionStatus,
  sanitizeErrorMessage
} from '../lib/copy';
import { formatEventMeta } from '../lib/format';
import type { SyncEvent, TargetPlatformId } from '../lib/types';

interface ActivityViewProps {
  events: SyncEvent[];
  loading: boolean;
  trackTitles: Record<string, string>;
  onRetryTrack: (trackId: string, targetPlatform?: TargetPlatformId) => void;
  onOpenRebind: (trackId: string, targetPlatform?: TargetPlatformId) => void;
}

export function ActivityView({
  events,
  loading,
  trackTitles,
  onRetryTrack,
  onOpenRebind
}: ActivityViewProps) {
  return (
    <section>
      <div className="page-head">
        <h1 className="page-title">同步动态</h1>
        <div className="page-subtitle">记录每次自动匹配与写入结果</div>
      </div>

      {loading && events.length === 0 ? (
        <div className="empty-state">正在加载同步动态...</div>
      ) : events.length === 0 ? (
        <div className="empty-state">暂无同步动态，触发一次同步后会显示在这里</div>
      ) : (
        <div className="stack">
          {events.map((ev) => {
            const stageLabel = formatStageLabel(ev.resolutionStage, ev.reason);
            const targetName = ev.targetPlatform ? formatPlatformName(ev.targetPlatform) : '目标曲库';
            const sourceName = formatPlatformName(ev.sourcePlatform);
            const title =
              ev.trackTitle?.trim() ||
              ev.title?.trim() ||
              ev.canonicalTrack?.title?.trim() ||
              (ev.canonicalTrackId ? trackTitles[ev.canonicalTrackId]?.trim() : undefined) ||
              '同步曲目';
            const detail = sanitizeErrorMessage(ev.reason, '已完成同步处理');
            const showActions = Boolean(ev.canonicalTrackId) && isAttentionStatus(ev.status);

            return (
              <article key={ev.id} className="glass card">
                <div
                  style={{
                    display: 'flex',
                    justifyContent: 'space-between',
                    alignItems: 'center',
                    gap: 8,
                    marginBottom: 4
                  }}
                >
                  <div
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: 7,
                      minWidth: 0
                    }}
                  >
                    <strong
                      style={{
                        fontSize: 13.5,
                        whiteSpace: 'nowrap',
                        overflow: 'hidden',
                        textOverflow: 'ellipsis'
                      }}
                    >
                      {title}
                    </strong>
                    <span className="stage-tag">{stageLabel}</span>
                  </div>
                  <StatusBadge status={ev.status} />
                </div>

                <div
                  style={{
                    fontSize: 12,
                    color: 'var(--mp-fg-secondary)',
                    marginBottom: 7
                  }}
                >
                  {sourceName} → {targetName} · {detail}
                </div>

                <div
                  style={{
                    display: 'flex',
                    justifyContent: 'space-between',
                    alignItems: 'center',
                    gap: 8,
                    flexWrap: 'wrap'
                  }}
                >
                  <span
                    className="mono"
                    style={{ fontSize: 10.5, color: 'var(--mp-fg-muted)' }}
                  >
                    {formatEventMeta(ev)}
                  </span>

                  {showActions && ev.canonicalTrackId ? (
                    <div style={{ display: 'flex', gap: 6 }}>
                      <button
                        type="button"
                        className="btn-pri btn-sm"
                        onClick={() =>
                          onRetryTrack(
                            ev.canonicalTrackId!,
                            ev.targetPlatform === 'spotify' || ev.targetPlatform === 'apple_music'
                              ? ev.targetPlatform
                              : undefined
                          )
                        }
                      >
                        让 AI 重试
                      </button>
                      <button
                        type="button"
                        className="btn-sec btn-sm"
                        onClick={() =>
                          onOpenRebind(
                            ev.canonicalTrackId!,
                            ev.targetPlatform === 'spotify' || ev.targetPlatform === 'apple_music'
                              ? ev.targetPlatform
                              : undefined
                          )
                        }
                      >
                        挑一首替代
                      </button>
                    </div>
                  ) : null}
                </div>
              </article>
            );
          })}
        </div>
      )}
    </section>
  );
}
