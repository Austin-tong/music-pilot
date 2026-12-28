import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';

export const SESSION_COOKIE_NAME = 'musicpilot_session';
export const DEFAULT_SESSION_TTL_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_LOGIN_MAX_ATTEMPTS = 5;
export const DEFAULT_LOGIN_WINDOW_MS = 60 * 1000;
export const DEFAULT_LOGIN_BLOCK_MS = 60 * 1000;
export const DEFAULT_MAX_TRACKED_LOGIN_KEYS = 512;

export interface ServerAuthOptions {
  /** 可选管理员口令；未设置、空串或纯空白时启用本机免登录模式。 */
  adminPassword?: string;
  /** 可选会话签名密钥；默认按实例随机生成 32 字节密钥。 */
  sessionSecret?: string | Buffer;
  /** 会话有效期（毫秒），默认 24 小时。 */
  sessionTtlMs?: number;
  /** Cookie 是否追加 Secure 标志（仅 HTTPS 反代场景建议设为 true）。 */
  cookieSecure?: boolean;
  /** 单 IP 时间窗口内最大失败登录次数。 */
  maxLoginAttempts?: number;
  /** 登录失败计数窗口（毫秒）。 */
  loginWindowMs?: number;
  /** 触发限流后的封锁时长（毫秒）。 */
  loginBlockMs?: number;
  /** 登录失败限流 Map 允许追踪的最大键数上限（防止无界增长）。 */
  maxTrackedKeys?: number;
  /** 可注入时钟函数，便于测试过期与限流。 */
  now?: () => number;
}

export interface AuthStartupValidationInput {
  host: string;
  adminPassword?: string;
  allowInsecureRemote?: boolean;
}

export interface IssuedSession {
  token: string;
  expiresAt: number;
  maxAgeSeconds: number;
}

export interface RateLimitCheckResult {
  allowed: boolean;
  retryAfterSeconds: number;
}

interface SessionPayload {
  sid: string;
  iat: number;
  exp: number;
}

interface LoginAttemptRecord {
  failures: number;
  windowStart: number;
  blockedUntil: number;
}

export interface AuthController {
  readonly enabled: boolean;
  readonly mode: 'local' | 'password';
  readonly cookieSecure: boolean;
  verifyPassword(candidate: string): boolean;
  checkLoginRateLimit(clientKey: string): RateLimitCheckResult;
  recordLoginFailure(clientKey: string): RateLimitCheckResult;
  clearLoginFailures(clientKey: string): void;
  issueSession(): IssuedSession;
  verifyToken(token: string): SessionPayload | null;
  extractTokenFromRequest(request: FastifyRequest): string | null;
  isRequestAuthenticated(request: FastifyRequest): boolean;
  revokeRequestSession(request: FastifyRequest): void;
  setSessionCookie(reply: FastifyReply, session: IssuedSession): void;
  clearSessionCookie(reply: FastifyReply): void;
}

/**
 * 判断绑定地址是否为本机回环地址（127.0.0.0/8、localhost、::1）。
 */
export function isLoopbackHost(host: string): boolean {
  const normalized = host.trim().toLowerCase();
  if (normalized === 'localhost' || normalized === '::1' || normalized === '[::1]') {
    return true;
  }
  const ipv4Match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(normalized);
  if (!ipv4Match) {
    return false;
  }
  const octets = ipv4Match.slice(1).map((part) => Number(part));
  if (octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return false;
  }
  return octets[0] === 127;
}

/**
 * 归一化管理员口令：未设置、空串或纯空白一律视为未配置；
 * 有效非空白口令保留原始字符（不裁剪合法口令中的首尾空格）。
 */
export function normalizeAdminPassword(password: string | undefined): string | undefined {
  if (!password || password.trim().length === 0) {
    return undefined;
  }
  return password;
}

/**
 * 启动期安全防线：监听非回环地址时必须设置有效的非空白 MUSICPILOT_ADMIN_PASSWORD，
 * 除非显式设置 MUSICPILOT_ALLOW_INSECURE_REMOTE=true。
 */
export function validateAuthStartupConfig(input: AuthStartupValidationInput): void {
  const hasPassword = normalizeAdminPassword(input.adminPassword) !== undefined;
  if (!isLoopbackHost(input.host) && !hasPassword && !input.allowInsecureRemote) {
    throw new Error(
      `安全拒绝：绑定非回环地址 (${input.host}) 时必须配置有效的 MUSICPILOT_ADMIN_PASSWORD；` +
        '如确需在内网无口令运行，请显式设置 MUSICPILOT_ALLOW_INSECURE_REMOTE=true'
    );
  }
}

function hashForTimingSafeCompare(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}

function timingSafeStringEqual(a: string, b: string): boolean {
  return timingSafeEqual(hashForTimingSafeCompare(a), hashForTimingSafeCompare(b));
}

