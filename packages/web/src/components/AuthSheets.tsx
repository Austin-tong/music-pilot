import { type FormEvent, useEffect, useRef, useState } from 'react';
import { ApiError, type MusicPilotApi } from '../lib/api';
import { formatStorefrontLabel, sanitizeErrorMessage } from '../lib/copy';
import type { QrStartResponse } from '../lib/types';
import {
  CheckIcon,
  CloseIcon,
  CopyIcon,
  DownloadIcon,
  GlobeIcon,
  SyncIcon,
  WarnIcon
} from './Icons';

export function useIsMobileViewport(breakpointPx = 640): boolean {
  const getInitial = () => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
      return false;
    }
    return window.matchMedia(`(max-width: ${breakpointPx}px)`).matches;
  };
  const [isMobile, setIsMobile] = useState<boolean>(getInitial);

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
      return;
    }
    const mq = window.matchMedia(`(max-width: ${breakpointPx}px)`);
    const update = () => setIsMobile(mq.matches);
    update();
    if (typeof mq.addEventListener === 'function') {
      mq.addEventListener('change', update);
      return () => mq.removeEventListener('change', update);
    }
    return undefined;
  }, [breakpointPx]);

  return isMobile;
}

interface DisconnectFooterProps {
  label: string;
  confirmText: string;
  isMobile: boolean;
  busy: boolean;
  open: boolean;
  onOpen: () => void;
  onCancel: () => void;
  onConfirm: () => void;
}

function DisconnectFooter({
  label,
  confirmText,
  isMobile,
  busy,
  open,
  onOpen,
  onCancel,
  onConfirm
}: DisconnectFooterProps) {
  return (
    <div className="disconnect-footer">
      {open ? (
        <div className="disconnect-confirm" role="alert">
          <span>{confirmText}</span>
          <div className="disconnect-confirm-actions">
            <button
              type="button"
              className="btn-sec btn-sm"
              disabled={busy}
              onClick={onCancel}
            >
              取消
            </button>
            <button
              type="button"
              className="btn-danger-soft"
              disabled={busy}
              onClick={onConfirm}
            >
              {busy ? '断开中...' : '确认断开'}
            </button>
          </div>
        </div>
      ) : (
        <button
          type="button"
          className="btn-ghost"
          style={{ color: '#B91C1C', paddingLeft: 2, minHeight: isMobile ? 44 : undefined }}
          onClick={onOpen}
        >
          {label}
        </button>
      )}
    </div>
  );
}

/* =========================================================
   Apple Music 双端登录与续期 Sheet
   ========================================================= */
type AmFlowStep = 'idle' | 'launching' | 'waiting' | 'verifying' | 'done' | 'headless_err';

interface AppleMusicAuthSheetProps {
  open: boolean;
  api: MusicPilotApi;
  isMobile: boolean;
  connected?: boolean;
  hasBinding?: boolean;
  onClose: () => void;
  onConnected: () => Promise<void>;
  onToast: (message: string, tone?: 'info' | 'error') => void;
}

export function AppleMusicAuthSheet({
  open,
  api,
  isMobile,
  connected = false,
  hasBinding,
  onClose,
  onConnected,
  onToast
}: AppleMusicAuthSheetProps) {
  const showDisconnect = hasBinding ?? connected;
  const [step, setStep] = useState<AmFlowStep>('idle');
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [storefrontBadge, setStorefrontBadge] = useState<string>('已连接');
  const [statusNote, setStatusNote] = useState<string>('');
  const [manualOpen, setManualOpen] = useState<boolean>(false);
  const [developerToken, setDeveloperToken] = useState<string>('');
  const [mediaUserToken, setMediaUserToken] = useState<string>('');
  const [storefront, setStorefront] = useState<string>('cn');
  const [manualError, setManualError] = useState<string>('');
  const [busy, setBusy] = useState<boolean>(false);
  const [copied, setCopied] = useState<boolean>(false);
  const [disconnectConfirmOpen, setDisconnectConfirmOpen] = useState<boolean>(false);
  const [disconnectBusy, setDisconnectBusy] = useState<boolean>(false);
  const pollTimerRef = useRef<number | null>(null);

  const stopPolling = () => {
    if (pollTimerRef.current !== null) {
      window.clearTimeout(pollTimerRef.current);
      pollTimerRef.current = null;
    }
  };

  useEffect(() => {
    if (!open) {
      stopPolling();
      return;
    }
    setDisconnectConfirmOpen(false);
    setDisconnectBusy(false);
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      stopPolling();
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [open, onClose]);

  if (!open) return null;

  const handleDisconnect = async () => {
    if (disconnectBusy) return;
    stopPolling();
    setDisconnectBusy(true);
    try {
      await api.disconnectAppleMusic();
      setDisconnectConfirmOpen(false);
      setStep('idle');
      setSessionId(null);
      setManualError('');
      onToast('已断开 Apple Music 连接');
      await onConnected();
    } catch (err) {
      onToast(
        err instanceof ApiError
          ? sanitizeErrorMessage(err.message, '断开连接失败，请稍后重试')
          : '断开连接失败，请稍后重试',
        'error'
      );
    } finally {
      setDisconnectBusy(false);
    }
  };

  const pollSession = (activeSessionId: string) => {
    stopPolling();
    pollTimerRef.current = window.setTimeout(async () => {
      try {
        const res = await api.pollAppleMusicWebLogin(activeSessionId);
        if (res.status === 'confirmed') {
          stopPolling();
          const sfLabel = formatStorefrontLabel(res.storefront ?? res.accountLabel);
          setStorefrontBadge(sfLabel);
          setStep('done');
          setSessionId(null);
          setStatusNote(`账号地区：${sfLabel} · 登录态已安全加密保存`);
          onToast(`Apple Music 已重新连接 · ${sfLabel}`);
          await onConnected();
          return;
        }
        if (res.status === 'expired' || res.status === 'failed') {
          stopPolling();
          setSessionId(null);
          setStep('idle');
          setManualError(sanitizeErrorMessage(res.message, '登录窗口已关闭，请重新尝试'));
          return;
        }
        if (res.message.includes('验证')) {
          setStep('verifying');
        } else {
          setStep('waiting');
        }
        pollSession(activeSessionId);
      } catch {
        stopPolling();
        setSessionId(null);
        setStep('idle');
        setManualError('网页登录状态查询中断，请稍后重试');
      }
    }, 2000);
  };

  const handleStart = async () => {
    if (busy) return;
    setBusy(true);
    setManualError('');
    setStep('launching');
    try {
      const res = await api.startAppleMusicWebLogin();
      setSessionId(res.sessionId);
      setStep('waiting');
      pollSession(res.sessionId);
    } catch (err) {
      setSessionId(null);
      if (
        err instanceof ApiError &&
        (err.code === 'BROWSER_UNAVAILABLE' || err.message.includes('浏览器'))
      ) {
        setStep('headless_err');
        setManualOpen(true);
      } else {
        setStep('idle');
        setManualError(
          err instanceof ApiError
            ? sanitizeErrorMessage(err.message, '未能打开登录窗口，请展开手动配置重试')
            : '未能打开登录窗口，请展开手动配置重试'
        );
      }
    } finally {
      setBusy(false);
    }
  };

  const handleCancel = async () => {
    const activeId = sessionId;
    stopPolling();
    setSessionId(null);
    setStep('idle');
    onToast('已取消本次网页登录');
    if (activeId) {
      try {
        await api.cancelAppleMusicWebLogin(activeId);
      } catch {
        // 会话可能已结束
      }
    }
  };

  const handleCopyUrl = async () => {
    try {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        await navigator.clipboard.writeText(window.location.href);
      }
      setCopied(true);
      onToast('已复制本页链接，可在电脑浏览器打开');
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      onToast('请长按地址栏复制本页链接到电脑打开', 'error');
    }
  };

  const handleSaveManual = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy) return;
    if (!developerToken.trim() || !mediaUserToken.trim()) {
      setManualError('请完整粘贴 Developer Token 与 Media User Token。');
      return;
    }
    setBusy(true);
    setManualError('');
    try {
      const normalizedStorefront = storefront.trim().toLowerCase() || 'cn';
      await api.connectAppleMusic({
        developerToken: developerToken.trim(),
        mediaUserToken: mediaUserToken.trim(),
        storefront: normalizedStorefront
      });
      setDeveloperToken('');
      setMediaUserToken('');
      setManualOpen(false);
      setStorefrontBadge(formatStorefrontLabel(normalizedStorefront));
      setStep('done');
      onToast('Apple Music 手动凭证已保存并生效');
      await onConnected();
    } catch (err) {
      setManualError(
        err instanceof ApiError
          ? sanitizeErrorMessage(err.message, '凭证验证未通过，请检查后重试')
          : '凭证验证未通过，请检查后重试'
      );
    } finally {
      setBusy(false);
    }
  };

  const stepInfoMap: Record<Exclude<AmFlowStep, 'idle' | 'headless_err'>, { idx: number; title: string; desc: string }> = {
    launching: {
      idx: 1,
      title: '正在打开登录窗口...',
      desc: '请稍等 2 秒，系统正在本机启动 Apple Music 网页'
    },
    waiting: {
      idx: 2,
      title: '请在弹出的 Apple 网页完成登录',
      desc: '登录完成后窗口会自动关闭，无需手动复制任何凭证'
    },
    verifying: {
      idx: 3,
      title: '正在验证账号与曲库地区...',
      desc: '即将完成续期并恢复静默同步'
    },
    done: {
      idx: 4,
      title: '已连接 Apple Music',
      desc: statusNote || `账号地区：${storefrontBadge} · 登录态已安全加密保存`
    }
  };

  return (
    <div className="sheet-bg center" onClick={onClose}>
      <div
        className="sheet sheet-ext glass"
        role="dialog"
        aria-modal="true"
        aria-label="Apple Music 登录与续期"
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
            Apple Music 登录与续期
          </strong>
          <button type="button" className="icon-close" onClick={onClose} aria-label="关闭">
            <CloseIcon />
          </button>
        </div>

        <div className="sub-txt" style={{ marginBottom: 6 }}>
          通过自动弹出的登录窗口完成授权，无需打开浏览器开发者工具抄写凭证。
        </div>

        {isMobile ? (
          <div className="notice-box notice-warm" style={{ marginTop: 8 }}>
            <WarnIcon />
            <div style={{ flex: 1 }}>
              <strong>一键网页登录需在电脑端完成</strong>
              <div style={{ marginTop: 3, lineHeight: 1.45 }}>
                此功能会在运行 music-pilot 的电脑上弹出登录窗口。复制下方链接在电脑浏览器打开，登录一次即可跨端生效。
              </div>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginTop: 9 }}>
                <button type="button" className="btn-pri" onClick={() => void handleCopyUrl()}>
                  <CopyIcon />
                  <span>{copied ? '已复制本页链接' : '复制本页链接到电脑'}</span>
                </button>
              </div>
              <div style={{ marginTop: 6, fontSize: 11.5, opacity: 0.9 }}>
                后续手机 App 将支持在手机上直接完成授权。
              </div>
            </div>
          </div>
        ) : step === 'headless_err' ? (
          <div className="notice-box notice-warm" style={{ marginTop: 8 }} role="alert">
            <WarnIcon />
            <div>
              <strong>当前服务器无法弹出浏览器</strong>
              <div style={{ marginTop: 3 }}>
                检测到服务运行在 Docker / NAS 等无界面环境中，已自动为你展开下方手动配置。
              </div>
            </div>
          </div>
        ) : step !== 'idle' ? (
          <div className="auth-progress" role="status">
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 8
              }}
            >
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 7,
                  fontWeight: 600,
                  fontSize: 12.5,
                  color: 'var(--mp-fg-primary)'
                }}
              >
                {step === 'done' ? (
                  <span style={{ color: '#047857' }}>
                    <CheckIcon />
                  </span>
                ) : (
                  <span
                    className="dot pulsing"
                    style={{ background: 'var(--mp-accent)', width: 8, height: 8 }}
                  />
                )}
                <span>{stepInfoMap[step].title}</span>
              </div>
              {step !== 'done' ? (
                <button
                  type="button"
                  className="btn-ghost"
                  style={{ color: '#B91C1C' }}
                  onClick={() => void handleCancel()}
                >
                  取消
                </button>
              ) : (
                <span
                  className="q-pill"
                  style={{ background: 'rgba(16,185,129,0.12)', color: '#047857' }}
                >
                  {storefrontBadge}
                </span>
              )}
            </div>
            <div className="sub-txt" style={{ marginTop: 4 }}>
              {stepInfoMap[step].desc}
            </div>
            <div className="step-dots" aria-hidden="true">
              <div className={`step-pill ${stepInfoMap[step].idx > 1 ? 'done' : stepInfoMap[step].idx === 1 ? 'now' : ''}`} />
              <div className={`step-pill ${stepInfoMap[step].idx > 2 ? 'done' : stepInfoMap[step].idx === 2 ? 'now' : ''}`} />
              <div className={`step-pill ${stepInfoMap[step].idx > 3 ? 'done' : stepInfoMap[step].idx === 3 ? 'now' : ''}`} />
              <div className={`step-pill ${stepInfoMap[step].idx >= 4 ? 'done' : ''}`} />
            </div>
            {step === 'done' ? (
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginTop: 10 }}>
                <button type="button" className="btn-sec btn-sm" onClick={() => void handleStart()}>
                  重新登录
                </button>
              </div>
            ) : null}
          </div>
        ) : (
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginTop: 10 }}>
            <button
              type="button"
              className="btn-pri"
              disabled={busy}
              onClick={() => void handleStart()}
            >
              <GlobeIcon />
              <span>一键打开网页登录</span>
            </button>
          </div>
        )}

        <div style={{ marginTop: 10 }}>
          <button
            type="button"
            className="btn-ghost"
            style={{ paddingLeft: 2 }}
            onClick={() => setManualOpen((prev) => !prev)}
          >
            高级：服务器 / NAS 手动配置 {manualOpen ? '▴' : '▾'}
          </button>

          {manualOpen ? (
            <form
              className="inline-panel"
              style={{ marginTop: 6, paddingTop: 10, display: 'flex', flexDirection: 'column', gap: 8 }}
              onSubmit={(event) => void handleSaveManual(event)}
            >
              <input
                type="password"
                className="inp mono"
                style={{ fontSize: 12 }}
                placeholder="Developer Token"
                value={developerToken}
                onChange={(event) => {
                  setDeveloperToken(event.target.value);
                  setManualError('');
                }}
              />
              <input
                type="password"
                className="inp mono"
                style={{ fontSize: 12 }}
                placeholder="Media User Token"
                value={mediaUserToken}
                onChange={(event) => {
                  setMediaUserToken(event.target.value);
                  setManualError('');
                }}
              />
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                <input
                  type="text"
                  className="inp mono"
                  style={{ width: 92, fontSize: 12 }}
                  placeholder="cn"
                  aria-label="区域码"
                  value={storefront}
                  onChange={(event) => setStorefront(event.target.value)}
                />
                <button
                  type="submit"
                  className="btn-pri"
                  disabled={busy}
                >
                  {busy ? '保存中...' : '保存'}
                </button>
              </div>
              {manualError ? (
                <div className="notice-box notice-err" role="alert">
                  <WarnIcon />
                  <div>{manualError}</div>
                </div>
              ) : null}
            </form>
          ) : manualError ? (
            <div className="notice-box notice-err" style={{ marginTop: 8 }} role="alert">
              <WarnIcon />
              <div>{manualError}</div>
            </div>
          ) : null}
        </div>

        {showDisconnect ? (
          <DisconnectFooter
            label="断开当前 Apple Music 账号"
            confirmText="断开后将停止同步到 Apple Music，已写入的歌曲不会被删除"
            isMobile={isMobile}
            busy={disconnectBusy}
            open={disconnectConfirmOpen}
            onOpen={() => setDisconnectConfirmOpen(true)}
            onCancel={() => setDisconnectConfirmOpen(false)}
            onConfirm={() => void handleDisconnect()}
          />
        ) : null}
      </div>
    </div>
  );
}

