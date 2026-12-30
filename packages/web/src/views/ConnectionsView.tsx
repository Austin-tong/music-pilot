import { useEffect, useMemo, useRef, useState } from 'react';
import {
  AppleMusicAuthSheet,
  NeteaseAuthSheet,
  QishuiAuthSheet,
  QqAuthSheet,
  SpotifyAuthSheet,
  useIsMobileViewport
} from '../components/AuthSheets';
import {
  ChevronRightIcon,
  GlobeIcon,
  QrIcon,
  SparkIcon
} from '../components/Icons';
import {
  LlmConfigSheet,
  resolvePresetLabel
} from '../components/LlmConfigSheet';
import { ApiError, type MusicPilotApi } from '../lib/api';
import {
  formatAccountStatusLabel,
  formatPlatformName,
  sanitizeErrorMessage,
  SOURCE_PLATFORMS
} from '../lib/copy';
import {
  buildConnectionBindingKey,
  doesResumeMatchContext,
  getDefaultSourcePreference,
  loadHistoryImportPreferences,
  saveHistoryImportPreferences,
  type SourceImportPreference,
  type SyncScope
} from '../lib/import-preferences';
import type {
  PlatformId,
  PublicConnectionView,
  SourcePlatformId,
  UserSettingsView
} from '../lib/types';

export type ConnectionsActiveSheet = '' | 'llm' | 'am' | 'sp' | 'qs' | 'ne' | 'qq';

interface ConnectionsViewProps {
  api: MusicPilotApi;
  connections: PublicConnectionView[];
  settings: UserSettingsView;
  onRefreshConnections: () => Promise<void>;
  onToggleSetting: (key: 'autoSyncEnabled' | 'aiFallbackEnabled') => Promise<void>;
  onToast: (message: string, tone?: 'info' | 'error') => void;
  externalOpenSheet?: ConnectionsActiveSheet;
  onConsumeExternalSheet?: () => void;
  spotifyCallbackError?: string | null;
  onClearSpotifyCallbackError?: () => void;
  onSpotifyRedirect?: (authUrl: string) => void;
}

type ImportMode = 'since_date' | 'all';

interface ImportTask {
  sourcePlatform: SourcePlatformId;
  mode: ImportMode;
  sinceDate: string;
}

