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

/**
 * 令牌自动刷新成功后的持久化回调。
 * 返回 `false` 表示调用方拒绝落盘（例如检测到并发重连），适配器将不会缓存该旧刷新结果。
 */
export type SpotifyCredentialsRefreshedCallback = (
  account: DecryptedPlatformAccount,
  updatedCredentials: string,
  expiresAt: number
) => boolean | void | Promise<boolean | void>;

export interface SpotifyAuthCheckWithRefreshResult extends AuthCheckResult {
  /** 本次探活若触发了自身令牌刷新且未被拒绝，返回序列化后的最新凭据。 */
  updatedCredentials?: string;
}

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

interface RefreshedResult {
  ctx: SpotifyRequestContext;
  serialized: string;
  persisted: boolean;
}

/**
 * Spotify 官方 OAuth2 目标平台适配器。
 * - 支持 accessToken 临近过期主动刷新与 401 被动刷新（单次重试）。
 * - 同账户并发刷新互斥防抖，并在内存缓存已落盘的新上下文，防止错峰 401 或同批旧快照重复消费 refreshToken。
 * - 并发重连时拒绝旧刷新结果写入缓存，并支持显式 invalidateAccountCache。
 * - 严格只增不删、幂等写入，所有异常与日志绝不泄露任何凭据。
 */
export class SpotifyTargetAdapter implements TargetAdapter {
  readonly id: PlatformId = 'spotify';
  private readonly options: SpotifyTargetAdapterOptions;
  private readonly refreshLeewayMs: number;
  private readonly now: () => number;
  private readonly inFlightRefreshes = new Map<string, Promise<RefreshedResult>>();
  /** 键为 `${userId}:${accountId}:${refreshToken}:${accessToken}`，确保同 refreshToken 重连不会命中旧缓存。 */
  private readonly refreshedContexts = new Map<string, RefreshedResult>();

  constructor(options: SpotifyTargetAdapterOptions = {}) {
    this.options = options;
    this.refreshLeewayMs = Math.max(
      0,
      Math.trunc(options.refreshLeewayMs ?? DEFAULT_SPOTIFY_REFRESH_LEEWAY_MS)
    );
    this.now = options.now ?? (() => Date.now());
  }

  /**
   * 主动清理指定用户（及可选 accountId）的已刷新上下文缓存。
   * 应在新凭据重连落盘后调用，确保后续请求绝不复用旧刷新结果。
   */
  invalidateAccountCache(userId: string, accountId?: string): void {
    const prefix = accountId ? `${userId}:${accountId}:` : `${userId}:`;
    for (const key of this.refreshedContexts.keys()) {
      if (key.startsWith(prefix)) {
        this.refreshedContexts.delete(key);
      }
    }
  }

  private resolveContext(account: DecryptedPlatformAccount): SpotifyRequestContext {
    return parseSpotifyCredentials(account.credentials, {
      apiBaseUrl: this.options.defaultApiBaseUrl,
      accountsBaseUrl: this.options.defaultAccountsBaseUrl
    });
  }

  private contextKey(account: DecryptedPlatformAccount, ctx: SpotifyRequestContext): string {
    return `${account.userId}:${account.id}:${ctx.refreshToken}:${ctx.accessToken}`;
  }

  private isContextFresh(ctx: SpotifyRequestContext): boolean {
    return ctx.expiresAt > this.now() + this.refreshLeewayMs;
  }

  private async refreshContext(
    account: DecryptedPlatformAccount,
    currentCtx: SpotifyRequestContext,
    cacheKey: string
  ): Promise<RefreshedResult> {
    const cached = this.refreshedContexts.get(cacheKey);
    if (
      cached &&
      cached.ctx.accessToken !== currentCtx.accessToken &&
      this.isContextFresh(cached.ctx)
    ) {
      return cached;
    }

    const existingPromise = this.inFlightRefreshes.get(cacheKey);
    if (existingPromise) {
      return existingPromise;
    }

    const work = (async (): Promise<RefreshedResult> => {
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

      const persistedPayload: SpotifyCredentials = {
        clientId: nextCtx.clientId,
        clientSecret: nextCtx.clientSecret,
        accessToken: nextCtx.accessToken,
        refreshToken: nextCtx.refreshToken,
        expiresAt: nextCtx.expiresAt,
        market: nextCtx.market,
        apiBaseUrl: nextCtx.apiBaseUrl,
        accountsBaseUrl: nextCtx.accountsBaseUrl,
        // 令牌轮换属于同账号续期，必须透传身份摘要以免后续换绑误判为「换账号」
        platformAccountIdentity: nextCtx.platformAccountIdentity
      };
      const serialized = serializeSpotifyCredentials(persistedPayload);
      const callbackResult = await this.options.onCredentialsRefreshed?.(
        account,
        serialized,
        nextCtx.expiresAt
      );
      const persisted = callbackResult !== false;
      const result: RefreshedResult = { ctx: nextCtx, serialized, persisted };

      // 仅当持久化未被拒绝（无并发重连拦截）时才写入内存缓存，防止旧结果覆盖新凭据
      if (persisted) {
        this.refreshedContexts.set(cacheKey, result);
      }

      return result;
    })();

    this.inFlightRefreshes.set(cacheKey, work);
    try {
      return await work;
    } finally {
      this.inFlightRefreshes.delete(cacheKey);
    }
  }

