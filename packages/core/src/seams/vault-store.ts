import type {
  AccountStatus,
  CanonicalTrack,
  DecryptedLlmSettings,
  PagedResult,
  PlatformAccount,
  PlatformId,
  PlatformItem,
  PlatformItemRole,
  ResolutionStage,
  SyncEvent,
  SyncStatus,
  TrackDetail,
  TrackQuery,
  TrackSummary,
  UserSettings,
  VariantKind
} from '../domain/types.js';

export interface UpsertCanonicalTrackInput {
  id?: string;
  userId: string;
  isrc?: string | null;
  title: string;
  artist: string;
  album?: string | null;
  releaseYear?: number | null;
  artworkUrl?: string | null;
  variantKind?: VariantKind;
  now?: number;
}

export interface LinkPlatformItemInput {
  id?: string;
  userId: string;
  canonicalTrackId: string;
  platform: PlatformId;
  role: PlatformItemRole;
  platformTrackId: string;
  rawTitle: string;
  rawArtist: string;
  rawAlbum?: string | null;
  rawUrl?: string | null;
  variantKind?: VariantKind;
  syncStatus?: SyncStatus;
  matchReason?: string | null;
  /** 目标条目（role === 'target'）投递时绑定的目标账号行主键；缺省为 null。 */
  targetAccountId?: string | null;
  now?: number;
}

export interface RebindTargetItemInput {
  userId: string;
  canonicalTrackId: string;
  platform: PlatformId;
  newPlatformTrackId: string;
  rawTitle: string;
  rawArtist: string;
  rawAlbum?: string | null;
  rawUrl?: string | null;
  matchReason?: string | null;
  variantKind?: VariantKind;
  /** 换绑投递时绑定的目标账号行主键；缺省保留原值。 */
  targetAccountId?: string | null;
  syncStatus?: SyncStatus;
  now?: number;
}

export interface RecordSyncEventInput {
  id?: string;
  userId: string;
  canonicalTrackId?: string | null;
  sourcePlatform: PlatformId;
  targetPlatform?: PlatformId | null;
  resolutionStage: ResolutionStage;
  status: SyncStatus;
  reason?: string | null;
  modelProvider?: string | null;
  modelId?: string | null;
  inputTokens?: number;
  outputTokens?: number;
  latencyMs?: number;
  createdAt?: number;
}

export interface SaveAccountInput {
  id?: string;
  userId: string;
  platform: PlatformId;
  status: AccountStatus;
  /** 明文凭据，由 VaultStore 内部调用 SecretCipher 加密后落盘。 */
  plaintextCredentials: string;
  cursor?: string | null;
  lastVerifiedAt?: number | null;
  now?: number;
}

export interface DecryptedPlatformAccount extends Omit<PlatformAccount, 'encryptedCredentials'> {
  credentials: string;
}

export interface ListSyncEventsInput {
  userId: string;
  limit?: number;
  offset?: number;
}

export interface UpdateUserSettingsInput {
  userId: string;
  autoSyncEnabled?: boolean;
  aiFallbackEnabled?: boolean;
  llmProvider?: string | null;
  llmBaseUrl?: string | null;
  llmModelId?: string | null;
  /** 明文 API Key（落盘前由 VaultStore 通过 SecretCipher 加密）；undefined 表示保留原密钥，null 或 clearLlmApiKey 表示清空。 */
  llmApiKey?: string | null;
  clearLlmApiKey?: boolean;
  /** 非敏感公共 OAuth2 PKCE Client ID。 */
  spotifyClientId?: string | null;
  /** 非敏感网易云桥接服务地址。 */
  neteaseBridgeUrl?: string | null;
  now?: number;
}

/**
 * Seam 1：统一音乐资产库与凭据/同步事件存储契约。
 * 不变量：
 * 1. 所有读写按 userId 严格隔离；
 * 2. (userId, isrc) 非空唯一，(userId, platform, role, platformTrackId) 幂等唯一；
 * 3. 平台凭据入库前必须通过 SecretCipher 加密。
 */
export interface VaultStore {
  upsertCanonicalTrack(input: UpsertCanonicalTrackInput): CanonicalTrack;
  linkPlatformItem(input: LinkPlatformItemInput): PlatformItem;
  findBySourceId(
    userId: string,
    platform: PlatformId,
    platformTrackId: string
  ): { canonical: CanonicalTrack; item: PlatformItem } | null;
  findByTargetId?(
    userId: string,
    platform: PlatformId,
    platformTrackId: string
  ): { canonical: CanonicalTrack; item: PlatformItem } | null;
  findByIsrc(userId: string, isrc: string): CanonicalTrack | null;
  queryTracks(query: TrackQuery): PagedResult<TrackSummary>;
  getTrackDetail(userId: string, canonicalTrackId: string): TrackDetail | null;
  rebindTargetItem(input: RebindTargetItemInput): PlatformItem;
  recordSyncEvent(input: RecordSyncEventInput): SyncEvent;
  listSyncEvents(input: ListSyncEventsInput): PagedResult<SyncEvent>;
  saveAccount(input: SaveAccountInput): PlatformAccount;
  /**
   * 目标平台换绑到不同账号身份时，在事务内轮换绑定行主键：
   * 删除旧 platform_accounts 行并以全新主键写入（保留游标），绝不删除任何 canonical_tracks、
   * 平台条目或目录映射。仅用于让 platform_items.target_account_id 投递完成态与新账号对齐，
   * 避免旧 synced 状态让新账号假成功跳过。
   */
  rebindAccountWithNewId?(input: SaveAccountInput): PlatformAccount;
  /**
   * 条件更新：仅当目标账号行仍存在且与给定快照（id / updatedAt / 凭据）完全一致时，
   * 才把该行标记为 expired。严禁重新插入已删除行，也严禁用旧凭据覆盖重连后的新凭据。
   * 返回 true 表示本次确实完成了过期标记。
   */
  markAccountExpiredIfUnchanged?(snapshot: DecryptedPlatformAccount): boolean;
  getAccount(userId: string, platform: PlatformId): DecryptedPlatformAccount | null;
  listAccounts(userId: string): PlatformAccount[];
  deleteAccount?(userId: string, platform: PlatformId): boolean;
  getUserSettings(userId: string): UserSettings;
  getDecryptedLlmSettings?(userId: string): DecryptedLlmSettings;
  updateUserSettings(input: UpdateUserSettingsInput): UserSettings;
  close(): void;
}
