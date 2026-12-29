import { useEffect, useRef } from 'react';
import { CoverArt } from '../components/CoverArt';
import { SearchIcon } from '../components/Icons';
import { QuietListStatus } from '../components/StatusBadge';
import { formatVariantLabel } from '../lib/copy';
import type { TrackSummary } from '../lib/types';

export type VaultFilter = 'all' | 'attention';

interface VaultViewProps {
  tracks: TrackSummary[];
  recentTracks: TrackSummary[];
  total: number;
  attentionCount: number;
  loading: boolean;
  loadingMore: boolean;
  hasMore: boolean;
  searchInput: string;
  filter: VaultFilter;
  onSearchInputChange: (value: string, immediate?: boolean) => void;
  onClearSearch: () => void;
  onFilterChange: (filter: VaultFilter) => void;
  onSelectTrack: (trackId: string) => void;
  onLoadMore: () => void;
}

export function VaultView({
  tracks,
  recentTracks,
  total,
  attentionCount,
  loading,
  loadingMore,
  hasMore,
  searchInput,
  filter,
  onSearchInputChange,
  onClearSearch,
  onFilterChange,
  onSelectTrack,
  onLoadMore
}: VaultViewProps) {
  const isComposingRef = useRef(false);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const recentStripRef = useRef<HTMLDivElement | null>(null);
  const prevFirstIdRef = useRef<string | null>(null);
  const showCarousel = filter === 'all' && searchInput.trim().length === 0 && recentTracks.length > 0;
  const firstRecentId = showCarousel ? (recentTracks[0]?.canonical.id ?? null) : null;

  useEffect(() => {
    if (!firstRecentId) {
      return;
    }
    const prevFirstId = prevFirstIdRef.current;
    prevFirstIdRef.current = firstRecentId;
    if (prevFirstId !== null && prevFirstId !== firstRecentId) {
      const el = recentStripRef.current;
      if (!el) {
        return;
      }
      if (typeof el.scrollTo === 'function') {
        el.scrollTo({ left: 0, behavior: 'smooth' });
      } else {
        el.scrollLeft = 0;
      }
    }
  }, [firstRecentId]);

  return (
    <section>
      <div className="page-head">
        <h1 className="page-title">音乐库</h1>
        <div className="page-subtitle">
          {total > 0 ? `${total.toLocaleString('zh-CN')} 首红心收藏 · 红心点赞自动归属正版` : '红心点赞自动归属正版曲目'}
        </div>
      </div>

      <div className="search-row">
        <div className="search-box">
          <span className="s-ic">
            <SearchIcon />
          </span>
          <input
            ref={inputRef}
            className="glass"
            type="text"
            placeholder="搜索歌名、歌手或专辑"
            value={searchInput}
            onCompositionStart={() => {
              isComposingRef.current = true;
            }}
            onCompositionEnd={(event) => {
              isComposingRef.current = false;
              onSearchInputChange(event.currentTarget.value, true);
            }}
            onChange={(event) => {
              onSearchInputChange(event.target.value, !isComposingRef.current ? false : undefined);
            }}
            aria-label="搜索音乐库"
          />
          {searchInput.length > 0 ? (
            <button
              type="button"
              className="s-clr"
              aria-label="清空"
              onClick={() => {
                onClearSearch();
                inputRef.current?.focus();
              }}
            >
              ×
            </button>
          ) : null}
        </div>

        <button
          type="button"
          className={`seg-pill ${filter === 'all' ? 'active' : ''}`}
          onClick={() => onFilterChange('all')}
        >
          全部
        </button>

        {attentionCount > 0 || filter === 'attention' ? (
          <button
            type="button"
            className={`seg-pill ${filter === 'attention' ? 'active' : ''}`}
            onClick={() => onFilterChange('attention')}
          >
            {attentionCount > 0 ? `需留意 (${attentionCount})` : '需留意'}
          </button>
        ) : null}
      </div>

      {showCarousel ? (
        <>
          <div className="section-label">最近红心入库</div>
          <div ref={recentStripRef} className="h-strip">
            {recentTracks.slice(0, 6).map((item) => (
              <button
                key={item.canonical.id}
                type="button"
                className="h-card"
                onClick={() => onSelectTrack(item.canonical.id)}
              >
                <CoverArt src={item.canonical.artworkUrl} alt={item.canonical.title} size="lg" />
                <div className="h-card-title">{item.canonical.title}</div>
                <div className="h-card-sub">{item.canonical.artist}</div>
              </button>
            ))}
          </div>
        </>
      ) : null}

      <div className="section-label">
        {filter === 'attention' ? '需留意曲目' : '全部红心收藏'}
      </div>

      {loading && tracks.length === 0 ? (
        <div className="empty-state">正在加载音乐库...</div>
      ) : tracks.length === 0 ? (
        <div className="empty-state">
          {searchInput.trim().length > 0
            ? '没有找到相关歌曲'
            : filter === 'attention'
              ? '太好了，暂时没有需要留意的曲目'
              : '还没有收藏曲目，连接平台或点击「立即同步」开始吧'}
        </div>
      ) : (
        <div>
          {tracks.map((item) => {
            const variantLabel = formatVariantLabel(item.canonical.variantKind);
            return (
              <button
                key={item.canonical.id}
                type="button"
                className="song-row"
                onClick={() => onSelectTrack(item.canonical.id)}
              >
                <CoverArt src={item.canonical.artworkUrl} alt={item.canonical.title} size="sm" />
                <div className="song-meta">
                  <div className="song-title-line">
                    <span className="song-title">{item.canonical.title}</span>
                    {variantLabel ? <span className="variant-tag">{variantLabel}</span> : null}
                  </div>
                  <div className="song-sub">
                    {item.canonical.artist}
                    {item.canonical.album ? ` · ${item.canonical.album}` : ''}
                  </div>
                </div>
                <QuietListStatus status={item.aggregateStatus} />
              </button>
            );
          })}
        </div>
      )}

      {tracks.length > 0 ? (
        <div className="load-more-wrap">
          {hasMore ? (
            <button
              type="button"
              className="btn-sec btn-sm"
              disabled={loadingMore}
              onClick={onLoadMore}
            >
              {loadingMore ? '加载中...' : '加载更多'}
            </button>
          ) : (
            <span>已展示全部 {tracks.length} 首收藏</span>
          )}
        </div>
      ) : null}
    </section>
  );
}