  private async ensureFreshContext(
    account: DecryptedPlatformAccount
  ): Promise<{
    baseKey: string;
    ctx: SpotifyRequestContext;
    refreshed: boolean;
    updatedCredentials?: string;
  }> {
    const baseCtx = this.resolveContext(account);
    const baseKey = this.contextKey(account, baseCtx);
    const cached = this.refreshedContexts.get(baseKey);
    if (cached && this.isContextFresh(cached.ctx)) {
      return {
        baseKey,
        ctx: cached.ctx,
        refreshed: false
      };
    }
    if (!this.isContextFresh(baseCtx)) {
      const refreshedResult = await this.refreshContext(account, baseCtx, baseKey);
      return {
        baseKey,
        ctx: refreshedResult.ctx,
        refreshed: true,
        updatedCredentials: refreshedResult.persisted
          ? refreshedResult.serialized
          : undefined
      };
    }
    return { baseKey, ctx: baseCtx, refreshed: false };
  }

  private async withAutoRefresh<T>(
    account: DecryptedPlatformAccount,
    operation: (ctx: SpotifyRequestContext) => Promise<T>
  ): Promise<T> {
    const { baseKey, ctx, refreshed } = await this.ensureFreshContext(account);
    try {
      return await operation(ctx);
    } catch (error) {
      if (!(error instanceof AuthExpiredError) || refreshed) {
        throw error;
      }

      // 错峰 401：若其他并发请求已完成同一旧快照的令牌轮换，直接复用最新凭据重试
      const cached = this.refreshedContexts.get(baseKey);
      if (
        cached &&
        cached.ctx.accessToken !== ctx.accessToken &&
        this.isContextFresh(cached.ctx)
      ) {
        return operation(cached.ctx);
      }

      // 若之前使用的正是缓存令牌却仍 401，清除过期缓存并基于其最新 refreshToken 刷新一次
      if (cached && cached.ctx.accessToken === ctx.accessToken) {
        this.refreshedContexts.delete(baseKey);
      }

      const nextResult = await this.refreshContext(account, ctx, baseKey);
      return operation(nextResult.ctx);
    }
  }

  /**
   * 探活并返回本次自身触发刷新后的最新序列化凭据（若发生刷新）。
   * 供服务端直连与 verify 路由准确落盘轮换凭据，并区分自身刷新与外部并发重连。
   */
  async checkAuthWithRefresh(
    account: DecryptedPlatformAccount
  ): Promise<SpotifyAuthCheckWithRefreshResult> {
    let baseKey: string;
    let currentCtx: SpotifyRequestContext;
    let refreshed: boolean;
    let updatedCredentials: string | undefined;

    try {
      const prepared = await this.ensureFreshContext(account);
      baseKey = prepared.baseKey;
      currentCtx = prepared.ctx;
      refreshed = prepared.refreshed;
      updatedCredentials = prepared.updatedCredentials;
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
      return updatedCredentials !== undefined
        ? { ...firstCheck, updatedCredentials }
        : firstCheck;
    }

    // 错峰 401：先尝试复用同快照刚完成的刷新结果
    const cached = this.refreshedContexts.get(baseKey);
    if (
      cached &&
      cached.ctx.accessToken !== currentCtx.accessToken &&
      this.isContextFresh(cached.ctx)
    ) {
      const cachedCheck = await checkSpotifyAuth(cached.ctx, this.options);
      return cached.persisted
        ? { ...cachedCheck, updatedCredentials: cached.serialized }
        : cachedCheck;
    }

    if (cached && cached.ctx.accessToken === currentCtx.accessToken) {
      this.refreshedContexts.delete(baseKey);
    }

    let nextResult: RefreshedResult;
    try {
      nextResult = await this.refreshContext(account, currentCtx, baseKey);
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

    const retryCheck = await checkSpotifyAuth(nextResult.ctx, this.options);
    // probe 账号（首次直连）即使 onCredentialsRefreshed 返回 false，也要把轮换后的新凭据交回路由落盘
    const shouldReturnUpdated = nextResult.persisted || account.id === 'probe';
    return shouldReturnUpdated
      ? { ...retryCheck, updatedCredentials: nextResult.serialized }
      : retryCheck;
  }

  async checkAuth(account: DecryptedPlatformAccount): Promise<AuthCheckResult> {
    const { updatedCredentials: _updated, ...result } =
      await this.checkAuthWithRefresh(account);
    return result;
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