function parseCookieHeader(cookieHeader: string | undefined, name: string): string | null {
  if (!cookieHeader) {
    return null;
  }
  const pairs = cookieHeader.split(';');
  for (const pair of pairs) {
    const eqIndex = pair.indexOf('=');
    if (eqIndex === -1) {
      continue;
    }
    const key = pair.slice(0, eqIndex).trim();
    if (key === name) {
      const value = pair.slice(eqIndex + 1).trim();
      return value.length > 0 ? decodeURIComponent(value) : null;
    }
  }
  return null;
}

function parseBearerToken(authHeader: string | string[] | undefined): string | null {
  if (typeof authHeader !== 'string') {
    return null;
  }
  const match = /^Bearer\s+(\S+)$/i.exec(authHeader.trim());
  return match?.[1] ?? null;
}

function isValidSessionPayload(value: unknown): value is SessionPayload {
  if (!value || typeof value !== 'object') {
    return false;
  }
  const record = value as Record<string, unknown>;
  return (
    typeof record['sid'] === 'string' &&
    record['sid'].length > 0 &&
    typeof record['iat'] === 'number' &&
    Number.isFinite(record['iat']) &&
    typeof record['exp'] === 'number' &&
    Number.isFinite(record['exp'])
  );
}

/**
 * 创建可选管理员口令鉴权控制器。
 * - 未配置 adminPassword 时处于本机免登录模式（enabled = false）。
 * - 配置 adminPassword 时启用签名 HttpOnly Cookie + Bearer Token 与登录失败速率限制。
 */
