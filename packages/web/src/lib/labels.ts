import type {
  AccountStatus,
  PlatformId,
  ResolutionStage,
  SyncEvent,
  SyncStatus,
  VariantKind
} from './api';

export const PLATFORM_LABELS: Record<PlatformId, string> = {
  qishui: '汽水音乐',
  apple_music: 'Apple Music',
  spotify: 'Spotify',
  netease: '网易云音乐',
  qq: 'QQ 音乐'
};

export const PLATFORM_SHORT_CODES: Record<PlatformId, string> = {
  qishui: '汽水',
  apple_music: 'AM',
  spotify: 'SP',
  netease: '网易',
  qq: 'QQ'
};

export const VARIANT_LABELS: Record<VariantKind, string> = {
  original: '原版',
  cover: '翻唱',
  live: '现场',
  instrumental: '伴奏',
  remix: '混音',
  unofficial_clip: '剪辑/变体'
};

export const SYNC_STATUS_LABELS: Record<SyncStatus, string> = {
  synced: '已同步',
  unavailable: '暂无正版',
  failed: '失败',
  pending: '待同步',
  suppressed: '已忽略'
};

export const SYNC_FILTER_LABELS: Array<{ value: SyncStatus | 'all'; label: string }> = [
  { value: 'all', label: '全部' },
  { value: 'synced', label: '已同步' },
  { value: 'unavailable', label: '暂无正版' },
  { value: 'failed', label: '失败' },
  { value: 'pending', label: '待同步' }
];

export const ACCOUNT_STATUS_LABELS: Record<AccountStatus, string> = {
  connected: '已连接',
  expired: '已过期',
  error: '连接异常',
  disconnected: '未连接'
};

export type DisplayResolutionStage = ResolutionStage | 'manual';

export const RESOLUTION_STAGE_LABELS: Record<DisplayResolutionStage, string> = {
  cache: '缓存',
  deterministic: '直配',
  agent: 'Agent',
  manual: '手动'
};

export function resolveDisplayStage(
  stage: ResolutionStage,
  reason: string | null | undefined
): DisplayResolutionStage {
  if (reason && /手动|换绑|rebind|manual/i.test(reason)) {
    return 'manual';
  }
  return stage;
}

export function formatRelativeTime(timestampMs: number | null): string {
  if (!timestampMs) {
    return '尚未验证';
  }
  const diffMs = Date.now() - timestampMs;
  if (diffMs < 0) {
    return formatDateTime(timestampMs);
  }
  const diffSec = Math.floor(diffMs / 1000);
  if (diffSec < 60) {
    return '刚刚';
  }
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) {
    return `${diffMin} 分钟前`;
  }
  const diffHour = Math.floor(diffMin / 60);
  if (diffHour < 24) {
    return `${diffHour} 小时前`;
  }
  return formatDateTime(timestampMs);
}

export function formatDateTime(timestampMs: number): string {
  const date = new Date(timestampMs);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(
    date.getHours()
  )}:${pad(date.getMinutes())}`;
}

export function formatDurationMs(latencyMs: number): string {
  if (latencyMs <= 0) {
    return '0 ms';
  }
  if (latencyMs < 1000) {
    return `${Math.round(latencyMs)} ms`;
  }
  return `${(latencyMs / 1000).toFixed(2)} s`;
}

export function formatTokens(inputTokens: number, outputTokens: number): string {
  const total = inputTokens + outputTokens;
  if (total <= 0) {
    return '0 tok';
  }
  return `${total.toLocaleString('zh-CN')} tok`;
}

export function formatModelName(event: Pick<SyncEvent, 'modelProvider' | 'modelId'>): string {
  if (!event.modelId && !event.modelProvider) {
    return '—';
  }
  if (event.modelId) {
    return event.modelId;
  }
  return event.modelProvider ?? '—';
}

export function isExpiringSoon(lastVerifiedAt: number | null, status: AccountStatus): boolean {
  if (status === 'expired') {
    return true;
  }
  if (status !== 'connected' || !lastVerifiedAt) {
    return false;
  }
  // 超过 7 天未验证给出温和提示
  const sevenDaysMs = 7 * 24 * 60 * 60 * 1000;
  return Date.now() - lastVerifiedAt > sevenDaysMs;
}

const PLATFORM_ENUM_REGEX = /\b(apple_music|qishui|netease|qq|spotify)\b/g;

/**
 * 将后端错误或提示文案中可能裸露的内部平台标识替换为可读中文名称。
 */
export function formatUserFacingMessage(message: string): string {
  return message.replace(PLATFORM_ENUM_REGEX, (matched) => {
    const id = matched as PlatformId;
    return PLATFORM_LABELS[id] ?? matched;
  });
}
