import { type FormEvent, useEffect, useState } from 'react';
import { ApiError, type MusicPilotApi } from '../lib/api';
import { sanitizeErrorMessage } from '../lib/copy';
import type { LlmConfigView, LlmPresetView } from '../lib/types';
import { CheckIcon, CloseIcon, LockIcon, SparkIcon, SyncIcon, WarnIcon } from './Icons';

export const FALLBACK_LLM_PRESETS: readonly LlmPresetView[] = [
  {
    id: 'deepseek',
    name: 'DeepSeek',
    sub: '性价比高',
    model: 'deepseek-chat',
    baseUrl: 'https://api.deepseek.com/v1',
    needKey: true
  },
  {
    id: 'openai',
    name: 'OpenAI',
    sub: '通用稳定',
    model: 'gpt-4o-mini',
    baseUrl: 'https://api.openai.com/v1',
    needKey: true
  },
  {
    id: 'gemini',
    name: 'Gemini',
    sub: '免费额度大',
    model: 'gemini-2.5-flash',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    needKey: true
  },
  {
    id: 'anthropic',
    name: 'Claude',
    sub: '理解准确',
    model: 'claude-3-5-haiku-latest',
    baseUrl: '',
    needKey: true
  },
  {
    id: 'ollama',
    name: '本机 Ollama',
    sub: '本地免密钥',
    model: 'qwen2.5:7b',
    baseUrl: 'http://127.0.0.1:11434/v1',
    needKey: false
  },
  {
    id: 'custom',
    name: '自定义接口',
    sub: '兼容中转站',
    model: 'your-model-id',
    baseUrl: 'https://your-gateway/v1',
    needKey: true
  }
];

export function resolvePresetLabel(
  provider: string | null | undefined,
  presets: readonly LlmPresetView[] = FALLBACK_LLM_PRESETS
): string {
  const normalized = (provider ?? '').trim().toLowerCase();
  const matched = presets.find((item) => item.id === normalized);
  if (matched) return matched.name;
  if (normalized === 'openai-compatible') return '自定义接口';
  return provider ? provider : 'AI 模型';
}

interface LlmConfigSheetProps {
  open: boolean;
  api: MusicPilotApi;
  config?: LlmConfigView;
  presets?: LlmPresetView[];
  onClose: () => void;
  onSaved: () => Promise<void>;
  onToast: (message: string, tone?: 'info' | 'error') => void;
}