/* =========================================================
   汽水音乐 双端扫码认证 Sheet
   ========================================================= */
type QrUiState = 'waiting' | 'scanned' | 'pending_recovery' | 'expired' | 'failed' | 'cooldown' | 'done';
type QishuiRecoveryStrategy = 'reset_baseline' | 'keep_progress';

interface QishuiAuthSheetProps {
  open: boolean;
  api: MusicPilotApi;
  isMobile: boolean;
  connected?: boolean;
  hasBinding?: boolean;
  onClose: () => void;
  onConnected: () => Promise<void>;
  onToast: (message: string, tone?: 'info' | 'error') => void;
}

export function QishuiAuthSheet({
  open,
  api,
  isMobile,
  connected = false,
  hasBinding,
  onClose,
  onConnected,
  onToast
}: QishuiAuthSheetProps) {
  const showDisconnect = hasBinding ?? connected;
  const [qrSession, setQrSession] = useState<QrStartResponse | null>(null);
  const [qrState, setQrState] = useState<QrUiState>('waiting');
  const [statusMessage, setStatusMessage] = useState<string>('');
  const [busy, setBusy] = useState<boolean>(false);
  const [manualOpen, setManualOpen] = useState<boolean>(false);
  const [risk2046Triggered, setRisk2046Triggered] = useState<boolean>(false);
  const [manualCookie, setManualCookie] = useState<string>('');
  const [manualError, setManualError] = useState<string>('');
  const [manualBusy, setManualBusy] = useState<boolean>(false);
  const [recoveryMode, setRecoveryMode] = useState<'manual' | 'qr' | null>(null);
  const [recoveryToken, setRecoveryToken] = useState<string | null>(null);
  const [recoveryBusy, setRecoveryBusy] = useState<QishuiRecoveryStrategy | null>(null);
  const [recoveryError, setRecoveryError] = useState<string>('');
  const [disconnectConfirmOpen, setDisconnectConfirmOpen] = useState<boolean>(false);
  const [disconnectBusy, setDisconnectBusy] = useState<boolean>(false);
  const pollTimerRef = useRef<number | null>(null);
  const attemptIdRef = useRef<number>(0);
  const isOpenRef = useRef<boolean>(open);
  isOpenRef.current = open;

  const stopPolling = () => {
    if (pollTimerRef.current !== null) {
      window.clearTimeout(pollTimerRef.current);
      pollTimerRef.current = null;
    }
  };

  const nextAttempt = () => {
    stopPolling();
    attemptIdRef.current += 1;
    return attemptIdRef.current;
  };

  const isCurrentAttempt = (attemptId: number) => attemptIdRef.current === attemptId;

  const pollQr = (activeSessionId: string, attemptId: number) => {
    stopPolling();
    pollTimerRef.current = window.setTimeout(async () => {
      if (!isCurrentAttempt(attemptId)) return;
      try {
        const res = await api.pollQishuiQr(activeSessionId);
        if (!isCurrentAttempt(attemptId)) return;
        if (res.status === 'confirmed') {
          stopPolling();
          setQrState('done');
          setStatusMessage('汽水音乐续期成功，2 分钟自动巡检已恢复');
          onToast('汽水音乐续期成功');
          await onConnected();
          return;
        }
        if (res.status === 'scanned') {
          setQrState('scanned');
          setStatusMessage(res.message || '手机已识别二维码，请在汽水 App 中点击「确认登录」');
          pollQr(activeSessionId, attemptId);
          return;
        }
        if (res.status === 'expired' || res.status === 'cancelled') {
          stopPolling();
          setQrState('expired');
          setStatusMessage(res.message || '为保障账号安全，二维码已失效，请刷新后重试');
          return;
        }
        if (res.status === 'failed') {
          stopPolling();
          setQrState('failed');
          setStatusMessage(sanitizeErrorMessage(res.message, '扫码未能完成，请重新生成二维码再试'));
          if (res.message.includes('2046')) {
            setRisk2046Triggered(true);
            setManualOpen(true);
          }
          return;
        }
        if (res.cooling) {
          setQrState('cooldown');
          setStatusMessage('等待扫码中');
        } else {
          setQrState('waiting');
          setStatusMessage('');
        }
        pollQr(activeSessionId, attemptId);
      } catch (err) {
        if (!isCurrentAttempt(attemptId)) return;
        stopPolling();
        if (err instanceof ApiError && err.status === 409 && err.code === 'ACCOUNT_IDENTITY_UNVERIFIED') {
          setQrState('pending_recovery');
          setStatusMessage('');
          setRecoveryMode('qr');
          setRecoveryToken(err.recoveryToken ?? null);
          setRecoveryError('');
          return;
        }
        setQrState('expired');
        setStatusMessage('扫码状态暂未确认，请刷新二维码重试');
      }
    }, 5000);
  };

  const startQr = async (showToast = false) => {
    const attemptId = nextAttempt();
    setBusy(true);
    setManualBusy(false);
    setRecoveryMode(null);
    setRecoveryToken(null);
    setRecoveryBusy(null);
    setRecoveryError('');
    setQrState('waiting');
    setStatusMessage('正在获取汽水音乐登录二维码...');
    try {
      const session = await api.startQishuiQr();
      if (!isCurrentAttempt(attemptId)) return;
      setQrSession(session);
      setStatusMessage('');
      if (showToast) {
        onToast('已生成新二维码');
      }
      pollQr(session.sessionId, attemptId);
    } catch (err) {
      if (!isCurrentAttempt(attemptId)) return;
      setQrState('expired');
      setStatusMessage(
        err instanceof ApiError
          ? sanitizeErrorMessage(err.message, '未能获取二维码，请稍后重试')
          : '未能获取二维码，请稍后重试'
      );
    } finally {
      if (isCurrentAttempt(attemptId)) {
        setBusy(false);
      }
    }
  };

  useEffect(() => {
    if (!open) {
      nextAttempt();
      return;
    }
    setManualOpen(false);
    setRisk2046Triggered(false);
    setManualCookie('');
    setManualError('');
    setManualBusy(false);
    setRecoveryMode(null);
    setRecoveryToken(null);
    setRecoveryBusy(null);
    setRecoveryError('');
    setDisconnectConfirmOpen(false);
    setDisconnectBusy(false);
    void startQr(false);
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      nextAttempt();
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [open]);

  if (!open) return null;

  const handleSaveQrImage = () => {
    if (!qrSession?.qrImageDataUrl) {
      onToast('二维码加载中，请稍候再保存', 'error');
      return;
    }
    try {
      const anchor = document.createElement('a');
      anchor.href = qrSession.qrImageDataUrl;
      anchor.download = 'qishui-login-qr.png';
      document.body.appendChild(anchor);
      anchor.click();
      document.body.removeChild(anchor);
      onToast('二维码图片已保存到手机相册');
    } catch {
      onToast('请长按二维码图片手动保存到相册', 'error');
    }
  };

  const handleSaveManualCookie = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (manualBusy) return;
    if (!manualCookie.trim()) {
      setManualError('请粘贴汽水音乐 Cookie 或 sessionid。');
      return;
    }
    // 立即作废在途扫码轮询与旧恢复上下文，防止迟到轮询替换手动恢复对象
    const attemptId = nextAttempt();
    const submittedCookie = manualCookie;
    setBusy(false);
    setManualBusy(true);
    setManualError('');
    setRecoveryMode(null);
    setRecoveryToken(null);
    setRecoveryBusy(null);
    setRecoveryError('');
    try {
      await api.connectQishui({ cookie: submittedCookie });
      if (!isCurrentAttempt(attemptId)) return;
      setManualCookie('');
      setRecoveryMode(null);
      setRecoveryToken(null);
      onToast('汽水音乐凭证已验证并保存');
      await onConnected();
      if (!isCurrentAttempt(attemptId)) return;
      onClose();
    } catch (err) {
      if (!isCurrentAttempt(attemptId)) return;
      if (err instanceof ApiError && err.status === 409 && err.code === 'ACCOUNT_IDENTITY_UNVERIFIED') {
        setRecoveryMode('manual');
        setRecoveryToken(null);
        setRecoveryError('');
        setManualError('');
        return;
      }
      setManualError(
        err instanceof ApiError
          ? sanitizeErrorMessage(err.message, '汽水音乐凭证无效或已过期，请检查后重新粘贴')
          : '汽水音乐凭证无效或已过期，请检查后重新粘贴'
      );
    } finally {
      if (isCurrentAttempt(attemptId)) {
        setManualBusy(false);
      }
    }
  };

  const handleRecovery = async (strategy: QishuiRecoveryStrategy) => {
    if (recoveryBusy !== null || !recoveryMode) return;
    const mode = recoveryMode;
    const token = recoveryToken;
    const cookie = manualCookie;
    const attemptId = nextAttempt();
    setRecoveryBusy(strategy);
    setRecoveryError('');
    try {
      if (mode === 'qr') {
        if (!token) {
          setRecoveryError('本次登录确认已失效，请重新扫码或重新点击保存');
          return;
        }
        await api.connectQishui({
          recoveryToken: token,
          recoveryStrategy: strategy
        });
      } else {
        if (!cookie.trim()) {
          setRecoveryError('请重新粘贴汽水音乐 Cookie 或 sessionid');
          return;
        }
        await api.connectQishui({
          cookie,
          recoveryStrategy: strategy
        });
      }
      if (!isCurrentAttempt(attemptId)) return;
      setManualCookie('');
      setRecoveryMode(null);
      setRecoveryToken(null);
      onToast(
        strategy === 'reset_baseline'
          ? '汽水音乐已重新连接，将从现在开始同步新红心'
          : '汽水音乐已恢复连接，继续同步原有进度'
      );
      await onConnected();
      if (!isCurrentAttempt(attemptId)) return;
      onClose();
    } catch (err) {
      if (!isCurrentAttempt(attemptId)) return;
      setRecoveryError(
        err instanceof ApiError
          ? sanitizeErrorMessage(err.message, '本次登录确认已失效，请重新扫码或重新点击保存')
          : '本次登录确认已失效，请重新扫码或重新点击保存'
      );
    } finally {
      if (isCurrentAttempt(attemptId)) {
        setRecoveryBusy(null);
      }
    }
  };

  const handleDisconnect = async () => {
    if (disconnectBusy) return;
    const attemptId = nextAttempt();
    setDisconnectBusy(true);
    try {
      await api.disconnectQishui();
      if (!isCurrentAttempt(attemptId)) return;
      setDisconnectConfirmOpen(false);
      setRecoveryMode(null);
      setRecoveryToken(null);
      setRecoveryBusy(null);
      setRecoveryError('');
      setManualOpen(false);
      setManualCookie('');
      setManualError('');
      setRisk2046Triggered(false);
      onToast('已断开汽水音乐连接');
      await onConnected();
      if (!isCurrentAttempt(attemptId)) return;
      void startQr(false);
    } catch (err) {
      if (!isCurrentAttempt(attemptId)) return;
      onToast(
        err instanceof ApiError
          ? sanitizeErrorMessage(err.message, '断开连接失败，请稍后重试')
          : '断开连接失败，请稍后重试',
        'error'
      );
    } finally {
      if (isCurrentAttempt(attemptId)) {
        setDisconnectBusy(false);
      }
    }
  };

  const stateMeta: Record<QrUiState, { pill: string; bg: string; fg: string; desc: string }> = {
    waiting: {
      pill: '等待扫码',
      bg: 'rgba(232,74,39,0.11)',
      fg: '#B83214',
      desc: isMobile
        ? '保存二维码到相册后，在汽水 App 扫一扫选图即可'
        : '打开手机「汽水音乐」App 扫一扫，每 5 秒自动检测'
    },
    scanned: {
      pill: '已扫码 · 请确认',
      bg: 'rgba(245,158,11,0.15)',
      fg: '#92400E',
      desc: '手机已识别二维码，请在汽水 App 中点击「确认登录」'
    },
    pending_recovery: {
      pill: '待确认账号',
      bg: 'rgba(245,158,11,0.15)',
      fg: '#92400E',
      desc: '请在下方选择本次登录的恢复方式'
    },
    expired: {
      pill: '二维码已过期',
      bg: 'rgba(28,25,23,0.08)',
      fg: '#44403C',
      desc: '为保障账号安全，二维码会定时失效，请刷新后重试'
    },
    failed: {
      pill: '扫码未完成',
      bg: 'rgba(239,68,68,0.12)',
      fg: '#B91C1C',
      desc: '扫码未能完成，请重新生成二维码再试'
    },
    cooldown: {
      pill: '操作稍快 · 请稍等',
      bg: 'rgba(239,68,68,0.12)',
      fg: '#B91C1C',
      desc: '刷新过于频繁，请稍后再试，避免触发平台风控'
    },
    done: {
      pill: '已重新连接',
      bg: 'rgba(16,185,129,0.13)',
      fg: '#047857',
      desc: '汽水音乐续期成功，2 分钟自动巡检已恢复'
    }
  };

  const meta = stateMeta[qrState];

  return (
    <div className="sheet-bg center" onClick={onClose}>
      <div
        className="sheet sheet-ext glass"
        role="dialog"
        aria-modal="true"
        aria-label={isMobile ? '汽水音乐 · 相册存码登录' : '汽水音乐 · 扫码连接与续期'}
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
            {isMobile ? '汽水音乐 · 相册存码登录' : '汽水音乐 · 扫码连接与续期'}
          </strong>
          <button type="button" className="icon-close" onClick={onClose} aria-label="关闭">
            <CloseIcon />
          </button>
        </div>

        <div className="qr-wrap">
          <div className="qr-frame">
            {qrSession?.qrImageDataUrl ? (
              <img src={qrSession.qrImageDataUrl} alt="汽水音乐登录二维码" />
            ) : (
              <div className="sub-txt" style={{ textAlign: 'center', fontSize: 11.5 }}>
                {busy ? '生成中...' : '暂无二维码'}
              </div>
            )}

            {qrState === 'expired' ? (
              <div className="qr-mask">
                <span>二维码已过期</span>
                <button
                  type="button"
                  className="btn-pri btn-sm"
                  disabled={busy}
                  onClick={() => void startQr(true)}
                >
                  点击刷新
                </button>
              </div>
            ) : null}

            {qrState === 'failed' ? (
              <div className="qr-mask">
                <span>扫码未完成</span>
                <button
                  type="button"
                  className="btn-pri btn-sm"
                  disabled={busy}
                  onClick={() => void startQr(true)}
                >
                  重新生成二维码
                </button>
              </div>
            ) : null}

            {qrState === 'pending_recovery' ? (
              <div className="qr-mask">
                <span style={{ color: '#92400E' }}>
                  <WarnIcon />
                </span>
                <span>待确认账号</span>
              </div>
            ) : null}

            {qrState === 'scanned' ? (
              <div className="qr-mask">
                <span style={{ color: '#047857' }}>
                  <CheckIcon />
                </span>
                <span>请在手机确认</span>
              </div>
            ) : null}

            {qrState === 'done' ? (
              <div className="qr-mask">
                <span style={{ color: '#047857' }}>
                  <CheckIcon />
                </span>
                <span>已连接</span>
              </div>
            ) : null}
          </div>

          <div style={{ flex: 1, minWidth: 190 }}>
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 7,
                justifyContent: isMobile ? 'center' : 'flex-start',
                marginBottom: 5
              }}
            >
              <span className="q-pill" style={{ background: meta.bg, color: meta.fg }}>
                <span
                  className={`dot ${qrState === 'waiting' || qrState === 'scanned' ? 'pulsing' : ''}`}
                  style={{ background: meta.fg }}
                />
                {meta.pill}
              </span>
            </div>
            <div className="sub-txt">{statusMessage || meta.desc}</div>

            {isMobile ? (
              <div style={{ marginTop: 10, display: 'flex', flexDirection: 'column', gap: 8 }}>
                {qrState === 'pending_recovery' ? (
                  <button
                    type="button"
                    className="btn-sec"
                    style={{ width: '100%' }}
                    disabled={busy}
                    onClick={() => void startQr(true)}
                  >
                    刷新二维码
                  </button>
                ) : qrState === 'expired' || qrState === 'failed' ? (
                  <button
                    type="button"
                    className="btn-pri"
                    style={{ width: '100%' }}
                    disabled={busy}
                    onClick={() => void startQr(true)}
                  >
                    {qrState === 'failed' ? '重新生成二维码' : '刷新二维码'}
                  </button>
                ) : (
                  <button
                    type="button"
                    className="btn-pri"
                    style={{ width: '100%' }}
                    disabled={qrState === 'cooldown' || qrState === 'done' || busy}
                    onClick={handleSaveQrImage}
                  >
                    <DownloadIcon />
                    <span>保存二维码到相册</span>
                  </button>
                )}
                {qrState !== 'pending_recovery' ? (
                  <div className="mob-steps">
                    <div className="mob-step">
                      <span className="mob-step-num">1</span>
                      <span>点上方按钮把二维码存进相册</span>
                    </div>
                    <div className="mob-step">
                      <span className="mob-step-num">2</span>
                      <span>打开汽水音乐 App → 扫一扫</span>
                    </div>
                    <div className="mob-step">
                      <span className="mob-step-num">3</span>
                      <span>点右下角「相册」选刚存的图完成确认</span>
                    </div>
                  </div>
                ) : null}
              </div>
            ) : (
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginTop: 10 }}>
                <button
                  type="button"
                  className="btn-sec btn-sm"
                  disabled={qrState === 'cooldown' || busy}
                  onClick={() => void startQr(true)}
                >
                  {qrState === 'cooldown'
                    ? '冷却中，请稍候'
                    : qrState === 'failed'
                      ? '重新生成二维码'
                      : '刷新二维码'}
                </button>
              </div>
            )}
          </div>
        </div>

        {recoveryMode ? (
          <div style={{ marginTop: 10 }}>
            <div className="notice-box notice-warm">
              <WarnIcon />
              <div style={{ flex: 1, minWidth: 0 }}>
                <strong style={{ display: 'block', fontSize: 13 }}>
                  需要确认本次登录的汽水账号
                </strong>
                <div style={{ marginTop: 4, lineHeight: 1.45 }}>
                  上次登录已过期太久，系统无法自动确认这次登录的是不是同一个账号。为避免同步错乱，请选择恢复方式：
                </div>
                <div className="recovery-actions">
                  <button
                    type="button"
                    className="btn-pri"
                    disabled={recoveryBusy !== null}
                    onClick={() => void handleRecovery('reset_baseline')}
                  >
                    {recoveryBusy === 'reset_baseline' ? (
                      <>
                        <span className="spinning">
                          <SyncIcon />
                        </span>
                        <span>正在恢复连接...</span>
                      </>
                    ) : (
                      '从现在重新开始连接'
                    )}
                  </button>
                  <button
                    type="button"
                    className="btn-sec"
                    disabled={recoveryBusy !== null}
                    onClick={() => void handleRecovery('keep_progress')}
                  >
                    {recoveryBusy === 'keep_progress' ? (
                      <>
                        <span className="spinning">
                          <SyncIcon />
                        </span>
                        <span>正在恢复连接...</span>
                      </>
                    ) : (
                      '确认是原账号，继续原进度'
                    )}
                  </button>
                </div>
                <div className="recovery-hint">
                  只同步之后新点的红心，不倒灌历史收藏
                </div>
              </div>
            </div>
            {recoveryError ? (
              <div className="notice-box notice-err" style={{ marginTop: 8 }} role="alert">
                <WarnIcon />
                <div>{recoveryError}</div>
              </div>
            ) : null}
          </div>
        ) : null}

        <div style={{ marginTop: 10 }}>
          <button
            type="button"
            className="btn-ghost"
            style={{ paddingLeft: 2, minHeight: isMobile ? 44 : undefined }}
            aria-expanded={manualOpen}
            onClick={() => setManualOpen((prev) => !prev)}
          >
            高级：扫码触发安全验证？手动填入凭证 {manualOpen ? '▴' : '▾'}
          </button>

          {manualOpen ? (
            <form
              className="inline-panel"
              style={{ marginTop: 6, paddingTop: 10, display: 'flex', flexDirection: 'column', gap: 8 }}
              onSubmit={(event) => void handleSaveManualCookie(event)}
            >
              {risk2046Triggered ? (
                <div className="notice-box notice-warm" role="alert">
                  <WarnIcon />
                  <div>
                    <strong>扫码触发了平台二次验证</strong>
                    <div style={{ marginTop: 3 }}>
                      汽水音乐风控拦截了本次扫码（错误码 2046），可稍后重试扫码，或在下方粘贴手动凭证完成连接。
                    </div>
                  </div>
                </div>
              ) : null}

              <label
                htmlFor="qishui-manual-cookie"
                style={{ fontSize: 13, fontWeight: 600, color: 'var(--mp-fg-primary)' }}
              >
                手动粘贴汽水音乐登录凭证
              </label>
              <div
                style={{
                  fontSize: 12,
                  lineHeight: 1.45,
                  color: 'var(--mp-fg-secondary)'
                }}
              >
                支持整段 Cookie 或仅 sessionid=...，仅加密保存、绝不回显明文
              </div>
              <input
                id="qishui-manual-cookie"
                type="password"
                autoComplete="off"
                className="inp mono"
                style={{ fontSize: 12, minHeight: isMobile ? 44 : undefined }}
                placeholder="粘贴 Cookie 或 sessionid..."
                value={manualCookie}
                onChange={(event) => {
                  setManualCookie(event.target.value);
                  setManualError('');
                }}
              />
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                <button
                  type="submit"
                  className="btn-pri"
                  style={{ minHeight: isMobile ? 44 : undefined }}
                  disabled={manualBusy}
                >
                  {manualBusy ? '正在验证...' : '验证并保存'}
                </button>
              </div>
              {manualError ? (
                <div className="notice-box notice-err" role="alert">
                  <WarnIcon />
                  <div>{manualError}</div>
                </div>
              ) : null}
            </form>
          ) : null}
        </div>

        {showDisconnect ? (
          <DisconnectFooter
            label="断开当前汽水账号"
            confirmText="断开后将暂停自动同步，已入库歌曲不会删除"
            isMobile={isMobile}
            busy={disconnectBusy}
            open={disconnectConfirmOpen}
            onOpen={() => setDisconnectConfirmOpen(true)}
            onCancel={() => setDisconnectConfirmOpen(false)}
            onConfirm={() => void handleDisconnect()}
          />
        ) : null}
      </div>
    </div>
  );
}

