import { createHash, randomBytes } from 'node:crypto';
import {
  AuthExpiredError,
  DomainError,
  RateLimitedError,
  ValidationError
} from '../../../core/src/index.js';
import {
  DEFAULT_SPOTIFY_ACCOUNTS_BASE_URL,
  DEFAULT_SPOTIFY_SCOPE
} from './credentials.js';

export type SpotifyFetch = typeof globalThis.fetch;

export const DEFAULT_SPOTIFY_TIMEOUT_MS = 10_000;
export const SPOTIFY_DESKTOP_USER_AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/135.0.0.0 Safari/537.36';
export const SPOTIFY_ACCEPT_LANGUAGE = 'en-US,en;q=0.9';
const DEFAULT_RETRY_AFTER_MS = 1_000;

export interface SpotifyPkcePair {
  codeVerifier: string;
  codeChallenge: string;
}

export interface BuildSpotifyAuthUrlParams {
  clientId: string;
  redirectUri: string;
  state: string;
  codeChallenge: string;
  scope?: string;
  accountsBaseUrl?: string;
  showDialog?: boolean;
}

export interface SpotifyTokenResult {
  accessToken: string;
  refreshToken: string | null;
  expiresAt: number;
  scope: string | null;
  tokenType: string;
}

export interface ExchangeSpotifyCodeParams {
  clientId: string;
  clientSecret?: string;
  code: string;
  redirectUri: string;
  codeVerifier?: string;
  accountsBaseUrl?: string;
  fetchImpl?: SpotifyFetch;
  timeoutMs?: number;
  now?: () => number;
}

export interface RefreshSpotifyTokenParams {
  clientId: string;
  clientSecret?: string;
  refreshToken: string;
  accountsBaseUrl?: string;
  fetchImpl?: SpotifyFetch;
  timeoutMs?: number;
  now?: () => number;
}

function stripTrailingSlash(url: string): string {
  return url.replace(/\/+$/, '');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError';
}

export function parseRetryAfterMs(headerValue: string | null): number {
  if (!headerValue) {
    return DEFAULT_RETRY_AFTER_MS;
  }
  const trimmed = headerValue.trim();
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.round(seconds * 1_000);
  }
  const dateMs = Date.parse(trimmed);
  if (!Number.isNaN(dateMs)) {
    return Math.max(0, dateMs - Date.now());
  }
  return DEFAULT_RETRY_AFTER_MS;
}

/**
 * 生成 RFC 7636 PKCE verifier 与 S256 challenge。
 */
export function createSpotifyPkcePair(): SpotifyPkcePair {
  const codeVerifier = randomBytes(32).toString('base64url');
  const codeChallenge = createHash('sha256').update(codeVerifier).digest('base64url');
  return { codeVerifier, codeChallenge };
}

/**
 * 构建 Spotify OAuth2 PKCE 授权跳转 URL。
 */
export function buildSpotifyAuthUrl(params: BuildSpotifyAuthUrlParams): string {
  const clientId = params.clientId.trim();
  const redirectUri = params.redirectUri.trim();
  const state = params.state.trim();
  const codeChallenge = params.codeChallenge.trim();
  if (!clientId || !redirectUri || !state || !codeChallenge) {
    throw new ValidationError('生成 Spotify 授权链接缺少必要参数');
  }

  const baseUrl = stripTrailingSlash(
    params.accountsBaseUrl ?? DEFAULT_SPOTIFY_ACCOUNTS_BASE_URL
  );
  const query = new URLSearchParams({
    client_id: clientId,
    response_type: 'code',
    redirect_uri: redirectUri,
    state,
    scope: params.scope?.trim() || DEFAULT_SPOTIFY_SCOPE,
    code_challenge_method: 'S256',
    code_challenge: codeChallenge
  });
  if (params.showDialog) {
    query.set('show_dialog', 'true');
  }
  return `${baseUrl}/authorize?${query.toString()}`;
}