export function LlmConfigSheet({
  open,
  api,
  config,
  presets,
  onClose,
  onSaved,
  onToast
}: LlmConfigSheetProps) {
  const presetList = presets && presets.length > 0 ? presets : FALLBACK_LLM_PRESETS;
  const savedProvider = (config?.provider ?? '').trim().toLowerCase();
  const effectiveSource = config?.source ?? 'none';

  const findPreset = (id: string): LlmPresetView => {
    const normalized = id.trim().toLowerCase();
    return (
      presetList.find((item) => item.id === normalized) ??
      (normalized === 'openai-compatible'
        ? presetList.find((item) => item.id === 'custom')
        : undefined) ??
      presetList[0]!
    );
  };

  const [provider, setProvider] = useState<string>(savedProvider || presetList[0]!.id);
  const [modelId, setModelId] = useState<string>(config?.modelId ?? presetList[0]!.model);
  const [baseUrl, setBaseUrl] = useState<string>(config?.baseUrl ?? presetList[0]!.baseUrl);
  const [editingKey, setEditingKey] = useState<boolean>(false);
  const [apiKeyInput, setApiKeyInput] = useState<string>('');
  const [clearKeyPending, setClearKeyPending] = useState<boolean>(false);
  const [showAdvancedUrl, setShowAdvancedUrl] = useState<boolean>(false);
  const [saving, setSaving] = useState<boolean>(false);
  const [testing, setTesting] = useState<boolean>(false);
  const [formError, setFormError] = useState<string>('');
  const [testResult, setTestResult] = useState<{
    ok: boolean;
    message: string;
    latencyMs?: number;
  } | null>(null);

  useEffect(() => {
    if (!open) return;
    const initProvider = savedProvider || presetList[0]!.id;
    const preset = findPreset(initProvider);
    setProvider(preset.id);
    setModelId(config?.modelId ?? preset.model);
    setBaseUrl(config?.baseUrl ?? preset.baseUrl);
    setEditingKey(false);
    setApiKeyInput('');
    setClearKeyPending(false);
    setShowAdvancedUrl(
      preset.id === 'ollama' || preset.id === 'custom' || Boolean(config?.baseUrl && preset.id !== 'openai' && preset.id !== 'deepseek' && preset.id !== 'gemini' && preset.id !== 'anthropic')
    );
    setFormError('');
    setTestResult(null);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

  if (!open) return null;

  const normalizeUrlKey = (raw: string | null | undefined): string => {
    const trimmed = (raw ?? '').trim();
    if (!trimmed) {
      return '';
    }
    try {
      const parsed = new URL(trimmed);
      return `${parsed.protocol.toLowerCase()}//${parsed.host.toLowerCase()}${parsed.pathname.replace(/\/+$/, '')}${parsed.search}`;
    } catch {
      return trimmed.replace(/\/+$/, '');
    }
  };

  const activePreset = findPreset(provider);
  const keySavedHere =
    Boolean(config?.hasApiKey) &&
    activePreset.id !== 'ollama' &&
    activePreset.id === savedProvider &&
    normalizeUrlKey(baseUrl) === normalizeUrlKey(config?.baseUrl);
  const needUrl =
    activePreset.id === 'ollama' || activePreset.id === 'custom' || showAdvancedUrl;

  const handleSelectPreset = (next: LlmPresetView) => {
    setProvider(next.id);
    setModelId(next.model);
    setBaseUrl(next.baseUrl);
    setApiKeyInput('');
    setClearKeyPending(false);
    setFormError('');
    setTestResult(null);
    const matchesSaved = Boolean(config?.hasApiKey) && next.id === savedProvider;
    setEditingKey(next.needKey && !matchesSaved);
    setShowAdvancedUrl(next.id === 'ollama' || next.id === 'custom');
  };

  const handleTest = async () => {
    if (testing) return;
    setFormError('');
    const trimmedModel = modelId.trim();
    if (!trimmedModel) {
      setFormError('请先填写模型名称再测试。');
      return;
    }
    if (activePreset.needKey && !keySavedHere && !apiKeyInput.trim()) {
      setFormError(`请先填入 ${activePreset.name} 访问密钥再测试（已保留当前表单内容）。`);
      return;
    }

    setTesting(true);
    setTestResult(null);
    try {
      const res = await api.testLlmSettings({
        provider: activePreset.id,
        baseUrl: baseUrl.trim() || null,
        modelId: trimmedModel,
        apiKey: apiKeyInput.trim() || undefined
      });
      setTestResult({
        ok: res.ok,
        latencyMs: res.latencyMs,
        message: sanitizeErrorMessage(res.message, res.ok ? '模型响应正常' : '暂未连通，请检查设置')
      });
    } catch (err) {
      setTestResult({
        ok: false,
        message:
          err instanceof ApiError
            ? sanitizeErrorMessage(err.message, '暂未连通，请检查密钥或服务地址（输入已保留）')
            : '暂未连通，请检查密钥或服务地址（输入已保留）'
      });
    } finally {
      setTesting(false);
    }
  };

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (saving) return;
    setFormError('');

    const trimmedModel = modelId.trim();
    if (!trimmedModel) {
      setFormError('请先填写要使用的模型名称。');
      return;
    }

    if (
      !clearKeyPending &&
      activePreset.needKey &&
      !keySavedHere &&
      !apiKeyInput.trim()
    ) {
      setFormError(`请先粘贴 ${activePreset.name} 的访问密钥，再点击保存。`);
      return;
    }

    setSaving(true);
    try {
      await api.updateLlmSettings({
        provider: activePreset.id,
        baseUrl: baseUrl.trim() || null,
        modelId: trimmedModel,
        apiKey:
          clearKeyPending || activePreset.id === 'ollama'
            ? undefined
            : apiKeyInput.trim() || undefined,
        clearApiKey:
          clearKeyPending || (activePreset.id === 'ollama' && Boolean(config?.hasApiKey))
            ? true
            : undefined
      });
      await onSaved();
      onClose();
      onToast(
        clearKeyPending
          ? '已清除保存的密钥并保存配置'
          : `已保存 ${activePreset.name} 配置，实时生效无需重启`
      );
    } catch (err) {
      setFormError(
        err instanceof ApiError
          ? sanitizeErrorMessage(err.message, '保存未成功，请检查后重试（输入已保留）')
          : '保存未成功，请检查后重试（输入已保留）'
      );
    } finally {
      setSaving(false);
    }
  };

  const renderSourceBadge = () => {
    if (effectiveSource === 'none') {
      return (
        <span
          className="q-pill"
          style={{ background: 'rgba(28,25,23,0.08)', color: '#44403C' }}
        >
          <span className="dot" style={{ background: '#78716C' }} />
          尚未配置
        </span>
      );
    }
    if (effectiveSource === 'env') {
      return (
        <span
          className="q-pill"
          style={{ background: 'rgba(59,130,246,0.12)', color: '#1D4ED8' }}
        >
          <span className="dot" style={{ background: '#3B82F6' }} />
          已由服务端配置
        </span>
      );
    }
    return (
      <span
        className="q-pill"
        style={{ background: 'rgba(16,185,129,0.12)', color: '#047857' }}
      >
        <span className="dot" style={{ background: '#10B981' }} />
        已保存 · 实时生效
      </span>
    );
  };

  return (
    <div className="sheet-bg center" onClick={onClose}>
      <div
        className="sheet sheet-ext glass"
        role="dialog"
        aria-modal="true"
        aria-label="配置 AI 智能匹配模型"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="sheet-handle" />
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 10,
            marginBottom: 12
          }}
        >
          <strong style={{ fontSize: 16, letterSpacing: '-0.015em' }}>
            配置 AI 智能匹配模型
          </strong>
          <button
            type="button"
            className="icon-close"
            onClick={onClose}
            aria-label="关闭"
          >
            <CloseIcon />
          </button>
        </div>

        <form onSubmit={(event) => void handleSubmit(event)}>
          {effectiveSource === 'none' ? (
            <div className="notice-box notice-info" style={{ marginBottom: 12 }}>
              <span style={{ color: 'var(--mp-accent)', marginTop: 1 }}>
                <SparkIcon />
              </span>
              <div>
                <strong>不配 AI 也能正常同步：</strong>
                基础精确匹配（同版优先）和复用记忆始终可用；配置后，遇到目标平台没有的非官方剪辑或改名时 AI 会自动帮你找正版原曲。
              </div>
            </div>
          ) : null}

          <div className="field" style={{ marginTop: 0 }}>
            <label>
              <span>1. 选择你手头有的 AI 服务商</span>
              {renderSourceBadge()}
            </label>
            <div className="prov-grid" role="radiogroup" aria-label="AI 服务商">
              {presetList.map((item) => {
                const selected = activePreset.id === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    className={`prov-chip ${selected ? 'active' : ''}`}
                    onClick={() => handleSelectPreset(item)}
                  >
                    <span className="prov-name">
                      <span>{item.name}</span>
                      {selected ? (
                        <span style={{ color: 'var(--mp-accent)' }}>●</span>
                      ) : null}
                    </span>
                    <span className="prov-sub">{item.sub}</span>
                  </button>
                );
              })}
            </div>
          </div>

          <div className="field">
            <label htmlFor="llm-model">
              <span>2. 推荐模型</span>
              <span className="help">已按服务商填好，可按需修改</span>
            </label>
            <input
              id="llm-model"
              className="inp mono"
              style={{ fontSize: 12.5 }}
              type="text"
              aria-label="模型名称 (Model ID)"
              value={modelId}
              onChange={(event) => {
                setModelId(event.target.value);
                setFormError('');
              }}
              placeholder="例如 deepseek-chat"
            />
          </div>

          {activePreset.needKey ? (
            <div className="field">
              <label htmlFor="llm-key">
                <span>3. 访问密钥</span>
                <span className="help">仅加密保存在本机，绝不回显明文</span>
              </label>

              {keySavedHere && !editingKey && !clearKeyPending ? (
                <div className="key-vault">
                  <div
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: 7,
                      color: '#065F46',
                      fontWeight: 600,
                      fontSize: 12
                    }}
                  >
                    <LockIcon />
                    <span>已加密保存（安全隐藏）</span>
                  </div>
                  <div style={{ display: 'flex', gap: 8 }}>
                    <button
                      type="button"
                      className="btn-sec btn-sm"
                      onClick={() => {
                        setEditingKey(true);
                        setApiKeyInput('');
                        setClearKeyPending(false);
                        setFormError('');
                      }}
                    >
                      改换密钥
                    </button>
                    <button
                      type="button"
                      className="btn-danger-soft"
                      onClick={() => {
                        setClearKeyPending(true);
                        setEditingKey(false);
                        setFormError('');
                      }}
                    >
                      清除
                    </button>
                  </div>
                </div>
              ) : clearKeyPending ? (
                <div className="notice-box notice-warm" style={{ marginBottom: 4 }}>
                  <WarnIcon />
                  <div style={{ flex: 1 }}>
                    将在点击「保存并生效」后清除已存密钥（可撤销）。
                    <button
                      type="button"
                      className="btn-ghost"
                      style={{ textDecoration: 'underline', marginLeft: 4 }}
                      onClick={() => setClearKeyPending(false)}
                    >
                      撤销清除
                    </button>
                  </div>
                </div>
              ) : (
                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                  <input
                    id="llm-key"
                    className="inp mono"
                    style={{ flex: 1, minWidth: 180, fontSize: 12.5 }}
                    type="password"
                    autoComplete="off"
                    aria-label="API Key"
                    value={apiKeyInput}
                    onChange={(event) => {
                      setApiKeyInput(event.target.value);
                      setFormError('');
                    }}
                    placeholder={`粘贴你的 ${activePreset.name} 密钥（如 sk-...）`}
                  />
                  {keySavedHere ? (
                    <button
                      type="button"
                      className="btn-sec btn-sm"
                      onClick={() => {
                        setEditingKey(false);
                        setApiKeyInput('');
                        setFormError('');
                      }}
                    >
                      保留原密钥
                    </button>
                  ) : null}
                </div>
              )}
            </div>
          ) : (
            <div className="notice-box notice-ok" style={{ marginTop: 12 }}>
              <CheckIcon />
              <div>
                <strong>本机运行 · 无需密钥：</strong>
                直接使用电脑上运行的 Ollama，数据不出本地。
              </div>
            </div>
          )}

          {needUrl ? (
            <div className="field">
              <label htmlFor="llm-url">
                <span>服务地址（中转站或本机地址）</span>
              </label>
              <input
                id="llm-url"
                className="inp mono"
                style={{ fontSize: 12 }}
                type="url"
                aria-label="接口地址 (Base URL)"
                value={baseUrl}
                onChange={(event) => setBaseUrl(event.target.value)}
                placeholder="https://..."
              />
            </div>
          ) : (
            <div style={{ marginTop: 6 }}>
              <button
                type="button"
                className="btn-ghost"
                style={{ paddingLeft: 2 }}
                onClick={() => setShowAdvancedUrl(true)}
              >
                使用第三方中转地址？展开服务地址 ▾
              </button>
            </div>
          )}

          {formError ? (
            <div className="notice-box notice-err" style={{ marginTop: 10 }} role="alert">
              <WarnIcon />
              <div>{formError}</div>
            </div>
          ) : null}

          {testResult ? (
            <div
              className={`notice-box ${testResult.ok ? 'notice-ok' : 'notice-err'}`}
              style={{ marginTop: 10 }}
              role="status"
            >
              {testResult.ok ? <CheckIcon /> : <WarnIcon />}
              <div>
                <strong>{testResult.ok ? '连通测试通过' : '暂未连通'}：</strong>
                {testResult.message}
                {typeof testResult.latencyMs === 'number' && !/\d+\s*ms/i.test(testResult.message) ? (
                  <span className="mono" style={{ marginLeft: 6 }}>
                    ({testResult.latencyMs} ms)
                  </span>
                ) : null}
              </div>
            </div>
          ) : null}

          <div
            style={{
              display: 'flex',
              flexWrap: 'wrap',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 8,
              marginTop: 14,
              paddingTop: 12,
              borderTop: '1px solid rgba(28,25,23,0.08)'
            }}
          >
            <button
              type="button"
              className="btn-sec"
              disabled={testing}
              onClick={() => void handleTest()}
            >
              {testing ? (
                <>
                  <span className="spinning">
                    <SyncIcon />
                  </span>
                  <span>正在测试连通...</span>
                </>
              ) : (
                <>
                  <SparkIcon />
                  <span>测试一下能否连通</span>
                </>
              )}
            </button>
            <div style={{ display: 'flex', gap: 8 }}>
              <button type="button" className="btn-ghost" onClick={onClose}>
                取消
              </button>
              <button type="submit" className="btn-pri" disabled={saving}>
                {saving ? '保存中...' : '保存并生效'}
              </button>
            </div>
          </div>
        </form>
      </div>
    </div>
  );
}