/* =========================================================
   Spotify 一键网页登录 + 高级开发者 OAuth2 PKCE Sheet
   ========================================================= */
type SpotifyWebStep = 'idle' | 'launching' | 'waiting' | 'verifying' | 'done' | 'headless_err';

interface SpotifyAuthSheetProps {
  open: boolean;
  api: MusicPilotApi;
  isMobile: boolean;
  connected?: boolean;
  hasBinding?: boolean;
  clientId?: string | null;
  callbackError?: string | null;
  onClearCallbackError?: () => void;
  onClose: () => void;
  onConnected: () => Promise<void>;
  onToast: (message: string, tone?: 'info' | 'error') => void;
  onRedirect?: (authUrl: string) => void;
}

function getDefaultSpotifyRedirectUri(): string {
  if (typeof window === 'undefined' || !window.location?.origin) {
    return 'http://localhost:5173/';
  }
  return `${window.location.origin}${window.location.pathname}`;
}

async function copyTextToClipboard(text: string): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // 非 HTTPS / 权限拒绝时继续尝试 execCommand 兜底
    }
  }
  if (typeof document === 'undefined' || typeof document.execCommand !== 'function') {
    return false;
  }
  let textarea: HTMLTextAreaElement | null = null;
  try {
    textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.setAttribute('readonly', '');
    textarea.style.position = 'fixed';
    textarea.style.top = '-9999px';
    textarea.style.opacity = '0';
    document.body.appendChild(textarea);
    textarea.select();
    textarea.setSelectionRange(0, text.length);
    return document.execCommand('copy') === true;
  } catch {
    return false;
  } finally {
    if (textarea && textarea.parentNode) {
      textarea.parentNode.removeChild(textarea);
    }
  }
}

