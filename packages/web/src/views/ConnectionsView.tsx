import { type FormEvent, useEffect, useRef, useState } from 'react';
import { ApiError, type MusicPilotApi } from '../lib/api';
import {
  formatAccountStatusLabel,
  formatImportRangeLabel,
  sanitizeErrorMessage
} from '../lib/copy';
import type {
  ImportRange,
  LlmConfigView,
  PublicConnectionView,
  QrStartResponse,
  UserSettingsView
} from '../lib/types';

interface ConnectionsViewProps {
  api: MusicPilotApi;
  connections: PublicConnectionView[];
  settings: UserSettingsView;
  onRefreshConnections: () => Promise<void>;
  onToggleSetting: (key: 'autoSyncEnabled' | 'aiFallbackEnabled') => Promise<void>;
  onToast: (message: string, tone?: 'info' | 'error') => void;
}

type LlmPresetKey = 'ollama' | 'openai' | 'anthropic' | 'openai-compatible';

interface LlmPreset {
  key: LlmPresetKey;
  label: string;
  provider: string;
  defaultBaseUrl: string;
  modelPlaceholder: string;
  baseUrlPlaceholder: string;
  apiKeyOptional: boolean;
}

const LLM_PRESETS: readonly LlmPreset[] = [
  {
    key: 'ollama',
    label: '本地模型 (Ollama / 兼容接口)',
    provider: 'ollama',
    defaultBaseUrl: 'http://127.0.0.1:11434/v1',
    modelPlaceholder: '例如 qwen2.5',
    baseUrlPlaceholder: 'http://127.0.0.1:11434/v1',
    apiKeyOptional: true
  },
  {
    key: 'openai',
    label: 'OpenAI',
    provider: 'openai',
    defaultBaseUrl: 'https://api.openai.com/v1',
    modelPlaceholder: '例如 gpt-4o-mini',
    baseUrlPlaceholder: 'https://api.openai.com/v1',
    apiKeyOptional: false
  },
  {
    key: 'anthropic',
    label: 'Anthropic',
    provider: 'anthropic',
    defaultBaseUrl: 'https://api.anthropic.com',
    modelPlaceholder: '例如 claude-3-5-haiku-latest',
    baseUrlPlaceholder: 'https://api.anthropic.com',
    apiKeyOptional: false
  },
  {
    key: 'openai-compatible',
    label: '自定义兼容接口',
    provider: 'openai-compatible',
    defaultBaseUrl: '',
    modelPlaceholder: '例如 deepseek-chat',
    baseUrlPlaceholder: 'https://your-endpoint.example/v1',
    apiKeyOptional: true
  }
];

function inferPresetKey(config?: LlmConfigView): LlmPresetKey {
  const provider = (config?.provider ?? '').toLowerCase();
  if (provider === 'openai') return 'openai';
  if (provider === 'anthropic') return 'anthropic';
  if (provider === 'openai-compatible') return 'openai-compatible';
  return 'ollama';
}

function formatLlmSummary(config?: LlmConfigView): string | null {
  if (!config?.modelId) return null;
  const provider = (config.provider ?? '').toLowerCase();
  const label =
    provider === 'ollama'
      ? '本地模型'
      : provider === 'openai'
        ? 'OpenAI'
        : provider === 'anthropic'
          ? 'Anthropic'
          : '兼容接口';
  return `${label} · ${config.modelId}`;
}

