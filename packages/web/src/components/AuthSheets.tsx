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

/* =========================================================
   Apple Music 双端登录与续期 Sheet
   ========================================================= */
type AmFlowStep = 'idle' | 'launching' | 'waiting' | 'verifying' | 'done' | 'headless_err';

interface AppleMusicAuthSheetProps {
  open: boolean;
  api: MusicPilotApi;
  isMobile: boolean;
  onClose: () => void;
  onConnected: () => Promise<void>;
  onToast: (message: string, tone?: 'info' | 'error') => void;
}

export function AppleMusicAuthSheet({
  open,
  api,
  isMobile,
  onClose,
  onConnected,
  onToast
}: AppleMusicAuthSheetProps) {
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
          <div className="disconnect-footer">
            {disconnectConfirmOpen ? (
              <div className="disconnect-confirm" role="alert">
                <span>断开后将暂停自动同步，已入库歌曲不会删除</span>
                <div className="disconnect-confirm-actions">
                  <button
                    type="button"
                    className="btn-sec btn-sm"
                    disabled={disconnectBusy}
                    onClick={() => setDisconnectConfirmOpen(false)}
                  >
                    取消
                  </button>
                  <button
                    type="button"
                    className="btn-danger-soft"
                    disabled={disconnectBusy}
                    onClick={() => void handleDisconnect()}
                  >
                    {disconnectBusy ? '断开中...' : '确认断开'}
                  </button>
                </div>
              </div>
            ) : (
              <button
                type="button"
                className="btn-ghost"
                style={{ color: '#B91C1C', paddingLeft: 2, minHeight: isMobile ? 44 : undefined }}
                onClick={() => setDisconnectConfirmOpen(true)}
              >
                断开当前汽水账号
              </button>
            )}
          </div>
        ) : null}
      </div>
    </div>
  );
}