export function SpotifyAuthSheet({
  open,
  api,
  isMobile,
  connected = false,
  hasBinding,
  clientId: savedClientId,
  callbackError,
  onClearCallbackError,
  onClose,
  onConnected,
  onToast,
  onRedirect
}: SpotifyAuthSheetProps) {
  const showDisconnect = hasBinding ?? connected;
  const hasSavedClientId = Boolean(savedClientId && savedClientId.trim().length > 0);
  const [webStep, setWebStep] = useState<SpotifyWebStep>('idle');
  const [webBadge, setWebBadge] = useState<string>('已连接');
  const [webStatusNote, setWebStatusNote] = useState<string>('');
  const [webError, setWebError] = useState<string>('');
  const [webBusy, setWebBusy] = useState<boolean>(false);
  const [copiedUrl, setCopiedUrl] = useState<boolean>(false);

  const [clientIdInput, setClientIdInput] = useState<string>(savedClientId ?? '');
  const [advancedOpen, setAdvancedOpen] = useState<boolean>(false);
  const [savingConfig, setSavingConfig] = useState<boolean>(false);
  const [authBusy, setAuthBusy] = useState<boolean>(false);
  const [formError, setFormError] = useState<string>('');
  const [copiedRedirect, setCopiedRedirect] = useState<boolean>(false);
  const [disconnectConfirmOpen, setDisconnectConfirmOpen] = useState<boolean>(false);
  const [disconnectBusy, setDisconnectBusy] = useState<boolean>(false);

  const prevOpenRef = useRef<boolean>(false);
  const pollTimerRef = useRef<number | null>(null);
  const attemptIdRef = useRef<number>(0);
  const webSessionIdRef = useRef<string | null>(null);
  const isOpenRef = useRef<boolean>(open);
  isOpenRef.current = open;

  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const onConnectedRef = useRef(onConnected);
  onConnectedRef.current = onConnected;
  const onToastRef = useRef(onToast);
  onToastRef.current = onToast;
  const onClearCallbackErrorRef = useRef(onClearCallbackError);
  onClearCallbackErrorRef.current = onClearCallbackError;

  const redirectUri = getDefaultSpotifyRedirectUri();

  const stopPolling = () => {
    if (pollTimerRef.current !== null) {
      window.clearTimeout(pollTimerRef.current);
      pollTimerRef.current = null;
    }
  };

  const nextAttempt = () => {
    stopPolling();
    attemptIdRef.current += 1;
    return attemptIdRef.current;
  };

  const cancelActiveWebSession = () => {
    const activeId = webSessionIdRef.current;
    webSessionIdRef.current = null;
    if (activeId) {
      void api.cancelSpotifyWebLogin(activeId).catch(() => {
        // 会话可能已结束
      });
    }
  };

  useEffect(() => {
    const wasOpen = prevOpenRef.current;
    prevOpenRef.current = open;
    if (!open) {
      nextAttempt();
      cancelActiveWebSession();
      return;
    }
    if (wasOpen) {
      if (callbackError) {
        setAdvancedOpen(true);
      }
      return;
    }
    setWebStep('idle');
    webSessionIdRef.current = null;
    setWebBadge('已连接');
    setWebStatusNote('');
    setWebError('');
    setWebBusy(false);
    setCopiedUrl(false);
    setClientIdInput(savedClientId ?? '');
    setAdvancedOpen(Boolean(callbackError));
    setFormError('');
    setAuthBusy(false);
    setSavingConfig(false);
    setCopiedRedirect(false);
    setDisconnectConfirmOpen(false);
    setDisconnectBusy(false);
  }, [open, savedClientId, callbackError]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        onCloseRef.current();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      nextAttempt();
      cancelActiveWebSession();
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [open]);

  if (!open) return null;

  const formatSpotifyWebError = (rawMessage: string | undefined): string => {
    const raw = (rawMessage ?? '').trim();
    if (!raw) {
      return '未完成 Spotify 网页登录，随时可重新打开尝试';
    }
    if (raw.includes('校验') || raw.includes('未识别') || raw.includes('有效')) {
      return '未能读取到有效的 Spotify 登录状态，请确认已在网页中完成登录并重试';
    }
    if (raw.includes('取消') || raw.includes('超时') || raw.includes('关闭')) {
      return '未完成 Spotify 网页登录，随时可重新打开尝试';
    }
    return sanitizeErrorMessage(raw, '未完成 Spotify 网页登录，随时可重新打开尝试');
  };

  const pollWebLogin = (activeSessionId: string, attemptId: number) => {
    stopPolling();
    pollTimerRef.current = window.setTimeout(async () => {
      if (attemptIdRef.current !== attemptId || !isOpenRef.current) return;
      try {
        const res = await api.pollSpotifyWebLogin(activeSessionId);
        if (attemptIdRef.current !== attemptId || !isOpenRef.current) return;
        if (res.status === 'confirmed') {
          stopPolling();
          webSessionIdRef.current = null;
          const badge = res.accountLabel
            ? res.market
              ? `${res.accountLabel} · ${formatStorefrontLabel(res.market)}`
              : res.accountLabel
            : formatStorefrontLabel(res.market);
          setWebBadge(badge);
          setWebStatusNote(`账号：${badge} · 登录态已安全加密保存`);
          setWebStep('done');
          onToastRef.current('Spotify 已连接，将自动同步正版曲目');
          await onConnectedRef.current();
          return;
        }
        if (res.status === 'expired' || res.status === 'failed') {
          stopPolling();
          webSessionIdRef.current = null;
          setWebStep('idle');
          setWebError(formatSpotifyWebError(res.message));
          return;
        }
        if (res.message.includes('验证')) {
          setWebStep('verifying');
        } else {
          setWebStep('waiting');
        }
        pollWebLogin(activeSessionId, attemptId);
      } catch {
        if (attemptIdRef.current !== attemptId || !isOpenRef.current) return;
        stopPolling();
        webSessionIdRef.current = null;
        setWebStep('idle');
        setWebError('未能读取到有效的 Spotify 登录状态，请确认已在网页中完成登录并重试');
      }
    }, 2000);
  };

  const handleStartWebLogin = async () => {
    if (webBusy) return;
    const attemptId = nextAttempt();
    cancelActiveWebSession();
    setWebBusy(true);
    setWebError('');
    setWebStep('launching');
    try {
      const res = await api.startSpotifyWebLogin();
      if (attemptIdRef.current !== attemptId || !isOpenRef.current) {
        if (res.sessionId) {
          void api.cancelSpotifyWebLogin(res.sessionId).catch(() => {
            // 会话可能已结束
          });
        }
        return;
      }
      webSessionIdRef.current = res.sessionId;
      setWebStep('waiting');
      pollWebLogin(res.sessionId, attemptId);
    } catch (err) {
      if (attemptIdRef.current !== attemptId || !isOpenRef.current) return;
      webSessionIdRef.current = null;
      if (
        err instanceof ApiError &&
        (err.code === 'BROWSER_UNAVAILABLE' || err.message.includes('浏览器'))
      ) {
        setWebStep('headless_err');
        setAdvancedOpen(true);
      } else {
        setWebStep('idle');
        setWebError(
          err instanceof ApiError
            ? formatSpotifyWebError(err.message)
            : '未完成 Spotify 网页登录，随时可重新打开尝试'
        );
      }
    } finally {
      if (attemptIdRef.current === attemptId) {
        setWebBusy(false);
      }
    }
  };

  const handleCancelWebLogin = () => {
    nextAttempt();
    cancelActiveWebSession();
    setWebBusy(false);
    setWebStep('idle');
    setWebError('未完成 Spotify 网页登录，随时可重新打开尝试');
  };

  const handleCopyUrl = async () => {
    const ok = await copyTextToClipboard(window.location.href);
    if (ok) {
      setCopiedUrl(true);
      onToastRef.current('已复制本页链接，可在电脑浏览器打开');
      window.setTimeout(() => setCopiedUrl(false), 2000);
    } else {
      setCopiedUrl(false);
      onToastRef.current('请长按地址栏复制本页链接到电脑打开', 'error');
    }
  };

  const handleCopyRedirect = async () => {
    const ok = await copyTextToClipboard(redirectUri);
    if (ok) {
      setCopiedRedirect(true);
      onToastRef.current('已复制回调地址');
      window.setTimeout(() => setCopiedRedirect(false), 2000);
    } else {
      setCopiedRedirect(false);
      onToastRef.current('请手动复制回调地址', 'error');
    }
  };

  const handleSaveClientId = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (savingConfig) return;
    const trimmed = clientIdInput.trim();
    if (!trimmed) {
      setFormError('请填写 Spotify 应用编号（Client ID）。');
      return;
    }
    setSavingConfig(true);
    setFormError('');
    try {
      await api.updateSettings({ spotifyClientId: trimmed });
      onToastRef.current('Spotify 应用编号已保存');
      await onConnectedRef.current();
    } catch (err) {
      setFormError(
        err instanceof ApiError
          ? sanitizeErrorMessage(err.message, '保存应用编号失败，请重试')
          : '保存应用编号失败，请重试'
      );
    } finally {
      setSavingConfig(false);
    }
  };

  const handleStartOAuth = async () => {
    if (authBusy) return;
    const activeClientId = (savedClientId ?? clientIdInput).trim();
    if (!activeClientId) {
      setFormError('请先填写并保存 Spotify 应用编号（Client ID）。');
      return;
    }
    setAuthBusy(true);
    setFormError('');
    onClearCallbackErrorRef.current?.();
    try {
      const res = await api.startSpotifyOAuth({
        clientId: activeClientId,
        redirectUri
      });
      if (onRedirect) {
        onRedirect(res.authUrl);
      } else if (typeof window !== 'undefined') {
        window.location.assign(res.authUrl);
      }
    } catch (err) {
      setAuthBusy(false);
      setFormError(
        err instanceof ApiError
          ? sanitizeErrorMessage(err.message, '官方授权未能完成，请检查应用编号与回调地址是否与 Spotify 后台一致')
          : '官方授权未能完成，请检查应用编号与回调地址是否与 Spotify 后台一致'
      );
    }
  };

  const handleDisconnect = async () => {
    if (disconnectBusy) return;
    nextAttempt();
    cancelActiveWebSession();
    setDisconnectBusy(true);
    try {
      await api.disconnectSpotify();
      setDisconnectConfirmOpen(false);
      setWebStep('idle');
      setWebBusy(false);
      setWebError('');
      setFormError('');
      onToastRef.current('已断开 Spotify 连接');
      await onConnectedRef.current();
    } catch (err) {
      onToastRef.current(
        err instanceof ApiError
          ? sanitizeErrorMessage(err.message, '断开连接失败，请稍后重试')
          : '断开连接失败，请稍后重试',
        'error'
      );
    } finally {
      setDisconnectBusy(false);
    }
  };

  const webStepMap: Record<Exclude<SpotifyWebStep, 'idle' | 'headless_err'>, { idx: number; title: string; desc: string }> = {
    launching: {
      idx: 1,
      title: '正在打开 Spotify 登录窗口...',
      desc: '请稍等 2 秒，系统正在本机启动 Spotify 网页'
    },
    waiting: {
      idx: 2,
      title: '请在弹出的 Spotify 网页完成登录',
      desc: '登录完成后窗口会自动关闭，免费与付费账号均可用'
    },
    verifying: {
      idx: 3,
      title: '正在验证账号与曲库状态...',
      desc: '即将完成连接并开启静默同步'
    },
    done: {
      idx: 4,
      title: '已连接 Spotify',
      desc: webStatusNote || `账号：${webBadge} · 登录态已安全加密保存`
    }
  };

  const renderClientIdForm = () => (
    <form
      style={{ display: 'flex', flexDirection: 'column', gap: 10, marginTop: 10 }}
      onSubmit={(event) => void handleSaveClientId(event)}
    >
      <div className="field" style={{ marginTop: 0 }}>
        <label htmlFor="spotify-client-id">应用编号（Client ID）</label>
        <input
          id="spotify-client-id"
          type="text"
          autoComplete="off"
          className="inp mono"
          style={{ minHeight: isMobile ? 44 : undefined }}
          placeholder="例如：8a1b2c3d4e5f..."
          value={clientIdInput}
          onChange={(event) => {
            setClientIdInput(event.target.value);
            setFormError('');
          }}
        />
      </div>
      <div className="field" style={{ marginTop: 0 }}>
        <label htmlFor="spotify-redirect-uri">回调地址</label>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
          <input
            id="spotify-redirect-uri"
            type="text"
            readOnly
            className="inp mono"
            style={{ flex: 1, minWidth: 160, minHeight: isMobile ? 44 : undefined }}
            value={redirectUri}
          />
          <button
            type="button"
            className="btn-sec"
            style={{ minHeight: isMobile ? 44 : undefined }}
            onClick={() => void handleCopyRedirect()}
          >
            <CopyIcon />
            <span>{copiedRedirect ? '已复制' : '复制回调地址'}</span>
          </button>
        </div>
      </div>
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
        <button
          type="submit"
          className={hasSavedClientId ? 'btn-sec' : 'btn-pri'}
          style={{ minHeight: isMobile ? 44 : undefined }}
          disabled={savingConfig}
        >
          {savingConfig ? '保存中...' : '保存应用配置'}
        </button>
        {hasSavedClientId ? (
          <button
            type="button"
            className="btn-pri"
            style={{ minHeight: isMobile ? 44 : undefined }}
            disabled={authBusy}
            onClick={() => void handleStartOAuth()}
          >
            {authBusy ? (
              <>
                <span className="spinning">
                  <SyncIcon />
                </span>
                <span>正在前往 Spotify...</span>
              </>
            ) : (
              <>
                <GlobeIcon />
                <span>前往 Spotify 官方授权</span>
              </>
            )}
          </button>
        ) : null}
      </div>
    </form>
  );

  return (
    <div className="sheet-bg center" onClick={onClose}>
      <div
        className="sheet sheet-ext glass"
        role="dialog"
        aria-modal="true"
        aria-label="Spotify 登录与连接"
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
            Spotify 登录与连接
          </strong>
          <button type="button" className="icon-close" onClick={onClose} aria-label="关闭">
            <CloseIcon />
          </button>
        </div>

        <div className="sub-txt" style={{ marginBottom: 8 }}>
          直接打开 Spotify 网页完成登录，免费与付费账号均可用，自动静默续期，无需配置任何开发者应用。
        </div>

        {isMobile ? (
          <div className="notice-box notice-warm" style={{ marginTop: 8 }}>
            <WarnIcon />
            <div style={{ flex: 1 }}>
              <strong>一键网页登录需在运行服务的电脑上弹出 Spotify 窗口完成</strong>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginTop: 9 }}>
                <button
                  type="button"
                  className="btn-pri"
                  style={{ width: '100%', minHeight: 44 }}
                  onClick={() => void handleCopyUrl()}
                >
                  <CopyIcon />
                  <span>{copiedUrl ? '已复制本页链接' : '复制本页链接到电脑'}</span>
                </button>
              </div>
              <div style={{ marginTop: 6, fontSize: 11.5, opacity: 0.9 }}>
                在电脑浏览器打开完成登录后，手机端会自动同步已连接状态
              </div>
            </div>
          </div>
        ) : webStep === 'headless_err' ? (
          <div className="notice-box notice-warm" style={{ marginTop: 8 }} role="alert">
            <WarnIcon />
            <div>
              <strong>当前环境无法弹出登录窗口</strong>
              <div style={{ marginTop: 3, lineHeight: 1.45 }}>
                服务器处于无界面环境（Docker / NAS），无法直接打开浏览器。可在有桌面的电脑上打开本页完成一键登录，或展开下方高级设置改用自有 Spotify 开发者应用。
              </div>
            </div>
          </div>
        ) : webStep !== 'idle' ? (
          <div className="auth-progress" role="status">
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 8
              }}
            >
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 7,
                  fontWeight: 600,
                  fontSize: 12.5,
                  color: 'var(--mp-fg-primary)'
                }}
              >
                {webStep === 'done' ? (
                  <span style={{ color: '#047857' }}>
                    <CheckIcon />
                  </span>
                ) : (
                  <span
                    className="dot pulsing"
                    style={{ background: 'var(--mp-accent)', width: 8, height: 8 }}
                  />
                )}
                <span>{webStepMap[webStep].title}</span>
              </div>
              {webStep !== 'done' ? (
                <button
                  type="button"
                  className="btn-ghost"
                  style={{ color: '#B91C1C' }}
                  onClick={() => void handleCancelWebLogin()}
                >
                  取消
                </button>
              ) : (
                <span
                  className="q-pill"
                  style={{ background: 'rgba(16,185,129,0.12)', color: '#047857' }}
                >
                  {webBadge}
                </span>
              )}
            </div>
            <div className="sub-txt" style={{ marginTop: 4 }}>
              {webStepMap[webStep].desc}
            </div>
            <div className="step-dots" aria-hidden="true">
              <div className={`step-pill ${webStepMap[webStep].idx > 1 ? 'done' : webStepMap[webStep].idx === 1 ? 'now' : ''}`} />
              <div className={`step-pill ${webStepMap[webStep].idx > 2 ? 'done' : webStepMap[webStep].idx === 2 ? 'now' : ''}`} />
              <div className={`step-pill ${webStepMap[webStep].idx > 3 ? 'done' : webStepMap[webStep].idx === 3 ? 'now' : ''}`} />
              <div className={`step-pill ${webStepMap[webStep].idx >= 4 ? 'done' : ''}`} />
            </div>
            {webStep === 'done' ? (
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginTop: 10 }}>
                <button type="button" className="btn-sec btn-sm" onClick={() => void handleStartWebLogin()}>
                  重新登录
                </button>
              </div>
            ) : null}
          </div>
        ) : (
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginTop: 10 }}>
            <button
              type="button"
              className="btn-pri"
              disabled={webBusy}
              onClick={() => void handleStartWebLogin()}
            >
              <GlobeIcon />
              <span>{connected ? '重新登录' : '一键打开网页登录'}</span>
            </button>
          </div>
        )}

        {webError ? (
          <div className="notice-box notice-err" style={{ marginTop: 8 }} role="alert">
            <WarnIcon />
            <div>{webError}</div>
          </div>
        ) : null}

        <div style={{ marginTop: 12 }}>
          <button
            type="button"
            className="btn-ghost"
            style={{ paddingLeft: 2, minHeight: isMobile ? 44 : undefined }}
            aria-expanded={advancedOpen}
            onClick={() => setAdvancedOpen((prev) => !prev)}
          >
            高级：使用自有 Spotify 开发者应用 {advancedOpen ? '▴' : '▾'}
          </button>

          {advancedOpen ? (
            <div className="inline-panel" style={{ marginTop: 6, paddingTop: 10 }}>
              <div className="notice-box notice-info">
                <WarnIcon />
                <div style={{ lineHeight: 1.45 }}>
                  仅限高级用户：Spotify 要求付费会员方可创建开发者应用且个人模式限 5 人；普通用户请直接使用上方一键网页登录。
                </div>
              </div>
              {callbackError ? (
                <div className="notice-box notice-err" style={{ marginTop: 8 }} role="alert">
                  <WarnIcon />
                  <div>{callbackError}</div>
                </div>
              ) : null}
              {renderClientIdForm()}
              {formError ? (
                <div className="notice-box notice-err" style={{ marginTop: 10 }} role="alert">
                  <WarnIcon />
                  <div>{formError}</div>
                </div>
              ) : null}
            </div>
          ) : null}
        </div>

        {showDisconnect ? (
          <DisconnectFooter
            label="断开当前 Spotify 账号"
            confirmText="断开后将停止同步到 Spotify，已写入的歌曲不会被删除"
            isMobile={isMobile}
            busy={disconnectBusy}
            open={disconnectConfirmOpen}
            onOpen={() => setDisconnectConfirmOpen(true)}
            onCancel={() => setDisconnectConfirmOpen(false)}
            onConfirm={() => void handleDisconnect()}
          />
        ) : null}
      </div>
    </div>
  );
}

