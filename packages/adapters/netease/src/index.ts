export {
  DEFAULT_ANCHOR_WINDOW_SIZE,
  DEFAULT_NETEASE_BRIDGE_URL,
  DEFAULT_RATE_LIMIT_COOLDOWN_MS,
  DEFAULT_REQUEST_TIMEOUT_MS,
  fetchWithBodyTimeout,
  freshTimestamp,
  getBaselineAnchorSet,
  hasMusicUCookie,
  isNeteaseUnikey,
  neteaseBaselineCursorSchema,
  neteaseBridgeBaseUrlSchema,
  neteaseCredentialsSchema,
  normalizeBridgeBaseUrl,
  parseBaselineCursor,
  parseNeteaseCredentials,
  parseRetryAfterMs,
  serializeBaselineCursor,
  serializeNeteaseCredentials,
  type NeteaseBaselineCursor,
  type NeteaseCredentials
} from './credentials.js';
export {
  DEFAULT_NETEASE_QR_TTL_MS,
  NeteaseQrLoginClient,
  type NeteaseQrLoginOptions,
  type NeteaseQrLoginSession,
  type NeteaseQrPollResult
} from './qr-login.js';
export {
  NeteaseSourceAdapter,
  type NeteaseSourceAdapterOptions
} from './netease-source-adapter.js';
