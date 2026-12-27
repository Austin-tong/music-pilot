/**
 * Web 控制台强类型 API 客户端。
 * 所有类型与 packages/server/src/server.ts 及 packages/core/src/domain/types.ts 严格对齐，
 * 避免直接打包后端 Node/SQLite 模块进浏览器产物。
 */

export type PlatformId = 'qishui' | 'netease' | 'qq' | 'apple_music' | 'spotify';

export type PlatformItemRole = 'source' | 'target';

export type VariantKind =
  | 'original'
  | 'cover'
  | 'live'
  | 'instrumental'
  | 'remix'
  | 'unofficial_clip';

export type SyncStatus =
  | 'pending'
  | 'synced'
  | 'unavailable'
  | 'failed'
  | 'suppressed';

export type ResolutionStage = 'cache' | 'deterministic' | 'agent';

export type AccountStatus = 'connected' | 'expired' | 'error' | 'disconnected';

export interface CanonicalTrack {
  id: string;
  userId: string;
  isrc: string | null;
  title: string;
  artist: string;
  album: string | null;
  releaseYear: number | null;
  variantKind: VariantKind;
  createdAt: number;
  updatedAt: number;
  deletedAt: number | null;
}

export interface PlatformItem {
  id: string;
  userId: string;
  canonicalTrackId: string;
  platform: PlatformId;
  role: PlatformItemRole;
  platformTrackId: string;
  rawTitle: string;
  rawArtist: string;
  rawAlbum: string | null;
  rawUrl: string | null;
  variantKind: VariantKind;
  syncStatus: SyncStatus;
  matchReason: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface SyncEvent {
  id: string;
  userId: string;
  canonicalTrackId: string | null;
  sourcePlatform: PlatformId;
  targetPlatform: PlatformId | null;
  resolutionStage: ResolutionStage;
  status: SyncStatus;
  reason: string | null;
  modelProvider: string | null;
  modelId: string | null;
  inputTokens: number;
  outputTokens: number;
  latencyMs: number;
  createdAt: number;
}

export interface PublicConnectionView {
  id: string;
  platform: PlatformId;
  status: AccountStatus;
  cursor: string | null;
  lastVerifiedAt: number | null;
  hasCredentials: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface TrackSummary {
  canonical: CanonicalTrack;
  sourceItems: PlatformItem[];
  targetItems: PlatformItem[];
  aggregateStatus: SyncStatus;
  hasVariantSource: boolean;
}

export interface TrackDetail {
  canonical: CanonicalTrack;
  sourceItems: PlatformItem[];
  targetItems: PlatformItem[];
  recentEvents: SyncEvent[];
}

export interface PagedResult<T> {
  items: T[];
  total: number;
  limit: number;
  offset: number;
}

export interface SyncBatchSummary {
  total?: number;
  synced?: number;
  unavailable?: number;
  failed?: number;
  skipped?: number;
  abortedByAuthExpired?: boolean;
}

export interface SyncRunResponse {
  status: 'no_sources_registered' | 'completed' | 'aborted' | 'no_connected_sources';
  message?: string;
  aborted?: boolean;
  hasMore?: boolean;
  nextCursor?: string | null;
  batches: SyncBatchSummary[];
}

export interface ActionOutcome {
  platform?: PlatformId;
  platformTrackId?: string;
  canonicalTrackId?: string | null;
  resolutionStage?: ResolutionStage;
  status?: SyncStatus;
  targetPlatform?: PlatformId;
  targetCatalogTrackId?: string | null;
  reason?: string | null;
  skippedWrite?: boolean;
  message?: string;
}

export class ApiError extends Error {
  public readonly status: number;
  public readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
  }
}

interface ErrorEnvelope {
  error?: {
    code?: string;
    message?: string;
  };
}

async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, {
    ...init,
    headers: {
      Accept: 'application/json',
      ...(init?.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...init?.headers
    }
  });

  if (!response.ok) {
    let code = 'HTTP_ERROR';
    let message = `请求失败（状态码 ${response.status}）`;
    try {
      const payload = (await response.json()) as ErrorEnvelope;
      if (payload.error?.code) {
        code = payload.error.code;
      }
      if (payload.error?.message) {
        message = payload.error.message;
      }
    } catch {
      // 保持默认错误提示
    }
    throw new ApiError(response.status, code, message);
  }

  return (await response.json()) as T;
}

export interface FetchTracksParams {
  keyword?: string;
  status?: SyncStatus;
  variantOnly?: boolean;
  limit?: number;
  offset?: number;
}

