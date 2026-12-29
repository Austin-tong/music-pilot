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
export {
  EmbeddedNeteaseTransport,
  HttpBridgeNeteaseTransport,
  createNeteaseTransport,
  resolveNeteaseTransportKind,
  type CreateNeteaseTransportOptions,
  type EmbeddedNeteaseTransportOptions,
  type HttpBridgeNeteaseTransportOptions,
  type NeteaseEmbeddedApi,
  type NeteaseEmbeddedApiModule,
  type NeteaseEmbeddedApiModuleName,
  type NeteaseEmbeddedRequestFn,
  type NeteaseTransport,
  type NeteaseTransportKind,
  type NeteaseTransportRequest,
  type NeteaseTransportResult
} from './transport.js';
export {
  DEFAULT_NETEASE_DATA_DIR,
  DEFAULT_NETEASE_LOGIN_URL,
  DEFAULT_NETEASE_WEB_LOGIN_TIMEOUT_MS,
  NETEASE_BROWSER_PROFILE_DIRNAME,
  NeteaseWebLoginManager,
  buildNeteaseCookieHeader,
  detectNeteaseChromiumExecutable,
  fingerprintCookie,
  isAllowedNeteaseCookieDomain,
  type NeteaseAccountVersionSnapshot,
  type NeteaseBrowserDetector,
  type NeteaseBrowserLauncher,
  type NeteaseCdpWebSocketFactory,
  type NeteaseCdpWebSocketLike,
  type NeteaseLaunchBrowserInput,
  type NeteaseSpawnedBrowserHandle,
  type NeteaseWebLoginCookieEntry,
  type NeteaseWebLoginIdentity,
  type NeteaseWebLoginManagerOptions,
  type NeteaseWebLoginPublicState,
  type NeteaseWebLoginSessionStatus,
  type NeteaseWebLoginStage
} from './web-login.js';
