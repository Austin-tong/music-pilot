import type {
  AccountStatus,
  ImportRange,
  PlatformId,
  PublicConnectionView,
  ResolutionStage,
  SourcePlatformId,
  SyncStatus,
  TargetPlatformAlias,
  TargetPlatformId,
  VariantKind
} from './types';

export const SOURCE_PLATFORMS: SourcePlatformId[] = ['qishui', 'netease', 'qq'];
export const TARGET_PLATFORMS: TargetPlatformId[] = ['apple_music', 'spotify'];

export function toTargetPlatformAlias(platform: TargetPlatformId): TargetPlatformAlias {
  return platform === 'spotify' ? 'spotify' : 'apple-music';
}

export function formatPlatformShortName(platform: PlatformId | null | undefined): string {
  switch (platform) {
    case 'qishui':
      return '汽水';
    case 'netease':
      return '网易云';
    case 'qq':
      return 'QQ';
    case 'apple_music':
      return 'Apple Music';
    case 'spotify':
      return 'Spotify';
    default:
      return '音乐平台';
  }
}

export function formatRouteSummary(connections: PublicConnectionView[]): string {
  const connectedSources = SOURCE_PLATFORMS.filter((id) =>
    connections.some((c) => c.platform === id && c.status === 'connected')
  );
  const connectedTargets = TARGET_PLATFORMS.filter((id) =>
    connections.some((c) => c.platform === id && c.status === 'connected')
  );
  if (connectedSources.length === 0 || connectedTargets.length === 0) {
    return '待连接平台';
  }
  if (connectedSources.length === 1 && connectedTargets.length === 1) {
    return `${formatPlatformShortName(connectedSources[0])} → ${formatPlatformShortName(connectedTargets[0])}`;
  }
  return `${connectedSources.length} 个来源 → ${connectedTargets.length} 个目标`;
}

export function formatPlatformName(platform: PlatformId | null | undefined): string {
  switch (platform) {
    case 'qishui':
      return '汽水音乐';
    case 'netease':
      return '网易云音乐';
    case 'qq':
      return 'QQ 音乐';
    case 'apple_music':
      return 'Apple Music';
    case 'spotify':
      return 'Spotify';
    default:
      return '音乐平台';
  }
}

export function formatStageLabel(
  stage: ResolutionStage,
  reason?: string | null
): string {
  if (reason && (reason.includes('人工换绑') || reason.includes('手动换绑') || reason.includes('手动替代'))) {
    return '手动替代';
  }
  switch (stage) {
    case 'cache':
      return '复用记忆';
    case 'deterministic':
      return '精确直配';
    case 'agent':
      return 'AI 识别';
  }
}

export function formatStatusLabel(status: SyncStatus): string {
  switch (status) {
    case 'synced':
      return '已同步';
    case 'unavailable':
      return '暂无正版';
    case 'failed':
      return '同步失败';
    case 'pending':
      return '同步中';
    case 'suppressed':
      return '已忽略';
  }
}

export function formatAccountStatusLabel(status: AccountStatus | undefined): string {
  switch (status) {
    case 'connected':
      return '已连接';
    case 'expired':
      return '需重新登录';
    case 'error':
      return '连接异常';
    default:
      return '未连接';
  }
}

export function formatVariantLabel(kind: VariantKind): string | null {
  switch (kind) {
    case 'original':
      return null;
    case 'cover':
      return '正式翻唱';
    case 'live':
      return '正式现场';
    case 'instrumental':
      return '伴奏版';
    case 'remix':
      return '混音版';
    case 'unofficial_clip':
      return '非官方剪辑';
  }
}

export function formatImportRangeLabel(range: ImportRange): string {
  switch (range) {
    case '3m':
      return '最近 3 个月';
    case '1y':
      return '最近 1 年';
    case 'since':
      return '指定日期起';
    case 'all':
      return '全部历史';
  }
}

export function formatStorefrontLabel(storefront: string | null | undefined): string {
  const code = (storefront ?? '').trim().toLowerCase();
  switch (code) {
    case 'cn':
      return '中国区';
    case 'us':
      return '美区';
    case 'hk':
      return '港区';
    case 'tw':
      return '台区';
    case 'jp':
      return '日区';
    case 'gb':
    case 'uk':
      return '英区';
    default:
      return code ? code.toUpperCase() : '已连接';
  }
}

export function isAttentionStatus(status: SyncStatus): boolean {
  return status === 'failed' || status === 'unavailable';
}

/**
 * 脱敏错误文案：替换内部枚举标识，避免将 apple_music / UNAUTHORIZED 等字样直接暴露给用户。
 */
export function sanitizeErrorMessage(raw: string | null | undefined, fallback = '操作未完成，请稍后重试'): string {
  if (!raw || raw.trim().length === 0) {
    return fallback;
  }
  const replaced = raw
    .replaceAll('apple_music', 'Apple Music')
    .replaceAll('apple-music', 'Apple Music')
    .replaceAll('qishui', '汽水音乐')
    .replaceAll('netease', '网易云音乐')
    .replaceAll('spotify', 'Spotify')
    .replace(/\bqq\b/gi, 'QQ 音乐')
    .replaceAll('BRIDGE_UNAVAILABLE', '网易云连接服务暂未就绪')
    .replaceAll('BROWSER_UNAVAILABLE', '当前环境无法弹出登录窗口')
    .replaceAll('TARGET_ADAPTER_UNAVAILABLE', '目标平台暂未接入')
    .replaceAll('ACCOUNT_NOT_CONNECTED', '目标平台尚未连接')
    .replaceAll('AUTH_EXPIRED', '登录状态已过期')
    .replaceAll('RATE_LIMITED', '请求过于频繁')
    .replaceAll('UNAUTHORIZED', '需要解锁口令')
    .replaceAll('INTERNAL_ERROR', '服务暂时繁忙')
    .trim();
  return replaced.length > 0 ? replaced : fallback;
}
