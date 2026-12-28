export {
  DEFAULT_SPOTIFY_ACCOUNTS_BASE_URL,
  DEFAULT_SPOTIFY_API_BASE_URL,
  DEFAULT_SPOTIFY_REFRESH_LEEWAY_MS,
  DEFAULT_SPOTIFY_SCOPE,
  parseSpotifyCredentials,
  serializeSpotifyCredentials,
  spotifyCredentialsSchema,
  spotifyMarketSchema,
  type SpotifyCredentials,
  type SpotifyRequestContext
} from './credentials.js';
export {
  DEFAULT_SPOTIFY_TIMEOUT_MS,
  buildSpotifyAuthUrl,
  createSpotifyPkcePair,
  exchangeSpotifyCode,
  parseRetryAfterMs,
  refreshSpotifyToken,
  type BuildSpotifyAuthUrlParams,
  type ExchangeSpotifyCodeParams,
  type RefreshSpotifyTokenParams,
  type SpotifyFetch,
  type SpotifyPkcePair,
  type SpotifyTokenResult
} from './oauth.js';
export {
  DEFAULT_SPOTIFY_SEARCH_LIMIT,
  addSpotifyTrackToLibrary,
  checkSpotifyAuth,
  mapSpotifyTrackToCatalogTrack,
  searchSpotifyCatalog,
  type SpotifyProtocolOptions
} from './protocol.js';
export {
  SpotifyTargetAdapter,
  type SpotifyAuthCheckWithRefreshResult,
  type SpotifyCredentialsRefreshedCallback,
  type SpotifyTargetAdapterOptions
} from './spotify-target-adapter.js';
