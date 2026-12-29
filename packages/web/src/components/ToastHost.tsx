import { CheckIcon } from './Icons';

export interface ToastState {
  message: string;
  tone: 'info' | 'error';
}

export function ToastHost({ toast }: { toast: ToastState | null }) {
  if (!toast) {
    return null;
  }
  return (
    <div
      className={`toast-float glass ${toast.tone === 'error' ? 'is-error' : ''}`}
      role="status"
      aria-live="polite"
    >
      {toast.tone === 'info' ? <CheckIcon /> : null}
      <span>{toast.message}</span>
    </div>
  );
}
