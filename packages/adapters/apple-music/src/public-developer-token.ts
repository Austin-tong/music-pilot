import { DomainError } from '../../../core/src/index.js';
import type { AppleMusicFetch } from './protocol.js';

export const DEFAULT_APPLE_MUSIC_PUBLIC_ENTRY_URL = 'https://music.apple.com/us/new';
export const DEFAULT_DEVELOPER_TOKEN_REFRESH_COOLDOWN_MS = 60_000;
const DEFAULT_REFRESH_TIMEOUT_MS = 10_000;
const ALLOWED_PUBLIC_ORIGIN = 'https://music.apple.com';
const MAX_REDIRECT_HOPS = 2;

export const APPLE_MUSIC_DESKTOP_USER_AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
export const APPLE_MUSIC_ACCEPT_LANGUAGE = 'en-US,en;q=0.9';

const INDEX_BUNDLE_REGEX =
  /(?:src=["']|href=["']|["'])((?:https:\/\/music\.apple\.com)?\/assets\/index~[^"'?\s]+\.js)/gi;
const JWT_CANDIDATE_REGEX =
  /eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g;

export interface PublicDeveloperTokenRefresherOptions {
  fetchImpl?: AppleMusicFetch;
  entryUrl?: string;
  timeoutMs?: number;
  cooldownMs?: number;
  now?: () => number;
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError';
}

function decodeBase64UrlJson(segment: string): Record<string, unknown> | null {
  try {
    const normalized = segment.replace(/-/g, '+').replace(/_/g, '/');
    const padLength = (4 - (normalized.length % 4)) % 4;
    const padded = normalized + '='.repeat(padLength);
    const json = Buffer.from(padded, 'base64').toString('utf8');
    const parsed: unknown = JSON.parse(json);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return null;
    }
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

/**
 * 校验 Apple Music 公开 developerToken 的 JWT 基本结构：
 * 1) 三段式 JWT；
 * 2) header.alg 必须为 ES256（Apple Music Developer Token 固定算法）；
 * 3) payload.exp 为合法 Unix 秒级正整数时间戳（拒绝毫秒级伪造值），且 exp * 1000 > nowMs。
 * 绝不在任何路径中记录或回显 token 原文。
 */
export function isValidDeveloperJwt(token: string, nowMs: number): boolean {
  if (typeof token !== 'string') {
    return false;
  }
  const parts = token.trim().split('.');
  if (parts.length !== 3 || !parts[0] || !parts[1] || !parts[2]) {
    return false;
  }
  const header = decodeBase64UrlJson(parts[0]);
  if (!header || header['alg'] !== 'ES256') {
    return false;
  }
  const payload = decodeBase64UrlJson(parts[1]);
  if (!payload) {
    return false;
  }
  const exp = payload['exp'];
  if (
    typeof exp !== 'number' ||
    !Number.isFinite(exp) ||
    !Number.isInteger(exp) ||
    exp <= 0 ||
    exp >= 1e12
  ) {
    return false;
  }
  return exp * 1_000 > nowMs;
}

function extractBundleUrls(html: string, entryUrl: string): string[] {
  const seen = new Set<string>();
  const urls: string[] = [];
  for (const match of html.matchAll(INDEX_BUNDLE_REGEX)) {
    const raw = match[1];
    if (!raw) {
      continue;
    }
    try {
      const resolved = new URL(raw, entryUrl);
      if (resolved.origin !== ALLOWED_PUBLIC_ORIGIN) {
        continue;
      }
      const href = resolved.toString();
      if (!seen.has(href)) {
        seen.add(href);
        urls.push(href);
      }
    } catch {
      // 忽略畸形链接
    }
  }
  return urls;
}

function extractValidDeveloperToken(
  jsContent: string,
  nowMs: number,
  isRejected: (token: string) => boolean
): string | null {
  for (const match of jsContent.matchAll(JWT_CANDIDATE_REGEX)) {
    const candidate = match[0];
    if (!candidate) {
      continue;
    }
    if (isRejected(candidate)) {
      continue;
    }
    if (isValidDeveloperJwt(candidate, nowMs)) {
      return candidate;
    }
  }
  return null;
}

async function fetchTextWithTimeout(
  url: string,
  accept: string,
  fetchImpl: AppleMusicFetch,
  timeoutMs: number
): Promise<string> {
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
      new DomainError('UPSTREAM_UNAVAILABLE', 'Apple Music 公开目录令牌刷新超时，请稍后重试')
    );
  }, timeoutMs);

  const run = async (): Promise<string> => {
    try {
      let currentUrl = url;
      for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop++) {
        const parsedCurrent = new URL(currentUrl);
        if (parsedCurrent.origin !== ALLOWED_PUBLIC_ORIGIN) {
          throw new DomainError(
            'UPSTREAM_UNAVAILABLE',
            'Apple Music 公开目录令牌刷新拒绝非同源地址'
          );
        }

        const response = await fetchImpl(currentUrl, {
          method: 'GET',
          redirect: 'manual',
          headers: {
            Accept: accept,
            'Accept-Language': APPLE_MUSIC_ACCEPT_LANGUAGE,
            'User-Agent': APPLE_MUSIC_DESKTOP_USER_AGENT
          },
          signal: controller.signal
        });

        if (response.status >= 300 && response.status < 400) {
          if (hop >= MAX_REDIRECT_HOPS) {
            throw new DomainError(
              'UPSTREAM_UNAVAILABLE',
              'Apple Music 公开目录令牌刷新重定向次数超限'
            );
          }
          const location = response.headers.get('location');
          if (!location) {
            throw new DomainError(
              'UPSTREAM_UNAVAILABLE',
              'Apple Music 公开目录令牌刷新重定向地址无效'
            );
          }
          let nextUrl: URL;
          try {
            nextUrl = new URL(location, currentUrl);
          } catch {
            throw new DomainError(
              'UPSTREAM_UNAVAILABLE',
              'Apple Music 公开目录令牌刷新重定向地址无效'
            );
          }
          if (nextUrl.origin !== ALLOWED_PUBLIC_ORIGIN) {
            throw new DomainError(
              'UPSTREAM_UNAVAILABLE',
              'Apple Music 公开目录令牌刷新拒绝跨域重定向'
            );
          }
          currentUrl = nextUrl.toString();
          continue;
        }

        if (!response.ok) {
          throw new DomainError(
            'UPSTREAM_UNAVAILABLE',
            'Apple Music 公开目录令牌刷新失败，请稍后重试'
          );
        }
        return await response.text();
      }

      throw new DomainError(
        'UPSTREAM_UNAVAILABLE',
        'Apple Music 公开目录令牌刷新重定向次数超限'
      );
    } catch (error) {
      if (error instanceof DomainError) {
        throw error;
      }
      if (timedOut || controller.signal.aborted || isAbortError(error)) {
        throw new DomainError(
          'UPSTREAM_UNAVAILABLE',
          'Apple Music 公开目录令牌刷新超时，请稍后重试'
        );
      }
      throw new DomainError(
        'UPSTREAM_UNAVAILABLE',
        'Apple Music 公开目录令牌刷新失败，请稍后重试'
      );
    }
  };

  try {
    return await Promise.race([run(), timeoutPromise]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 免登录公开 developerToken 刷新器：
 * - 从 Apple Music 公开入口页引用的 /assets/index~*.js 中匿名提取有效 ES256 JWT；
 * - 具备进程内单飞去重（in-flight deduplication）与失败冷却期，避免并发轰炸 music.apple.com；
 * - 严格脱敏：任何错误文案与返回值绝不泄露失效或抓取过程中的 token 明文。
 */
export class PublicDeveloperTokenRefresher {
  private readonly fetchImpl: AppleMusicFetch;
  private readonly entryUrl: string;
  private readonly timeoutMs: number;
  private readonly cooldownMs: number;
  private readonly now: () => number;

  private cachedToken: string | null = null;
  private inFlight: Promise<string> | null = null;
  private lastFailedAt: number | null = null;
  private readonly rejectedTokens = new Map<string, number>();

  constructor(options: PublicDeveloperTokenRefresherOptions = {}) {
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.entryUrl = options.entryUrl ?? DEFAULT_APPLE_MUSIC_PUBLIC_ENTRY_URL;
    this.timeoutMs = Math.max(1, Math.trunc(options.timeoutMs ?? DEFAULT_REFRESH_TIMEOUT_MS));
    this.cooldownMs = Math.max(
      0,
      Math.trunc(options.cooldownMs ?? DEFAULT_DEVELOPER_TOKEN_REFRESH_COOLDOWN_MS)
    );
    this.now = options.now ?? Date.now;
  }

  private pruneRejectedTokens(nowMs: number): void {
    for (const [token, rejectedAt] of this.rejectedTokens) {
      if (nowMs - rejectedAt >= this.cooldownMs) {
        this.rejectedTokens.delete(token);
      }
    }
  }

  private isTokenRejected(token: string, nowMs: number): boolean {
    this.pruneRejectedTokens(nowMs);
    return this.rejectedTokens.has(token);
  }

  isInCooldown(): boolean {
    if (this.lastFailedAt === null) {
      return false;
    }
    if (this.now() - this.lastFailedAt < this.cooldownMs) {
      return true;
    }
    this.lastFailedAt = null;
    return false;
  }

  markRejected(token: string, enterCooldown = false): void {
    const nowMs = this.now();
    this.pruneRejectedTokens(nowMs);
    this.rejectedTokens.set(token, nowMs);
    if (this.cachedToken === token) {
      this.cachedToken = null;
    }
    if (enterCooldown) {
      this.lastFailedAt = nowMs;
    }
  }

  getCachedToken(): string | null {
    if (!this.cachedToken) {
      return null;
    }
    const nowMs = this.now();
    if (this.isTokenRejected(this.cachedToken, nowMs)) {
      this.cachedToken = null;
      return null;
    }
    if (!isValidDeveloperJwt(this.cachedToken, nowMs)) {
      this.cachedToken = null;
      return null;
    }
    return this.cachedToken;
  }

  async refresh(failedToken?: string): Promise<string> {
    if (failedToken !== undefined) {
      this.markRejected(failedToken, false);
    }

    const cached = this.getCachedToken();
    if (cached && failedToken !== undefined && cached !== failedToken) {
      return cached;
    }

    if (this.inFlight) {
      return this.inFlight;
    }

    if (this.isInCooldown()) {
      throw new DomainError(
        'UPSTREAM_UNAVAILABLE',
        'Apple Music 公开目录令牌刷新冷却中，请稍后重试'
      );
    }

    const promise = this.performRefresh().finally(() => {
      this.inFlight = null;
    });
    this.inFlight = promise;
    return promise;
  }

  private async performRefresh(): Promise<string> {
    try {
      const html = await fetchTextWithTimeout(
        this.entryUrl,
        'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        this.fetchImpl,
        this.timeoutMs
      );
      const bundleUrls = extractBundleUrls(html, this.entryUrl);
      if (bundleUrls.length === 0) {
        throw new DomainError(
          'UPSTREAM_UNAVAILABLE',
          'Apple Music 公开目录令牌刷新失败，请稍后重试'
        );
      }

      for (const bundleUrl of bundleUrls) {
        const js = await fetchTextWithTimeout(
          bundleUrl,
          'application/javascript,text/javascript,*/*;q=0.1',
          this.fetchImpl,
          this.timeoutMs
        );
        const nowMs = this.now();
        const token = extractValidDeveloperToken(js, nowMs, (candidate) =>
          this.isTokenRejected(candidate, nowMs)
        );
        if (token) {
          this.cachedToken = token;
          this.lastFailedAt = null;
          return token;
        }
      }

      throw new DomainError(
        'UPSTREAM_UNAVAILABLE',
        'Apple Music 公开目录令牌刷新失败，请稍后重试'
      );
    } catch (error) {
      this.lastFailedAt = this.now();
      if (error instanceof DomainError && error.code === 'UPSTREAM_UNAVAILABLE') {
        throw error;
      }
      throw new DomainError(
        'UPSTREAM_UNAVAILABLE',
        'Apple Music 公开目录令牌刷新失败，请稍后重试'
      );
    }
  }
}
