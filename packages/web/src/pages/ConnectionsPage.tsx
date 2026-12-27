import { useCallback, useEffect, useState, type FormEvent } from 'react';
import {
  AlertTriangle,
  ArrowDownToLine,
  KeyRound,
  Loader2,
  QrCode,
  ShieldCheck,
  X
} from 'lucide-react';
import {
  ApiError,
  connectAppleMusic,
  fetchConnections,
  startQishuiQrLogin,
  triggerQishuiHistoryImport,
  type PlatformId,
  type PublicConnectionView
} from '../lib/api';
import { formatRelativeTime, isExpiringSoon, PLATFORM_LABELS } from '../lib/labels';
import { AccountStatusBadge } from '../components/Badges';

interface ConnectionsPageProps {
  refreshToken: number;
  onNotify: (tone: 'success' | 'error' | 'info', text: string) => void;
}

interface PlatformMeta {
  id: PlatformId;
  roleLabel: string;
  description: string;
  enabled: boolean;
}

const CORE_PLATFORMS: PlatformMeta[] = [
  {
    id: 'qishui',
    roleLabel: '国内源 · 只读采集',
    description: '读取你的「我喜欢」曲目变更并沉淀到统一音乐库，严禁写入源账号。',
    enabled: true
  },
  {
    id: 'apple_music',
    roleLabel: '海外目标 · 幂等写入',
    description: '将标准正版曲目资产幂等投递至 Apple Music 资料库，默认只增不删。',
    enabled: true
  }
];

const UPCOMING_PLATFORMS: PlatformMeta[] = [
  {
    id: 'spotify',
    roleLabel: '海外目标 · 预留',
    description: '支持将统一音乐库投递至 Spotify 喜爱曲目。',
    enabled: false
  },
  {
    id: 'netease',
    roleLabel: '国内源 · 预留',
    description: '只读采集网易云音乐「我喜欢的音乐」。',
    enabled: false
  },
  {
    id: 'qq',
    roleLabel: '国内源 · 预留',
    description: '只读采集 QQ 音乐「我喜欢」。',
    enabled: false
  }
];

