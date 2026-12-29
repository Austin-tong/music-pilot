import { type FormEvent, useState } from 'react';
import { LockIcon } from './Icons';

interface UnlockModalProps {
  open: boolean;
  submitting: boolean;
  error: string | null;
  onSubmit: (password: string) => void;
}

export function UnlockModal({ open, submitting, error, onSubmit }: UnlockModalProps) {
  const [password, setPassword] = useState('');

  if (!open) {
    return null;
  }

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const trimmed = password.trim();
    if (!trimmed) {
      return;
    }
    onSubmit(trimmed);
  };

  return (
    <div className="sheet-bg center" role="dialog" aria-modal="true" aria-labelledby="unlock-title">
      <div className="sheet glass" style={{ maxWidth: 380 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 10 }}>
          <span className="heart-orb">
            <LockIcon />
          </span>
          <div>
            <h2 id="unlock-title" style={{ fontSize: 16, fontWeight: 700 }}>
              解锁音乐库控制台
            </h2>
            <div style={{ fontSize: 12, color: 'var(--mp-fg-muted)' }}>
              此服务已启用访问口令保护
            </div>
          </div>
        </div>

        <form onSubmit={handleSubmit} style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          <input
            type="password"
            className="input-pill"
            placeholder="请输入管理员口令"
            autoComplete="current-password"
            value={password}
            onChange={(event) => setPassword(event.target.value)}
            autoFocus
            aria-label="管理员口令"
          />
          {error ? <div className="inline-error">{error}</div> : null}
          <button
            type="submit"
            className="btn-pri btn-pri-main"
            disabled={submitting || password.trim().length === 0}
          >
            {submitting ? '正在验证...' : '解锁并进入'}
          </button>
        </form>
      </div>
    </div>
  );
}
