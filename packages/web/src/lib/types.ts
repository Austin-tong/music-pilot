export type SourcePlatformId = 'qishui' | 'netease' | 'qq';
export type TargetPlatformId = 'apple_music' | 'spotify';
export type TargetPlatformAlias = 'apple-music' | 'spotify';
export type PlatformId = SourcePlatformId | TargetPlatformId;
export type VariantKind = 'original' | 'cover' | 'live' | 'instrumental' | 'remix' | 'unofficial_clip';
export type SyncStatus = 'pending' | 'synced' | 'unavailable' | 'failed' | 'suppressed';
export type ResolutionStage = 'cache' | 'deterministic' | 'agent';
export type AccountStatus = 'connected' | 'expired' | 'error' | 'disconnected';
export type TabKey = 'vault' | 'activity' | 'connections';
export type ImportRange = '3m' | '1y' | 'all' | 'since';

export interface CanonicalTrack {
  id: string;
  userId: string;
  isrc: string | null;
  title: string;
  artist: string;
  album: string | null;
  releaseYear: number | null;
  artworkUrl: string | null;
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
  role: 'source' | 'target';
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
  trackTitle?: string | null;
  title?: string | null;
  canonicalTrack?: {
    title?: string | null;
    artist?: string | null;
  } | null;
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

export interface LlmPresetView {
  id: string;
  name: string;
  sub: string;
  model: string;
  baseUrl: string;
  needKey: boolean;
}

export interface LlmConfigView {
  provider: string | null;
  baseUrl: string | null;
  modelId: string | null;
  hasApiKey: boolean;
  apiKeyHint: string | null;
  source: 'ui' | 'database' | 'env' | 'none';
}

export interface UserSettingsView {
  autoSyncEnabled: boolean;
  aiFallbackEnabled: boolean;
  aiConfigured: boolean;
  spotifyClientId?: string | null;
  neteaseBridgeUrl?: string | null;
  llmConfig?: LlmConfigView;
  presets?: LlmPresetView[];
}

export interface WebLoginResponse {
  sessionId: string;
  status: 'waiting' | 'confirmed' | 'expired' | 'failed';
  stage?: string;
  message: string;
  storefront?: string | null;
  accountLabel?: string | null;
  expiresAt: number;
  account?: PublicConnectionView | null;
}

export type AppleMusicWebLoginResponse = WebLoginResponse;

/**
 * Spotify 一键网页登录会话状态（服务端绝不回传任何 Token / Cookie 原文）。
 */
export interface SpotifyWebLoginResponse {
  sessionId: string;
  status: 'waiting' | 'confirmed' | 'expired' | 'failed';
  message: string;
  /** 来自 GET /v1/me 的市场代码（大写两位），未确认时为 null。 */
  market?: string | null;
  accountLabel?: string | null;
  /** 会话绝对截止时间（毫秒）。 */
  expiresAt: number;
  /** 已确认会话的 accessToken 到期时间（毫秒），未确认时为 null。 */
  tokenExpiresAt?: number | null;
  account?: PublicConnectionView | null;
}

export interface SpotifyOAuthStartResponse {
  state: string;
  authUrl: string;
  redirectUri: string;
  expiresAt: number;
}

export interface SpotifyOAuthCallbackResponse {
  connection: PublicConnectionView;
  accountLabel?: string | null;
}

export interface DisconnectResponse {
  ok: boolean;
  disconnected: boolean;
  platform?: PlatformId;
}

export interface ConnectionVerifyResponse {
  valid: boolean;
  accountLabel: string | null;
  latencyMs?: number;
  reason?: string;
  connection: PublicConnectionView | null;
}

export interface LlmTestResponse {
  ok: boolean;
  latencyMs: number;
  message: string;
}

export interface TargetSearchCandidate {
  platformTrackId: string;
  title: string;
  artist: string;
  album: string | null;
  releaseYear: number | null;
  isrc: string | null;
  artworkUrl: string | null;
  rawUrl: string | null;
  variantKind: VariantKind;
}

export interface TargetSearchResponse {
  platform: PlatformId;
  query: string;
  items: TargetSearchCandidate[];
}

export interface QrStartResponse {
  sessionId: string;
  qrUrl: string;
  qrImageDataUrl: string | null;
  expiresAt: number;
}

export interface QrPollResponse {
  status: 'waiting' | 'scanned' | 'confirmed' | 'cancelled' | 'expired' | 'failed';
  message: string;
  retryAfterMs?: number | null;
  cooling?: boolean;
  baselineEstablished?: boolean;
  account?: PublicConnectionView;
}

export interface SyncBatchSummary {
  total?: number;
  synced?: number;
  previewed?: number;
  skipped?: number;
  unavailable?: number;
  failed?: number;
  abortedByAuthExpired?: boolean;
}

export interface ImportHistoryRequest {
  range: ImportRange;
  since?: string;
  page?: number;
  pageSize?: number;
  cursor?: string | null;
  importSessionId?: string | null;
}

export interface ImportHistoryResponse {
  status?: string;
  aborted?: boolean;
  message?: string;
  importSessionId?: string | null;
  page: number;
  pageSize: number;
  importedCount: number;
  filterMode: 'timestamp' | 'recent_fallback' | 'all';
  nextCursor: string | null;
  hasMore: boolean;
  total: number | null;
  batch?: SyncBatchSummary | null;
  batches?: SyncBatchSummary[] | null;
}

export interface AuthStatusResponse {
  authEnabled: boolean;
  authenticated: boolean;
  mode: string;
}

export interface TrackSyncOutcome {
  platform: PlatformId;
  platformTrackId: string;
  canonicalTrackId: string | null;
  resolutionStage: ResolutionStage;
  status: SyncStatus;
  targetCatalogTrackId: string | null;
  reason: string;
  skippedWrite: boolean;
}