async function requestSpotifyToken(
  accountsBaseUrl: string,
  form: URLSearchParams,
  options: {
    clientId: string;
    clientSecret?: string;
    fetchImpl?: SpotifyFetch;
    timeoutMs?: number;
    now?: () => number;
    isRefresh: boolean;
  }
): Promise<SpotifyTokenResult> {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const timeoutMs = Math.max(1, Math.trunc(options.timeoutMs ?? DEFAULT_SPOTIFY_TIMEOUT_MS));
  const now = options.now ?? (() => Date.now());
  const url = `${stripTrailingSlash(accountsBaseUrl)}/api/token`;

  const headers: Record<string, string> = {
    'Content-Type': 'application/x-www-form-urlencoded',
    Accept: 'application/json',
    'User-Agent': SPOTIFY_DESKTOP_USER_AGENT,
    'Accept-Language': SPOTIFY_ACCEPT_LANGUAGE
  };
  if (options.clientSecret) {
    const basic = Buffer.from(`${options.clientId}:${options.clientSecret}`, 'utf8').toString(
      'base64'
    );
    headers['Authorization'] = `Basic ${basic}`;
  }

  const controller = new AbortController();
  let timedOut = false;
  let rejectTimeout: ((reason?: unknown) => void) | null = null;
  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    rejectTimeout = reject;
  });

  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
    rejectTimeout?.(
      new DomainError('UPSTREAM_TIMEOUT', 'Spotify 授权服务请求超时，请稍后重试')
    );
  }, timeoutMs);

  const run = async (): Promise<SpotifyTokenResult> => {
    try {
      const response = await fetchImpl(url, {
        method: 'POST',
        headers,
        body: form.toString(),
        signal: controller.signal
      });

      const rawText = await response.text();
      let decoded: unknown = null;
      if (rawText.length > 0) {
        try {
          decoded = JSON.parse(rawText);
        } catch {
          if (response.ok) {
            throw new DomainError('UPSTREAM_ERROR', 'Spotify 令牌响应格式无效');
          }
        }
      }

      if (!response.ok) {
        if (response.status === 429) {
          throw new RateLimitedError(
            parseRetryAfterMs(response.headers.get('retry-after')),
            'Spotify 授权服务触发限流，请稍后重试'
          );
        }

        const errorCode =
          isRecord(decoded) && typeof decoded['error'] === 'string'
            ? decoded['error']
            : null;

        if (
          response.status === 401 ||
          response.status === 403 ||
          errorCode === 'invalid_grant' ||
          errorCode === 'invalid_client'
        ) {
          throw new AuthExpiredError(
            'spotify',
            options.isRefresh
              ? 'Spotify 刷新令牌已失效，请重新授权连接'
              : 'Spotify 授权码无效或已过期，请重新授权'
          );
        }

        throw new DomainError(
          'UPSTREAM_ERROR',
          `Spotify 授权服务请求失败 (HTTP ${response.status})`
        );
      }

      if (!isRecord(decoded)) {
        throw new DomainError('UPSTREAM_ERROR', 'Spotify 令牌响应格式无效');
      }

      const accessToken =
        typeof decoded['access_token'] === 'string'
          ? decoded['access_token'].trim()
          : '';
      const refreshToken =
        typeof decoded['refresh_token'] === 'string' &&
        decoded['refresh_token'].trim().length > 0
          ? decoded['refresh_token'].trim()
          : null;
      const expiresIn =
        typeof decoded['expires_in'] === 'number' &&
        Number.isFinite(decoded['expires_in']) &&
        decoded['expires_in'] > 0
          ? decoded['expires_in']
          : null;
      const scope =
        typeof decoded['scope'] === 'string' ? decoded['scope'].trim() : null;
      const tokenType =
        typeof decoded['token_type'] === 'string' &&
        decoded['token_type'].trim().length > 0
          ? decoded['token_type'].trim()
          : 'Bearer';

      if (!accessToken || expiresIn === null) {
        throw new DomainError('UPSTREAM_ERROR', 'Spotify 令牌响应缺少必要字段');
      }

      return {
        accessToken,
        refreshToken,
        expiresAt: now() + Math.round(expiresIn * 1_000),
        scope,
        tokenType
      };
    } catch (error) {
      if (error instanceof DomainError) {
        throw error;
      }
      if (timedOut || controller.signal.aborted || isAbortError(error)) {
        throw new DomainError('UPSTREAM_TIMEOUT', 'Spotify 授权服务请求超时，请稍后重试');
      }
      throw new DomainError('UPSTREAM_ERROR', 'Spotify 授权服务网络请求失败，请稍后重试');
    }
  };

  try {
    return await Promise.race([run(), timeoutPromise]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 使用授权码（及 PKCE verifier 或 clientSecret）换取 Spotify OAuth2 Token。
 */
export async function exchangeSpotifyCode(
  params: ExchangeSpotifyCodeParams
): Promise<SpotifyTokenResult> {
  const clientId = params.clientId.trim();
  const code = params.code.trim();
  const redirectUri = params.redirectUri.trim();
  if (!clientId || !code || !redirectUri) {
    throw new ValidationError('Spotify 授权码换取令牌缺少必要参数');
  }

  const form = new URLSearchParams({
    grant_type: 'authorization_code',
    code,
    redirect_uri: redirectUri,
    client_id: clientId
  });
  if (params.codeVerifier?.trim()) {
    form.set('code_verifier', params.codeVerifier.trim());
  }

  return requestSpotifyToken(
    params.accountsBaseUrl ?? DEFAULT_SPOTIFY_ACCOUNTS_BASE_URL,
    form,
    {
      clientId,
      clientSecret: params.clientSecret,
      fetchImpl: params.fetchImpl,
      timeoutMs: params.timeoutMs,
      now: params.now,
      isRefresh: false
    }
  );
}

/**
 * 使用 refreshToken 刷新 Spotify accessToken。
 * 遇到 invalid_grant / 401 / 403 时抛出脱敏 AuthExpiredError。
 */
export async function refreshSpotifyToken(
  params: RefreshSpotifyTokenParams
): Promise<SpotifyTokenResult> {
  const clientId = params.clientId.trim();
  const refreshToken = params.refreshToken.trim();
  if (!clientId || !refreshToken) {
    throw new AuthExpiredError('spotify', 'Spotify 刷新令牌缺失，请重新授权连接');
  }

  const form = new URLSearchParams({
    grant_type: 'refresh_token',
    refresh_token: refreshToken,
    client_id: clientId
  });

  return requestSpotifyToken(
    params.accountsBaseUrl ?? DEFAULT_SPOTIFY_ACCOUNTS_BASE_URL,
    form,
    {
      clientId,
      clientSecret: params.clientSecret,
      fetchImpl: params.fetchImpl,
      timeoutMs: params.timeoutMs,
      now: params.now,
      isRefresh: true
    }
  );
}
