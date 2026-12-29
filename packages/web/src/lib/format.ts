import type { SyncEvent, TargetPlatformId } from './types';

export function formatRelativeTime(timestampMs: number, nowMs: number = Date.now()): string {
  const diffSec = Math.max(0, Math.floor((nowMs - timestampMs) / 1000));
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
  const date = new Date(timestampMs);
  const mm = String(date.getMonth() + 1).padStart(2, '0');
  const dd = String(date.getDate()).padStart(2, '0');
  const hh = String(date.getHours()).padStart(2, '0');
  const min = String(date.getMinutes()).padStart(2, '0');
  return `${mm}-${dd} ${hh}:${min}`;
}

export function formatEventMeta(ev: SyncEvent): string {
  const latencyText = `${(ev.latencyMs / 1000).toFixed(2)}s`;
  const totalTokens = ev.inputTokens + ev.outputTokens;
  const tokenText = totalTokens > 0 ? `${totalTokens} tok` : '未调用 AI';
  return `${formatRelativeTime(ev.createdAt)} · ${latencyText} · ${tokenText}`;
}

export function buildAppleMusicSearchUrl(title: string, artist: string): string {
  const term = `${title} ${artist}`.trim();
  return `https://music.apple.com/search?term=${encodeURIComponent(term)}`;
}

export function buildSpotifySearchUrl(title: string, artist: string): string {
  const term = `${title} ${artist}`.trim();
  return `https://open.spotify.com/search/${encodeURIComponent(term)}`;
}

export function buildTargetSearchUrl(platform: TargetPlatformId, title: string, artist: string): string {
  return platform === 'spotify'
    ? buildSpotifySearchUrl(title, artist)
    : buildAppleMusicSearchUrl(title, artist);
}