/* =========================================================
   QQ 音乐 桌面双选 + 手机双出路登录 Sheet
   ========================================================= */
type QqDesktopMode = 'web' | 'qr';
type QqWebStep = 'idle' | 'launching' | 'waiting' | 'verifying' | 'done' | 'headless_err';

interface QqAuthSheetProps {
  open: boolean;
  api: MusicPilotApi;
  isMobile: boolean;
  connected?: boolean;
  hasBinding?: boolean;
  onClose: () => void;
  onConnected: () => Promise<void>;
  onToast: (message: string, tone?: 'info' | 'error') => void;
}

export function QqAuthSheet({
  open,
  api,
  isMobile,
  connected = false,
  hasBinding,
  onClose,
  onConnected,
  onToast
}: QqAuthSheetProps) {
  const showDisconnect = hasBinding ?? connected;
  const [desktopMode, setDesktopMode] = useState<QqDesktopMode>('web');
  const [webStep, setWebStep] = useState<QqWebStep>('idle');
  const [webError, setWebError] = useState<string>('');
  const [webBusy, setWebBusy] = useState<boolean>(false);

  const [qrSession, setQrSession] = useState<QrStartResponse | null>(null);
  const [qrState, setQrState] = useState<QrUiState>('waiting');
  const [qrMessage, setQrMessage] = useState<string>('');
  const [qrBusy, setQrBusy] = useState<boolean>(false);

  const [copiedUrl, setCopiedUrl] = useState<boolean>(false);
  const [manualOpen, setManualOpen] = useState<boolean>(false);
  const [manualCookie, setManualCookie] = useState<string>('');
  const [manualError, setManualError] = useState<string>('');
  const [manualBusy, setManualBusy] = useState<boolean>(false);
  const [disconnectConfirmOpen, setDisconnectConfirmOpen] = useState<boolean>(false);
  const [disconnectBusy, setDisconnectBusy] = useState<boolean>(false);

  const webPollRef = useRef<number | null>(null);
  const qrPollRef = useRef<number | null>(null);
  const attemptRef = useRef<number>(0);
  const webSessionIdRef = useRef<string | null>(null);
  const isOpenRef = useRef<boolean>(open);
  isOpenRef.current = open;

  const stopWebPoll = () => {
    if (webPollRef.current !== null) {
      window.clearTimeout(webPollRef.current);
      webPollRef.current = null;
    }
  };

  const stopQrPoll = () => {
    if (qrPollRef.current !== null) {
      window.clearTimeout(qrPollRef.current);
      qrPollRef.current = null;
    }
  };

  const stopAllPolls = () => {
    stopWebPoll();
    stopQrPoll();
    attemptRef.current += 1;
    return attemptRef.current;
  };

  const cancelActiveWebSession = () => {
    const activeId = webSessionIdRef.current;
    webSessionIdRef.current = null;
    if (activeId) {
      void api.cancelQqWebLogin(activeId).catch(() => {
        // 会话可能已结束
      });
    }
  };

  const pollQr = (activeSessionId: string, attemptId: number) => {
    stopQrPoll();
    qrPollRef.current = window.setTimeout(async () => {
      if (attemptRef.current !== attemptId) return;
      try {
        const res = await api.pollQqQr(activeSessionId);
        if (attemptRef.current !== attemptId) return;
        if (res.status === 'confirmed') {
          stopQrPoll();
          setQrState('done');
          setQrMessage('QQ 音乐已连接，自动巡检已就绪');
          onToast('QQ 音乐已连接');
          await onConnected();
          return;
        }
        if (res.status === 'scanned') {
          setQrState('scanned');
          setQrMessage(res.message || '手机已识别二维码，请在 App 中确认登录');
          pollQr(activeSessionId, attemptId);
          return;
        }
        if (res.status === 'expired' || res.status === 'cancelled') {
          stopQrPoll();
          setQrState('expired');
          setQrMessage(res.message || '二维码已过期，请刷新后重试');
          return;
        }
        if (res.status === 'failed') {
          stopQrPoll();
          setQrState('failed');
          setQrMessage(sanitizeErrorMessage(res.message, '扫码未能完成，请刷新后重试'));
          return;
        }
        setQrState(res.cooling ? 'cooldown' : 'waiting');
        setQrMessage('');
        pollQr(activeSessionId, attemptId);
      } catch {
        if (attemptRef.current !== attemptId) return;
        stopQrPoll();
        setQrState('expired');
        setQrMessage('扫码状态暂未确认，请刷新二维码重试');
      }
    }, 3000);
  };

  const startQr = async (showToast = false) => {
    const attemptId = stopAllPolls();
    setQrBusy(true);
    setQrState('waiting');
    setQrMessage('正在获取 QQ 音乐登录二维码...');
    try {
      const session = await api.startQqQr();
      if (attemptRef.current !== attemptId) return;
      setQrSession(session);
      setQrMessage('');
      if (showToast) {
        onToast('已生成新二维码');
      }
      pollQr(session.sessionId, attemptId);
    } catch (err) {
      if (attemptRef.current !== attemptId) return;
      setQrState('expired');
      setQrMessage(
        err instanceof ApiError
          ? sanitizeErrorMessage(err.message, '未能获取二维码，请稍后重试')
          : '未能获取二维码，请稍后重试'
      );
    } finally {
      if (attemptRef.current === attemptId) {
        setQrBusy(false);
      }
    }
  };

  useEffect(() => {
    if (!open) {
      stopAllPolls();
      cancelActiveWebSession();
      setWebBusy(false);
      return;
    }
    setDesktopMode('web');
    setWebStep('idle');
    webSessionIdRef.current = null;
    setWebError('');
    setWebBusy(false);
    setManualOpen(false);
    setManualCookie('');
    setManualError('');
    setManualBusy(false);
    setDisconnectConfirmOpen(false);
    setDisconnectBusy(false);
    if (isMobile) {
      void startQr(false);
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      stopAllPolls();
      cancelActiveWebSession();
      setWebBusy(false);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [open, isMobile]);

  if (!open) return null;

  const pollWebLogin = (activeSessionId: string, attemptId: number) => {
    stopWebPoll();
    webPollRef.current = window.setTimeout(async () => {
      if (attemptRef.current !== attemptId) return;
      try {
        const res = await api.pollQqWebLogin(activeSessionId);
        if (attemptRef.current !== attemptId) return;
        if (res.status === 'confirmed') {
          stopWebPoll();
          setWebStep('done');
          webSessionIdRef.current = null;
          onToast('QQ 音乐已连接');
          await onConnected();
          return;
        }
        if (res.status === 'expired' || res.status === 'failed') {
          stopWebPoll();
          webSessionIdRef.current = null;
          setWebStep('idle');
          setWebError(sanitizeErrorMessage(res.message, '登录窗口已关闭，请重新尝试'));
          return;
        }
        setWebStep(res.message.includes('验证') ? 'verifying' : 'waiting');
        pollWebLogin(activeSessionId, attemptId);
      } catch {
        if (attemptRef.current !== attemptId) return;
        stopWebPoll();
        webSessionIdRef.current = null;
        setWebStep('idle');
        setWebError('网页登录状态查询中断，请稍后重试');
      }
    }, 2000);
  };

  const handleStartWebLogin = async () => {
    if (webBusy) return;
    const attemptId = stopAllPolls();
    cancelActiveWebSession();
    setWebBusy(true);
    setWebError('');
    setWebStep('launching');
    try {
      const res = await api.startQqWebLogin();
      if (attemptRef.current !== attemptId || !isOpenRef.current) {
        if (res.sessionId) {
          void api.cancelQqWebLogin(res.sessionId).catch(() => {
            // 会话可能已结束
          });
        }
        return;
      }
      webSessionIdRef.current = res.sessionId;
      setWebStep('waiting');
      pollWebLogin(res.sessionId, attemptId);
    } catch (err) {
      if (attemptRef.current !== attemptId || !isOpenRef.current) return;
      webSessionIdRef.current = null;
      if (
        err instanceof ApiError &&
        (err.code === 'BROWSER_UNAVAILABLE' || err.message.includes('无法弹出'))
      ) {
        setWebStep('headless_err');
        setManualOpen(true);
      } else {
        setWebStep('idle');
        setWebError(
          err instanceof ApiError
            ? sanitizeErrorMessage(err.message, '未能打开 QQ 音乐登录窗口，请切换扫码登录或展开手动凭证')
            : '未能打开 QQ 音乐登录窗口，请切换扫码登录或展开手动凭证'
        );
      }
    } finally {
      if (attemptRef.current === attemptId) {
        setWebBusy(false);
      }
    }
  };

  const handleCancelWebLogin = () => {
    stopAllPolls();
    cancelActiveWebSession();
    setWebBusy(false);
    setWebStep('idle');
    onToast('已取消本次网页登录');
  };

  const handleSwitchDesktopMode = (next: QqDesktopMode) => {
    if (next === desktopMode) return;
    stopAllPolls();
    cancelActiveWebSession();
    setWebBusy(false);
    setDesktopMode(next);
    if (next === 'qr') {
      void startQr(false);
    } else {
      setWebStep('idle');
      setWebError('');
    }
  };

  const handleSaveQrImage = () => {
    if (!qrSession?.qrImageDataUrl) {
      onToast('二维码加载中，请稍候再保存', 'error');
      return;
    }
    try {
      const anchor = document.createElement('a');
      anchor.href = qrSession.qrImageDataUrl;
      anchor.download = 'qq-music-login-qr.png';
      document.body.appendChild(anchor);
      anchor.click();
      document.body.removeChild(anchor);
      onToast('二维码图片已保存到手机相册');
    } catch {
      onToast('请长按二维码图片手动保存到相册', 'error');
    }
  };

  const handleCopyUrl = async () => {
    try {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        await navigator.clipboard.writeText(window.location.href);
      }
      setCopiedUrl(true);
      onToast('已复制本页链接，可在电脑浏览器打开');
      window.setTimeout(() => setCopiedUrl(false), 2000);
    } catch {
      onToast('请长按地址栏复制本页链接到电脑打开', 'error');
    }
  };

  const handleSaveManualCookie = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (manualBusy) return;
    if (!manualCookie.trim()) {
      setManualError('请粘贴 QQ 音乐 Cookie 登录凭证。');
      return;
    }
    setManualBusy(true);
    setManualError('');
    try {
      await api.connectQq({ cookie: manualCookie.trim() });
      setManualCookie('');
      setManualOpen(false);
      onToast('QQ 音乐凭证已验证并保存');
      await onConnected();
      onClose();
    } catch (err) {
      setManualError(
        err instanceof ApiError
          ? sanitizeErrorMessage(err.message, 'QQ 音乐凭证无效或已过期，请检查后重试')
          : 'QQ 音乐凭证无效或已过期，请检查后重试'
      );
    } finally {
      setManualBusy(false);
    }
  };

  const handleDisconnect = async () => {
    if (disconnectBusy) return;
    stopAllPolls();
    setDisconnectBusy(true);
    try {
      await api.disconnectQq();
      setDisconnectConfirmOpen(false);
      setWebStep('idle');
      setWebError('');
      setManualCookie('');
      setManualError('');
      onToast('已断开 QQ 音乐连接');
      await onConnected();
      if (isMobile || desktopMode === 'qr') {
        void startQr(false);
      }
    } catch (err) {
      onToast(
        err instanceof ApiError
          ? sanitizeErrorMessage(err.message, '断开连接失败，请稍后重试')
          : '断开连接失败，请稍后重试',
        'error'
      );
    } finally {
      setDisconnectBusy(false);
    }
  };

  const webStepMap: Record<Exclude<QqWebStep, 'idle' | 'headless_err'>, { idx: number; title: string; desc: string }> = {
    launching: {
      idx: 1,
      title: '正在打开 QQ 音乐网页...',
      desc: '请稍等 2 秒，系统正在本机启动 QQ 音乐网页'
    },
    waiting: {
      idx: 2,
      title: '请在弹出的 QQ 音乐窗口完成登录',
      desc: '登录完成后窗口会自动关闭，无需手动复制任何凭证'
    },
    verifying: {
      idx: 3,
      title: '正在验证登录态...',
      desc: '即将完成连接并恢复同步'
    },
    done: {
      idx: 4,
      title: '已连接 QQ 音乐',
      desc: '登录态已安全加密保存'
    }
  };

  const qrStateMeta: Record<QrUiState, { pill: string; bg: string; fg: string; desc: string }> = {
    waiting: {
      pill: '等待扫码',
      bg: 'rgba(232,74,39,0.11)',
      fg: '#B83214',
      desc: isMobile
        ? '保存二维码到相册后，用 QQ 或微信扫一扫选图即可'
        : '打开 QQ 或微信扫一扫，每 3 秒自动检测'
    },
    scanned: {
      pill: '已扫码 · 请确认',
      bg: 'rgba(245,158,11,0.15)',
      fg: '#92400E',
      desc: '手机已识别二维码，请在手机上点击「确认登录」'
    },
    pending_recovery: {
      pill: '待确认账号',
      bg: 'rgba(245,158,11,0.15)',
      fg: '#92400E',
      desc: '请确认当前账号'
    },
    expired: {
      pill: '二维码已过期',
      bg: 'rgba(28,25,23,0.08)',
      fg: '#44403C',
      desc: '二维码已失效，请刷新后重试'
    },
    failed: {
      pill: '扫码未完成',
      bg: 'rgba(239,68,68,0.12)',
      fg: '#B91C1C',
      desc: '扫码未能完成，请重新生成二维码再试'
    },
    cooldown: {
      pill: '操作稍快 · 请稍等',
      bg: 'rgba(239,68,68,0.12)',
      fg: '#B91C1C',
      desc: '刷新过于频繁，请稍后再试'
    },
    done: {
      pill: '已连接',
      bg: 'rgba(16,185,129,0.13)',
      fg: '#047857',
      desc: 'QQ 音乐连接成功'
    }
  };
  const qMeta = qrStateMeta[qrState];

  const renderQrSection = () => (
    <div className="qr-wrap" style={{ marginTop: 8 }}>
      <div className="qr-frame">
        {qrSession?.qrImageDataUrl ? (
          <img src={qrSession.qrImageDataUrl} alt="QQ 音乐登录二维码" />
        ) : (
          <div className="sub-txt" style={{ textAlign: 'center', fontSize: 11.5 }}>
            {qrBusy ? '生成中...' : '暂无二维码'}
          </div>
        )}

        {qrState === 'expired' || qrState === 'failed' ? (
          <div className="qr-mask">
            <span>{qrState === 'failed' ? '扫码未完成' : '二维码已过期'}</span>
            <button
              type="button"
              className="btn-pri btn-sm"
              disabled={qrBusy}
              onClick={() => void startQr(true)}
            >
              点击刷新
            </button>
          </div>
        ) : null}

        {qrState === 'scanned' ? (
          <div className="qr-mask">
            <span style={{ color: '#047857' }}>
              <CheckIcon />
            </span>
            <span>请在手机确认</span>
          </div>
        ) : null}

        {qrState === 'done' ? (
          <div className="qr-mask">
            <span style={{ color: '#047857' }}>
              <CheckIcon />
            </span>
            <span>已连接</span>
          </div>
        ) : null}
      </div>

      <div style={{ flex: 1, minWidth: 190 }}>
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 7,
            justifyContent: isMobile ? 'center' : 'flex-start',
            marginBottom: 5
          }}
        >
          <span className="q-pill" style={{ background: qMeta.bg, color: qMeta.fg }}>
            <span
              className={`dot ${qrState === 'waiting' || qrState === 'scanned' ? 'pulsing' : ''}`}
              style={{ background: qMeta.fg }}
            />
            {qMeta.pill}
          </span>
        </div>
        <div className="sub-txt">{qrMessage || qMeta.desc}</div>

        {isMobile ? (
          <div style={{ marginTop: 10, display: 'flex', flexDirection: 'column', gap: 8 }}>
            {qrState === 'expired' || qrState === 'failed' ? (
              <button
                type="button"
                className="btn-pri"
                style={{ width: '100%' }}
                disabled={qrBusy}
                onClick={() => void startQr(true)}
              >
                刷新二维码
              </button>
            ) : (
              <button
                type="button"
                className="btn-pri"
                style={{ width: '100%' }}
                disabled={qrState === 'cooldown' || qrState === 'done' || qrBusy}
                onClick={handleSaveQrImage}
              >
                <DownloadIcon />
                <span>保存二维码到相册</span>
              </button>
            )}
            <div className="mob-steps">
              <div className="mob-step">
                <span className="mob-step-num">1</span>
                <span>点上方按钮把二维码存进相册</span>
              </div>
              <div className="mob-step">
                <span className="mob-step-num">2</span>
                <span>打开 QQ 或微信扫一扫</span>
              </div>
              <div className="mob-step">
                <span className="mob-step-num">3</span>
                <span>点右下角「相册」选刚存的图完成确认</span>
              </div>
            </div>
          </div>
        ) : (
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginTop: 10 }}>
            <button
              type="button"
              className="btn-sec btn-sm"
              disabled={qrState === 'cooldown' || qrBusy}
              onClick={() => void startQr(true)}
            >
              刷新二维码
            </button>
          </div>
        )}
      </div>
    </div>
  );

  return (
    <div className="sheet-bg center" onClick={onClose}>
      <div
        className="sheet sheet-ext glass"
        role="dialog"
        aria-modal="true"
        aria-label="QQ 音乐登录与续期"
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
            QQ 音乐登录与续期
          </strong>
          <button type="button" className="icon-close" onClick={onClose} aria-label="关闭">
            <CloseIcon />
          </button>
        </div>

        {isMobile ? (
          <>
            {renderQrSection()}
            <div className="notice-box notice-info" style={{ marginTop: 10 }}>
              <div style={{ flex: 1 }}>
                <strong>也可以在电脑端一键网页登录</strong>
                <div style={{ marginTop: 6 }}>
                  <button
                    type="button"
                    className="btn-sec"
                    onClick={() => void handleCopyUrl()}
                  >
                    <CopyIcon />
                    <span>{copiedUrl ? '已复制本页链接' : '复制本页链接到电脑'}</span>
                  </button>
                </div>
              </div>
            </div>
          </>
        ) : (
          <>
            <div className="seg-row" role="radiogroup" aria-label="QQ 音乐登录方式" style={{ marginBottom: 10 }}>
              <button
                type="button"
                role="radio"
                aria-checked={desktopMode === 'web'}
                className={`seg-opt ${desktopMode === 'web' ? 'active' : ''}`}
                onClick={() => handleSwitchDesktopMode('web')}
              >
                一键网页登录（推荐）
              </button>
              <button
                type="button"
                role="radio"
                aria-checked={desktopMode === 'qr'}
                className={`seg-opt ${desktopMode === 'qr' ? 'active' : ''}`}
                onClick={() => handleSwitchDesktopMode('qr')}
              >
                扫码登录
              </button>
            </div>

            {desktopMode === 'qr' ? (
              renderQrSection()
            ) : webStep === 'headless_err' ? (
              <div className="notice-box notice-warm" role="alert">
                <WarnIcon />
                <div>
                  <strong>当前服务器无法弹出浏览器</strong>
                  <div style={{ marginTop: 3 }}>
                    检测到无界面环境，可切换上方「扫码登录」或展开下方手动填入凭证。
                  </div>
                </div>
              </div>
            ) : webStep !== 'idle' ? (
              <div className="auth-progress" role="status">
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 8
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', gap: 7, fontWeight: 600, fontSize: 12.5 }}>
                    {webStep === 'done' ? (
                      <span style={{ color: '#047857' }}>
                        <CheckIcon />
                      </span>
                    ) : (
                      <span
                        className="dot pulsing"
                        style={{ background: 'var(--mp-accent)', width: 8, height: 8 }}
                      />
                    )}
                    <span>{webStepMap[webStep].title}</span>
                  </div>
                  {webStep !== 'done' ? (
                    <button
                      type="button"
                      className="btn-ghost"
                      style={{ color: '#B91C1C' }}
                      onClick={() => void handleCancelWebLogin()}
                    >
                      取消
                    </button>
                  ) : null}
                </div>
                <div className="sub-txt" style={{ marginTop: 4 }}>
                  {webStepMap[webStep].desc}
                </div>
                <div className="step-dots" aria-hidden="true">
                  <div className={`step-pill ${webStepMap[webStep].idx > 1 ? 'done' : webStepMap[webStep].idx === 1 ? 'now' : ''}`} />
                  <div className={`step-pill ${webStepMap[webStep].idx > 2 ? 'done' : webStepMap[webStep].idx === 2 ? 'now' : ''}`} />
                  <div className={`step-pill ${webStepMap[webStep].idx > 3 ? 'done' : webStepMap[webStep].idx === 3 ? 'now' : ''}`} />
                  <div className={`step-pill ${webStepMap[webStep].idx >= 4 ? 'done' : ''}`} />
                </div>
              </div>
            ) : (
              <div>
                <div className="sub-txt" style={{ marginBottom: 10 }}>
                  自动弹出 QQ 音乐网页完成登录，无需手动复制凭证。
                </div>
                <button
                  type="button"
                  className="btn-pri"
                  disabled={webBusy}
                  onClick={() => void handleStartWebLogin()}
                >
                  <GlobeIcon />
                  <span>一键打开网页登录</span>
                </button>
                {webError ? (
                  <div className="notice-box notice-err" style={{ marginTop: 8 }} role="alert">
                    <WarnIcon />
                    <div>{webError}</div>
                  </div>
                ) : null}
              </div>
            )}
          </>
        )}

        <div style={{ marginTop: 10 }}>
          <button
            type="button"
            className="btn-ghost"
            style={{ paddingLeft: 2 }}
            aria-expanded={manualOpen}
            onClick={() => setManualOpen((prev) => !prev)}
          >
            高级：手动填入凭证 {manualOpen ? '▴' : '▾'}
          </button>

          {manualOpen ? (
            <form
              className="inline-panel"
              style={{ marginTop: 6, paddingTop: 10, display: 'flex', flexDirection: 'column', gap: 8 }}
              onSubmit={(event) => void handleSaveManualCookie(event)}
            >
              <label htmlFor="qq-manual-cookie" style={{ fontSize: 13, fontWeight: 600 }}>
                手动粘贴 QQ 音乐登录凭证
              </label>
              <input
                id="qq-manual-cookie"
                type="password"
                autoComplete="off"
                className="inp mono"
                style={{ fontSize: 12 }}
                placeholder="粘贴 QQ 音乐 Cookie..."
                value={manualCookie}
                onChange={(event) => {
                  setManualCookie(event.target.value);
                  setManualError('');
                }}
              />
              <div>
                <button type="submit" className="btn-pri" disabled={manualBusy}>
                  {manualBusy ? '正在验证...' : '验证并保存'}
                </button>
              </div>
              {manualError ? (
                <div className="notice-box notice-err" role="alert">
                  <WarnIcon />
                  <div>{manualError}</div>
                </div>
              ) : null}
            </form>
          ) : null}
        </div>

        {showDisconnect ? (
          <DisconnectFooter
            label="断开当前 QQ 音乐账号"
            confirmText="断开后将暂停从 QQ 音乐收录新红心，已入库歌曲不会删除"
            isMobile={isMobile}
            busy={disconnectBusy}
            open={disconnectConfirmOpen}
            onOpen={() => setDisconnectConfirmOpen(true)}
            onCancel={() => setDisconnectConfirmOpen(false)}
            onConfirm={() => void handleDisconnect()}
          />
        ) : null}
      </div>
    </div>
  );
}

