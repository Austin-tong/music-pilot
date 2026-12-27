import {
  AuthExpiredError,
  type AddToLibraryResult,
  type AuthCheckResult,
  type DecryptedPlatformAccount,
  type PlatformId,
  type TargetAdapter,
  type TargetCatalogTrack
} from '../../../core/src/index.js';
import {
  DEFAULT_SPOTIFY_REFRESH_LEEWAY_MS,
  parseSpotifyCredentials,
  serializeSpotifyCredentials,
  type SpotifyCredentials,
  type SpotifyRequestContext
} from './credentials.js';
import { refreshSpotifyToken } from './oauth.js';
import {
  addSpotifyTrackToLibrary,
  checkSpotifyAuth,
  searchSpotifyCatalog,
  type SpotifyProtocolOptions
} from './protocol.js';

export type SpotifyCredentialsRefreshedCallback = (
  account: DecryptedPlatformAccount,
  updatedCredentials: string,
  expiresAt: number
) => void | Promise<void>;

export interface SpotifyTargetAdapterOptions extends SpotifyProtocolOptions {
  /** 默认 API 基地址（默认 https://api.spotify.com，便于离线回环覆盖）。 */
  defaultApiBaseUrl?: string;
  /** 默认 Accounts 基地址（默认 https://accounts.spotify.com，便于离线回环覆盖）。 */
  defaultAccountsBaseUrl?: string;
  /** 距离过期多少毫秒内主动触发刷新（默认 60 秒）。 */
  refreshLeewayMs?: number;
  /** 令牌自动刷新成功后的持久化回调。 */
  onCredentialsRefreshed?: SpotifyCredentialsRefreshedCallback;
  /** 可注入时钟函数（毫秒），便于确定性单测。 */
  now?: () => number;
}

/**
 * Spotify 官方 OAuth2 目标平台适配器。
 * - 支持 accessToken 临近过期主动刷新与 401 被动刷新（单次重试）。
 * - 同账户并发刷新互斥防抖，避免并发同时消费同一枚 refreshToken。
 * - 严格只增不删、幂等写入，所有异常与日志绝不泄露任何凭据。
 */
export class SpotifyTargetAdapter implements TargetAdapter {
  readonly id: PlatformId = 'spotify';
  private readonly options: SpotifyTargetAdapterOptions;
  private readonly refreshLeewayMs: number;
  private readonly now: () => number;
  private readonly inFlightRefreshes = new Map<string, Promise<SpotifyRequestContext>>();
  /** 缓存已刷新成功的最新上下文，防止同一批 SyncPipeline 复用旧 account 快照时重复消费 refreshToken。 */
  private readonly refreshedContexts = new Map<string, SpotifyRequestContext>();

  constructor(options: SpotifyTargetAdapterOptions = {}) {
    this.options = options;
    this.refreshLeewayMs = Math.max(
      0,
      Math.trunc(options.refreshLeewayMs ?? DEFAULT_SPOTIFY_REFRESH_LEEWAY_MS)
    );
    this.now = options.now ?? (() => Date.now());
  }

  private resolveContext(account: DecryptedPlatformAccount): SpotifyRequestContext {
    return parseSpotifyCredentials(account.credentials, {
      apiBaseUrl: this.options.defaultApiBaseUrl,
      accountsBaseUrl: this.options.defaultAccountsBaseUrl
    });
  }

  private refreshKey(account: DecryptedPlatformAccount, ctx: SpotifyRequestContext): string {
    return `${account.userId}:${account.id}:${ctx.refreshToken}`;
  }

