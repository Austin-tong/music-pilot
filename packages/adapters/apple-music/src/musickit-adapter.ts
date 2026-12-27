import {
  DomainError,
  type AddToLibraryResult,
  type AuthCheckResult,
  type DecryptedPlatformAccount,
  type PlatformId,
  type TargetAdapter,
  type TargetCatalogTrack
} from '../../../core/src/index.js';
import type { AppleMusicProtocolOptions } from './protocol.js';

/**
 * Phase 3 官方 MusicKit Developer JWT 签发器接口。
 * 购入 Apple Developer 账号后，仅需实现此接口（基于 ES256 私钥签发短期 JWT），
 * 即可复用与 AppleMusicWebAdapter 完全相同的目录检索与入库 HTTP 协议。
 */
export interface MusicKitDeveloperTokenProvider {
  getDeveloperToken(): Promise<string>;
}

export interface AppleMusicKitAdapterOptions extends AppleMusicProtocolOptions {
  /** 官方 MusicKit API 基地址（默认 https://api.music.apple.com）。 */
  apiBaseUrl?: string;
  /** 官方 MusicKit Developer JWT 签发器。 */
  tokenProvider: MusicKitDeveloperTokenProvider;
}

/**
 * Phase 3 官方 Apple MusicKit 适配器演进骨架。
 *
 * 设计说明：
 * - 与 `AppleMusicWebAdapter` 共享同一套 `protocol.ts`（`checkAppleMusicAuth` /
 *   `searchAppleMusicCatalog` / `addAppleMusicTrackToLibrary`），仅切换 Developer JWT 签发方式。
 * - Phase 1/2 尚未接入 Apple Developer 密钥，调用时抛出显式未启用错误，避免静默误用。
 */
export class AppleMusicKitAdapter implements TargetAdapter {
  readonly id: PlatformId = 'apple_music';
  readonly options: AppleMusicKitAdapterOptions;

  constructor(options: AppleMusicKitAdapterOptions) {
    this.options = options;
  }

  checkAuth(_account: DecryptedPlatformAccount): Promise<AuthCheckResult> {
    return Promise.reject(
      new DomainError(
        'NOT_IMPLEMENTED',
        'AppleMusicKitAdapter 将在 Phase 3 接入官方 Developer JWT 后启用'
      )
    );
  }

  searchCatalog(
    _account: DecryptedPlatformAccount,
    _query: string
  ): Promise<TargetCatalogTrack[]> {
    return Promise.reject(
      new DomainError(
        'NOT_IMPLEMENTED',
        'AppleMusicKitAdapter 将在 Phase 3 接入官方 Developer JWT 后启用'
      )
    );
  }

  addToLibrary(
    _account: DecryptedPlatformAccount,
    _catalogTrackId: string
  ): Promise<AddToLibraryResult> {
    return Promise.reject(
      new DomainError(
        'NOT_IMPLEMENTED',
        'AppleMusicKitAdapter 将在 Phase 3 接入官方 Developer JWT 后启用'
      )
    );
  }
}
