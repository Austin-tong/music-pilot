import type { PlatformId } from '../domain/types.js';
import type { SourceTrackCandidate } from './track-resolver.js';
import type { DecryptedPlatformAccount } from './vault-store.js';

export interface AuthCheckResult {
  valid: boolean;
  accountLabel: string | null;
  expiresAt: number | null;
  reason?: string;
}

export interface LikesPageResult {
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