interface ActiveImportState extends ImportTask {
  currentPage: number;
  processedCount: number;
}
export function ConnectionsView({
  api,
  connections,
  settings,
  onRefreshConnections,
  onToggleSetting,
  onToast,
  externalOpenSheet,
  onConsumeExternalSheet,
  spotifyCallbackError,
  onClearSpotifyCallbackError,
  onSpotifyRedirect
}: ConnectionsViewProps) {
  const isMobile = useIsMobileViewport(640);

  const initialPrefs = useMemo(() => loadHistoryImportPreferences(), []);
  const [selectedImportSource, setSelectedImportSource] = useState<SourcePlatformId>(
    initialPrefs.selectedSource
  );
  const [sourcePrefs, setSourcePrefs] = useState<
    Partial<Record<SourcePlatformId, SourceImportPreference>>
  >(initialPrefs.bySource);
  const [activeImport, setActiveImport] = useState<ActiveImportState | null>(null);
  const [importQueue, setImportQueue] = useState<ImportTask[]>([]);
  const [importHintBySource, setImportHintBySource] = useState<
    Partial<Record<SourcePlatformId, string>>
  >({});

  const runningImportRef = useRef<boolean>(false);
  const importQueueRef = useRef<ImportTask[]>([]);
  const mountedRef = useRef<boolean>(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const [advOpen, setAdvOpen] = useState<boolean>(false);
  const [activeSheet, setActiveSheet] = useState<ConnectionsActiveSheet>('');
  const [verifyingPlatform, setVerifyingPlatform] = useState<PlatformId | null>(null);

  useEffect(() => {
    if (externalOpenSheet) {
      setActiveSheet(externalOpenSheet);
      onConsumeExternalSheet?.();
    }
  }, [externalOpenSheet, onConsumeExternalSheet]);

  const byPlatform = useMemo(() => {
    const map = new Map<PlatformId, PublicConnectionView>();
    for (const item of connections) {
      map.set(item.platform, item);
    }
    return map;
  }, [connections]);
  const byPlatformRef = useRef<Map<PlatformId, PublicConnectionView>>(byPlatform);
  byPlatformRef.current = byPlatform;
  const sourcePrefsRef = useRef<Partial<Record<SourcePlatformId, SourceImportPreference>>>(
    sourcePrefs
  );
  sourcePrefsRef.current = sourcePrefs;

  const qishui = byPlatform.get('qishui');
  const netease = byPlatform.get('netease');
  const qq = byPlatform.get('qq');
  const appleMusic = byPlatform.get('apple_music');
  const spotify = byPlatform.get('spotify');

  const connectedSources = useMemo(
    () => SOURCE_PLATFORMS.filter((id) => byPlatform.get(id)?.status === 'connected'),
    [byPlatform]
  );

  const hasConnectedSource = connectedSources.length > 0;
  const hasConnectedTarget =
    appleMusic?.status === 'connected' || spotify?.status === 'connected';

  const activeImportSource: SourcePlatformId = connectedSources.includes(selectedImportSource)
    ? selectedImportSource
    : (connectedSources[0] ?? 'qishui');

  const activeSourcePref: SourceImportPreference =
    sourcePrefs[activeImportSource] ?? getDefaultSourcePreference();
  const syncScope: SyncScope = activeSourcePref.syncScope;
  const sinceDate: string = activeSourcePref.sinceDate;
  const activeImportSourceRef = useRef<SourcePlatformId>(activeImportSource);
  activeImportSourceRef.current = activeImportSource;

  const updateSourcePref = (
    platform: SourcePlatformId,
    patch: Partial<SourceImportPreference>
  ) => {
    setSourcePrefs((prev) => {
      const current = prev[platform] ?? getDefaultSourcePreference();
      const nextEntry: SourceImportPreference = { ...current, ...patch };
      const nextMap: Partial<Record<SourcePlatformId, SourceImportPreference>> = {
        ...prev,
        [platform]: nextEntry
      };
      sourcePrefsRef.current = nextMap;
      saveHistoryImportPreferences({
        selectedSource: activeImportSourceRef.current,
        bySource: nextMap
      });
      return nextMap;
    });
  };

  // 当来源账号断开或更换绑定时，自动清零旧续传游标与会话，防止跨账号污染。
  useEffect(() => {
    setSourcePrefs((prev) => {
      let changed = false;
      const nextMap: Partial<Record<SourcePlatformId, SourceImportPreference>> = { ...prev };
      for (const platform of SOURCE_PLATFORMS) {
        const entry = prev[platform];
        const resume = entry?.resumeState;
        if (!entry || !resume) continue;
        const liveBindingKey = buildConnectionBindingKey(byPlatform.get(platform));
        if (!liveBindingKey || liveBindingKey !== resume.bindingKey) {
          nextMap[platform] = {
            ...entry,
            resumeState: null
          };
          changed = true;
        }
      }
      if (!changed) {
        return prev;
      }
      sourcePrefsRef.current = nextMap;
      saveHistoryImportPreferences({
        selectedSource: activeImportSourceRef.current,
        bySource: nextMap
      });
      return nextMap;
    });
  }, [byPlatform]);

  const selectImportSource = (platform: SourcePlatformId) => {
    setSelectedImportSource(platform);
    saveHistoryImportPreferences({
      selectedSource: platform,
      bySource: sourcePrefs
    });
  };

  const llmConfig = settings.llmConfig;
  const llmConfigured =
    settings.aiConfigured || (llmConfig !== undefined && llmConfig.source !== 'none');
  const llmSummaryText =
    llmConfigured && llmConfig?.modelId
      ? `${resolvePresetLabel(llmConfig.provider, settings.presets)} · ${llmConfig.modelId}`
      : llmConfigured
        ? '已检测到可用模型配置'
        : '尚未配置 · 选一个常用服务商或本机 Ollama 即可开启';

  const handleVerify = async (platform: PlatformId) => {
    if (verifyingPlatform) return;
    setVerifyingPlatform(platform);
    const label = formatPlatformName(platform);
    try {
      const res =
        platform === 'qishui'
          ? await api.verifyQishui()
          : platform === 'netease'
            ? await api.verifyNetease()
            : platform === 'qq'
              ? await api.verifyQq()
              : platform === 'spotify'
                ? await api.verifySpotify()
                : await api.verifyAppleMusic();
      if (res.valid) {
        const latency = typeof res.latencyMs === 'number' ? ` (${res.latencyMs}ms)` : '';
        onToast(`${label}连通正常${latency}`);
      } else {
        onToast(sanitizeErrorMessage(res.reason, `${label}需要重新登录续期`), 'error');
      }
      await onRefreshConnections();
    } catch (err) {
      onToast(
        err instanceof ApiError
          ? sanitizeErrorMessage(err.message, '连通测试未完成')
          : '连通测试未完成',
        'error'
      );
    } finally {
      setVerifyingPlatform(null);
    }
  };

  const setSourceHint = (sourcePlatform: SourcePlatformId, message: string | null) => {
    setImportHintBySource((prev) => {
      const next = { ...prev };
      if (message === null) {
        delete next[sourcePlatform];
      } else {
        next[sourcePlatform] = message;
      }
      return next;
    });
  };

  const runImportTask = async (task: ImportTask) => {
    if (runningImportRef.current) return;
    runningImportRef.current = true;

    const { sourcePlatform, mode, sinceDate: taskSinceDate } = task;
    const sourceLabel = formatPlatformName(sourcePlatform);
    const liveBindingKey = buildConnectionBindingKey(byPlatformRef.current.get(sourcePlatform));
    const savedResume = sourcePrefsRef.current[sourcePlatform]?.resumeState ?? null;
    const activeResume = doesResumeMatchContext(savedResume, {
      bindingKey: liveBindingKey,
      mode,
      sinceDate: mode === 'since_date' ? taskSinceDate : ''
    })
      ? savedResume
      : null;

    if (savedResume && !activeResume) {
      updateSourcePref(sourcePlatform, { resumeState: null });
    }

    const MAX_IMPORT_PAGES = 20;
    const rangeParam = mode === 'since_date' ? 'since' : 'all';
    const scopeLabel = mode === 'since_date' ? `${taskSinceDate} 起` : '全部历史';
    let page = activeResume ? activeResume.nextPage : 1;
    let cursor: string | null = activeResume ? activeResume.nextCursor : null;
    let importSessionId: string | null = activeResume ? activeResume.importSessionId : null;
    let totalImported = activeResume ? activeResume.processedCount : 0;
    let roundImported = 0;
    let totalFailed = 0;
    let totalUnavailable = 0;
    let usedFallback = false;
    let hasMoreRemaining = false;
    const seenCursors = new Set<string>();
    if (cursor) {
      seenCursors.add(cursor);
    }

    setActiveImport({
      sourcePlatform,
      mode,
      sinceDate: taskSinceDate,
      currentPage: page,
      processedCount: totalImported
    });
    setSourceHint(
      sourcePlatform,
      activeResume
        ? `${sourceLabel}正在从上次进度继续导入（已处理 ${totalImported} 首）...`
        : `${sourceLabel}正在导入第 1 批...`
    );

    try {
      for (let i = 0; i < MAX_IMPORT_PAGES; i += 1) {
        const currentBatch = i + 1;
        const res = await api.importHistory(sourcePlatform, {
          range: rangeParam,
          since: mode === 'since_date' ? taskSinceDate : undefined,
          page,
          pageSize: 50,
          cursor,
          importSessionId
        });
        if (!mountedRef.current) return;
        if (res.importSessionId) {
          importSessionId = res.importSessionId;
        }
        roundImported += res.importedCount;
        totalImported += res.importedCount;
        const batches = res.batches ?? (res.batch ? [res.batch] : []);
        let pageAbortedByAuth = false;
        for (const batch of batches) {
          totalFailed += batch.failed ?? 0;
          totalUnavailable += batch.unavailable ?? 0;
          if (batch.abortedByAuthExpired) {
            pageAbortedByAuth = true;
          }
        }
        if (res.filterMode === 'recent_fallback') {
          usedFallback = true;
        }
        if (res.aborted || res.status === 'aborted') {
          const msg = sanitizeErrorMessage(
            res.message,
            `${sourceLabel}绑定已变更或已断开，已中止后续历史导入`
          );
          setSourceHint(sourcePlatform, null);
          updateSourcePref(sourcePlatform, { lastImportHint: msg, resumeState: null });
          onToast(msg, 'error');
          return;
        }
        if (pageAbortedByAuth) {
          const msg = `导入中途授权过期：已拉取 ${totalImported} 首，失败 ${totalFailed} 首，请重新连接后继续`;
          setSourceHint(sourcePlatform, null);
          updateSourcePref(sourcePlatform, { lastImportHint: msg, resumeState: null });
          onToast(msg, 'error');
          return;
        }
        if (!res.hasMore) {
          hasMoreRemaining = false;
          break;
        }
        if (res.nextCursor && seenCursors.has(res.nextCursor)) {
          hasMoreRemaining = false;
          break;
        }
        hasMoreRemaining = true;
        if (res.nextCursor) {
          seenCursors.add(res.nextCursor);
          cursor = res.nextCursor;
        } else {
          page += 1;
        }

        const nextBatch = currentBatch + 1;
        setActiveImport((prev) =>
          prev && prev.sourcePlatform === sourcePlatform
            ? { ...prev, currentPage: nextBatch, processedCount: totalImported }
            : prev
        );
        setSourceHint(
          sourcePlatform,
          `${sourceLabel}正在导入第 ${nextBatch} 批，已处理 ${totalImported} 首...`
        );
      }

      const nextResumeState =
        hasMoreRemaining && liveBindingKey && (cursor || page > 1)
          ? {
              bindingKey: liveBindingKey,
              syncScope: mode,
              sinceDate: mode === 'since_date' ? taskSinceDate : '',
              nextCursor: cursor,
              nextPage: page,
              importSessionId,
              processedCount: totalImported
            }
          : null;

      if (totalFailed > 0) {
        const msg = `「${scopeLabel}」导入完成：处理 ${totalImported} 首，失败 ${totalFailed} 首${totalUnavailable > 0 ? `，${totalUnavailable} 首暂无正版` : ''}${hasMoreRemaining ? '（仍有剩余历史，可继续导入下一页）' : ''}`;
        setSourceHint(sourcePlatform, null);
        updateSourcePref(sourcePlatform, { lastImportHint: msg, resumeState: nextResumeState });
        onToast(msg, 'error');
      } else if (hasMoreRemaining) {
        const msg = `已导入 ${totalImported} 首（达到单次上限），仍有剩余历史可继续导入下一页`;
        setSourceHint(sourcePlatform, null);
        updateSourcePref(sourcePlatform, { lastImportHint: msg, resumeState: nextResumeState });
        onToast(msg);
      } else if (usedFallback) {
        const msg = `平台未提供精确点赞日期，已按最近收藏顺序导入 ${totalImported} 首`;
        setSourceHint(sourcePlatform, null);
        updateSourcePref(sourcePlatform, { lastImportHint: msg, resumeState: null });
        onToast(`已完成「${scopeLabel}」历史导入（${totalImported} 首）`);
      } else {
        const msg = `已按「${scopeLabel}」导入 ${totalImported} 首`;
        setSourceHint(sourcePlatform, null);
        updateSourcePref(sourcePlatform, { lastImportHint: msg, resumeState: null });
        onToast(`已完成「${scopeLabel}」历史导入（${totalImported} 首）`);
      }
    } catch (err) {
      if (!mountedRef.current) return;
      const isSessionOrAuthError =
        err instanceof ApiError &&
        (err.status === 401 ||
          err.status === 403 ||
          err.status === 409 ||
          err.code === 'UNAUTHORIZED' ||
          err.code === 'AUTH_EXPIRED' ||
          err.code === 'CONFLICT' ||
          err.code.includes('IMPORT_SESSION'));
      const msg =
        err instanceof ApiError
          ? sanitizeErrorMessage(err.message, '历史导入未完成，请稍后重试')
          : '历史导入未完成，请稍后重试';
      const prefix = roundImported > 0 ? `已拉取 ${totalImported} 首后中断：` : '';
      setSourceHint(sourcePlatform, null);
      updateSourcePref(sourcePlatform, {
        lastImportHint: `${prefix}${msg}`,
        ...(isSessionOrAuthError ? { resumeState: null } : {})
      });
      onToast(`${prefix}${msg}`, 'error');
    } finally {
      runningImportRef.current = false;
      if (mountedRef.current) {
        const nextTask = importQueueRef.current.shift() ?? null;
        setImportQueue([...importQueueRef.current]);
        if (nextTask) {
          void runImportTask(nextTask);
        } else {
          setActiveImport(null);
        }
      }
    }
  };

  const handleImportHistory = (mode: ImportMode) => {
    const sourcePlatform = activeImportSource;
    if (activeImport?.sourcePlatform === sourcePlatform) {
      return;
    }

    const existingQueued = importQueueRef.current.find(
      (task) => task.sourcePlatform === sourcePlatform
    );
    if (existingQueued) {
      importQueueRef.current = importQueueRef.current.filter(
        (task) => task.sourcePlatform !== sourcePlatform
      );
      setImportQueue([...importQueueRef.current]);
      setSourceHint(sourcePlatform, null);
      onToast(`已取消${formatPlatformName(sourcePlatform)}的导入排队`);
      return;
    }

    if (mode === 'since_date' && !/^\d{4}-\d{2}-\d{2}$/.test(sinceDate)) {
      onToast('请先选择有效的起始日期', 'error');
      return;
    }

    const task: ImportTask = {
      sourcePlatform,
      mode,
      sinceDate
    };

    if (runningImportRef.current) {
      importQueueRef.current = [...importQueueRef.current, task];
      setImportQueue([...importQueueRef.current]);
      const runningLabel = activeImport
        ? formatPlatformName(activeImport.sourcePlatform)
        : '当前平台';
      setSourceHint(sourcePlatform, `已加入队列，等待${runningLabel}导入完成后自动开始`);
      onToast(`${formatPlatformName(sourcePlatform)}已加入导入队列`);
      return;
    }

    void runImportTask(task);
  };

  const handleToggleAiFallback = async () => {
    const turningOn = !settings.aiFallbackEnabled;
    await onToggleSetting('aiFallbackEnabled');
    if (turningOn && !llmConfigured) {
      setActiveSheet('llm');
    }
  };

  const pillClass = (status: PublicConnectionView['status'] | undefined) => {
    if (status === 'connected') return 'synced';
    if (status === 'expired') return 'unavailable';
    if (status === 'error') return 'failed';
    return 'pending';
  };

  const renderCardActions = (params: {
    platform: PlatformId;
    conn: PublicConnectionView | undefined;
    groupHasConnected: boolean;
    sheet: ConnectionsActiveSheet;
    connectedLabel: string;
    renewLabel: string;
    icon: 'qr' | 'globe';
  }) => {
    const status = params.conn?.status;
    const isConnected = status === 'connected';
    const isExpiredOrError = status === 'expired' || status === 'error';
    const isDisconnected = !isConnected && !isExpiredOrError;

    const btnClass = isConnected
      ? 'btn-sec'
      : isExpiredOrError
        ? 'btn-pri'
        : params.groupHasConnected
          ? 'btn-sec'
          : 'btn-pri';

    const label = isConnected
      ? params.connectedLabel
      : isExpiredOrError
        ? params.renewLabel
        : '连接';

    return (
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center' }}>
        <button
          type="button"
          className={btnClass}
          onClick={() => setActiveSheet(params.sheet)}
        >
          {params.icon === 'qr' ? <QrIcon /> : <GlobeIcon />}
          <span>{label}</span>
        </button>
        {!isDisconnected ? (
          <button
            type="button"
            className="btn-sec"
            disabled={verifyingPlatform !== null}
            onClick={() => void handleVerify(params.platform)}
          >
            {verifyingPlatform === params.platform ? '测试中...' : '测试连通'}
          </button>
        ) : null}
      </div>
    );
  };

  const isCurrentImporting = activeImport?.sourcePlatform === activeImportSource;
  const isCurrentQueued = importQueue.some(
    (task) => task.sourcePlatform === activeImportSource
  );
  const currentImportHint = importHintBySource[activeImportSource] ?? activeSourcePref.lastImportHint ?? null;

  const activeBindingKey = buildConnectionBindingKey(byPlatform.get(activeImportSource));
  const hasResumableProgress = (mode: ImportMode) =>
    doesResumeMatchContext(activeSourcePref.resumeState, {
      bindingKey: activeBindingKey,
      mode,
      sinceDate: mode === 'since_date' ? sinceDate : ''
    });

  const importSinceLabel =
    connectedSources.length >= 2
      ? `${hasResumableProgress('since_date') ? '继续' : '立即'}补同步${formatPlatformName(activeImportSource)}`
      : hasResumableProgress('since_date')
        ? '继续补同步'
        : '立即补同步';
  const importAllLabel =
    connectedSources.length >= 2
      ? `${hasResumableProgress('all') ? '继续' : '开始'}导入${formatPlatformName(activeImportSource)}全部历史`
      : hasResumableProgress('all')
        ? '继续导入全部历史'
        : '开始导入全部历史';

  const getImportButtonLabel = (mode: ImportMode) => {
    if (isCurrentImporting && activeImport) {
      return activeImport.processedCount > 0
        ? `导入中（已处理 ${activeImport.processedCount} 首）...`
        : '导入中...';
    }
    if (isCurrentQueued) {
      return '取消排队';
    }
    if (activeImport) {
      return `加入导入队列（等待${formatPlatformName(activeImport.sourcePlatform)}完成）`;
    }
    return mode === 'since_date' ? importSinceLabel : importAllLabel;
  };

  return (
    <section>
      <div className="page-head">
        <h1 className="page-title">平台连接与设置</h1>
        <div className="sub-txt" style={{ marginTop: 2 }}>
          管理已连接的音乐账号、历史同步起点与 AI 智能匹配
        </div>
      </div>

      {/* 1. 我常听的平台（来源，3 列） */}
      <div className="conn-group">
        <div className="conn-group-head">
          <strong className="conn-group-title">我常听的平台</strong>
          <span className="conn-group-sub">在这里点红心，会自动收录进音乐库</span>
        </div>

        <div className="grid-3">
          <article className="glass card">
            <div
              style={{
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                gap: 8,
                marginBottom: 4
              }}
            >
              <strong style={{ fontSize: 14.5 }}>汽水音乐</strong>
              <span className={`q-pill ${pillClass(qishui?.status)}`}>
                <span className="dot" />
                {formatAccountStatusLabel(qishui?.status)}
              </span>
            </div>
            <div className="sub-txt" style={{ marginBottom: 12 }}>
              {qishui?.status === 'connected'
                ? '每 2 分钟自动巡检 · 登录状态正常'
                : '连接后自动每 2 分钟巡检新红心'}
            </div>
            {renderCardActions({
              platform: 'qishui',
              conn: qishui,
              groupHasConnected: hasConnectedSource,
              sheet: 'qs',
              connectedLabel: isMobile ? '相册存码续期' : '扫码续期',
              renewLabel: '去续期',
              icon: 'qr'
            })}
          </article>

          <article className="glass card">
            <div
              style={{
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                gap: 8,
                marginBottom: 4
              }}
            >
              <strong style={{ fontSize: 14.5 }}>网易云音乐</strong>
              <span className={`q-pill ${pillClass(netease?.status)}`}>
                <span className="dot" />
                {formatAccountStatusLabel(netease?.status)}
              </span>
            </div>
            <div className="sub-txt" style={{ marginBottom: 12 }}>
              {netease?.status === 'connected'
                ? '每 2 分钟自动巡检 · 登录状态正常'
                : '扫码连接，自动同步「我喜欢的音乐」'}
            </div>
            {renderCardActions({
              platform: 'netease',
              conn: netease,
              groupHasConnected: hasConnectedSource,
              sheet: 'ne',
              connectedLabel: isMobile ? '相册存码续期' : '扫码续期',
              renewLabel: '去续期',
              icon: 'qr'
            })}
          </article>

          <article className="glass card">
            <div
              style={{
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                gap: 8,
                marginBottom: 4
              }}
            >
              <strong style={{ fontSize: 14.5 }}>QQ 音乐</strong>
              <span className={`q-pill ${pillClass(qq?.status)}`}>
                <span className="dot" />
                {formatAccountStatusLabel(qq?.status)}
              </span>
            </div>
            <div className="sub-txt" style={{ marginBottom: 12 }}>
              {qq?.status === 'connected'
                ? '每 2 分钟自动巡检 · 登录状态正常'
                : '支持网页一键登录或手机扫码连接'}
            </div>
            {renderCardActions({
              platform: 'qq',
              conn: qq,
              groupHasConnected: hasConnectedSource,
              sheet: 'qq',
              connectedLabel: '重新登录',
              renewLabel: '重新登录',
              icon: isMobile ? 'qr' : 'globe'
            })}
          </article>
        </div>
      </div>

      {/* 2. 同步到的目标库（2 列） */}
      <div className="conn-group">
        <div className="conn-group-head">
          <strong className="conn-group-title">同步到的目标库</strong>
          <span className="conn-group-sub">把找到的正版曲目静默写入这些曲库</span>
        </div>

        <div className="grid-2">
          <article className="glass card">
            <div
              style={{
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                gap: 8,
                marginBottom: 4
              }}
            >
              <strong style={{ fontSize: 14.5 }}>Apple Music</strong>
              <span className={`q-pill ${pillClass(appleMusic?.status)}`}>
                <span className="dot" />
                {formatAccountStatusLabel(appleMusic?.status)}
              </span>
            </div>
            <div className="sub-txt" style={{ marginBottom: 12 }}>
              {appleMusic?.status === 'connected'
                ? '曲库连接良好 · 支持自动写入'
                : '连接后即可将红心歌曲静默写入曲库'}
            </div>
            {renderCardActions({
              platform: 'apple_music',
              conn: appleMusic,
              groupHasConnected: hasConnectedTarget,
              sheet: 'am',
              connectedLabel: '重新登录',
              renewLabel: '重新登录',
              icon: 'globe'
            })}
          </article>

          <article className="glass card">
            <div
              style={{
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                gap: 8,
                marginBottom: 4
              }}
            >
              <strong style={{ fontSize: 14.5 }}>Spotify</strong>
              <span className={`q-pill ${pillClass(spotify?.status)}`}>
                <span className="dot" />
                {formatAccountStatusLabel(spotify?.status)}
              </span>
            </div>
            <div className="sub-txt" style={{ marginBottom: 12 }}>
              {spotify?.status === 'connected'
                ? '官方授权已连接 · 自动静默续期'
                : '通过官方页面授权，安全自动续期'}
            </div>
            {renderCardActions({
              platform: 'spotify',
              conn: spotify,
              groupHasConnected: hasConnectedTarget,
              sheet: 'sp',
              connectedLabel: '重新授权',
              renewLabel: '重新授权',
              icon: 'globe'
            })}
          </article>
        </div>
      </div>

      {/* 3. 历史红心同步起点 */}
      <article className="glass card" style={{ marginBottom: 12 }}>
        <div
          style={{
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            flexWrap: 'wrap',
            gap: 8,
            marginBottom: 10
          }}
        >
          <div>
            <div style={{ fontWeight: 600, fontSize: 13.5 }}>历史红心同步起点</div>
            <div className="sub-txt">决定是否补同步你以前点过的「我喜欢」</div>
          </div>
          <div className="seg-row" role="radiogroup" aria-label="同步起点">
            <button
              type="button"
              role="radio"
              aria-checked={syncScope === 'now'}
              className={`seg-opt ${syncScope === 'now' ? 'active' : ''}`}
              onClick={() => {
                updateSourcePref(activeImportSource, {
                  syncScope: 'now',
                  lastImportHint: null,
                  resumeState: null
                });
              }}
            >
              仅从现在开始
            </button>
            <button
              type="button"
              role="radio"
              aria-checked={syncScope === 'since_date'}
              className={`seg-opt ${syncScope === 'since_date' ? 'active' : ''}`}
              onClick={() => {
                updateSourcePref(activeImportSource, {
                  syncScope: 'since_date',
                  lastImportHint: null,
                  resumeState: null
                });
              }}
            >
              从指定日期起
            </button>
            <button
              type="button"
              role="radio"
              aria-checked={syncScope === 'all'}
              className={`seg-opt ${syncScope === 'all' ? 'active' : ''}`}
              onClick={() => {
                updateSourcePref(activeImportSource, {
                  syncScope: 'all',
                  lastImportHint: null,
                  resumeState: null
                });
              }}
            >
              全部历史
            </button>
          </div>
        </div>

        {connectedSources.length >= 2 ? (
          <div className="source-switch-row" role="radiogroup" aria-label="历史导入来源">
            {connectedSources.map((srcId) => {
              const isSrcImporting = activeImport?.sourcePlatform === srcId;
              const isSrcQueued = importQueue.some((task) => task.sourcePlatform === srcId);
              const statusSuffix = isSrcImporting
                ? ' · 导入中'
                : isSrcQueued
                  ? ' · 已排队'
                  : '';
              return (
                <button
                  key={srcId}
                  type="button"
                  role="radio"
                  aria-checked={activeImportSource === srcId}
                  className={`source-pill ${activeImportSource === srcId ? 'active' : ''} ${isSrcImporting ? 'is-importing' : isSrcQueued ? 'is-queued' : ''}`}
                  onClick={() => selectImportSource(srcId)}
                >
                  {isSrcImporting || isSrcQueued ? <span className="source-pill-dot" /> : null}
                  <span>{`${formatPlatformName(srcId)}${statusSuffix}`}</span>
                </button>
              );
            })}
          </div>
        ) : null}

        {syncScope === 'now' ? (
          <div className="sub-txt">只自动同步今后新点的红心，不导入过往历史收藏。</div>
        ) : syncScope === 'since_date' ? (
          <>
            <div
              style={{
                display: 'flex',
                flexWrap: 'wrap',
                alignItems: 'center',
                gap: 8,
                paddingTop: 4
              }}
            >
              <label htmlFor="since-date" className="sub-txt" style={{ fontWeight: 500 }}>
                起始日期：
              </label>
              <input
                id="since-date"
                className="date-inp mono"
                type="date"
                aria-label="起始日期"
                value={sinceDate}
                onChange={(event) =>
                  updateSourcePref(activeImportSource, {
                    sinceDate: event.target.value,
                    resumeState: null
                  })
                }
              />
              <button
                type="button"
                className="btn-sec"
                disabled={isCurrentImporting}
                onClick={() => handleImportHistory('since_date')}
              >
                {getImportButtonLabel('since_date')}
              </button>
            </div>
            <div className="sub-txt" style={{ marginTop: 6 }}>
              {currentImportHint ?? '若来源平台未提供精确点赞日期，将按最近收藏顺序分批导入。'}
            </div>
          </>
        ) : (
          <div
            style={{
              display: 'flex',
              flexWrap: 'wrap',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 8,
              paddingTop: 4
            }}
          >
            <span className="sub-txt">
              {currentImportHint ?? '分批导入过往全部「我喜欢」，已在库中的歌曲会自动跳过。'}
            </span>
            <button
              type="button"
              className="btn-sec"
              disabled={isCurrentImporting}
              onClick={() => handleImportHistory('all')}
            >
              {getImportButtonLabel('all')}
            </button>
          </div>
        )}
      </article>

      {/* 4. AI 智能版本识别（开关与模型服务摘要强联动） */}
      <article className="glass card" style={{ marginBottom: 12 }}>
        <div
          style={{
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            gap: 12
          }}
        >
          <div>
            <div style={{ fontWeight: 600, fontSize: 13.5 }}>AI 智能版本识别</div>
            <div className="sub-txt">
              同版优先，遇到目标平台没有的非官方剪辑或改名时请 AI 帮找正版原曲；关闭则仅走基础精确匹配
            </div>
          </div>
          <button
            type="button"
            className="switch-hit"
            role="switch"
            aria-checked={settings.aiFallbackEnabled}
            aria-label="AI 智能版本识别"
            onClick={() => void handleToggleAiFallback()}
          >
            <span className="ios-track" />
          </button>
        </div>

        {settings.aiFallbackEnabled ? (
          <div
            className="inline-panel"
            style={{
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              flexWrap: 'wrap',
              gap: 10
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0, flex: 1 }}>
              <span
                style={{
                  width: 36,
                  height: 36,
                  borderRadius: 11,
                  background: llmConfigured ? 'rgba(232,74,39,0.12)' : 'rgba(28,25,23,0.07)',
                  color: llmConfigured ? '#E84A27' : '#57534E',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  flexShrink: 0
                }}
              >
                <SparkIcon />
              </span>
              <div style={{ minWidth: 0 }}>
                <div
                  style={{
                    fontWeight: 600,
                    fontSize: 12.5,
                    display: 'flex',
                    alignItems: 'center',
                    gap: 6,
                    flexWrap: 'wrap'
                  }}
                >
                  <span>AI 模型服务</span>
                  {llmConfigured ? (
                    <span
                      className="q-pill"
                      style={{ background: 'rgba(16,185,129,0.12)', color: '#047857' }}
                    >
                      <span className="dot" style={{ background: '#10B981' }} />
                      就绪
                    </span>
                  ) : (
                    <span
                      className="q-pill"
                      style={{ background: 'rgba(245,158,11,0.15)', color: '#92400E' }}
                    >
                      待配置
                    </span>
                  )}
                </div>
                <div className="sub-txt" style={{ marginTop: 1 }}>
                  {llmSummaryText}
                </div>
              </div>
            </div>
            <button
              type="button"
              className={llmConfigured ? 'btn-sec' : 'btn-pri'}
              onClick={() => setActiveSheet('llm')}
            >
              <span>{llmConfigured ? '更换或测试模型' : '去配置 AI 模型'}</span>
              <ChevronRightIcon />
            </button>
          </div>
        ) : null}
      </article>

      {/* 5. 底部低调折叠项：高级同步设置 */}
      <div style={{ padding: '2px 4px' }}>
        <button
          type="button"
          className="btn-ghost"
          style={{ paddingLeft: 2 }}
          onClick={() => setAdvOpen((prev) => !prev)}
        >
          高级同步设置 {advOpen ? '▴' : '▾'}
        </button>

        {advOpen ? (
          <div className="glass card" style={{ marginTop: 6, padding: '12px 16px' }}>
            <div
              style={{
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                gap: 12
              }}
            >
              <div>
                <div style={{ fontWeight: 600, fontSize: 12.5 }}>后台自动静默同步</div>
                <div className="sub-txt">
                  默认开启：每 2 分钟自动发现新红心并静默同步，一般无需关闭
                </div>
              </div>
              <button
                type="button"
                className="switch-hit"
                role="switch"
                aria-checked={settings.autoSyncEnabled}
                aria-label="后台自动静默同步"
                onClick={() => void onToggleSetting('autoSyncEnabled')}
              >
                <span className="ios-track" />
              </button>
            </div>
          </div>
        ) : null}
      </div>

      {/* 浮层 Sheets */}
      <LlmConfigSheet
        open={activeSheet === 'llm'}
        api={api}
        config={llmConfig}
        presets={settings.presets}
        onClose={() => setActiveSheet('')}
        onSaved={onRefreshConnections}
        onToast={onToast}
      />

      <AppleMusicAuthSheet
        open={activeSheet === 'am'}
        api={api}
        isMobile={isMobile}
        connected={appleMusic?.status === 'connected'}
        hasBinding={Boolean(appleMusic)}
        onClose={() => setActiveSheet('')}
        onConnected={onRefreshConnections}
        onToast={onToast}
      />

      <SpotifyAuthSheet
        open={activeSheet === 'sp'}
        api={api}
        isMobile={isMobile}
        connected={spotify?.status === 'connected'}
        hasBinding={Boolean(spotify)}
        clientId={settings.spotifyClientId}
        callbackError={spotifyCallbackError}
        onClearCallbackError={onClearSpotifyCallbackError}
        onClose={() => setActiveSheet('')}
        onConnected={onRefreshConnections}
        onToast={onToast}
        onRedirect={onSpotifyRedirect}
      />

      <QishuiAuthSheet
        open={activeSheet === 'qs'}
        api={api}
        isMobile={isMobile}
        connected={qishui?.status === 'connected'}
        hasBinding={Boolean(qishui)}
        onClose={() => setActiveSheet('')}
        onConnected={onRefreshConnections}
        onToast={onToast}
      />

      <NeteaseAuthSheet
        open={activeSheet === 'ne'}
        api={api}
        isMobile={isMobile}
        connected={netease?.status === 'connected'}
        hasBinding={Boolean(netease)}
        bridgeUrl={settings.neteaseBridgeUrl}
        onClose={() => setActiveSheet('')}
        onConnected={onRefreshConnections}
        onToast={onToast}
      />

      <QqAuthSheet
        open={activeSheet === 'qq'}
        api={api}
        isMobile={isMobile}
        connected={qq?.status === 'connected'}
        hasBinding={Boolean(qq)}
        onClose={() => setActiveSheet('')}
        onConnected={onRefreshConnections}
        onToast={onToast}
      />
    </section>
  );
}
