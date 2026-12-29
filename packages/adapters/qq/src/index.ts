export {
  DEFAULT_QQ_ANCHOR_WINDOW_SIZE,
  applyQqSetCookieHeaders,
  buildQqCookieString,
  extractQqCookieFields,
  formatCookieJar,
  getQqBaselineAnchorSet,
  normalizeQqUin,
  parseQqBaselineCursor,
  parseQqCredentials,
  parseRetryAfterMs,
  qqBaselineCursorSchema,
  qqCredentialsSchema,
  readSetCookieHeaders,
  serializeQqBaselineCursor,
  serializeQqCredentials,
  type QqBaselineCursor,
  type QqCredentials
} from './credentials.js';
export {
  DEFAULT_QQ_BASE_URL,
  DEFAULT_QQ_MAX_DELTA_SCAN,
  DEFAULT_QQ_PAGE_SIZE,
  DEFAULT_QQ_RATE_LIMIT_COOLDOWN_MS,
  DEFAULT_QQ_TIMEOUT_MS,
  QqMusicSourceAdapter,
  type QqHistoryBatchOptions,
  type QqHistoryBatchResult,
  type QqMusicSourceAdapterOptions
} from './qq-source-adapter.js';
export {
  DEFAULT_QQ_QR_BASE_URL,
  DEFAULT_QQ_QR_MIN_POLL_INTERVAL_MS,
  DEFAULT_QQ_QR_TIMEOUT_MS,
  DEFAULT_QQ_QR_TTL_MS,
  QqQrLoginClient,
  type QqQrLoginOptions,
  type QqQrLoginSession,
  type QqQrPollResult
} from './qr-login.js';
export {
  DEFAULT_QQ_DATA_DIR,
  DEFAULT_QQ_WEB_LOGIN_TIMEOUT_MS,
  DEFAULT_QQ_WEB_LOGIN_URL,
  QqMusicWebLoginManager,
  defaultLaunchQqBrowser,
  detectQqChromiumExecutable,
  isAllowedQqDomain,
  type QqAccountVersionSnapshot,
  type QqBrowserDetector,
  type QqBrowserLauncher,
  type QqCdpWebSocketFactory,
  type QqCdpWebSocketLike,
  type QqLaunchBrowserInput,
  type QqMusicWebLoginManagerOptions,
  type QqSpawnedBrowserHandle,
  type QqWebLoginPublicState,
  type QqWebLoginSessionStatus
} from './web-login.js';
