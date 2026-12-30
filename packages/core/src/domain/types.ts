/**
 * 领域核心值对象与枚举类型。
 * 所有持久化 ID 采用应用层 UUID 文本，所有时间戳采用 Unix 毫秒整数。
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

export type EntitlementTier = 'open_source' | 'free' | 'pro';

export interface UsageMetrics {
  modelProvider: string | null;
  modelId: string | null;
  inputTokens: number;
  cachedInputTokens?: number;
  outputTokens: number;
  latencyMs: number;
}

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
  role: PlatformItemRole;
  platformTrackId: string;
  rawTitle: string;
  rawArtist: string;
  rawAlbum: string | null;
  rawUrl: string | null;
  variantKind: VariantKind;
  syncStatus: SyncStatus;
  matchReason: string | null;
  /**
   * 目标条目（role === 'target'）投递完成时绑定的目标账号行主键。
   * 用于把「已投递」状态限定到具体目标绑定实例：更换目标账号后旧 synced 状态不再视为新账号已投递。
   * 来源条目与历史数据为 null。
   */
  targetAccountId: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface SyncEvent {
  id: string;
  userId: string;
  canonicalTrackId: string | null;
  trackTitle?: string | null;
  trackArtist?: string | null;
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

export interface PlatformAccount {
  id: string;
  userId: string;
  platform: PlatformId;
  status: AccountStatus;
  /** 由 SecretCipher 加密后的密文，禁止存放明文凭据。 */
  encryptedCredentials: string;
  cursor: string | null;
  lastVerifiedAt: number | null;
  createdAt: number;
  updatedAt: number;
}

export interface EntitlementRecord {
  userId: string;
  tier: EntitlementTier;
  monthlySyncLimit: number | null;
  updatedAt: number;
}

export interface LlmConfigPublicView {
  provider: string | null;
  baseUrl: string | null;
  modelId: string | null;
  hasApiKey: boolean;
  apiKeyHint: string | null;
  source: 'ui' | 'env' | 'none';
}

export interface DecryptedLlmSettings {
  provider: string | null;
  baseUrl: string | null;
  modelId: string | null;
  apiKey: string | null;
  hasApiKey: boolean;
  apiKeyHint: string | null;
  updatedAt: number;
}

export interface UserSettings {
  userId: string;
  autoSyncEnabled: boolean;
  aiFallbackEnabled: boolean;
  llmProvider?: string | null;
  llmBaseUrl?: string | null;
  llmModelId?: string | null;
  hasLlmApiKey?: boolean;
  llmApiKeyHint?: string | null;
  spotifyClientId?: string | null;
  neteaseBridgeUrl?: string | null;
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

export interface TrackQuery {
  userId: string;
  keyword?: string;
  status?: SyncStatus;
  variantOnly?: boolean;
  limit?: number;
  offset?: number;
}

export interface PagedResult<T> {
  items: T[];
  total: number;
  limit: number;
  offset: number;
}