/* =========================================================
/* =========================================================
   网易云音乐 登录与续期 Sheet（默认内置直连：桌面网页/扫码双选 + 手机相册存码）
   ========================================================= */
interface NeteaseAuthSheetProps {
  open: boolean;
  api: MusicPilotApi;
  isMobile: boolean;
  connected?: boolean;
  hasBinding?: boolean;
  bridgeUrl?: string | null;
  onClose: () => void;
  onConnected: () => Promise<void>;
  onToast: (message: string, tone?: 'info' | 'error') => void;
}

type NeteaseDesktopMode = 'web' | 'qr';
type NeteaseWebStep =
  | 'idle'
  | 'launching'
  | 'waiting'
  | 'verifying'
  | 'done'
  | 'headless_err'
  | 'error';

export function NeteaseAuthSheet({
  open,
  api,
  isMobile,
  connected = false,
  hasBinding,
  bridgeUrl: savedBridgeUrl,
  onClose,
  onConnected,
  onToast
}: NeteaseAuthSheetProps) {
  const showDisconnect = hasBinding ?? connected;
  const [desktopMode, setDesktopMode] = useState<NeteaseDesktopMode>('web');
  const [webStep, setWebStep] = useState<NeteaseWebStep>('idle');
  const [webSessionId, setWebSessionId] = useState<string | null>(null);
  const [webAccountLabel, setWebAccountLabel] = useState<string | null>(null);
  const [webError, setWebError] = useState<string>('');
  const [copiedUrl, setCopiedUrl] = useState<boolean>(false);

  const [qrSession, setQrSession] = useState<QrStartResponse | null>(null);
  const [qrState, setQrState] = useState<QrUiState>('waiting');
  const [statusMessage, setStatusMessage] = useState<string>('');
  const [busy, setBusy] = useState<boolean>(false);

  const [bridgeUnavailable, setBridgeUnavailable] = useState<boolean>(false);
  const [advOpen, setAdvOpen] = useState<boolean>(false);
  const [bridgeUrlInput, setBridgeUrlInput] = useState<string>(savedBridgeUrl ?? '');
  const [bridgeSaving, setBridgeSaving] = useState<boolean>(false);
  const [manualCookie, setManualCookie] = useState<string>('');
  const [manualError, setManualError] = useState<string>('');
  const [manualBusy, setManualBusy] = useState<boolean>(false);
  const [disconnectConfirmOpen, setDisconnectConfirmOpen] = useState<boolean>(false);
  const [disconnectBusy, setDisconnectBusy] = useState<boolean>(false);

  const qrPollTimerRef = useRef<number | null>(null);
  const webPollTimerRef = useRef<number | null>(null);
  const qrAttemptIdRef = useRef<number>(0);
  const webAttemptIdRef = useRef<number>(0);
  const webSessionIdRef = useRef<string | null>(null);
  webSessionIdRef.current = webSessionId;
  // 保存服务地址使用独立序号：扫码 attemptId 会被 startQr 递增，不能用来判断保存是否仍然有效
  const bridgeSaveSeqRef = useRef<number>(0);
  const isOpenRef = useRef<boolean>(open);
  isOpenRef.current = open;

  const resetBridgeSaving = () => {
    bridgeSaveSeqRef.current += 1;
    setBridgeSaving(false);
  };

  const stopQrPolling = () => {
    if (qrPollTimerRef.current !== null) {
      window.clearTimeout(qrPollTimerRef.current);
      qrPollTimerRef.current = null;
    }
  };

  const stopWebPolling = () => {
    if (webPollTimerRef.current !== null) {
      window.clearTimeout(webPollTimerRef.current);
      webPollTimerRef.current = null;
    }
  };

  const nextQrAttempt = () => {
    stopQrPolling();
    qrAttemptIdRef.current += 1;
    return qrAttemptIdRef.current;
  };

  const cancelActiveWebSession = (sendCancelRequest = true) => {
    stopWebPolling();
    webAttemptIdRef.current += 1;
    const activeId = webSessionIdRef.current;
    webSessionIdRef.current = null;
    setWebSessionId(null);
    if (sendCancelRequest && activeId) {
      void api.cancelNeteaseWebLogin(activeId).catch(() => undefined);
    }
  };

  const pollQr = (activeSessionId: string, attemptId: number) => {
    stopQrPolling();
    qrPollTimerRef.current = window.setTimeout(async () => {
      if (qrAttemptIdRef.current !== attemptId) return;
      try {
        const res = await api.pollNeteaseQr(activeSessionId);
        if (qrAttemptIdRef.current !== attemptId) return;
        if (res.status === 'confirmed') {
          stopQrPolling();
          setQrState('done');
          setStatusMessage('已重新连接');
          onToast('网易云音乐已连接，将自动同步红心收藏');
          await onConnected();
          return;
        }
        if (res.status === 'scanned') {
          setQrState('scanned');
          setStatusMessage(res.message || '已扫码 · 请在手机确认');
          pollQr(activeSessionId, attemptId);
          return;
        }
        if (res.status === 'expired' || res.status === 'cancelled') {
          stopQrPolling();
          setQrState('expired');
          setStatusMessage(res.message || '二维码已过期，请刷新后重试');
          return;
        }
        if (res.status === 'failed') {
          stopQrPolling();
          setQrState('failed');
          setStatusMessage(
            sanitizeErrorMessage(
              res.message,
              '本次扫码受到平台安全限制，请稍后刷新重试，或改用一键网页登录'
            )
          );
          return;
        }
        setQrState(res.cooling ? 'cooldown' : 'waiting');
        setStatusMessage('');
        pollQr(activeSessionId, attemptId);
      } catch {
        if (qrAttemptIdRef.current !== attemptId) return;
        stopQrPolling();
        setQrState('expired');
        setStatusMessage('扫码状态暂未确认，请刷新二维码重试');
      }
    }, 3000);
  };

  const startQr = async (showToast = false, overrideBridgeUrl?: string | null) => {
    const attemptId = nextQrAttempt();
    setBusy(true);
    setBridgeUnavailable(false);
    setQrState('waiting');
    setStatusMessage('正在获取网易云音乐登录二维码...');
    const targetBridge = (overrideBridgeUrl === undefined ? bridgeUrlInput : (overrideBridgeUrl ?? '')).trim();
    try {
      const session = await api.startNeteaseQr(
        targetBridge ? { bridgeBaseUrl: targetBridge } : { bridgeBaseUrl: null }
      );
      if (qrAttemptIdRef.current !== attemptId) return;
      setQrSession(session);
      setStatusMessage('');
      if (showToast) {
        onToast('已生成新二维码');
      }
      pollQr(session.sessionId, attemptId);
    } catch (err) {
      if (qrAttemptIdRef.current !== attemptId) return;
      if (
        err instanceof ApiError &&
        (err.code === 'BRIDGE_UNAVAILABLE' || err.status === 502) &&
        targetBridge.length > 0
      ) {
        setBridgeUnavailable(true);
        setAdvOpen(true);
        setQrState('expired');
        setStatusMessage('');
      } else {
        setQrState('expired');
        setStatusMessage(
          err instanceof ApiError
            ? sanitizeErrorMessage(err.message, '未能获取二维码，请稍后重试')
            : '未能获取二维码，请稍后重试'
        );
      }
    } finally {
      if (qrAttemptIdRef.current === attemptId) {
        setBusy(false);
      }
    }
  };

  const pollWebLogin = (activeSessionId: string, attemptId: number) => {
    stopWebPolling();
    webPollTimerRef.current = window.setTimeout(async () => {
      if (webAttemptIdRef.current !== attemptId) return;
      try {
        const res = await api.pollNeteaseWebLogin(activeSessionId);
        if (webAttemptIdRef.current !== attemptId) return;
        if (res.status === 'confirmed') {
          stopWebPolling();
          webSessionIdRef.current = null;
          setWebSessionId(null);
          setWebAccountLabel(res.accountLabel ?? null);
          setWebStep('done');
          setWebError('');
          onToast('网易云音乐已连接，将自动同步红心收藏');
          await onConnected();
          return;
        }
        if (res.status === 'expired' || res.status === 'failed') {
          stopWebPolling();
          webSessionIdRef.current = null;
          setWebSessionId(null);
          setWebStep('error');
          setWebError(
            sanitizeErrorMessage(
              res.message,
              '未完成网易云网页登录，可重新尝试或切换为手机扫码登录'
            )
          );
          return;
        }
        if (res.stage === 'verifying' || (res.message && res.message.includes('验证'))) {
          setWebStep('verifying');
        } else {
          setWebStep('waiting');
        }
        pollWebLogin(activeSessionId, attemptId);
      } catch (err) {
        if (webAttemptIdRef.current !== attemptId) return;
        stopWebPolling();
        // 瞬断（如 502/503/504 或网络抖动）保留 webSessionIdRef，确保用户按 Esc / 关闭弹窗时仍能补发 DELETE 取消清理
        const isTerminalMissing = err instanceof ApiError && err.status === 404;
        if (isTerminalMissing) {
          webSessionIdRef.current = null;
          setWebSessionId(null);
        }
        setWebStep('error');
        setWebError(
          err instanceof ApiError
            ? sanitizeErrorMessage(
                err.message,
                '未完成网易云网页登录，可重新尝试或切换为手机扫码登录'
              )
            : '未完成网易云网页登录，可重新尝试或切换为手机扫码登录'
        );
      }
    }, 600);
  };

  const handleStartWebLogin = async () => {
    cancelActiveWebSession(true);
    nextQrAttempt();
    const attemptId = webAttemptIdRef.current;
    setWebStep('launching');
    setWebError('');
    setWebAccountLabel(null);
    setBridgeUnavailable(false);
    try {
      const res = await api.startNeteaseWebLogin();
      if (webAttemptIdRef.current !== attemptId) {
        void api.cancelNeteaseWebLogin(res.sessionId).catch(() => undefined);
        return;
      }
      if (res.status === 'confirmed') {
        setWebAccountLabel(res.accountLabel ?? null);
        setWebStep('done');
        onToast('网易云音乐已连接，将自动同步红心收藏');
        await onConnected();
        return;
      }
      setWebSessionId(res.sessionId);
      webSessionIdRef.current = res.sessionId;
      setWebStep('waiting');
      pollWebLogin(res.sessionId, attemptId);
    } catch (err) {
      if (webAttemptIdRef.current !== attemptId) return;
      if (
        err instanceof ApiError &&
        (err.code === 'BROWSER_UNAVAILABLE' || err.status === 503)
      ) {
        setWebStep('headless_err');
        setWebError('');
      } else {
        setWebStep('error');
        setWebError(
          err instanceof ApiError
            ? sanitizeErrorMessage(
                err.message,
                '未完成网易云网页登录，可重新尝试或切换为手机扫码登录'
              )
            : '未完成网易云网页登录，可重新尝试或切换为手机扫码登录'
        );
      }
    }
  };

  const handleSwitchDesktopMode = (mode: NeteaseDesktopMode) => {
    if (mode === desktopMode) return;
    setDesktopMode(mode);
    setBridgeUnavailable(false);
    if (mode === 'qr') {
      cancelActiveWebSession(true);
      setWebStep('idle');
      setWebError('');
      void startQr(false, bridgeUrlInput);
    } else {
      nextQrAttempt();
      setStatusMessage('');
    }
  };

  const handleCopyUrl = async () => {
    try {
      await navigator.clipboard.writeText(window.location.href);
      setCopiedUrl(true);
      onToast('已复制本页链接');
      window.setTimeout(() => setCopiedUrl(false), 1800);
    } catch {
      onToast('复制失败，请手动复制浏览器地址栏链接', 'error');
    }
  };

  useEffect(() => {
    if (!open) {
      nextQrAttempt();
      cancelActiveWebSession(true);
      resetBridgeSaving();
      return;
    }
    resetBridgeSaving();
    setBridgeUrlInput(savedBridgeUrl ?? '');
    setBridgeUnavailable(false);
    setAdvOpen(false);
    setManualCookie('');
    setManualError('');
    setManualBusy(false);
    setDisconnectConfirmOpen(false);
    setDisconnectBusy(false);
    setDesktopMode('web');
    setWebStep('idle');
    setWebError('');
    setWebAccountLabel(null);
    setCopiedUrl(false);
    if (isMobile) {
      void startQr(false, savedBridgeUrl ?? '');
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      nextQrAttempt();
      cancelActiveWebSession(true);
      resetBridgeSaving();
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [open, isMobile]);

  if (!open) return null;

  const handleSaveQrImage = () => {
    if (!qrSession?.qrImageDataUrl) {
      onToast('二维码加载中，请稍候再保存', 'error');
      return;
    }
    try {
      const anchor = document.createElement('a');
      anchor.href = qrSession.qrImageDataUrl;
      anchor.download = 'netease-login-qr.png';
      document.body.appendChild(anchor);
      anchor.click();
      document.body.removeChild(anchor);
      onToast('二维码图片已保存到手机相册');
    } catch {
      onToast('请长按二维码图片手动保存到相册', 'error');
    }
  };

  const handleSaveBridgeAndReconnect = async () => {
    if (bridgeSaving) return;
    bridgeSaveSeqRef.current += 1;
    const saveSeq = bridgeSaveSeqRef.current;
    setBridgeSaving(true);
    setManualError('');
    setBridgeUnavailable(false);
    const trimmed = bridgeUrlInput.trim();
    try {
      await api.updateSettings({ neteaseBridgeUrl: trimmed || null });
      if (!isOpenRef.current || bridgeSaveSeqRef.current !== saveSeq) return;
      onToast(trimmed ? '已保存自定义连接桥地址' : '已切回内置直连');
      await onConnected();
      if (!isOpenRef.current || bridgeSaveSeqRef.current !== saveSeq) return;
      if (isMobile || desktopMode === 'qr') {
        await startQr(false, trimmed || null);
      }
    } catch (err) {
      if (!isOpenRef.current || bridgeSaveSeqRef.current !== saveSeq) return;
      setManualError(
        err instanceof ApiError
          ? sanitizeErrorMessage(err.message, '保存服务地址失败，请重试')
          : '保存服务地址失败，请重试'
      );
    } finally {
      if (bridgeSaveSeqRef.current === saveSeq) {
        setBridgeSaving(false);
      }
    }
  };

  const handleSaveManualCookie = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (manualBusy) return;
    if (!manualCookie.trim()) {
      setManualError('请粘贴网易云音乐登录凭证。');
      return;
    }
    setManualBusy(true);
    setManualError('');
    const trimmedBridge = bridgeUrlInput.trim();
    try {
      await api.connectNetease({
        cookie: manualCookie.trim(),
        bridgeBaseUrl: trimmedBridge || undefined
      });
      setManualCookie('');
      onToast('网易云音乐已连接，将自动同步红心收藏');
      await onConnected();
      onClose();
    } catch (err) {
      setManualError(
        err instanceof ApiError
          ? sanitizeErrorMessage(err.message, '网易云音乐凭证无效或已过期，请检查后重试')
          : '网易云音乐凭证无效或已过期，请检查后重试'
      );
    } finally {
      setManualBusy(false);
    }
  };

  const handleDisconnect = async () => {
    if (disconnectBusy) return;
    nextQrAttempt();
    cancelActiveWebSession(true);
    setDisconnectBusy(true);
    try {
      await api.disconnectNetease();
      setDisconnectConfirmOpen(false);
      setManualCookie('');
      setManualError('');
      setWebStep('idle');
      setWebAccountLabel(null);
      onToast('已断开网易云音乐连接');
      await onConnected();
      if (isMobile || desktopMode === 'qr') {
        void startQr(false);
      }
    } catch (err) {
      onToast(
        err instanceof ApiError
          ? sanitizeErrorMessage(err.message, '断开连接失败，请稍后重试')
          : '断开连接失败，请稍后重试',
        'error'
      );
    } finally {
      setDisconnectBusy(false);
    }
  };

  const webStageMap: Record<
    Exclude<NeteaseWebStep, 'idle' | 'headless_err' | 'error'>,
    { idx: number; title: string; desc: string }
  > = {
    launching: {
      idx: 1,
      title: '正在打开网易云音乐网页...',
      desc: '将在本机弹出独立的登录窗口'
    },
    waiting: {
      idx: 2,
      title: '请在弹出的网易云音乐窗口完成登录',
      desc: '登录完成后窗口会自动关闭，无需复制任何凭证'
    },
    verifying: {
      idx: 3,
      title: '已检测到登录，正在验证账号并建立同步起点...',
      desc: '账号验证通过后将自动关闭窗口并开始同步'
    },
    done: {
      idx: 4,
      title: '已连接网易云音乐',
      desc: webAccountLabel ? `已识别账号：${webAccountLabel}` : '登录态已安全加密保存'
    }
  };

  const stateMeta: Record<QrUiState, { pill: string; bg: string; fg: string; desc: string }> = {
    waiting: {
      pill: '等待扫码',
      bg: 'rgba(232,74,39,0.11)',
      fg: '#B83214',
      desc: isMobile
        ? '保存二维码到相册后，在网易云音乐 App 扫一扫选图即可'
        : '打开手机「网易云音乐」App 扫一扫'
    },
    scanned: {
      pill: '已扫码 · 请在手机确认',
      bg: 'rgba(245,158,11,0.15)',
      fg: '#92400E',
      desc: '手机已识别二维码，请在网易云音乐 App 中点击确认'
    },
    pending_recovery: {
      pill: '待确认账号',
      bg: 'rgba(245,158,11,0.15)',
      fg: '#92400E',
      desc: '请确认当前账号'
    },
    expired: {
      pill: '二维码已过期',
      bg: 'rgba(28,25,23,0.08)',
      fg: '#44403C',
      desc: '二维码已失效，请刷新后重试'
    },
    failed: {
      pill: '扫码未完成',
      bg: 'rgba(239,68,68,0.12)',
      fg: '#B91C1C',
      desc: '本次扫码受到平台安全限制，请稍后刷新重试，或改用一键网页登录'
    },
    cooldown: {
      pill: '操作稍快 · 请稍等',
      bg: 'rgba(239,68,68,0.12)',
      fg: '#B91C1C',
      desc: '刷新过于频繁，请稍后再试'
    },
    done: {
      pill: '已重新连接',
      bg: 'rgba(16,185,129,0.13)',
      fg: '#047857',
      desc: '网易云音乐已连接，将自动同步红心收藏'
    }
  };
  const meta = stateMeta[qrState];

  const renderQrSection = () => (
    <>
      {bridgeUnavailable ? (
        <div className="notice-box notice-warm" style={{ marginBottom: 10 }} role="alert">
          <WarnIcon />
          <div>
            <strong>无法连上自定义连接桥</strong>
            <div style={{ marginTop: 3, lineHeight: 1.45 }}>
              无法连上你填写的自定义连接桥，请检查地址是否正确，或清空地址切回内置直连。
            </div>
          </div>
        </div>
      ) : (
        <div className="qr-wrap" style={{ marginTop: isMobile ? 0 : 8 }}>
          <div className="qr-frame">
            {qrSession?.qrImageDataUrl ? (
              <img src={qrSession.qrImageDataUrl} alt="网易云音乐登录二维码" />
            ) : (
              <div className="sub-txt" style={{ textAlign: 'center', fontSize: 11.5 }}>
                {busy ? '生成中...' : '暂无二维码'}
              </div>
            )}

            {qrState === 'expired' || qrState === 'failed' ? (
              <div className="qr-mask">
                <span>{qrState === 'failed' ? '扫码未完成' : '二维码已过期'}</span>
                <button
                  type="button"
                  className="btn-pri btn-sm"
                  disabled={busy}
                  onClick={() => void startQr(true)}
                >
                  点击刷新
                </button>
              </div>
            ) : null}

            {qrState === 'scanned' ? (
              <div className="qr-mask">
                <span style={{ color: '#047857' }}>
                  <CheckIcon />
                </span>
                <span>请在手机确认</span>
              </div>
            ) : null}

            {qrState === 'done' ? (
              <div className="qr-mask">
                <span style={{ color: '#047857' }}>
                  <CheckIcon />
                </span>
                <span>已连接</span>
              </div>
            ) : null}
          </div>

          <div style={{ flex: 1, minWidth: 190 }}>
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 7,
                justifyContent: isMobile ? 'center' : 'flex-start',
                marginBottom: 5
              }}
            >
              <span className="q-pill" style={{ background: meta.bg, color: meta.fg }}>
                <span
                  className={`dot ${qrState === 'waiting' || qrState === 'scanned' ? 'pulsing' : ''}`}
                  style={{ background: meta.fg }}
                />
                {meta.pill}
              </span>
            </div>
            <div className="sub-txt">{statusMessage || meta.desc}</div>

            {isMobile ? (
              <div style={{ marginTop: 10, display: 'flex', flexDirection: 'column', gap: 8 }}>
                {qrState === 'expired' || qrState === 'failed' ? (
                  <button
                    type="button"
                    className="btn-pri"
                    style={{ width: '100%' }}
                    disabled={busy}
                    onClick={() => void startQr(true)}
                  >
                    刷新二维码
                  </button>
                ) : (
                  <button
                    type="button"
                    className="btn-pri"
                    style={{ width: '100%' }}
                    disabled={qrState === 'cooldown' || qrState === 'done' || busy}
                    onClick={handleSaveQrImage}
                  >
                    <DownloadIcon />
                    <span>保存二维码到相册</span>
                  </button>
                )}
                <div className="mob-steps">
                  <div className="mob-step">
                    <span className="mob-step-num">1</span>
                    <span>点上方按钮把二维码存进相册</span>
                  </div>
                  <div className="mob-step">
                    <span className="mob-step-num">2</span>
                    <span>打开网易云音乐 App → 扫一扫</span>
                  </div>
                  <div className="mob-step">
                    <span className="mob-step-num">3</span>
                    <span>点右下角「相册」选刚存的图完成确认</span>
                  </div>
                </div>
              </div>
            ) : (
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginTop: 10 }}>
                <button
                  type="button"
                  className="btn-sec btn-sm"
                  disabled={qrState === 'cooldown' || busy}
                  onClick={() => void startQr(true)}
                >
                  刷新二维码
                </button>
              </div>
            )}
          </div>
        </div>
      )}
    </>
  );

  const renderWebLoginSection = () => {
    if (webStep === 'headless_err') {
      return (
        <div className="notice-box notice-warm" role="alert">
          <WarnIcon />
          <div>
            <strong>当前服务器无法弹出浏览器</strong>
            <div style={{ marginTop: 3, lineHeight: 1.45 }}>
              当前服务器无法弹出浏览器（Docker / NAS 无界面环境），建议直接改用手机扫码登录。
            </div>
            <div style={{ marginTop: 8 }}>
              <button
                type="button"
                className="btn-sec btn-sm"
                onClick={() => handleSwitchDesktopMode('qr')}
              >
                切换为手机扫码登录
              </button>
            </div>
          </div>
        </div>
      );
    }

    if (webStep === 'idle' || webStep === 'error') {
      return (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          {webStep === 'error' && webError ? (
            <div className="notice-box notice-err" role="alert">
              <WarnIcon />
              <div>{webError}</div>
            </div>
          ) : null}
          <div>
            <button
              type="button"
              className="btn-pri"
              onClick={() => void handleStartWebLogin()}
            >
              {connected ? '重新打开网页登录' : '一键打开网页登录'}
            </button>
          </div>
        </div>
      );
    }

    const stage = webStageMap[webStep];
    return (
      <div className="prog-box">
        <div className="prog-head">
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            {webStep === 'done' ? (
              <span style={{ color: '#047857' }}>
                <CheckIcon />
              </span>
            ) : (
              <span className="spinner" />
            )}
            <strong style={{ fontSize: 13.5 }}>{stage.title}</strong>
          </div>
          {webStep === 'done' && webAccountLabel ? (
            <span className="chip-region">{webAccountLabel}</span>
          ) : null}
        </div>
        <div className="prog-track">
          {[1, 2, 3, 4].map((index) => (
            <div
              key={index}
              className={`prog-seg ${index <= stage.idx ? (webStep === 'done' ? 'done' : 'on') : ''}`}
            />
          ))}
        </div>
        <div className="sub-txt">{stage.desc}</div>
        <div style={{ display: 'flex', gap: 8, marginTop: 10 }}>
          {webStep === 'done' ? (
            <button
              type="button"
              className="btn-sec btn-sm"
              onClick={() => void handleStartWebLogin()}
            >
              重新登录
            </button>
          ) : (
            <button
              type="button"
              className="btn-sec btn-sm"
              onClick={() => {
                cancelActiveWebSession(true);
                setWebStep('idle');
                setWebError('');
              }}
            >
              取消
            </button>
          )}
        </div>
      </div>
    );
  };

  return (
    <div className="sheet-bg center" onClick={onClose}>
      <div
        className="sheet sheet-ext glass"
        role="dialog"
        aria-modal="true"
        aria-label="网易云音乐登录与续期"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="sheet-handle" />
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 10,
            marginBottom: 8
          }}
        >
          <strong style={{ fontSize: 16, letterSpacing: '-0.015em' }}>
            网易云音乐登录与续期
          </strong>
          <button type="button" className="icon-close" onClick={onClose} aria-label="关闭">
            <CloseIcon />
          </button>
        </div>
        <div className="sub-txt" style={{ marginBottom: 12 }}>
          开箱即用，无需启动任何额外服务。选择顺手的方式登录即可自动同步红心。
        </div>

        {isMobile ? (
          <>
            {renderQrSection()}
            <div className="notice-box notice-info" style={{ marginTop: 10 }}>
              <div style={{ flex: 1 }}>
                <strong>也可以在电脑端一键网页登录</strong>
                <div style={{ marginTop: 6 }}>
                  <button
                    type="button"
                    className="btn-sec"
                    onClick={() => void handleCopyUrl()}
                  >
                    <CopyIcon />
                    <span>{copiedUrl ? '已复制本页链接' : '复制本页链接到电脑'}</span>
                  </button>
                </div>
              </div>
            </div>
          </>
        ) : (
          <>
            <div
              className="seg-row"
              role="radiogroup"
              aria-label="网易云音乐登录方式"
              style={{ marginBottom: 10 }}
            >
              <button
                type="button"
                role="radio"
                aria-checked={desktopMode === 'web'}
                className={`seg-opt ${desktopMode === 'web' ? 'active' : ''}`}
                onClick={() => handleSwitchDesktopMode('web')}
              >
                一键网页登录（推荐）
              </button>
              <button
                type="button"
                role="radio"
                aria-checked={desktopMode === 'qr'}
                className={`seg-opt ${desktopMode === 'qr' ? 'active' : ''}`}
                onClick={() => handleSwitchDesktopMode('qr')}
              >
                手机扫码登录
              </button>
            </div>

            {desktopMode === 'qr' ? renderQrSection() : renderWebLoginSection()}
          </>
        )}

        <div style={{ marginTop: 10 }}>
          <button
            type="button"
            className="btn-ghost"
            style={{ paddingLeft: 2 }}
            aria-expanded={advOpen}
            onClick={() => setAdvOpen((prev) => !prev)}
          >
            高级设置（仅高级用户自建外部桥时展开） {advOpen ? '▴' : '▾'}
          </button>

          {advOpen ? (
            <div
              className="inline-panel"
              style={{ marginTop: 6, paddingTop: 10, display: 'flex', flexDirection: 'column', gap: 12 }}
            >
              <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                <label htmlFor="netease-bridge-url" style={{ fontSize: 13, fontWeight: 600 }}>
                  自定义连接桥地址（可选）
                </label>
                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                  <input
                    id="netease-bridge-url"
                    type="text"
                    className="inp mono"
                    style={{ flex: 1, minWidth: 160, fontSize: 12 }}
                    placeholder="留空则使用内置直连，无需额外启动服务"
                    value={bridgeUrlInput}
                    onChange={(event) => setBridgeUrlInput(event.target.value)}
                  />
                  <button
                    type="button"
                    className="btn-sec"
                    disabled={bridgeSaving}
                    onClick={() => void handleSaveBridgeAndReconnect()}
                  >
                    {bridgeSaving ? '保存中...' : '保存并重连'}
                  </button>
                </div>
              </div>

              <form
                style={{ display: 'flex', flexDirection: 'column', gap: 8 }}
                onSubmit={(event) => void handleSaveManualCookie(event)}
              >
                <label htmlFor="netease-manual-cookie" style={{ fontSize: 13, fontWeight: 600 }}>
                  手动填入网易云登录凭证
                </label>
                <div className="sub-txt" style={{ fontSize: 12 }}>
                  仅加密保存、绝不回显明文
                </div>
                <input
                  id="netease-manual-cookie"
                  type="password"
                  autoComplete="off"
                  className="inp mono"
                  style={{ fontSize: 12 }}
                  placeholder="粘贴网易云 Cookie 或 MUSIC_U..."
                  value={manualCookie}
                  onChange={(event) => {
                    setManualCookie(event.target.value);
                    setManualError('');
                  }}
                />
                <div>
                  <button type="submit" className="btn-pri" disabled={manualBusy}>
                    {manualBusy ? '正在验证...' : '验证并保存'}
                  </button>
                </div>
                {manualError ? (
                  <div className="notice-box notice-err" role="alert">
                    <WarnIcon />
                    <div>{manualError}</div>
                  </div>
                ) : null}
              </form>
            </div>
          ) : null}
        </div>

        {showDisconnect ? (
          <DisconnectFooter
            label="断开当前网易云音乐账号"
            confirmText="断开后将停止同步网易云音乐红心，已入库的歌曲不会被删除"
            isMobile={isMobile}
            busy={disconnectBusy}
            open={disconnectConfirmOpen}
            onOpen={() => setDisconnectConfirmOpen(true)}
            onCancel={() => setDisconnectConfirmOpen(false)}
            onConfirm={() => void handleDisconnect()}
          />
        ) : null}
      </div>
    </div>
  );
}
