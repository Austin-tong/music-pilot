import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { HeartIcon } from './components/Icons';
import { MobileDock } from './components/MobileDock';
import { ToastHost, type ToastState } from './components/ToastHost';
import { TopNav } from './components/TopNav';
import { TrackSheet } from './components/TrackSheet';
import { UnlockModal } from './components/UnlockModal';
import { ApiError, MusicPilotApi } from './lib/api';
import {
  formatPlatformName,
  formatRouteSummary,
  isAttentionStatus,
  sanitizeErrorMessage,
  TARGET_PLATFORMS
} from './lib/copy';
import type {
  PublicConnectionView,
  SyncEvent,
  TabKey,
  TargetPlatformId,
  TargetSearchCandidate,
  TrackDetail,
  TrackSummary,
  UserSettingsView
} from './lib/types';
import { ActivityView } from './views/ActivityView';
import { type ConnectionsActiveSheet, ConnectionsView } from './views/ConnectionsView';
import { VaultView, type VaultFilter } from './views/VaultView';

const PAGE_SIZE = 30;

export interface AppProps {
  apiOverride?: MusicPilotApi;
}

export function App({ apiOverride }: AppProps = {}) {
  const [authLocked, setAuthLocked] = useState(false);
  const [authSubmitting, setAuthSubmitting] = useState(false);
  const [authError, setAuthError] = useState<string | null>(null);

  const [activeTab, setActiveTab] = useState<TabKey>('vault');
  const [toast, setToast] = useState<ToastState | null>(null);
  const toastTimerRef = useRef<number | null>(null);

  const [tracks, setTracks] = useState<TrackSummary[]>([]);
  const [recentTracks, setRecentTracks] = useState<TrackSummary[]>([]);
  const [totalTracks, setTotalTracks] = useState(0);
  const [attentionCount, setAttentionCount] = useState(0);
  const [vaultLoading, setVaultLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [searchInput, setSearchInput] = useState('');
  const [committedQuery, setCommittedQuery] = useState('');
  const [filter, setFilter] = useState<VaultFilter>('all');

  const [events, setEvents] = useState<SyncEvent[]>([]);
  const [activityLoading, setActivityLoading] = useState(false);

  const [connections, setConnections] = useState<PublicConnectionView[]>([]);
  const [settings, setSettings] = useState<UserSettingsView>({
    autoSyncEnabled: true,
    aiFallbackEnabled: true,
    aiConfigured: false
  });

  const [syncing, setSyncing] = useState(false);

  const [externalSheet, setExternalSheet] = useState<ConnectionsActiveSheet>('');
  const [spotifyCallbackError, setSpotifyCallbackError] = useState<string | null>(null);

  const [sheetTrackId, setSheetTrackId] = useState<string | null>(null);
  const [sheetDetail, setSheetDetail] = useState<TrackDetail | null>(null);
  const [sheetLoading, setSheetLoading] = useState(false);
  const [sheetError, setSheetError] = useState<string | null>(null);
  const [sheetOpenRebind, setSheetOpenRebind] = useState(false);
  const [sheetRebindTarget, setSheetRebindTarget] = useState<TargetPlatformId | undefined>(undefined);

  const oauthHandledRef = useRef(false);

  const searchDebounceRef = useRef<number | null>(null);
  const listReqIdRef = useRef(0);
  const listAbortRef = useRef<AbortController | null>(null);
  const detailReqIdRef = useRef(0);
  const detailAbortRef = useRef<AbortController | null>(null);
  const selectedTrackIdRef = useRef<string | null>(null);
  const committedQueryRef = useRef('');
  const filterRef = useRef<VaultFilter>('all');
  committedQueryRef.current = committedQuery;
  filterRef.current = filter;

  const api = useMemo(
    () =>
      apiOverride ??
      new MusicPilotApi({
        onUnauthorized: () => {
          setAuthLocked(true);
        }
      }),
    [apiOverride]
  );

  const showToast = useCallback((message: string, tone: 'info' | 'error' = 'info') => {
    if (toastTimerRef.current !== null) {
      window.clearTimeout(toastTimerRef.current);
    }
    setToast({ message, tone });
    toastTimerRef.current = window.setTimeout(() => {
      setToast(null);
      toastTimerRef.current = null;
    }, 2600);
  }, []);

  useEffect(() => {
    return () => {
      if (toastTimerRef.current !== null) {
        window.clearTimeout(toastTimerRef.current);
      }
      if (searchDebounceRef.current !== null) {
        window.clearTimeout(searchDebounceRef.current);
      }
      listAbortRef.current?.abort();
      detailAbortRef.current?.abort();
    };
  }, []);

  const refreshAttentionCount = useCallback(async () => {
    try {
      const [failedRes, unavailableRes] = await Promise.all([
        api.listTracks({ status: 'failed', limit: 1, offset: 0 }),
        api.listTracks({ status: 'unavailable', limit: 1, offset: 0 })
      ]);
      setAttentionCount(failedRes.total + unavailableRes.total);
    } catch {
      // 忽略次级统计请求错误（401 已由拦截器处理）
    }
  }, [api]);

  const loadTracks = useCallback(
    async (opts: { keyword: string; filter: VaultFilter; offset: number; append: boolean }) => {
      listAbortRef.current?.abort();
      const reqId = ++listReqIdRef.current;
      const controller = new AbortController();
      listAbortRef.current = controller;

      if (opts.append) {
        setLoadingMore(true);
      } else {
        setVaultLoading(true);
      }

      try {
        if (opts.filter === 'attention') {
          const [failedRes, unavailableRes] = await Promise.all([
            api.listTracks(
              { keyword: opts.keyword, status: 'failed', limit: PAGE_SIZE, offset: opts.offset },
              controller.signal
            ),
            api.listTracks(
              { keyword: opts.keyword, status: 'unavailable', limit: PAGE_SIZE, offset: opts.offset },
              controller.signal
            )
          ]);
          if (reqId !== listReqIdRef.current) return;
          const failedItems = Array.isArray(failedRes.items) ? failedRes.items : [];
          const unavailableItems = Array.isArray(unavailableRes.items) ? unavailableRes.items : [];
          const merged = [...failedItems, ...unavailableItems].sort(
            (a, b) => b.canonical.updatedAt - a.canonical.updatedAt
          );
          const failedTotal =
            typeof failedRes.total === 'number' && Number.isFinite(failedRes.total)
              ? failedRes.total
              : failedItems.length;
          const unavailableTotal =
            typeof unavailableRes.total === 'number' && Number.isFinite(unavailableRes.total)
              ? unavailableRes.total
              : unavailableItems.length;
          const combinedTotal = failedTotal + unavailableTotal;
          setTracks((prev) => (opts.append ? [...prev, ...merged] : merged));
          setTotalTracks(combinedTotal);
          if (!opts.keyword.trim()) {
            setAttentionCount(combinedTotal);
          }
        } else {
          const res = await api.listTracks(
            { keyword: opts.keyword, limit: PAGE_SIZE, offset: opts.offset },
            controller.signal
          );
          if (reqId !== listReqIdRef.current) return;
          const items = Array.isArray(res.items) ? res.items : [];
          const total =
            typeof res.total === 'number' && Number.isFinite(res.total) ? res.total : items.length;
          setTracks((prev) => (opts.append ? [...prev, ...items] : items));
          setTotalTracks(total);
          if (!opts.append && !opts.keyword.trim()) {
            setRecentTracks(items.slice(0, 6));
          }
        }
      } catch (err) {
        if (err instanceof DOMException && err.name === 'AbortError') {
          return;
        }
        if (reqId !== listReqIdRef.current) return;
        if (err instanceof ApiError && err.status === 401) {
          setAuthLocked(true);
          return;
        }
        showToast(
          err instanceof ApiError
            ? sanitizeErrorMessage(err.message, '读取音乐库失败')
            : '读取音乐库失败，请稍后重试',
          'error'
        );
      } finally {
        if (reqId === listReqIdRef.current) {
          setVaultLoading(false);
          setLoadingMore(false);
        }
      }
    },
    [api, showToast]
  );

  const loadActivity = useCallback(async () => {
    setActivityLoading(true);
    try {
      const res = await api.listActivity(50, 0);
      setEvents(res.items);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        setAuthLocked(true);
        return;
      }
      showToast('读取同步动态失败，请稍后重试', 'error');
    } finally {
      setActivityLoading(false);
    }
  }, [api, showToast]);

  const loadConnectionsAndSettings = useCallback(async () => {
    try {
      const [connRes, settingsRes] = await Promise.all([
        api.listConnections(),
        api.getSettings()
      ]);
      setConnections(connRes.items);
      setSettings(settingsRes);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        setAuthLocked(true);
        return;
      }
      showToast('读取平台连接或同步偏好失败', 'error');
    }
  }, [api, showToast]);

  const refreshAll = useCallback(async () => {
    await Promise.all([
      loadTracks({
        keyword: committedQueryRef.current,
        filter: filterRef.current,
        offset: 0,
        append: false
      }),
      refreshAttentionCount(),
      loadActivity(),
      loadConnectionsAndSettings()
    ]);
  }, [loadTracks, refreshAttentionCount, loadActivity, loadConnectionsAndSettings]);

  // 检测并处理 Spotify OAuth2 回跳参数
  useEffect(() => {
    if (oauthHandledRef.current || typeof window === 'undefined') {
      return;
    }
    const params = new URLSearchParams(window.location.search);
    const code = params.get('code');
    const state = params.get('state');
    const error = params.get('error');
    if ((!code || !state) && !error) {
      return;
    }
    oauthHandledRef.current = true;
    params.delete('code');
    params.delete('state');
    params.delete('error');
    params.delete('error_description');
    const nextSearch = params.toString();
    const cleanedUrl = `${window.location.pathname}${nextSearch ? `?${nextSearch}` : ''}${window.location.hash}`;
    window.history.replaceState({}, document.title, cleanedUrl);

    if (error) {
      const msg =
        error === 'access_denied'
          ? '已取消 Spotify 官方授权，随时可重新连接'
          : '官方授权未能完成，请检查应用编号与回调地址是否与 Spotify 后台一致';
      setActiveTab('connections');
      setSpotifyCallbackError(msg);
      setExternalSheet('sp');
      return;
    }

    if (code && state) {
      void (async () => {
        try {
          await api.completeSpotifyOAuth({ code, state });
          showToast('Spotify 已连接，将自动同步正版曲目');
          await loadConnectionsAndSettings();
        } catch {
          setActiveTab('connections');
          setSpotifyCallbackError('授权未能完成，请检查回调地址是否与 Spotify 后台一致');
          setExternalSheet('sp');
        }
      })();
    }
  }, [api, loadConnectionsAndSettings, showToast]);
  useEffect(() => {
    let active = true;
    const bootstrap = async () => {
      try {
        const status = await api.getAuthStatus();
        if (!active) return;
        if (status.authEnabled && !status.authenticated) {
          setAuthLocked(true);
          return;
        }
        setAuthLocked(false);
        await refreshAll();
      } catch {
        if (!active) return;
        await refreshAll();
      }
    };
    void bootstrap();
    return () => {
      active = false;
    };
  }, [api, refreshAll]);

  const handleLogin = async (password: string) => {
    setAuthSubmitting(true);
    setAuthError(null);
    try {
      await api.login(password);
      setAuthLocked(false);
      showToast('已解锁控制台');
      await refreshAll();
    } catch (err) {
      setAuthError(
        err instanceof ApiError
          ? sanitizeErrorMessage(err.message, '口令验证失败，请重试')
          : '口令验证失败，请重试'
      );
    } finally {
      setAuthSubmitting(false);
    }
  };

  const handleSearchInputChange = (value: string, immediate?: boolean) => {
    setSearchInput(value);
    if (searchDebounceRef.current !== null) {
      window.clearTimeout(searchDebounceRef.current);
      searchDebounceRef.current = null;
    }
    if (immediate || value.trim().length === 0) {
      setCommittedQuery(value);
      void loadTracks({ keyword: value, filter, offset: 0, append: false });
      return;
    }
    if (immediate === false) {
      searchDebounceRef.current = window.setTimeout(() => {
        setCommittedQuery(value);
        void loadTracks({ keyword: value, filter, offset: 0, append: false });
      }, 220);
    }
  };

  const handleClearSearch = () => {
    if (searchDebounceRef.current !== null) {
      window.clearTimeout(searchDebounceRef.current);
    }
    setSearchInput('');
    setCommittedQuery('');
    void loadTracks({ keyword: '', filter, offset: 0, append: false });
  };

  const handleFilterChange = (nextFilter: VaultFilter) => {
    setFilter(nextFilter);
    void loadTracks({ keyword: committedQuery, filter: nextFilter, offset: 0, append: false });
  };

  const handleLoadMore = () => {
    if (loadingMore || tracks.length >= totalTracks) return;
    void loadTracks({
      keyword: committedQuery,
      filter,
      offset: tracks.length,
      append: true
    });
  };

  const openTrackDetail = useCallback(
    async (trackId: string, openRebind = false, rebindTarget?: TargetPlatformId) => {
      detailAbortRef.current?.abort();
      const reqId = ++detailReqIdRef.current;
      const controller = new AbortController();
      detailAbortRef.current = controller;
      selectedTrackIdRef.current = trackId;

      setSheetTrackId(trackId);
      setSheetOpenRebind(openRebind);
      setSheetRebindTarget(rebindTarget);
      setSheetDetail(null);
      setSheetError(null);
      setSheetLoading(true);

      try {
        const detail = await api.getTrackDetail(trackId, controller.signal);
        if (reqId !== detailReqIdRef.current) {
          return;
        }
        setSheetDetail(detail);
      } catch (err) {
        if (err instanceof DOMException && err.name === 'AbortError') {
          return;
        }
        if (reqId !== detailReqIdRef.current) {
          return;
        }
        setSheetError(
          err instanceof ApiError
            ? sanitizeErrorMessage(err.message, '未能读取歌曲详情')
            : '未能读取歌曲详情，请稍后重试'
        );
      } finally {
        if (reqId === detailReqIdRef.current) {
          setSheetLoading(false);
        }
      }
    },
    [api]
  );

  const closeTrackDetail = () => {
    detailAbortRef.current?.abort();
    detailReqIdRef.current += 1;
    selectedTrackIdRef.current = null;
    setSheetTrackId(null);
    setSheetDetail(null);
    setSheetError(null);
    setSheetOpenRebind(false);
    setSheetRebindTarget(undefined);
  };

  const handleRetryTrack = async (trackId: string, targetPlatform: TargetPlatformId = 'apple_music') => {
    const activeReqId = detailReqIdRef.current;
    const targetName = formatPlatformName(targetPlatform);
    try {
      const outcome = await api.retryTrack(trackId, targetPlatform);
      if (outcome.status === 'synced') {
        showToast(`已重新识别并同步至 ${targetName}`);
      } else {
        showToast(sanitizeErrorMessage(outcome.reason, '暂时未能匹配到正版，可试试手动挑选替代'), 'error');
      }
      await Promise.all([
        loadTracks({ keyword: committedQuery, filter, offset: 0, append: false }),
        refreshAttentionCount(),
        loadActivity()
      ]);
      // 仅当当前打开的仍是同一首曲目且详情请求代次未变化时回写详情，防旧闭包串歌
      if (selectedTrackIdRef.current === trackId && detailReqIdRef.current === activeReqId) {
        await openTrackDetail(trackId, false);
      }
    } catch (err) {
      showToast(
        err instanceof ApiError
          ? sanitizeErrorMessage(err.message, '重试未成功，请稍后重试')
          : '重试未成功，请稍后重试',
        'error'
      );
    }
  };

  const handleRebindTrack = async (
    trackId: string,
    candidate: TargetSearchCandidate,
    targetPlatform: TargetPlatformId = 'apple_music'
  ): Promise<boolean> => {
    const activeReqId = detailReqIdRef.current;
    const targetName = formatPlatformName(targetPlatform);
    try {
      const outcome = await api.rebindTrack(trackId, {
        targetPlatform,
        targetCatalogId: candidate.platformTrackId,
        rawTitle: candidate.title,
        rawArtist: candidate.artist,
        rawAlbum: candidate.album,
        rawUrl: candidate.rawUrl,
        matchReason: `手动替代为「${candidate.title}」`
      });
      if (outcome.status !== 'synced') {
        showToast(sanitizeErrorMessage(outcome.reason, `未能写入 ${targetName}，请重试`), 'error');
        return false;
      }
      showToast(`已同步到 ${targetName}`);
      // 立即乐观更新当前打开详情的目标状态徽章，避免等待刷新期间闪烁
      if (selectedTrackIdRef.current === trackId && detailReqIdRef.current === activeReqId) {
        const now = Date.now();
        setSheetDetail((prev) => {
          if (!prev || prev.canonical.id !== trackId) return prev;
          const idx = prev.targetItems.findIndex((item) => item.platform === targetPlatform);
          const nextItem = {
            id: idx >= 0 ? (prev.targetItems[idx]?.id ?? `tgt-${targetPlatform}-${now}`) : `tgt-${targetPlatform}-${now}`,
            userId: prev.canonical.userId,
            canonicalTrackId: trackId,
            platform: targetPlatform,
            role: 'target' as const,
            platformTrackId: candidate.platformTrackId,
            rawTitle: candidate.title,
            rawArtist: candidate.artist,
            rawAlbum: candidate.album,
            rawUrl: candidate.rawUrl,
            variantKind: candidate.variantKind,
            syncStatus: 'synced' as const,
            matchReason: `手动替代为「${candidate.title}」`,
            createdAt: idx >= 0 ? (prev.targetItems[idx]?.createdAt ?? now) : now,
            updatedAt: now
          };
          const nextTargetItems =
            idx >= 0
              ? prev.targetItems.map((item, i) => (i === idx ? nextItem : item))
              : [...prev.targetItems, nextItem];
          return { ...prev, targetItems: nextTargetItems };
        });
      }
      await Promise.all([
        loadTracks({ keyword: committedQuery, filter, offset: 0, append: false }),
        refreshAttentionCount(),
        loadActivity()
      ]);
      if (selectedTrackIdRef.current === trackId && detailReqIdRef.current === activeReqId) {
        try {
          const refreshed = await api.getTrackDetail(trackId);
          if (selectedTrackIdRef.current === trackId && detailReqIdRef.current === activeReqId) {
            setSheetDetail(refreshed);
          }
        } catch {
          // 保留乐观更新后的详情状态，避免闪烁报错
        }
      }
      return true;
    } catch (err) {
      showToast(
        err instanceof ApiError
          ? sanitizeErrorMessage(err.message, `写入 ${targetName} 失败，请重试`)
          : `写入 ${targetName} 失败，请重试`,
        'error'
      );
      return false;
    }
  };

  const handleSync = async () => {
    if (syncing) return;
    setSyncing(true);
    try {
      const res = await api.runSync();
      const batches = res.batches ?? [];
      let totalSynced = 0;
      let totalSkipped = 0;
      let totalUnavailable = 0;
      let totalFailed = 0;
      for (const batch of batches) {
        totalSynced += batch.synced ?? 0;
        totalSkipped += batch.skipped ?? 0;
        totalUnavailable += batch.unavailable ?? 0;
        totalFailed += batch.failed ?? 0;
      }
      const newSynced = Math.max(0, totalSynced - totalSkipped);

      if (res.status === 'aborted') {
        showToast(
          `同步中途遇到授权过期：成功 ${totalSynced} 首，失败 ${totalFailed} 首，请前往平台连接续期`,
          'error'
        );
      } else if (res.status === 'no_connected_sources') {
        showToast('请先连接来源平台后再触发同步', 'error');
      } else if (totalFailed > 0) {
        const extra = totalUnavailable > 0 ? `，${totalUnavailable} 首暂无正版` : '';
        showToast(`同步完成：成功 ${totalSynced} 首，失败 ${totalFailed} 首${extra}`, 'error');
      } else if (totalUnavailable > 0) {
        showToast(`同步完成：成功 ${totalSynced} 首，${totalUnavailable} 首暂无正版`);
      } else if (res.hasMore) {
        showToast(`本轮已同步 ${newSynced} 首新红心，仍有更多待同步`);
      } else if (newSynced > 0) {
        showToast(`已同步 ${newSynced} 首新红心歌曲`);
      } else {
        showToast('音乐库已是最新状态');
      }
      await refreshAll();
    } catch (err) {
      showToast(
        err instanceof ApiError
          ? sanitizeErrorMessage(err.message, '同步未完成，请稍后重试')
          : '同步未完成，请稍后重试',
        'error'
      );
    } finally {
      setSyncing(false);
    }
  };

  const handleToggleSetting = async (key: 'autoSyncEnabled' | 'aiFallbackEnabled') => {
    const nextValue = !settings[key];
    try {
      const updated = await api.updateSettings({ [key]: nextValue });
      setSettings(updated);
      if (key === 'autoSyncEnabled') {
        showToast(updated.autoSyncEnabled ? '已开启自动静默同步' : '已暂停自动静默同步');
      } else {
        showToast(
          updated.aiFallbackEnabled
            ? '已开启 AI 兜底识别'
            : '已关闭 AI 兜底，仅走复用记忆与精确直配'
        );
      }
    } catch (err) {
      showToast(
        err instanceof ApiError
          ? sanitizeErrorMessage(err.message, '保存同步偏好失败')
          : '保存同步偏好失败，请稍后重试',
        'error'
      );
    }
  };

  const trackTitles = useMemo(() => {
    const map: Record<string, string> = {};
    for (const item of tracks) {
      map[item.canonical.id] = item.canonical.title;
    }
    for (const item of recentTracks) {
      map[item.canonical.id] = item.canonical.title;
    }
    return map;
  }, [tracks, recentTracks]);

  const connectedTargets = useMemo(
    () =>
      TARGET_PLATFORMS.filter((id) =>
        connections.some((conn) => conn.platform === id && conn.status === 'connected')
      ),
    [connections]
  );

  const mobileRouteSummary = useMemo(() => formatRouteSummary(connections), [connections]);

  const effectiveAttentionCount = useMemo(() => {
    if (attentionCount > 0) return attentionCount;
    return tracks.filter((item) => isAttentionStatus(item.aggregateStatus)).length;
  }, [attentionCount, tracks]);

  return (
    <div className="mp-shell">
      <ToastHost toast={toast} />

      <TopNav
        activeTab={activeTab}
        syncing={syncing}
        onSelectTab={(tab) => {
          setActiveTab(tab);
          closeTrackDetail();
          if (tab === 'activity') {
            void loadActivity();
          } else if (tab === 'connections') {
            void loadConnectionsAndSettings();
          }
        }}
        onSync={() => void handleSync()}
      />

      <main className="mp-scroll">
        <div className="mp-inner">
          <div className="mob-header">
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <span className="heart-orb heart-orb-sm">
                <HeartIcon />
              </span>
              <strong style={{ fontSize: 14 }}>music-pilot</strong>
            </div>
            <button
              type="button"
              className="mob-route-btn"
              onClick={() => {
                setActiveTab('connections');
                closeTrackDetail();
                void loadConnectionsAndSettings();
              }}
            >
              {mobileRouteSummary}
            </button>
          </div>

          {activeTab === 'vault' ? (
            <VaultView
              tracks={tracks}
              recentTracks={recentTracks}
              total={totalTracks}
              attentionCount={effectiveAttentionCount}
              loading={vaultLoading}
              loadingMore={loadingMore}
              hasMore={tracks.length < totalTracks}
              searchInput={searchInput}
              filter={filter}
              onSearchInputChange={handleSearchInputChange}
              onClearSearch={handleClearSearch}
              onFilterChange={handleFilterChange}
              onSelectTrack={(id) => void openTrackDetail(id, false)}
              onLoadMore={handleLoadMore}
            />
          ) : activeTab === 'activity' ? (
            <ActivityView
              events={events}
              loading={activityLoading}
              trackTitles={trackTitles}
              onRetryTrack={(id, targetPlatform) => void handleRetryTrack(id, targetPlatform)}
              onOpenRebind={(id, targetPlatform) => void openTrackDetail(id, true, targetPlatform)}
            />
          ) : (
            <ConnectionsView
              api={api}
              connections={connections}
              settings={settings}
              onRefreshConnections={loadConnectionsAndSettings}
              onToggleSetting={handleToggleSetting}
              onToast={showToast}
              externalOpenSheet={externalSheet}
              onConsumeExternalSheet={() => setExternalSheet('')}
              spotifyCallbackError={spotifyCallbackError}
              onClearSpotifyCallbackError={() => setSpotifyCallbackError(null)}
            />
          )}
        </div>
      </main>

      <MobileDock
        activeTab={activeTab}
        syncing={syncing}
        onSelectTab={(tab) => {
          setActiveTab(tab);
          closeTrackDetail();
          if (tab === 'activity') {
            void loadActivity();
          } else if (tab === 'connections') {
            void loadConnectionsAndSettings();
          }
        }}
        onSync={() => void handleSync()}
      />

      <TrackSheet
        api={api}
        trackId={sheetTrackId}
        detail={sheetDetail}
        loading={sheetLoading}
        error={sheetError}
        connectedTargets={connectedTargets}
        initialOpenRebind={sheetOpenRebind}
        initialRebindTarget={sheetRebindTarget}
        onClose={closeTrackDetail}
        onRetry={handleRetryTrack}
        onRebind={handleRebindTrack}
      />

      <UnlockModal
        open={authLocked}
        submitting={authSubmitting}
        error={authError}
        onSubmit={(password) => void handleLogin(password)}
      />
    </div>
  );
}