  private async refreshContext(
    account: DecryptedPlatformAccount,
    currentCtx: SpotifyRequestContext
  ): Promise<SpotifyRequestContext> {
    const key = this.refreshKey(account, currentCtx);
    const existingPromise = this.inFlightRefreshes.get(key);
    if (existingPromise) {
      return existingPromise;
    }

    const work = (async (): Promise<SpotifyRequestContext> => {
      const tokenResult = await refreshSpotifyToken({
        clientId: currentCtx.clientId,
        clientSecret: currentCtx.clientSecret,
        refreshToken: currentCtx.refreshToken,
        accountsBaseUrl: currentCtx.accountsBaseUrl,
        fetchImpl: this.options.fetchImpl,
        timeoutMs: this.options.timeoutMs,
        now: this.now
      });

      const nextRefreshToken = tokenResult.refreshToken ?? currentCtx.refreshToken;
      const nextCtx: SpotifyRequestContext = {
        ...currentCtx,
        accessToken: tokenResult.accessToken,
        refreshToken: nextRefreshToken,
        expiresAt: tokenResult.expiresAt
      };

      const persisted: SpotifyCredentials = {
        clientId: nextCtx.clientId,
        clientSecret: nextCtx.clientSecret,
        accessToken: nextCtx.accessToken,
        refreshToken: nextCtx.refreshToken,
        expiresAt: nextCtx.expiresAt,
        market: nextCtx.market,
        apiBaseUrl: nextCtx.apiBaseUrl,
        accountsBaseUrl: nextCtx.accountsBaseUrl
      };
      const serialized = serializeSpotifyCredentials(persisted);
      this.refreshedContexts.set(key, nextCtx);
      await this.options.onCredentialsRefreshed?.(account, serialized, nextCtx.expiresAt);

      return nextCtx;
    })();

    this.inFlightRefreshes.set(key, work);
    try {
      return await work;
    } finally {
      this.inFlightRefreshes.delete(key);
    }
  }

  private async ensureFreshContext(
    account: DecryptedPlatformAccount
  ): Promise<{ ctx: SpotifyRequestContext; refreshed: boolean }> {
    const baseCtx = this.resolveContext(account);
    const key = this.refreshKey(account, baseCtx);
    const cachedCtx = this.refreshedContexts.get(key);
    if (cachedCtx && cachedCtx.expiresAt > this.now() + this.refreshLeewayMs) {
      return { ctx: cachedCtx, refreshed: false };
    }
    if (baseCtx.expiresAt <= this.now() + this.refreshLeewayMs) {
      const refreshedCtx = await this.refreshContext(account, baseCtx);
      return { ctx: refreshedCtx, refreshed: true };
    }
    return { ctx: baseCtx, refreshed: false };
  }

  private async withAutoRefresh<T>(
    account: DecryptedPlatformAccount,
    operation: (ctx: SpotifyRequestContext) => Promise<T>
  ): Promise<T> {
    const { ctx, refreshed } = await this.ensureFreshContext(account);
    try {
      return await operation(ctx);
    } catch (error) {
      if (!(error instanceof AuthExpiredError) || refreshed) {
        throw error;
      }
      const nextCtx = await this.refreshContext(account, ctx);
      return operation(nextCtx);
    }
  }

  async checkAuth(account: DecryptedPlatformAccount): Promise<AuthCheckResult> {
    let currentCtx: SpotifyRequestContext;
    let refreshed: boolean;
    try {
      const prepared = await this.ensureFreshContext(account);
      currentCtx = prepared.ctx;
      refreshed = prepared.refreshed;
    } catch (error) {
      if (error instanceof AuthExpiredError) {
        return {
          valid: false,
          accountLabel: null,
          expiresAt: null,
          reason: 'Spotify 刷新令牌已失效，请重新授权连接'
        };
      }
      throw error;
    }

    const firstCheck = await checkSpotifyAuth(currentCtx, this.options);
    if (firstCheck.valid || refreshed) {
      return firstCheck;
    }

    let nextCtx: SpotifyRequestContext;
    try {
      nextCtx = await this.refreshContext(account, currentCtx);
    } catch (error) {
      if (error instanceof AuthExpiredError) {
        return {
          valid: false,
          accountLabel: null,
          expiresAt: null,
          reason: 'Spotify 刷新令牌已失效，请重新授权连接'
        };
      }
      throw error;
    }

    return checkSpotifyAuth(nextCtx, this.options);
  }

  async searchCatalog(
    account: DecryptedPlatformAccount,
    query: string
  ): Promise<TargetCatalogTrack[]> {
    return this.withAutoRefresh(account, (ctx) =>
      searchSpotifyCatalog(ctx, query, this.options)
    );
  }

  async addToLibrary(
    account: DecryptedPlatformAccount,
    catalogTrackId: string
  ): Promise<AddToLibraryResult> {
    return this.withAutoRefresh(account, (ctx) =>
      addSpotifyTrackToLibrary(ctx, catalogTrackId, this.options)
    );
  }
}