export function createAuthController(options: ServerAuthOptions = {}): AuthController {
  const adminPassword = normalizeAdminPassword(options.adminPassword);
  const enabled = adminPassword !== undefined;
  const mode: 'local' | 'password' = enabled ? 'password' : 'local';
  const cookieSecure = options.cookieSecure ?? false;
  const sessionTtlMs = options.sessionTtlMs ?? DEFAULT_SESSION_TTL_MS;
  const maxLoginAttempts = options.maxLoginAttempts ?? DEFAULT_LOGIN_MAX_ATTEMPTS;
  const loginWindowMs = options.loginWindowMs ?? DEFAULT_LOGIN_WINDOW_MS;
  const loginBlockMs = options.loginBlockMs ?? DEFAULT_LOGIN_BLOCK_MS;
  const maxTrackedKeys = Math.max(1, options.maxTrackedKeys ?? DEFAULT_MAX_TRACKED_LOGIN_KEYS);
  const now = options.now ?? (() => Date.now());

  const signingKey: Buffer = (() => {
    if (!options.sessionSecret) {
      return randomBytes(32);
    }
    return Buffer.isBuffer(options.sessionSecret)
      ? options.sessionSecret
      : createHash('sha256').update(options.sessionSecret, 'utf8').digest();
  })();

  const revokedSessions = new Map<string, number>();
  const loginAttempts = new Map<string, LoginAttemptRecord>();

  const pruneRevokedSessions = (currentTime: number): void => {
    if (revokedSessions.size < 256) {
      return;
    }
    for (const [sid, exp] of revokedSessions) {
      if (exp <= currentTime) {
        revokedSessions.delete(sid);
      }
    }
  };

  const enforceLoginAttemptsCapacity = (currentTime: number): void => {
    for (const [key, entry] of loginAttempts) {
      if (entry.blockedUntil <= currentTime && currentTime - entry.windowStart > loginWindowMs) {
        loginAttempts.delete(key);
      }
    }
    while (loginAttempts.size >= maxTrackedKeys) {
      const oldestKey = loginAttempts.keys().next().value;
      if (oldestKey === undefined) {
        break;
      }
      loginAttempts.delete(oldestKey);
    }
  };

  const signPayload = (payloadB64: string): string =>
    createHmac('sha256', signingKey).update(payloadB64, 'utf8').digest('base64url');

  const verifyPassword = (candidate: string): boolean => {
    if (!enabled || !adminPassword) {
      return true;
    }
    return timingSafeStringEqual(candidate, adminPassword);
  };

  const checkLoginRateLimit = (clientKey: string): RateLimitCheckResult => {
    const currentTime = now();
    const record = loginAttempts.get(clientKey);
    if (!record) {
      return { allowed: true, retryAfterSeconds: 0 };
    }
    if (record.blockedUntil > currentTime) {
      return {
        allowed: false,
        retryAfterSeconds: Math.max(1, Math.ceil((record.blockedUntil - currentTime) / 1000))
      };
    }
    if (currentTime - record.windowStart > loginWindowMs) {
      loginAttempts.delete(clientKey);
    }
    return { allowed: true, retryAfterSeconds: 0 };
  };

  const recordLoginFailure = (clientKey: string): RateLimitCheckResult => {
    const currentTime = now();
    const existing = loginAttempts.get(clientKey);
    if (!existing || currentTime - existing.windowStart > loginWindowMs) {
      if (existing) {
        loginAttempts.delete(clientKey);
      } else {
        enforceLoginAttemptsCapacity(currentTime);
      }
      const blockedUntil = maxLoginAttempts <= 1 ? currentTime + loginBlockMs : 0;
      loginAttempts.set(clientKey, {
        failures: 1,
        windowStart: currentTime,
        blockedUntil
      });
      if (blockedUntil > currentTime) {
        return {
          allowed: false,
          retryAfterSeconds: Math.max(1, Math.ceil(loginBlockMs / 1000))
        };
      }
      return { allowed: true, retryAfterSeconds: 0 };
    }

    existing.failures += 1;
    // 更新插入顺序实现 LRU 淘汰，确保高频攻击 IP 不被轻易挤出
    loginAttempts.delete(clientKey);
    if (existing.failures >= maxLoginAttempts) {
      existing.blockedUntil = currentTime + loginBlockMs;
      loginAttempts.set(clientKey, existing);
      return {
        allowed: false,
        retryAfterSeconds: Math.max(1, Math.ceil(loginBlockMs / 1000))
      };
    }
    loginAttempts.set(clientKey, existing);
    return { allowed: true, retryAfterSeconds: 0 };
  };

  const clearLoginFailures = (clientKey: string): void => {
    loginAttempts.delete(clientKey);
  };

  const issueSession = (): IssuedSession => {
    const issuedAt = now();
    const expiresAt = issuedAt + sessionTtlMs;
    const payload: SessionPayload = {
      sid: randomUUID(),
      iat: issuedAt,
      exp: expiresAt
    };
    const payloadB64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
    const signature = signPayload(payloadB64);
    return {
      token: `${payloadB64}.${signature}`,
      expiresAt,
      maxAgeSeconds: Math.max(1, Math.floor(sessionTtlMs / 1000))
    };
  };

  const verifyToken = (token: string): SessionPayload | null => {
    const dotIndex = token.indexOf('.');
    if (dotIndex <= 0 || dotIndex !== token.lastIndexOf('.')) {
      return null;
    }
    const payloadB64 = token.slice(0, dotIndex);
    const providedSig = token.slice(dotIndex + 1);
    if (!payloadB64 || !providedSig) {
      return null;
    }
    const expectedSig = signPayload(payloadB64);
    const providedBuf = Buffer.from(providedSig, 'utf8');
    const expectedBuf = Buffer.from(expectedSig, 'utf8');
    if (providedBuf.length !== expectedBuf.length || !timingSafeEqual(providedBuf, expectedBuf)) {
      return null;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
    } catch {
      return null;
    }
    if (!isValidSessionPayload(parsed)) {
      return null;
    }

    const currentTime = now();
    if (parsed.exp <= currentTime) {
      return null;
    }
    if (revokedSessions.has(parsed.sid)) {
      return null;
    }
    return parsed;
  };

  const extractTokenFromRequest = (request: FastifyRequest): string | null => {
    const bearer = parseBearerToken(request.headers.authorization);
    if (bearer) {
      return bearer;
    }
    return parseCookieHeader(request.headers.cookie, SESSION_COOKIE_NAME);
  };

  const isRequestAuthenticated = (request: FastifyRequest): boolean => {
    if (!enabled) {
      return true;
    }
    const token = extractTokenFromRequest(request);
    if (!token) {
      return false;
    }
    return verifyToken(token) !== null;
  };

  const revokeRequestSession = (request: FastifyRequest): void => {
    const currentTime = now();
    pruneRevokedSessions(currentTime);
    const token = extractTokenFromRequest(request);
    if (!token) {
      return;
    }
    const payload = verifyToken(token);
    if (payload) {
      revokedSessions.set(payload.sid, payload.exp);
    }
  };

  const setSessionCookie = (reply: FastifyReply, session: IssuedSession): void => {
    const parts = [
      `${SESSION_COOKIE_NAME}=${encodeURIComponent(session.token)}`,
      'Path=/',
      'HttpOnly',
      'SameSite=Lax',
      `Max-Age=${session.maxAgeSeconds}`
    ];
    if (cookieSecure) {
      parts.push('Secure');
    }
    reply.header('Set-Cookie', parts.join('; '));
  };

  const clearSessionCookie = (reply: FastifyReply): void => {
    const parts = [
      `${SESSION_COOKIE_NAME}=`,
      'Path=/',
      'HttpOnly',
      'SameSite=Lax',
      'Max-Age=0'
    ];
    if (cookieSecure) {
      parts.push('Secure');
    }
    reply.header('Set-Cookie', parts.join('; '));
  };

  return {
    enabled,
    mode,
    cookieSecure,
    verifyPassword,
    checkLoginRateLimit,
    recordLoginFailure,
    clearLoginFailures,
    issueSession,
    verifyToken,
    extractTokenFromRequest,
    isRequestAuthenticated,
    revokeRequestSession,
    setSessionCookie,
    clearSessionCookie
  };
}
