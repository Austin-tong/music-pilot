import {
  DomainError,
  type AddToLibraryResult,
  type AuthCheckResult,
  type DecryptedPlatformAccount,
  type PlatformId,
  type TargetAdapter,
  type TargetCatalogTrack
} from '../../../core/src/index.js';
import { parseAppleMusicWebCredentials } from './credentials.js';
import {
  CatalogTokenRejectedError,
  addAppleMusicTrackToLibrary,
  checkAppleMusicAuth,
  searchAppleMusicCatalog,
  type AppleMusicProtocolOptions
} from './protocol.js';
import { PublicDeveloperTokenRefresher } from './public-developer-token.js';

export interface AppleMusicWebAdapterOptions extends AppleMusicProtocolOptions {
  /** 默认 Origin（便于回环测试覆盖，默认 https://music.apple.com）。 */
  defaultOrigin?: string;
  /** 默认 API 基地址（默认 https://amp-api.music.apple.com，兼容 https://api.music.apple.com）。 */
  defaultApiBaseUrl?: string;
  /** 可注入的公开 developerToken 刷新器（默认使用进程内单飞 + 60s 冷却实现）。 */
  publicTokenRefresher?: PublicDeveloperTokenRefresher;
  /** 公开入口页地址（默认 https://music.apple.com/us/new）。 */
  publicEntryUrl?: string;
  /** 公开 developerToken 刷新失败冷却期（毫秒，默认 60000）。 */
  publicTokenRefreshCooldownMs?: number;
  /** 可注入的时钟函数（便于离线单测冷却期与 JWT 过期）。 */
  now?: () => number;
}

/**
 * Phase 1/2 Apple Music Web 目标平台适配器。
 * 基于 Web Bearer Token + Music-User-Token 调用 amp-api.music.apple.com，
 * 公开目录搜索严格剥离用户个人 token 并支持单飞公开 developerToken 自动刷新，
 * 严格只增不删、幂等写入，且所有异常与日志绝不泄露凭据。
 */
export class AppleMusicWebAdapter implements TargetAdapter {
  readonly id: PlatformId = 'apple_music';
  private readonly options: AppleMusicWebAdapterOptions;
  private readonly publicTokenRefresher: PublicDeveloperTokenRefresher;

  constructor(options: AppleMusicWebAdapterOptions = {}) {
    this.options = options;
    this.publicTokenRefresher =
      options.publicTokenRefresher ??
      new PublicDeveloperTokenRefresher({
        fetchImpl: options.fetchImpl,
        timeoutMs: options.timeoutMs,
        entryUrl: options.publicEntryUrl,
        cooldownMs: options.publicTokenRefreshCooldownMs,
        now: options.now
      });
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
    const cachedPublicToken = this.publicTokenRefresher.getCachedToken();
    if (!cachedPublicToken && this.publicTokenRefresher.isInCooldown()) {
      throw new DomainError(
        'UPSTREAM_UNAVAILABLE',
        'Apple Music 公开目录令牌刷新冷却中，请稍后重试'
      );
    }
    const initialToken = cachedPublicToken ?? ctx.developerToken;

    try {
      return await searchAppleMusicCatalog(
        {
          developerToken: initialToken,
          storefront: ctx.storefront,
          origin: ctx.origin,
          apiBaseUrl: ctx.apiBaseUrl
        },
        query,
        this.options
      );
    } catch (error) {
      if (!(error instanceof CatalogTokenRejectedError)) {
        throw error;
      }

      // 公开 developerToken 过期或被拒：触发单飞刷新并仅重试 1 次；绝不抛 AuthExpiredError。
      const refreshedToken = await this.publicTokenRefresher.refresh(initialToken);
      try {
        return await searchAppleMusicCatalog(
          {
            developerToken: refreshedToken,
            storefront: ctx.storefront,
            origin: ctx.origin,
            apiBaseUrl: ctx.apiBaseUrl
          },
          query,
          this.options
        );
      } catch (retryError) {
        if (retryError instanceof CatalogTokenRejectedError) {
          // 重试拿到新令牌仍返回 401/403：清缓存、拉黑并进入冷却期
          this.publicTokenRefresher.markRejected(refreshedToken, true);
          throw new DomainError(
            'UPSTREAM_UNAVAILABLE',
            'Apple Music 公开目录凭据刷新后仍暂不可用，请稍后重试'
          );
        }
        throw retryError;
      }
    }
  }

  async addToLibrary(
    account: DecryptedPlatformAccount,
    catalogTrackId: string
  ): Promise<AddToLibraryResult> {
    const ctx = this.resolveContext(account);
    return addAppleMusicTrackToLibrary(ctx, catalogTrackId, this.options);
  }
}
