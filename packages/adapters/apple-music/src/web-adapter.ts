import type {
  AddToLibraryResult,
  AuthCheckResult,
  DecryptedPlatformAccount,
  PlatformId,
  TargetAdapter,
  TargetCatalogTrack
} from '../../../core/src/index.js';
import { parseAppleMusicWebCredentials } from './credentials.js';
import {
  addAppleMusicTrackToLibrary,
  checkAppleMusicAuth,
  searchAppleMusicCatalog,
  type AppleMusicProtocolOptions
} from './protocol.js';

export interface AppleMusicWebAdapterOptions extends AppleMusicProtocolOptions {
  /** 默认 Origin（便于回环测试覆盖，默认 https://music.apple.com）。 */
  defaultOrigin?: string;
  /** 默认 API 基地址（默认 https://amp-api.music.apple.com，兼容 https://api.music.apple.com）。 */
  defaultApiBaseUrl?: string;
}

/**
 * Phase 1/2 Apple Music Web 目标平台适配器。
 * 基于 Web Bearer Token + Music-User-Token 调用 amp-api.music.apple.com，
 * 严格只增不删、幂等写入，且所有异常与日志绝不泄露凭据。
 */
export class AppleMusicWebAdapter implements TargetAdapter {
  readonly id: PlatformId = 'apple_music';
  private readonly options: AppleMusicWebAdapterOptions;

  constructor(options: AppleMusicWebAdapterOptions = {}) {
    this.options = options;
  }

  private resolveContext(account: DecryptedPlatformAccount) {
    return parseAppleMusicWebCredentials(account.credentials, {
      origin: this.options.defaultOrigin,
      apiBaseUrl: this.options.defaultApiBaseUrl
    });
  }

  async checkAuth(account: DecryptedPlatformAccount): Promise<AuthCheckResult> {
    const ctx = this.resolveContext(account);
    return checkAppleMusicAuth(ctx, this.options);
  }

  async searchCatalog(
    account: DecryptedPlatformAccount,
    query: string
  ): Promise<TargetCatalogTrack[]> {
    const ctx = this.resolveContext(account);
    return searchAppleMusicCatalog(ctx, query, this.options);
  }

  async addToLibrary(
    account: DecryptedPlatformAccount,
    catalogTrackId: string
  ): Promise<AddToLibraryResult> {
    const ctx = this.resolveContext(account);
    return addAppleMusicTrackToLibrary(ctx, catalogTrackId, this.options);
  }
}
