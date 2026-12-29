import type { PlatformId } from '../domain/types.js';
import type { SourceTrackCandidate } from './track-resolver.js';
import type { DecryptedPlatformAccount } from './vault-store.js';

interface SourceCredentialUpdate {
  /** 仅在成功且账户快照未变时供 VaultStore 加密保存。延迟生成，避免序列化结果时泄露凭据。 */
  credentialsForStorage?: () => string;
}

export interface AuthCheckResult extends SourceCredentialUpdate {
  valid: boolean;
  accountLabel: string | null;
  expiresAt: number | null;
  reason?: string;
  /**
   * 平台侧稳定账号标识（如 Spotify `/v1/me` 的 `id`）。
   * 仅用于识别「同一平台换绑到不同账号」；平台不提供稳定标识时为 null 或缺省。
   */
  platformUserId?: string | null;
}

export interface LikesPageResult extends SourceCredentialUpdate {
  items: SourceTrackCandidate[];
  nextCursor: string | null;
  hasMore: boolean;
}

/**
 * Seam 4：国内源平台只读采集接口。
 * 不变量：严格只读，限流时必须抛出结构化 RateLimitedError。
 */
export interface SourceAdapter {
  readonly id: PlatformId;
  checkAuth(account: DecryptedPlatformAccount): Promise<AuthCheckResult>;
  fetchLikesSince(
    account: DecryptedPlatformAccount,
    cursor: string | null
  ): Promise<LikesPageResult>;
  fetchAllLikesPaged(
    account: DecryptedPlatformAccount,
    page: number
  ): Promise<LikesPageResult>;
}