export function ConnectionsView({
  api,
  connections,
  settings,
  onRefreshConnections,
  onToggleSetting,
  onToast
}: ConnectionsViewProps) {
  const [importRange, setImportRange] = useState<ImportRange>('1y');
  const [importing, setImporting] = useState(false);
  const [importHint, setImportHint] = useState<string | null>(null);

  const [qrOpen, setQrOpen] = useState(false);
  const [qrSession, setQrSession] = useState<QrStartResponse | null>(null);
  const [qrMessage, setQrMessage] = useState<string>('点击启动扫码会话');
  const [qrBusy, setQrBusy] = useState(false);
  const qrTimerRef = useRef<number | null>(null);

  const [amManualOpen, setAmManualOpen] = useState(false);
  const [amWebSessionId, setAmWebSessionId] = useState<string | null>(null);
  const [amWebStatusMessage, setAmWebStatusMessage] = useState<string | null>(null);
  const [amWebHintTone, setAmWebHintTone] = useState<'info' | 'warn'>('info');
  const [developerToken, setDeveloperToken] = useState('');
  const [mediaUserToken, setMediaUserToken] = useState('');
  const [storefront, setStorefront] = useState('cn');
  const [amBusy, setAmBusy] = useState(false);
  const amWebTimerRef = useRef<number | null>(null);

  const llmConfig = settings.llmConfig;
  const llmSummary = formatLlmSummary(llmConfig);
  const [llmOpen, setLlmOpen] = useState(false);
  const [llmPreset, setLlmPreset] = useState<LlmPresetKey>(() => inferPresetKey(llmConfig));
  const [llmBaseUrl, setLlmBaseUrl] = useState<string>(
    () => llmConfig?.baseUrl ?? 'http://127.0.0.1:11434/v1'
  );
  const [llmModelId, setLlmModelId] = useState<string>(() => llmConfig?.modelId ?? '');
  const [llmApiKey, setLlmApiKey] = useState<string>('');
  const [llmBusy, setLlmBusy] = useState(false);
  const [llmTesting, setLlmTesting] = useState(false);
  const [llmFeedback, setLlmFeedback] = useState<{ ok: boolean; message: string } | null>(null);

  const qishui = connections.find((item) => item.platform === 'qishui');
  const appleMusic = connections.find((item) => item.platform === 'apple_music');

  useEffect(() => {
    if (llmOpen) return;
    const presetKey = inferPresetKey(llmConfig);
    setLlmPreset(presetKey);
    const preset = LLM_PRESETS.find((item) => item.key === presetKey) ?? LLM_PRESETS[0]!;
    setLlmBaseUrl(llmConfig?.baseUrl ?? preset.defaultBaseUrl);
    setLlmModelId(llmConfig?.modelId ?? '');
  }, [llmConfig, llmOpen]);

  useEffect(() => {
    return () => {
      if (qrTimerRef.current !== null) {
        window.clearTimeout(qrTimerRef.current);
      }
      if (amWebTimerRef.current !== null) {
        window.clearTimeout(amWebTimerRef.current);
      }
    };
  }, []);

  const stopQrPolling = () => {
    if (qrTimerRef.current !== null) {
      window.clearTimeout(qrTimerRef.current);
      qrTimerRef.current = null;
    }
  };

  const stopAmWebPolling = () => {
    if (amWebTimerRef.current !== null) {
      window.clearTimeout(amWebTimerRef.current);
      amWebTimerRef.current = null;
    }
  };

  const pollQr = (sessionId: string) => {
    stopQrPolling();
    qrTimerRef.current = window.setTimeout(async () => {
      try {
        const res = await api.pollQishuiQr(sessionId);
        setQrMessage(res.message);
        if (res.status === 'confirmed') {
          setQrOpen(false);
          setQrSession(null);
          onToast('汽水音乐续期成功');
          await onRefreshConnections();
          return;
        }
        if (res.status === 'cancelled' || res.status === 'expired' || res.status === 'failed') {
          setQrSession(null);
          return;
        }
        pollQr(sessionId);
      } catch {
        setQrMessage('扫码状态暂未确认，请稍后重试');
      }
    }, 3000);
  };

  const pollAppleMusicWebLogin = (sessionId: string) => {
    stopAmWebPolling();
    amWebTimerRef.current = window.setTimeout(async () => {
      try {
        const res = await api.pollAppleMusicWebLogin(sessionId);
        setAmWebStatusMessage(res.message);
        if (res.status === 'confirmed') {
          stopAmWebPolling();
          setAmWebSessionId(null);
          setAmWebStatusMessage(null);
          onToast('Apple Music 已连接');
          await onRefreshConnections();
          return;
        }
        if (res.status === 'expired' || res.status === 'failed') {
          stopAmWebPolling();
          setAmWebSessionId(null);
          setAmWebHintTone('warn');
          return;
        }
        pollAppleMusicWebLogin(sessionId);
      } catch {
        stopAmWebPolling();
        setAmWebSessionId(null);
        setAmWebHintTone('warn');
        setAmWebStatusMessage('网页登录状态查询中断，请稍后重试');
      }
    }, 2000);
  };

  const handleStartQr = async () => {
    if (qrOpen) {
      stopQrPolling();
      setQrOpen(false);
      return;
    }
    setQrOpen(true);
    setQrBusy(true);
    setQrMessage('正在获取汽水音乐登录二维码...');
    try {
      const session = await api.startQishuiQr();
      setQrSession(session);
      setQrMessage('请打开汽水音乐 App 扫码确认');
      pollQr(session.sessionId);
    } catch (err) {
      setQrMessage(
        err instanceof ApiError
          ? sanitizeErrorMessage(err.message, '未能获取二维码，请稍后重试')
          : '未能获取二维码，请稍后重试'
      );
    } finally {
      setQrBusy(false);
    }
  };

  const handleImportHistory = async () => {
    if (importing) return;
    setImporting(true);
    setImportHint(null);
    const MAX_IMPORT_PAGES = 20;
    const rangeLabel = formatImportRangeLabel(importRange);
    let page = 1;
    let cursor: string | null = null;
    let totalImported = 0;
    let totalFailed = 0;
    let totalUnavailable = 0;
    let usedFallback = false;
    let hasMoreRemaining = false;
    const seenCursors = new Set<string>();

    try {
      for (let i = 0; i < MAX_IMPORT_PAGES; i += 1) {
        const res = await api.importQishuiHistory({
          range: importRange,
          page,
          pageSize: 50,
          cursor
        });
        totalImported += res.importedCount;
        totalFailed += res.batch?.failed ?? 0;
        totalUnavailable += res.batch?.unavailable ?? 0;
        if (res.filterMode === 'recent_fallback') {
          usedFallback = true;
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
        const msg = `「${rangeLabel}」导入完成：处理 ${totalImported} 首，失败 ${totalFailed} 首${totalUnavailable > 0 ? `，${totalUnavailable} 首暂无正版` : ''}${hasMoreRemaining ? '（仍有剩余历史）' : ''}`;
        setImportHint(msg);
        onToast(msg, 'error');
      } else if (hasMoreRemaining) {
        const msg = `已导入 ${totalImported} 首（达到单次上限），仍有剩余历史可再次点击继续`;
        setImportHint(msg);
        onToast(msg);
      } else if (usedFallback) {
        const msg = `平台未提供点赞时间戳，已按最近收藏顺序导入 ${totalImported} 首`;
        setImportHint(msg);
        onToast(`已完成「${rangeLabel}」历史导入（${totalImported} 首）`);
      } else {
        const msg = `已按「${rangeLabel}」导入 ${totalImported} 首`;
        setImportHint(msg);
        onToast(`已完成「${rangeLabel}」历史导入（${totalImported} 首）`);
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

  const handleStartAppleMusicWebLogin = async () => {
    if (amBusy) return;
    setAmBusy(true);
    setAmWebHintTone('info');
    setAmWebStatusMessage('正在拉起本机浏览器打开 Apple Music...');
    try {
      const res = await api.startAppleMusicWebLogin();
      setAmWebSessionId(res.sessionId);
      setAmWebStatusMessage(
        res.message || '已在弹出的浏览器窗口中打开 Apple Music，登录完成后会自动识别并保存'
      );
      pollAppleMusicWebLogin(res.sessionId);
    } catch (err) {
      setAmWebSessionId(null);
      setAmWebHintTone('warn');
      if (err instanceof ApiError && err.code === 'BROWSER_UNAVAILABLE') {
        setAmManualOpen(true);
        setAmWebStatusMessage(
          '当前环境未检测到可用图形浏览器，已为你展开下方「高级：手动粘贴凭证」'
        );
      } else {
        setAmWebStatusMessage(
          err instanceof ApiError
            ? sanitizeErrorMessage(err.message, '未能打开登录窗口，请展开手动粘贴重试')
            : '未能打开登录窗口，请展开手动粘贴重试'
        );
      }
    } finally {
      setAmBusy(false);
    }
  };

  const handleCancelAppleMusicWebLogin = async () => {
    const activeSessionId = amWebSessionId;
    stopAmWebPolling();
    setAmWebSessionId(null);
    setAmWebStatusMessage('已取消网页登录');
    setAmWebHintTone('info');
    if (activeSessionId) {
      try {
        await api.cancelAppleMusicWebLogin(activeSessionId);
      } catch {
        // 会话可能已自动结束
      }
    }
  };

  const handleVerifyAppleMusic = async () => {
    if (amBusy) return;
    setAmBusy(true);
    try {
      const res = await api.verifyAppleMusic();
      if (res.valid) {
        onToast('Apple Music 连通正常');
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
      setAmBusy(false);
    }
  };

  const handleSaveManualAppleMusic = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (amBusy || !developerToken.trim() || !mediaUserToken.trim()) return;
    setAmBusy(true);
    try {
      await api.connectAppleMusic({
        developerToken: developerToken.trim(),
        mediaUserToken: mediaUserToken.trim(),
        storefront: storefront.trim().toLowerCase() || 'cn'
      });
      setDeveloperToken('');
      setMediaUserToken('');
      setAmManualOpen(false);
      setAmWebStatusMessage(null);
      onToast('Apple Music 凭证已加密保存');
      await onRefreshConnections();
    } catch (err) {
      onToast(
        err instanceof ApiError
          ? sanitizeErrorMessage(err.message, '凭证验证未通过，请检查后重试')
          : '凭证验证未通过，请检查后重试',
        'error'
      );
    } finally {
      setAmBusy(false);
    }
  };

  const handleSelectLlmPreset = (preset: LlmPreset) => {
    setLlmPreset(preset.key);
    setLlmBaseUrl(preset.defaultBaseUrl);
    setLlmFeedback(null);
  };

  const handleSaveLlmConfig = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (llmBusy || !llmModelId.trim()) return;
    setLlmBusy(true);
    setLlmFeedback(null);
    const activePreset = LLM_PRESETS.find((item) => item.key === llmPreset) ?? LLM_PRESETS[0]!;
    try {
      await api.updateLlmSettings({
        provider: activePreset.provider,
        baseUrl: llmBaseUrl.trim() || null,
        modelId: llmModelId.trim(),
        apiKey: llmApiKey.trim() || undefined
      });
      setLlmApiKey('');
      setLlmOpen(false);
      onToast('AI 模型配置已保存并生效');
      await onRefreshConnections();
    } catch (err) {
      const msg =
        err instanceof ApiError
          ? sanitizeErrorMessage(err.message, '保存 AI 模型配置失败')
          : '保存 AI 模型配置失败，请检查后重试';
      setLlmFeedback({ ok: false, message: msg });
    } finally {
      setLlmBusy(false);
    }
  };

  const handleTestLlmConfig = async () => {
    if (llmTesting) return;
    setLlmTesting(true);
    setLlmFeedback(null);
    const activePreset = LLM_PRESETS.find((item) => item.key === llmPreset) ?? LLM_PRESETS[0]!;
    try {
      const res = await api.testLlmSettings({
        provider: activePreset.provider,
        baseUrl: llmBaseUrl.trim() || null,
        modelId: llmModelId.trim() || undefined,
        apiKey: llmApiKey.trim() || undefined
      });
      setLlmFeedback({ ok: res.ok, message: res.message });
    } catch (err) {
      const msg =
        err instanceof ApiError
          ? sanitizeErrorMessage(err.message, '测试连通失败，请检查接口地址与模型名称')
          : '测试连通失败，请检查接口地址与模型名称';
      setLlmFeedback({ ok: false, message: msg });
    } finally {
      setLlmTesting(false);
    }
  };

  const pillClass = (status: PublicConnectionView['status'] | undefined) => {
    if (status === 'connected') return 'synced';
    if (status === 'expired') return 'unavailable';
    if (status === 'error') return 'failed';
    return 'pending';
  };

  const activeLlmPreset = LLM_PRESETS.find((item) => item.key === llmPreset) ?? LLM_PRESETS[0]!;

  return (
    <section>
      <div className="page-head">
        <h1 className="page-title">平台连接与同步偏好</h1>
        <div className="page-subtitle">管理你的音乐来源、目标库与自动同步策略</div>
      </div>

      <div className="card-grid">
        {/* 汽水音乐（来源） */}
        <article className="glass card">
          <div
            style={{
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              marginBottom: 4
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: 7 }}>
              <strong style={{ fontSize: 14.5 }}>汽水音乐</strong>
              <span className="role-tag source">来源</span>
            </div>
            <span className={`q-pill ${pillClass(qishui?.status)}`}>
              <span className="dot" />
              {formatAccountStatusLabel(qishui?.status)}
            </span>
          </div>

          <div style={{ fontSize: 12, color: 'var(--mp-fg-muted)', marginBottom: 12 }}>
            每 2 分钟巡检新红心 · {qishui?.status === 'connected' ? '登录状态正常' : '扫码后开启静默巡检'}
          </div>

          <div
            style={{
              display: 'flex',
              flexWrap: 'wrap',
              gap: 7,
              alignItems: 'center',
              marginBottom: 8
            }}
          >
            <select
              className="select-pill"
              aria-label="历史导入时间范围"
              value={importRange}
              onChange={(event) => setImportRange(event.target.value as ImportRange)}
            >
              <option value="3m">最近 3 个月</option>
              <option value="1y">最近 1 年</option>
              <option value="all">全部历史</option>
            </select>
            <button
              type="button"
              className="btn-pri btn-pri-main"
              disabled={importing}
              onClick={() => void handleImportHistory()}
            >
              {importing ? '导入中...' : '导入历史我喜欢'}
            </button>
            <button
              type="button"
              className="btn-sec"
              disabled={qrBusy}
              onClick={() => void handleStartQr()}
            >
              {qrOpen ? '收起二维码' : '扫码续期'}
            </button>
          </div>

          <div style={{ fontSize: 11, color: 'var(--mp-fg-subtle)' }}>
            {importHint ?? '若平台未提供点赞时间，将按最近收藏顺序分批导入'}
          </div>

          {qrOpen ? (
            <div
              style={{
                marginTop: 10,
                padding: 12,
                borderRadius: 12,
                border: '1px dashed rgba(28,25,23,0.2)',
                display: 'flex',
                flexDirection: 'column',
                alignItems: 'center',
                gap: 8
              }}
            >
              {qrSession?.qrImageDataUrl ? (
                <img
                  src={qrSession.qrImageDataUrl}
                  alt="汽水音乐登录二维码"
                  style={{ width: 148, height: 148, borderRadius: 10 }}
                />
              ) : null}
              <div style={{ fontSize: 12, color: 'var(--mp-fg-secondary)', textAlign: 'center' }}>
                {qrMessage}
              </div>
            </div>
          ) : null}
        </article>

        {/* Apple Music（目标） */}
        <article className="glass card">
          <div
            style={{
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              marginBottom: 4
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: 7 }}>
              <strong style={{ fontSize: 14.5 }}>Apple Music</strong>
              <span className="role-tag target">目标</span>
            </div>
            <span className={`q-pill ${pillClass(appleMusic?.status)}`}>
              <span className="dot" />
              {formatAccountStatusLabel(appleMusic?.status)}
            </span>
          </div>

          <div style={{ fontSize: 12, color: 'var(--mp-fg-muted)', marginBottom: 12 }}>
            {appleMusic?.status === 'connected'
              ? '连通正常 · 未来支持反向同步'
              : '连接后即可将红心歌曲静默写入曲库'}
          </div>

          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 7, alignItems: 'center' }}>
            {amWebSessionId ? (
              <button
                type="button"
                className="btn-sec"
                onClick={() => void handleCancelAppleMusicWebLogin()}
              >
                取消登录
              </button>
            ) : (
              <button
                type="button"
                className="btn-pri btn-pri-main"
                disabled={amBusy}
                onClick={() => void handleStartAppleMusicWebLogin()}
              >
                {amBusy ? '启动中...' : '一键网页登录续期'}
              </button>
            )}
            <button
              type="button"
              className="btn-sec"
              disabled={amBusy || !appleMusic}
              onClick={() => void handleVerifyAppleMusic()}
            >
              测试连通
            </button>
          </div>

          {amWebStatusMessage ? (
            <div
              className="src-card"
              style={{
                marginTop: 10,
                padding: '9px 12px',
                borderRadius: 12,
                background:
                  amWebHintTone === 'warn'
                    ? 'var(--mp-status-warn-bg)'
                    : 'rgba(232, 74, 39, 0.08)',
                color:
                  amWebHintTone === 'warn'
                    ? 'var(--mp-status-warn-fg)'
                    : 'var(--mp-fg-secondary)',
                fontSize: 12
              }}
            >
              {amWebStatusMessage}
            </div>
          ) : null}

          <button
            type="button"
            className="btn-link"
            style={{ marginTop: 8 }}
            onClick={() => setAmManualOpen((prev) => !prev)}
          >
            高级：手动粘贴凭证 {amManualOpen ? '▴' : '▾'}
          </button>

          {amManualOpen ? (
            <form
              onSubmit={(event) => void handleSaveManualAppleMusic(event)}
              style={{ marginTop: 8, display: 'flex', flexDirection: 'column', gap: 7 }}
            >
              <input
                type="password"
                className="input-pill"
                placeholder="Developer Token"
                value={developerToken}
                onChange={(event) => setDeveloperToken(event.target.value)}
              />
              <input
                type="password"
                className="input-pill"
                placeholder="Media User Token"
                value={mediaUserToken}
                onChange={(event) => setMediaUserToken(event.target.value)}
              />
              <div style={{ display: 'flex', gap: 7 }}>
                <input
                  type="text"
                  className="input-pill"
                  style={{ width: 92 }}
                  placeholder="cn"
                  aria-label="区域码"
                  value={storefront}
                  onChange={(event) => setStorefront(event.target.value)}
                />
                <button
                  type="submit"
                  className="btn-pri btn-sm"
                  disabled={amBusy || !developerToken.trim() || !mediaUserToken.trim()}
                >
                  保存
                </button>
              </div>
            </form>
          ) : null}
        </article>
      </div>

      {/* 同步偏好设置 */}
      <article className="glass card" style={{ marginBottom: 12 }}>
        <div style={{ fontWeight: 600, fontSize: 13.5, marginBottom: 10 }}>同步偏好设置</div>

        <div
          style={{
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            gap: 12,
            padding: '7px 0',
            borderBottom: '1px solid rgba(28,25,23,0.07)'
          }}
        >
          <div>
            <div style={{ fontWeight: 600, fontSize: 12.5 }}>自动静默同步</div>
            <div style={{ fontSize: 11.5, color: 'var(--mp-fg-muted)' }}>
              发现新红心后自动写入目标库，关闭后仅保留手动「立即同步」
            </div>
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={settings.autoSyncEnabled}
            aria-label="自动静默同步"
            className={`ios-switch ${settings.autoSyncEnabled ? 'on' : ''}`}
            onClick={() => void onToggleSetting('autoSyncEnabled')}
          />
        </div>

        <div
          style={{
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            gap: 12,
            padding: '9px 0 6px'
          }}
        >
          <div>
            <div style={{ fontWeight: 600, fontSize: 12.5 }}>AI 兜底识别</div>
            <div style={{ fontSize: 11.5, color: 'var(--mp-fg-muted)' }}>
              遇到抖音翻唱、改名或现场剪辑时调用 AI 找正版；关闭则仅走复用记忆与精确直配
            </div>
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={settings.aiFallbackEnabled}
            aria-label="AI 兜底识别"
            className={`ios-switch ${settings.aiFallbackEnabled ? 'on' : ''}`}
            onClick={() => void onToggleSetting('aiFallbackEnabled')}
          />
        </div>

        {/* 内嵌 AI 模型配置区 */}
        <div
          style={{
            marginTop: 4,
            paddingTop: 9,
            borderTop: '1px dashed rgba(28,25,23,0.09)'
          }}
        >
          <div
            style={{
              display: 'flex',
              flexWrap: 'wrap',
              justifyContent: 'space-between',
              alignItems: 'center',
              gap: 8
            }}
          >
            <div style={{ fontSize: 11.5, color: settings.aiConfigured ? 'var(--mp-fg-secondary)' : 'var(--mp-status-warn-fg)' }}>
              {llmSummary
                ? `当前模型：${llmSummary}${llmConfig?.source === 'env' ? '（环境变量）' : ''}`
                : settings.aiConfigured
                  ? '已检测到可用模型配置'
                  : '尚未配置 AI 模型，配置后可自动识别翻唱与改名曲目'}
            </div>
            <button
              type="button"
              className="btn-sec btn-sm"
              onClick={() => {
                setLlmFeedback(null);
                setLlmOpen((prev) => !prev);
              }}
            >
              {llmOpen ? '收起配置' : llmSummary || settings.aiConfigured ? '修改配置' : '配置 AI 模型'}
            </button>
          </div>

          {llmOpen ? (
            <form
              onSubmit={(event) => void handleSaveLlmConfig(event)}
              style={{
                marginTop: 10,
                padding: 12,
                borderRadius: 14,
                background: 'rgba(255, 255, 255, 0.48)',
                border: '1px solid rgba(255, 255, 255, 0.72)',
                display: 'flex',
                flexDirection: 'column',
                gap: 9
              }}
            >
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                {LLM_PRESETS.map((preset) => (
                  <button
                    key={preset.key}
                    type="button"
                    className={`seg-pill ${llmPreset === preset.key ? 'active' : ''}`}
                    style={{ minHeight: 30, padding: '4px 11px', fontSize: 11.5 }}
                    onClick={() => handleSelectLlmPreset(preset)}
                  >
                    {preset.label}
                  </button>
                ))}
              </div>

              <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                <label style={{ fontSize: 11.5, color: 'var(--mp-fg-secondary)' }}>
                  接口地址 (Base URL)
                </label>
                <input
                  type="text"
                  className="input-pill"
                  aria-label="接口地址 (Base URL)"
                  placeholder={activeLlmPreset.baseUrlPlaceholder}
                  value={llmBaseUrl}
                  onChange={(event) => setLlmBaseUrl(event.target.value)}
                />
              </div>

              <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                <label style={{ fontSize: 11.5, color: 'var(--mp-fg-secondary)' }}>
                  模型名称 (Model ID)
                </label>
                <input
                  type="text"
                  className="input-pill"
                  aria-label="模型名称 (Model ID)"
                  placeholder={activeLlmPreset.modelPlaceholder}
                  value={llmModelId}
                  onChange={(event) => setLlmModelId(event.target.value)}
                />
              </div>

              <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                <label style={{ fontSize: 11.5, color: 'var(--mp-fg-secondary)' }}>
                  API Key {activeLlmPreset.apiKeyOptional ? '（本地模型可留空）' : ''}
                </label>
                <input
                  type="password"
                  className="input-pill"
                  aria-label="API Key"
                  placeholder={
                    llmConfig?.hasApiKey && llmConfig.apiKeyHint
                      ? `已保存 ${llmConfig.apiKeyHint}，留空保留原密钥`
                      : activeLlmPreset.apiKeyOptional
                        ? '可留空'
                        : '请输入 API Key'
                  }
                  value={llmApiKey}
                  onChange={(event) => setLlmApiKey(event.target.value)}
                />
              </div>

              {llmFeedback ? (
                <div
                  style={{
                    fontSize: 11.5,
                    color: llmFeedback.ok ? 'var(--mp-status-synced-fg)' : 'var(--mp-status-err-fg)',
                    background: llmFeedback.ok ? 'var(--mp-status-synced-bg)' : 'var(--mp-status-err-bg)',
                    padding: '6px 10px',
                    borderRadius: 10
                  }}
                >
                  {llmFeedback.message}
                </div>
              ) : null}

              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center' }}>
                <button
                  type="submit"
                  className="btn-pri btn-sm"
                  disabled={llmBusy || !llmModelId.trim()}
                >
                  {llmBusy ? '保存中...' : '保存并启用'}
                </button>
                <button
                  type="button"
                  className="btn-sec btn-sm"
                  disabled={llmTesting}
                  onClick={() => void handleTestLlmConfig()}
                >
                  {llmTesting ? '测试中...' : '测试连通'}
                </button>
              </div>
            </form>
          ) : null}
        </div>
      </article>

      <div style={{ fontSize: 11.5, color: 'var(--mp-fg-muted)', padding: '0 4px' }}>
        即将支持：Spotify（目标/未来双向）· 网易云音乐（来源）· QQ 音乐（来源）
      </div>
    </section>
  );
}
