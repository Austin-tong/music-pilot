import type { PlatformId, VariantKind } from '../domain/types.js';
import type { AuthCheckResult } from './source-adapter.js';
import type { DecryptedPlatformAccount } from './vault-store.js';

export interface TargetCatalogTrack {
  platform: PlatformId;
  catalogTrackId: string;
  title: string;
  artist: string;
  album: string | null;
  releaseYear: number | null;
  isrc: string | null;
  url: string | null;
  artworkUrl?: string | null;
  variantKind: VariantKind;
}

export interface AddToLibraryResult {
  added: boolean;
  alreadyPresent: boolean;
  catalogTrackId: string;
}

/**
 * Seam 5：海外目标平台检索与幂等写入接口。
 * 不变量：addToLibrary 必须幂等、只增不删；令牌失效必须抛出结构化 AuthExpiredError。
 */
export interface TargetAdapter {
  readonly id: PlatformId;
  checkAuth(account: DecryptedPlatformAccount): Promise<AuthCheckResult>;
  searchCatalog(
    account: DecryptedPlatformAccount,
    query: string
  ): Promise<TargetCatalogTrack[]>;
  addToLibrary(
    account: DecryptedPlatformAccount,
    catalogTrackId: string
  ): Promise<AddToLibraryResult>;
}
