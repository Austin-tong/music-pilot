import { formatStatusLabel } from '../lib/copy';
import type { SyncStatus } from '../lib/types';
import { HeartIcon } from './Icons';

export function StatusBadge({ status }: { status: SyncStatus }) {
  return (
    <span className={`q-pill ${status}`}>
      <span className="dot" />
      {formatStatusLabel(status)}
    </span>
  );
}

export function QuietListStatus({ status }: { status: SyncStatus }) {
  if (status === 'synced') {
    return (
      <span className="quiet-heart" title="已静默同步至 Apple Music" aria-label="已同步">
        <HeartIcon />
      </span>
    );
  }
  return <StatusBadge status={status} />;
}