export function ConnectionsPage({ refreshToken, onNotify }: ConnectionsPageProps) {
  const [accounts, setAccounts] = useState<PublicConnectionView[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [activeModal, setActiveModal] = useState<'qishui' | 'apple_music' | null>(null);

  // 汽水扫码状态
  const [qrLoading, setQrLoading] = useState(false);
  const [qrMessage, setQrMessage] = useState<string | null>(null);
  const [qrUrl, setQrUrl] = useState<string | null>(null);
  const [importingHistory, setImportingHistory] = useState(false);

  // Apple Music 凭证表单状态（仅在内存提交，绝不回显）
  const [devToken, setDevToken] = useState('');
  const [userToken, setUserToken] = useState('');
  const [amSubmitting, setAmSubmitting] = useState(false);
  const [amHint, setAmHint] = useState<string | null>(null);

  const loadConnections = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const data = await fetchConnections();
      setAccounts(data.items);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : '读取平台连接状态失败');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadConnections();
  }, [loadConnections, refreshToken]);

  useEffect(() => {
    if (!activeModal) {
      return;
    }
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setActiveModal(null);
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [activeModal]);

  const accountByPlatform = new Map<PlatformId, PublicConnectionView>();
  for (const account of accounts) {
    accountByPlatform.set(account.platform, account);
  }

  const openQishuiModal = () => {
    setActiveModal('qishui');
    setQrMessage(null);
    setQrUrl(null);
  };

  const handleStartQishuiQr = async () => {
    setQrLoading(true);
    setQrMessage(null);
    setQrUrl(null);
    try {
      const res = await startQishuiQrLogin();
      if (res.qrUrl) {
        setQrUrl(res.qrUrl);
        setQrMessage('请使用汽水音乐 App 扫描二维码完成只读授权。');
      } else {
        setQrMessage(res.message ?? '已发起扫码会话，请按提示完成授权。');
      }
      onNotify('info', '已请求汽水音乐扫码授权会话');
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) {
        const msg =
          '当前后端尚未接入汽水音乐扫码授权接口（等待 PR-3 合入），合入后即可在此直接扫码连接。';
        setQrMessage(msg);
        onNotify('info', msg);
      } else {
        const msg = err instanceof ApiError ? err.message : '发起扫码登录失败';
        setQrMessage(msg);
        onNotify('error', msg);
      }
    } finally {
      setQrLoading(false);
    }
  };

  const handleHistoryImport = async () => {
    setImportingHistory(true);
    try {
      const res = await triggerQishuiHistoryImport();
      onNotify('success', res.message ?? '已启动汽水音乐历史「我喜欢」分批导入任务');
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) {
        onNotify(
          'info',
          '当前后端尚未接入历史分批导入接口（等待 PR-3 合入），合入后即可一键导入历史喜欢。'
        );
      } else {
        onNotify('error', err instanceof ApiError ? err.message : '启动历史导入失败');
      }
    } finally {
      setImportingHistory(false);
    }
  };

  const openAppleMusicModal = () => {
    setActiveModal('apple_music');
    setAmHint(null);
    setDevToken('');
    setUserToken('');
  };

  const handleAppleMusicSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!devToken.trim() || !userToken.trim()) {
      setAmHint('请完整填写 Developer Token 与 Music User Token。');
      return;
    }
    setAmSubmitting(true);
    setAmHint(null);
    try {
      const res = await connectAppleMusic({
        developerToken: devToken.trim(),
        musicUserToken: userToken.trim()
      });
      setDevToken('');
      setUserToken('');
      setActiveModal(null);
      onNotify('success', res.message ?? 'Apple Music 凭据已加密保存并完成验证');
      await loadConnections();
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) {
        const msg =
          '当前后端尚未接入 Apple Music 凭证写入接口（等待 PR-4 合入），合入后即可直接验证并加密保存凭据。';
        setAmHint(msg);
        onNotify('info', msg);
      } else {
        const msg = err instanceof ApiError ? err.message : '保存 Apple Music 凭据失败';
        setAmHint(msg);
        onNotify('error', msg);
      }
    } finally {
      setAmSubmitting(false);
    }
  };

  return (
    <section aria-label="平台连接" className="space-y-6">
      <div>
        <h1 className="text-xl font-semibold tracking-tight text-slate-900">平台连接</h1>
        <p className="mt-0.5 text-sm text-slate-500">
          所有外部平台凭据在服务端均使用 AES-256-GCM 加密存储，界面仅展示连接状态与验证时间。
        </p>
      </div>

      {error && (
        <div className="rounded-lg border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-800">
          {error}
        </div>
      )}

      {/* 核心已启用链路 */}
      <div className="space-y-3">
        <h2 className="text-xs font-semibold tracking-wide text-slate-500">核心同步链路</h2>
        <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
          {CORE_PLATFORMS.map((platform) => {
            const account = accountByPlatform.get(platform.id);
            const status = account?.status ?? 'disconnected';
            const warning = isExpiringSoon(account?.lastVerifiedAt ?? null, status);
            return (
              <article
                key={platform.id}
                data-testid={`connection-card-${platform.id}`}
                className="flex flex-col justify-between rounded-lg border border-slate-200 bg-white p-5"
              >
                <div>
                  <div className="flex items-start justify-between gap-3">
                    <div>
                      <h3 className="text-base font-semibold text-slate-900">
                        {PLATFORM_LABELS[platform.id]}
                      </h3>
                      <p className="mt-0.5 text-xs font-medium text-slate-500">
                        {platform.roleLabel}
                      </p>
                    </div>
                    {loading ? (
                      <Loader2 className="h-4 w-4 animate-spin text-slate-400" aria-hidden="true" />
                    ) : (
                      <AccountStatusBadge status={status} />
                    )}
                  </div>

                  <p className="mt-3 text-sm leading-6 text-slate-600">{platform.description}</p>

                  <dl className="mt-4 grid grid-cols-2 gap-2 rounded-md border border-slate-100 bg-slate-50/80 px-3 py-2 text-xs">
                    <div>
                      <dt className="text-slate-500">上次验证</dt>
                      <dd className="mt-0.5 font-medium text-slate-800 tabular-nums">
                        {formatRelativeTime(account?.lastVerifiedAt ?? null)}
                      </dd>
                    </div>
                    <div>
                      <dt className="text-slate-500">凭据状态</dt>
                      <dd className="mt-0.5 inline-flex items-center gap-1 font-medium text-slate-800">
                        <ShieldCheck className="h-3.5 w-3.5 text-emerald-600" aria-hidden="true" />
                        <span>{account?.hasCredentials ? '已加密托管' : '未配置'}</span>
                      </dd>
                    </div>
                  </dl>

                  {warning && (
                    <div
                      className="mt-3 flex items-center gap-2 rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800"
                      role="alert"
                    >
                      <AlertTriangle className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                      <span>
                        {status === 'expired'
                          ? '当前授权已过期，请重新连接以恢复同步。'
                          : '该连接已超过 7 天未重新验证，建议检查授权有效性。'}
                      </span>
                    </div>
                  )}
                </div>

                <div className="mt-5 flex flex-wrap items-center gap-2">
                  {platform.id === 'qishui' ? (
                    <>
                      <button
                        type="button"
                        onClick={openQishuiModal}
                        data-testid="connect-qishui-button"
                        className="inline-flex items-center gap-1.5 rounded-md bg-[#0A58CA] px-3 py-1.5 text-xs font-medium text-white hover:bg-[#084298]"
                      >
                        <QrCode className="h-3.5 w-3.5" aria-hidden="true" />
                        <span>{status === 'connected' ? '更新授权' : '扫码接入'}</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => void handleHistoryImport()}
                        disabled={importingHistory}
                        data-testid="qishui-import-button"
                        className="inline-flex items-center gap-1.5 rounded-md border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-60"
                      >
                        {importingHistory ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                        ) : (
                          <ArrowDownToLine className="h-3.5 w-3.5" aria-hidden="true" />
                        )}
                        <span>分批导入历史我喜欢</span>
                      </button>
                    </>
                  ) : (
                    <button
                      type="button"
                      onClick={openAppleMusicModal}
                      data-testid="connect-apple-music-button"
                      className="inline-flex items-center gap-1.5 rounded-md bg-[#0A58CA] px-3 py-1.5 text-xs font-medium text-white hover:bg-[#084298]"
                    >
                      <KeyRound className="h-3.5 w-3.5" aria-hidden="true" />
                      <span>{status === 'connected' ? '更新凭据' : '填入凭据'}</span>
                    </button>
                  )}
                </div>
              </article>
            );
          })}
        </div>
      </div>

      {/* 预留 Phase 1b 平台 */}
      <div className="space-y-3">
        <h2 className="text-xs font-semibold tracking-wide text-slate-500">即将支持</h2>
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
          {UPCOMING_PLATFORMS.map((platform) => (
            <article
              key={platform.id}
              data-testid={`connection-card-${platform.id}`}
              className="rounded-lg border border-dashed border-slate-200 bg-slate-50/60 p-4"
            >
              <div className="flex items-start justify-between gap-2">
                <div>
                  <h3 className="text-sm font-medium text-slate-700">
                    {PLATFORM_LABELS[platform.id]}
                  </h3>
                  <p className="mt-0.5 text-[11px] text-slate-400">{platform.roleLabel}</p>
                </div>
                <span className="rounded-full border border-slate-200 bg-white px-2 py-0.5 text-[11px] font-medium text-slate-500 whitespace-nowrap">
                  即将支持
                </span>
              </div>
              <p className="mt-2.5 text-xs leading-5 text-slate-500">{platform.description}</p>
            </article>
          ))}
        </div>
      </div>

      {/* 汽水音乐扫码接入引导弹窗 */}
      {activeModal === 'qishui' && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/30 p-4"
          onClick={() => setActiveModal(null)}
          role="presentation"
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-label="汽水音乐扫码接入"
            data-testid="qishui-auth-modal"
            className="w-full max-w-md rounded-xl border border-slate-200 bg-white p-6 shadow-xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-start justify-between">
              <div>
                <h2 className="text-base font-semibold text-slate-900">接入汽水音乐</h2>
                <p className="mt-0.5 text-xs text-slate-500">只读采集喜爱曲目，凭据加密保存。</p>
              </div>
              <button
                type="button"
                onClick={() => setActiveModal(null)}
                aria-label="关闭弹窗"
                className="rounded-md p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-700"
              >
                <X className="h-4 w-4" aria-hidden="true" />
              </button>
            </div>

            <div className="mt-4 rounded-lg border border-slate-200 bg-slate-50 p-4 text-center">
              <QrCode className="mx-auto h-10 w-10 text-slate-400" aria-hidden="true" />
              {qrUrl ? (
                <p className="mt-2 break-all font-mono text-xs text-slate-700">{qrUrl}</p>
              ) : (
                <p className="mt-2 text-xs leading-5 text-slate-600">
                  点击下方按钮发起扫码会话，使用汽水音乐手机端确认只读授权。
                </p>
              )}
              {qrMessage && (
                <p className="mt-3 rounded-md border border-blue-200 bg-blue-50 px-3 py-2 text-left text-xs leading-5 text-slate-700">
                  {qrMessage}
                </p>
              )}
            </div>

            <div className="mt-5 flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setActiveModal(null)}
                className="rounded-md px-3 py-1.5 text-xs font-medium text-slate-600 hover:bg-slate-100"
              >
                关闭
              </button>
              <button
                type="button"
                onClick={() => void handleStartQishuiQr()}
                disabled={qrLoading}
                data-testid="qishui-start-qr-button"
                className="inline-flex items-center gap-1.5 rounded-md bg-[#0A58CA] px-3.5 py-1.5 text-xs font-medium text-white hover:bg-[#084298] disabled:opacity-60"
              >
                {qrLoading && <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />}
                <span>发起扫码会话</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Apple Music 凭证填入弹窗 */}
      {activeModal === 'apple_music' && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/30 p-4"
          onClick={() => setActiveModal(null)}
          role="presentation"
        >
          <form
            role="dialog"
            aria-modal="true"
            aria-label="Apple Music 凭证接入"
            data-testid="apple-music-auth-modal"
            onSubmit={(e) => void handleAppleMusicSubmit(e)}
            className="w-full max-w-md rounded-xl border border-slate-200 bg-white p-6 shadow-xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-start justify-between">
              <div>
                <h2 className="text-base font-semibold text-slate-900">接入 Apple Music</h2>
                <p className="mt-0.5 text-xs text-slate-500">
                  输入后直接加密落盘，控制台不会明文回显任何令牌。
                </p>
              </div>
              <button
                type="button"
                onClick={() => setActiveModal(null)}
                aria-label="关闭弹窗"
                className="rounded-md p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-700"
              >
                <X className="h-4 w-4" aria-hidden="true" />
              </button>
            </div>

            <div className="mt-4 space-y-3">
              <div>
                <label
                  htmlFor="am-dev-token"
                  className="block text-xs font-medium text-slate-700"
                >
                  Developer Token
                </label>
                <input
                  id="am-dev-token"
                  type="password"
                  autoComplete="off"
                  value={devToken}
                  onChange={(e) => setDevToken(e.target.value)}
                  placeholder="填入 Apple Music Developer Token"
                  className="mt-1 block w-full rounded-md border border-slate-300 bg-white px-3 py-1.5 text-sm text-slate-900 focus:border-[#0A58CA] focus:ring-2 focus:ring-blue-100 focus:outline-none"
                />
              </div>

              <div>
                <label
                  htmlFor="am-user-token"
                  className="block text-xs font-medium text-slate-700"
                >
                  Music User Token
                </label>
                <input
                  id="am-user-token"
                  type="password"
                  autoComplete="off"
                  value={userToken}
                  onChange={(e) => setUserToken(e.target.value)}
                  placeholder="填入授权后的 Music User Token"
                  className="mt-1 block w-full rounded-md border border-slate-300 bg-white px-3 py-1.5 text-sm text-slate-900 focus:border-[#0A58CA] focus:ring-2 focus:ring-blue-100 focus:outline-none"
                />
              </div>

              {amHint && (
                <p className="rounded-md border border-blue-200 bg-blue-50 px-3 py-2 text-xs leading-5 text-slate-700">
                  {amHint}
                </p>
              )}
            </div>

            <div className="mt-5 flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setActiveModal(null)}
                className="rounded-md px-3 py-1.5 text-xs font-medium text-slate-600 hover:bg-slate-100"
              >
                取消
              </button>
              <button
                type="submit"
                disabled={amSubmitting}
                data-testid="apple-music-submit-button"
                className="inline-flex items-center gap-1.5 rounded-md bg-[#0A58CA] px-3.5 py-1.5 text-xs font-medium text-white hover:bg-[#084298] disabled:opacity-60"
              >
                {amSubmitting && (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                )}
                <span>验证并保存</span>
              </button>
            </div>
          </form>
        </div>
      )}
    </section>
  );
}
