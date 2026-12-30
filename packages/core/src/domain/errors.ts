/**
 * 领域与 Seam 层结构化错误定义。
 */

export class DomainError extends Error {
  readonly code: string;

  constructor(code: string, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = new.target.name;
    this.code = code;
  }
}

export class ValidationError extends DomainError {
  constructor(message: string, options?: ErrorOptions) {
    super('VALIDATION_ERROR', message, options);
  }
}

export class NotFoundError extends DomainError {
  constructor(message: string, options?: ErrorOptions) {
    super('NOT_FOUND', message, options);
  }
}

export class ConflictError extends DomainError {
  constructor(message: string, options?: ErrorOptions) {
    super('CONFLICT', message, options);
  }
}

export const DEFAULT_RETRY_AFTER_FALLBACK_MS = 60_000;
export const MAX_RETRY_AFTER_MS = 3_600_000;

/**
 * 统一校验并钳制限流等待时长（毫秒），防止畸形超大 Retry-After / Infinity / NaN 导致永久熔断。
 */
export function clampRetryAfterMs(
  retryAfterMs: number,
  fallbackMs = DEFAULT_RETRY_AFTER_FALLBACK_MS,
  maxMs = MAX_RETRY_AFTER_MS
): number {
  const safeFallback = Math.min(maxMs, Math.max(1, Math.trunc(fallbackMs)));
  if (!Number.isFinite(retryAfterMs) || retryAfterMs <= 0) {
    return safeFallback;
  }
  return Math.min(maxMs, Math.max(1, Math.trunc(retryAfterMs)));
}

export class RateLimitedError extends DomainError {
  readonly retryAfterMs: number;

  constructor(retryAfterMs: number, message = '平台请求触发限流，请稍后重试') {
    super('RATE_LIMITED', message);
    this.retryAfterMs = retryAfterMs;
  }
}

export class AuthExpiredError extends DomainError {
  readonly platform: string;

  constructor(platform: string, message = '平台授权已过期，请重新连接') {
    super('AUTH_EXPIRED', message);
    this.platform = platform;
  }
}

export class EntitlementDeniedError extends DomainError {
  constructor(message = '当前账户权益不允许执行此同步操作') {
    super('ENTITLEMENT_DENIED', message);
  }
}

export class SecretCipherError extends DomainError {
  constructor(message: string, options?: ErrorOptions) {
    super('SECRET_CIPHER_ERROR', message, options);
  }
}
