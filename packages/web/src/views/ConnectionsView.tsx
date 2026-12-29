import { useState } from 'react';
import {
  AppleMusicAuthSheet,
  QishuiAuthSheet,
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
import { formatAccountStatusLabel, sanitizeErrorMessage } from '../lib/copy';
import type { PublicConnectionView, UserSettingsView } from '../lib/types';

interface ConnectionsViewProps {
  api: MusicPilotApi;
  connections: PublicConnectionView[];
  settings: UserSettingsView;
  onRefreshConnections: () => Promise<void>;
  onToggleSetting: (key: 'autoSyncEnabled' | 'aiFallbackEnabled') => Promise<void>;
  onToast: (message: string, tone?: 'info' | 'error') => void;
}

type SyncScope = 'now' | 'since_date' | 'all';
type ActiveSheet = '' | 'llm' | 'am' | 'qs';

export function ConnectionsView({
  api,
  connections,
  settings,
  onRefreshConnections,
  onToggleSetting,
  onToast
}: ConnectionsViewProps) {
  const isMobile = useIsMobileViewport(640);

  const [syncScope, setSyncScope] = useState<SyncScope>('now');
  const [sinceDate, setSinceDate] = useState<string>(() => {
    const now = new Date();
    return `${now.getFullYear()}-01-01`;
  });
  const [importing, setImporting] = useState<boolean>(false);
  const [importHint, setImportHint] = useState<string | null>(null);

  const [advOpen, setAdvOpen] = useState<boolean>(false);
  const [activeSheet, setActiveSheet] = useState<ActiveSheet>('');
  const [verifyingPlatform, setVerifyingPlatform] = useState<'qishui' | 'apple_music' | null>(null);

  const qishui = connections.find((item) => item.platform === 'qishui');
  const appleMusic = connections.find((item) => item.platform === 'apple_music');

  const llmConfig = settings.llmConfig;
  const llmConfigured = settings.aiConfigured || (llmConfig !== undefined && llmConfig.source !== 'none');
  const llmSummaryText =
    llmConfigured && llmConfig?.modelId
      ? `${resolvePresetLabel(llmConfig.provider, settings.presets)} · ${llmConfig.modelId}`
      : llmConfigured
        ? '已检测到可用模型配置'
        : '尚未配置 · 选一个常用服务商或本机 Ollama 即可开启';

  const handleVerifyQishui = async () => {
    if (verifyingPlatform) return;
    setVerifyingPlatform('qishui');
    try {
      const res = await api.verifyQishui();
      if (res.valid) {
        const latency = typeof res.latencyMs === 'number' ? ` (${res.latencyMs}ms)` : '';
        onToast(`汽水音乐连通正常 · 账号状态有效${latency}`);
      } else {
        onToast(sanitizeErrorMessage(res.reason, '汽水音乐需要重新扫码续期'), 'error');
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

  const handleVerifyAppleMusic = async () => {
    if (verifyingPlatform) return;
    setVerifyingPlatform('apple_music');
    try {
      const res = await api.verifyAppleMusic();
      if (res.valid) {
        const latency = typeof res.latencyMs === 'number' ? ` (${res.latencyMs}ms)` : '';
        onToast(`Apple Music 连通正常${latency}`);
      } else {
        onToast(sanitizeErrorMessage(res.reason, 'Apple Music 需要重新登录续期'), 'error');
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

  const handleImportHistory = async (mode: 'since_date' | 'all') => {
    if (importing) return;
    if (mode === 'since_date' && !/^\d{4}-\d{2}-\d{2}$/.test(sinceDate)) {
      onToast('请先选择有效的起始日期', 'error');
      return;
    }

    setImporting(true);
    setImportHint(null);
    const MAX_IMPORT_PAGES = 20;
    const rangeParam = mode === 'since_date' ? 'since' : 'all';
    const scopeLabel = mode === 'since_date' ? `${sinceDate} 起` : '全部历史';
    let page = 1;
    let cursor: string | null = null;
    let importSessionId: string | null = null;
    let totalImported = 0;
    let totalFailed = 0;
    let totalUnavailable = 0;
    let usedFallback = false;
    let hasMoreRemaining = false;
    const seenCursors = new Set<string>();

    try {
      for (let i = 0; i < MAX_IMPORT_PAGES; i += 1) {
        const res = await api.importQishuiHistory({
          range: rangeParam,
          since: mode === 'since_date' ? sinceDate : undefined,
          page,
          pageSize: 50,
          cursor,
          importSessionId
        });
        if (res.importSessionId) {
          importSessionId = res.importSessionId;
        }
        totalImported += res.importedCount;
        totalFailed += res.batch?.failed ?? 0;
        totalUnavailable += res.batch?.unavailable ?? 0;
        if (res.filterMode === 'recent_fallback') {
          usedFallback = true;
        }
        if (res.aborted || res.status === 'aborted') {
          const msg = sanitizeErrorMessage(
            res.message,
            '汽水音乐绑定已变更或已断开，已中止后续历史导入'
          );
          setImportHint(msg);
          onToast(msg, 'error');
          return;
        }
        if (res.batch?.abortedByAuthExpired) {
          const msg = `导入中途授权过期：已拉取 ${totalImported} 首，失败 ${totalFailed} 首，请重新连接后继续`;
          setImportHint(msg);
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
      }

      if (totalFailed > 0) {
        const msg = `「${scopeLabel}」导入完成：处理 ${totalImported} 首，失败 ${totalFailed} 首${totalUnavailable > 0 ? `，${totalUnavailable} 首暂无正版` : ''}${hasMoreRemaining ? '（仍有剩余历史）' : ''}`;
        setImportHint(msg);
        onToast(msg, 'error');
      } else if (hasMoreRemaining) {
        const msg = `已导入 ${totalImported} 首（达到单次上限），仍有剩余历史可再次点击继续`;
        setImportHint(msg);
        onToast(msg);
      } else if (usedFallback) {
        const msg = `平台未提供精确点赞日期，已按最近收藏顺序导入 ${totalImported} 首`;
        setImportHint(msg);
        onToast(`已完成「${scopeLabel}」历史导入（${totalImported} 首）`);
      } else {
        const msg = `已按「${scopeLabel}」导入 ${totalImported} 首`;
        setImportHint(msg);
        onToast(`已完成「${scopeLabel}」历史导入（${totalImported} 首）`);
      }
    } catch (err) {
      const msg =
        err instanceof ApiError
          ? sanitizeErrorMessage(err.message, '历史导入未完成，请稍后重试')
          : '历史导入未完成，请稍后重试';
      const prefix = totalImported > 0 ? `已拉取 ${totalImported} 首后中断：` : '';
      setImportHint(`${prefix}${msg}`);
      onToast(`${prefix}${msg}`, 'error');
    } finally {
      setImporting(false);
    }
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

  return (
    <section>
      <div className="page-head">
        <h1 className="page-title">平台连接与设置</h1>
        <div className="sub-txt" style={{ marginTop: 2 }}>
          管理已连接的音乐账号、历史同步起点与 AI 智能匹配
        </div>
      </div>

      {/* 1. 对称平等的平台连接卡片 */}
      <div className="grid-2" style={{ marginBottom: 12 }}>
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

          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center' }}>
            <button
              type="button"
              className={qishui?.status === 'connected' ? 'btn-sec' : 'btn-pri'}
              onClick={() => setActiveSheet('qs')}
            >
              <QrIcon />
              <span>
                {qishui?.status === 'connected'
                  ? isMobile
                    ? '相册存码续期'
                    : '扫码续期'
                  : isMobile
                    ? '相册存码连接'
                    : '扫码连接'}
              </span>
            </button>
            <button
              type="button"
              className="btn-sec"
              disabled={verifyingPlatform !== null || !qishui}
              onClick={() => void handleVerifyQishui()}
            >
              {verifyingPlatform === 'qishui' ? '测试中...' : '测试连通'}
            </button>
          </div>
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

          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center' }}>
            <button
              type="button"
              className={appleMusic?.status === 'connected' ? 'btn-sec' : 'btn-pri'}
              onClick={() => setActiveSheet('am')}
            >
              <GlobeIcon />
              <span>
                {isMobile
                  ? '查看登录方式'
                  : appleMusic?.status === 'connected'
                    ? '重新登录'
                    : '一键打开网页登录'}
              </span>
            </button>
            <button
              type="button"
              className="btn-sec"
              disabled={verifyingPlatform !== null || !appleMusic}
              onClick={() => void handleVerifyAppleMusic()}
            >
              {verifyingPlatform === 'apple_music' ? '测试中...' : '测试连通'}
            </button>
          </div>
        </article>
      </div>

      {/* 2. 历史红心同步起点 */}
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
                setSyncScope('now');
                setImportHint(null);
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
                setSyncScope('since_date');
                setImportHint(null);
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
                setSyncScope('all');
                setImportHint(null);
              }}
            >
              全部历史
            </button>
          </div>
        </div>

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
                onChange={(event) => setSinceDate(event.target.value)}
              />
              <button
                type="button"
                className="btn-sec"
                disabled={importing}
                onClick={() => void handleImportHistory('since_date')}
              >
                {importing ? '导入中...' : '立即补同步'}
              </button>
            </div>
            <div className="sub-txt" style={{ marginTop: 6 }}>
              {importHint ?? '若来源平台未提供精确点赞日期，将按最近收藏顺序分批导入。'}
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
              {importHint ?? '分批导入过往全部「我喜欢」，已在库中的歌曲会自动跳过。'}
            </span>
            <button
              type="button"
              className="btn-sec"
              disabled={importing}
              onClick={() => void handleImportHistory('all')}
            >
              {importing ? '导入中...' : '开始导入全部历史'}
            </button>
          </div>
        )}
      </article>

      {/* 3. AI 智能版本识别（开关与模型服务摘要强联动） */}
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

      {/* 4. 底部低调折叠项：高级同步设置 */}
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
        onClose={() => setActiveSheet('')}
        onConnected={onRefreshConnections}
        onToast={onToast}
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
    </section>
  );
}
