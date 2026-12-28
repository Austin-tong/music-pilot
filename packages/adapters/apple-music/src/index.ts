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
  DEFAULT_APPLE_MUSIC_SEARCH_LIMIT,
  DEFAULT_APPLE_MUSIC_TIMEOUT_MS,
  addAppleMusicTrackToLibrary,
  checkAppleMusicAuth,
  mapAppleMusicSongToCatalogTrack,
  searchAppleMusicCatalog,
  type AppleMusicFetch,
  type AppleMusicProtocolOptions
} from './protocol.js';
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
