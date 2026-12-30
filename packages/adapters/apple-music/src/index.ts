export {
  DEFAULT_APPLE_MUSIC_API_BASE_URL,
  DEFAULT_APPLE_MUSIC_ORIGIN,
  DEFAULT_APPLE_MUSIC_STOREFRONT,
  appleMusicStorefrontSchema,
  appleMusicWebCredentialsSchema,
  parseAppleMusicWebCredentials,
  type AppleMusicRequestContext,
  type AppleMusicWebCredentials
} from './credentials.js';
export {
  CatalogTokenRejectedError,
  DEFAULT_APPLE_MUSIC_SEARCH_LIMIT,
  DEFAULT_APPLE_MUSIC_TIMEOUT_MS,
  addAppleMusicTrackToLibrary,
  buildCatalogHeaders,
  buildHeaders,
  checkAppleMusicAuth,
  mapAppleMusicSongToCatalogTrack,
  searchAppleMusicCatalog,
  type AppleMusicCatalogRequestContext,
  type AppleMusicFetch,
  type AppleMusicProtocolOptions
} from './protocol.js';
export {
  APPLE_MUSIC_ACCEPT_LANGUAGE,
  APPLE_MUSIC_DESKTOP_USER_AGENT,
  DEFAULT_APPLE_MUSIC_PUBLIC_ENTRY_URL,
  DEFAULT_DEVELOPER_TOKEN_REFRESH_COOLDOWN_MS,
  PublicDeveloperTokenRefresher,
  isValidDeveloperJwt,
  type PublicDeveloperTokenRefresherOptions
} from './public-developer-token.js';
export {
  AppleMusicWebAdapter,
  type AppleMusicWebAdapterOptions
} from './web-adapter.js';
export {
  AppleMusicKitAdapter,
  type AppleMusicKitAdapterOptions,
  type MusicKitDeveloperTokenProvider
} from './musickit-adapter.js';
export {
  AppleMusicWebLoginManager,
  DEFAULT_APPLE_MUSIC_DATA_DIR,
  DEFAULT_APPLE_MUSIC_LOGIN_URL,
  DEFAULT_WEB_LOGIN_TIMEOUT_MS,
  detectChromiumExecutable,
  type AccountVersionSnapshot,
  type AppleMusicWebLoginManagerOptions,
  type AppleMusicWebLoginPublicState,
  type BrowserDetector,
  type BrowserLauncher,
  type CdpWebSocketFactory,
  type CdpWebSocketLike,
  type LaunchBrowserInput,
  type SpawnedBrowserHandle,
  type WebLoginSessionStatus
} from './web-login.js';