export function fetchTracks(
  params: FetchTracksParams = {},
  signal?: AbortSignal
): Promise<PagedResult<TrackSummary>> {
  const search = new URLSearchParams();
  if (params.keyword && params.keyword.trim().length > 0) {
    search.set('keyword', params.keyword.trim());
  }
  if (params.status) {
    search.set('status', params.status);
  }
  if (params.variantOnly !== undefined) {
    search.set('variantOnly', String(params.variantOnly));
  }
  search.set('limit', String(params.limit ?? 20));
  search.set('offset', String(params.offset ?? 0));
  return requestJson<PagedResult<TrackSummary>>(`/v1/vault/tracks?${search.toString()}`, {
    signal
  });
}

export function fetchTrackDetail(trackId: string, signal?: AbortSignal): Promise<TrackDetail> {
  return requestJson<TrackDetail>(`/v1/vault/tracks/${encodeURIComponent(trackId)}`, {
    signal
  });
}

export interface RebindTrackPayload {
  targetPlatform: PlatformId;
  targetCatalogId: string;
  rawTitle?: string;
  rawArtist?: string;
  rawAlbum?: string | null;
  rawUrl?: string | null;
  matchReason?: string | null;
}

export function rebindTrack(trackId: string, payload: RebindTrackPayload): Promise<ActionOutcome> {
  return requestJson<ActionOutcome>(`/v1/vault/tracks/${encodeURIComponent(trackId)}/rebind`, {
    method: 'POST',
    body: JSON.stringify(payload)
  });
}

export interface RetryTrackPayload {
  targetPlatform: PlatformId;
  allowAgentFallback?: boolean;
  maxAgentTurns?: number;
}

export function retryTrack(trackId: string, payload: RetryTrackPayload): Promise<ActionOutcome> {
  return requestJson<ActionOutcome>(`/v1/vault/tracks/${encodeURIComponent(trackId)}/retry`, {
    method: 'POST',
    body: JSON.stringify(payload)
  });
}

export function fetchActivity(limit = 20, offset = 0): Promise<PagedResult<SyncEvent>> {
  const search = new URLSearchParams({
    limit: String(limit),
    offset: String(offset)
  });
  return requestJson<PagedResult<SyncEvent>>(`/v1/activity?${search.toString()}`);
}

export function fetchConnections(): Promise<{ items: PublicConnectionView[] }> {
  return requestJson<{ items: PublicConnectionView[] }>('/v1/connections');
}

export interface RunSyncPayload {
  sourcePlatform?: PlatformId;
  targetPlatform?: PlatformId;
  dryRun?: boolean;
  allowAgentFallback?: boolean;
}

export function runSync(payload: RunSyncPayload = {}): Promise<SyncRunResponse> {
  return requestJson<SyncRunResponse>('/v1/sync/run', {
    method: 'POST',
    body: JSON.stringify(payload)
  });
}

export function checkHealth(): Promise<{ status: string; database: string; timestamp: number }> {
  return requestJson<{ status: string; database: string; timestamp: number }>('/health');
}

export interface QishuiQrSessionResponse {
  qrUrl?: string;
  qrImage?: string;
  sessionId?: string;
  message?: string;
}

/**
 * 优雅兼容 PR-3 汽水音乐扫码授权路由；若后端尚未合入则返回 ApiError(404)。
 */
export function startQishuiQrLogin(): Promise<QishuiQrSessionResponse> {
  return requestJson<QishuiQrSessionResponse>('/v1/connections/qishui/qr', {
    method: 'POST',
    body: JSON.stringify({})
  });
}

/**
 * 优雅兼容 PR-3 汽水历史「我喜欢」分批导入路由。
 */
export function triggerQishuiHistoryImport(): Promise<{ status?: string; message?: string }> {
  return requestJson<{ status?: string; message?: string }>('/v1/connections/qishui/import', {
    method: 'POST',
    body: JSON.stringify({ mode: 'history' })
  });
}

export interface AppleMusicCredentialsPayload {
  developerToken: string;
  musicUserToken: string;
}

/**
 * 优雅兼容 PR-4 Apple Music 凭证接入与校验路由。
 */
export function connectAppleMusic(
  payload: AppleMusicCredentialsPayload
): Promise<{ status?: string; message?: string }> {
  return requestJson<{ status?: string; message?: string }>('/v1/connections/apple_music', {
    method: 'POST',
    body: JSON.stringify(payload)
  });
}
