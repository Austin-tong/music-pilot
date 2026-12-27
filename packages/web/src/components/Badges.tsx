import {
  ACCOUNT_STATUS_LABELS,
  PLATFORM_LABELS,
  PLATFORM_SHORT_CODES,
  RESOLUTION_STAGE_LABELS,
  SYNC_STATUS_LABELS,
  VARIANT_LABELS,
  type DisplayResolutionStage
} from '../lib/labels';
import type { AccountStatus, PlatformId, SyncStatus, VariantKind } from '../lib/api';

const SYNC_STATUS_STYLES: Record<SyncStatus, string> = {
  synced: 'bg-emerald-50 text-emerald-700 border-emerald-200',
  unavailable: 'bg-amber-50 text-amber-800 border-amber-200',
  failed: 'bg-rose-50 text-rose-700 border-rose-200',
  pending: 'bg-slate-100 text-slate-700 border-slate-200',
  suppressed: 'bg-zinc-100 text-zinc-600 border-zinc-200'
};

const SYNC_STATUS_DOTS: Record<SyncStatus, string> = {
  synced: 'bg-emerald-500',
  unavailable: 'bg-amber-500',
  failed: 'bg-rose-500',
  pending: 'bg-slate-400',
  suppressed: 'bg-zinc-400'
};

export function SyncStatusBadge({ status }: { status: SyncStatus }) {
  return (
    <span
      className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-xs font-medium whitespace-nowrap ${SYNC_STATUS_STYLES[status]}`}
      data-testid={`status-badge-${status}`}
    >
      <span className={`h-1.5 w-1.5 rounded-full ${SYNC_STATUS_DOTS[status]}`} aria-hidden="true" />
      {SYNC_STATUS_LABELS[status]}
    </span>
  );
}

const VARIANT_STYLES: Record<VariantKind, string> = {
  original: 'bg-blue-50 text-blue-700 border-blue-200',
  cover: 'bg-violet-50 text-violet-700 border-violet-200',
  live: 'bg-orange-50 text-orange-700 border-orange-200',
  instrumental: 'bg-cyan-50 text-cyan-700 border-cyan-200',
  remix: 'bg-indigo-50 text-indigo-700 border-indigo-200',
  unofficial_clip: 'bg-amber-50 text-amber-800 border-amber-200'
};

export function VariantBadge({ kind }: { kind: VariantKind }) {
  return (
    <span
      className={`inline-flex items-center rounded border px-1.5 py-0.5 text-[11px] font-medium whitespace-nowrap ${VARIANT_STYLES[kind]}`}
      data-testid={`variant-badge-${kind}`}
    >
      {VARIANT_LABELS[kind]}
    </span>
  );
}

const STAGE_STYLES: Record<DisplayResolutionStage, string> = {
  cache: 'bg-slate-100 text-slate-700 border-slate-200',
  deterministic: 'bg-sky-50 text-sky-700 border-sky-200',
  agent: 'bg-purple-50 text-purple-700 border-purple-200',
  manual: 'bg-teal-50 text-teal-700 border-teal-200'
};

export function ResolutionStageBadge({ stage }: { stage: DisplayResolutionStage }) {
  return (
    <span
      className={`inline-flex items-center rounded border px-2 py-0.5 text-[11px] font-medium whitespace-nowrap ${STAGE_STYLES[stage]}`}
    >
      {RESOLUTION_STAGE_LABELS[stage]}
    </span>
  );
}

const ACCOUNT_STATUS_STYLES: Record<AccountStatus, string> = {
  connected: 'bg-emerald-50 text-emerald-700 border-emerald-200',
  expired: 'bg-amber-50 text-amber-800 border-amber-200',
  error: 'bg-rose-50 text-rose-700 border-rose-200',
  disconnected: 'bg-slate-100 text-slate-600 border-slate-200'
};

export function AccountStatusBadge({ status }: { status: AccountStatus }) {
  return (
    <span
      className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-xs font-medium whitespace-nowrap ${ACCOUNT_STATUS_STYLES[status]}`}
    >
      <span
        className={`h-1.5 w-1.5 rounded-full ${
          status === 'connected'
            ? 'bg-emerald-500'
            : status === 'expired'
              ? 'bg-amber-500'
              : status === 'error'
                ? 'bg-rose-500'
                : 'bg-slate-400'
        }`}
        aria-hidden="true"
      />
      {ACCOUNT_STATUS_LABELS[status]}
    </span>
  );
}

const PLATFORM_DOT_STYLES: Record<PlatformId, string> = {
  qishui: 'bg-teal-100 text-teal-800',
  apple_music: 'bg-rose-100 text-rose-700',
  spotify: 'bg-emerald-100 text-emerald-800',
  netease: 'bg-red-100 text-red-700',
  qq: 'bg-green-100 text-green-800'
};

export function PlatformPill({ platform }: { platform: PlatformId }) {
  return (
    <span
      title={PLATFORM_LABELS[platform]}
      className="inline-flex items-center gap-1 rounded-md border border-slate-200 bg-white px-2 py-0.5 text-xs text-slate-700 whitespace-nowrap"
    >
      <span
        className={`inline-flex h-4 min-w-4 items-center justify-center rounded px-1 text-[10px] font-semibold ${PLATFORM_DOT_STYLES[platform]}`}
      >
        {PLATFORM_SHORT_CODES[platform]}
      </span>
      <span>{PLATFORM_LABELS[platform]}</span>
    </span>
  );
}
