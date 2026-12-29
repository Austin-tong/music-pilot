import { sanitizeErrorMessage } from './copy';
import type {
  AppleMusicWebLoginResponse,
  AuthStatusResponse,
  ImportHistoryResponse,
  ImportRange,
  LlmTestResponse,
  PagedResult,
  PlatformId,
  PublicConnectionView,
  QrPollResponse,
  QrStartResponse,
  SyncEvent,
  SyncStatus,
  TargetSearchResponse,
  TrackDetail,
  TrackSummary,
  TrackSyncOutcome,
  UserSettingsView
} from './types';

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly recoveryToken: string | undefined;

  constructor(status: number, code: string, message: string, recoveryToken?: string) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.recoveryToken = recoveryToken;
  }
}

export interface ApiClientOptions {
  fetchImpl?: typeof fetch;
  onUnauthorized?: () => void;
}

export class MusicPilotApi {
  private readonly fetchImpl: typeof fetch;
  private readonly onUnauthorized: (() => void) | undefined;

  constructor(options: ApiClientOptions = {}) {
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
    this.onUnauthorized = options.onUnauthorized;
  }

  private async request<T>(
    path: string,
    init: RequestInit = {},
    opts: { skipUnauthorizedHook?: boolean } = {}
  ): Promise<T> {
    const headers = new Headers(init.headers);
    if (init.body !== undefined && !headers.has('Content-Type')) {
      headers.set('Content-Type', 'application/json');
    }

    const response = await this.fetchImpl(path, {
      ...init,
      headers,
      credentials: 'include'
    });

    if (!response.ok) {
      let code = 'HTTP_ERROR';
      let message = '请求未完成，请稍后重试';
      let recoveryToken: string | undefined;
      try {
        const body = (await response.json()) as {
          error?: { code?: string; message?: string; recoveryToken?: string };
        };
        if (body?.error?.code) {
          code = body.error.code;
        }
        if (body?.error?.message) {
          message = sanitizeErrorMessage(body.error.message, message);
        }
        if (typeof body?.error?.recoveryToken === 'string' && body.error.recoveryToken.length > 0) {
          recoveryToken = body.error.recoveryToken;
        }
      } catch {
        // 保持安全默认文案
      }
      if (response.status === 401 && !opts.skipUnauthorizedHook && code === 'UNAUTHORIZED') {
        this.onUnauthorized?.();
      }
      throw new ApiError(response.status, code, message, recoveryToken);
    }

    return (await response.json()) as T;
  }

  getAuthStatus(): Promise<AuthStatusResponse> {
    return this.request<AuthStatusResponse>('/v1/auth/status', {}, { skipUnauthorizedHook: true });
  }

  login(password: string): Promise<{ authenticated: boolean; expiresAt: number | null }> {
    return this.request(
      '/v1/auth/login',
      {
        method: 'POST',
        body: JSON.stringify({ password })
      },
      { skipUnauthorizedHook: true }
    );
  }

  listTracks(
    params: { keyword?: string; status?: SyncStatus; limit?: number; offset?: number } = {},
    signal?: AbortSignal
  ): Promise<PagedResult<TrackSummary>> {
    const sp = new URLSearchParams();
    if (params.keyword && params.keyword.trim().length > 0) {
      sp.set('keyword', params.keyword.trim());
    }
    if (params.status) {
      sp.set('status', params.status);
    }
    sp.set('limit', String(params.limit ?? 30));
    sp.set('offset', String(params.offset ?? 0));
    return this.request<PagedResult<TrackSummary>>(`/v1/vault/tracks?${sp.toString()}`, { signal });
  }

  getTrackDetail(trackId: string, signal?: AbortSignal): Promise<TrackDetail> {
    return this.request<TrackDetail>(`/v1/vault/tracks/${encodeURIComponent(trackId)}`, { signal });
  }

  retryTrack(trackId: string, targetPlatform: PlatformId = 'apple_music'): Promise<TrackSyncOutcome> {
    return this.request<TrackSyncOutcome>(`/v1/vault/tracks/${encodeURIComponent(trackId)}/retry`, {
      method: 'POST',
      body: JSON.stringify({ targetPlatform })
    });
  }

  rebindTrack(
    trackId: string,
    payload: {
      targetPlatform?: PlatformId;
      targetCatalogId: string;
      rawTitle?: string;
      rawArtist?: string;
      rawAlbum?: string | null;
      rawUrl?: string | null;
      matchReason?: string;
    }
  ): Promise<TrackSyncOutcome> {
    return this.request<TrackSyncOutcome>(`/v1/vault/tracks/${encodeURIComponent(trackId)}/rebind`, {
      method: 'POST',
      body: JSON.stringify({
        targetPlatform: payload.targetPlatform ?? 'apple_music',
        targetCatalogId: payload.targetCatalogId,
        rawTitle: payload.rawTitle,
        rawArtist: payload.rawArtist,
        rawAlbum: payload.rawAlbum,
        rawUrl: payload.rawUrl,
        matchReason: payload.matchReason
      })
    });
  }

  searchTargetCatalog(
    platform: 'apple-music' | 'spotify',
    query: string,
    limit = 10,
    signal?: AbortSignal
  ): Promise<TargetSearchResponse> {
    const sp = new URLSearchParams({
      q: query.trim(),
      limit: String(limit)
    });
    return this.request<TargetSearchResponse>(
      `/v1/targets/${encodeURIComponent(platform)}/search?${sp.toString()}`,
      { signal }
    );
  }

  listActivity(limit = 50, offset = 0): Promise<PagedResult<SyncEvent>> {
    const sp = new URLSearchParams({ limit: String(limit), offset: String(offset) });
    return this.request<PagedResult<SyncEvent>>(`/v1/activity?${sp.toString()}`);
  }

  listConnections(): Promise<{ items: PublicConnectionView[] }> {
    return this.request<{ items: PublicConnectionView[] }>('/v1/connections');
  }

  getSettings(): Promise<UserSettingsView> {
    return this.request<UserSettingsView>('/v1/settings');
  }

  updateSettings(patch: {
    autoSyncEnabled?: boolean;
    aiFallbackEnabled?: boolean;
  }): Promise<UserSettingsView> {
    return this.request<UserSettingsView>('/v1/settings', {
      method: 'PATCH',
      body: JSON.stringify(patch)
    });
  }

  updateLlmSettings(payload: {
    provider: string;
    baseUrl?: string | null;
    modelId: string;
    apiKey?: string;
    clearApiKey?: boolean;
  }): Promise<UserSettingsView> {
    return this.request<UserSettingsView>('/v1/settings/llm', {
      method: 'PATCH',
      body: JSON.stringify(payload)
    });
  }

  testLlmSettings(payload: {
    provider?: string;
    baseUrl?: string | null;
    modelId?: string;
    apiKey?: string;
  }): Promise<LlmTestResponse> {
    return this.request<LlmTestResponse>('/v1/settings/llm/test', {
      method: 'POST',
      body: JSON.stringify(payload)
    });
  }

  runSync(): Promise<{
    status: string;
    aborted?: boolean;
    hasMore?: boolean;
    batches?: Array<{
      total?: number;
      synced?: number;
      skipped?: number;
      unavailable?: number;
      failed?: number;
      abortedByAuthExpired?: boolean;
    }>;
  }> {
    return this.request('/v1/sync/run', {
      method: 'POST',
      body: JSON.stringify({})
    });
  }

  startQishuiQr(): Promise<QrStartResponse> {
    return this.request<QrStartResponse>('/v1/connections/qishui/qr/start', {
      method: 'POST',
      body: JSON.stringify({})
    });
  }

  pollQishuiQr(sessionId: string): Promise<QrPollResponse> {
    return this.request<QrPollResponse>(
      `/v1/connections/qishui/qr/${encodeURIComponent(sessionId)}`
    );
  }

  importQishuiHistory(payload: {
    range: ImportRange;
    since?: string;
    page?: number;
    pageSize?: number;
    cursor?: string | null;
    importSessionId?: string | null;
  }): Promise<ImportHistoryResponse> {
    return this.request<ImportHistoryResponse>('/v1/connections/qishui/import-history', {
      method: 'POST',
      body: JSON.stringify({
        range: payload.range,
        since: payload.since || undefined,
        page: payload.page ?? 1,
        pageSize: payload.pageSize ?? 50,
        cursor: payload.cursor ?? undefined,
        importSessionId: payload.importSessionId ?? undefined
      })
    });
  }

  verifyQishui(): Promise<{
    valid: boolean;
    accountLabel: string | null;
    latencyMs?: number;
    reason?: string;
    connection: PublicConnectionView | null;
  }> {
    return this.request('/v1/connections/qishui/verify', {
      method: 'POST',
      body: JSON.stringify({})
    });
  }

  connectQishui(payload: {
    cookie?: string;
    recoveryToken?: string;
    recoveryStrategy?: 'reset_baseline' | 'keep_progress';
  }): Promise<{
    connection: PublicConnectionView;
    accountLabel: string | null;
    baselineEstablished?: boolean;
    baselineWarning?: string | null;
    recoveryStrategy?: 'reset_baseline' | 'keep_progress' | null;
  }> {
    return this.request('/v1/connections/qishui', {
      method: 'POST',
      body: JSON.stringify(payload)
    });
  }

  disconnectQishui(): Promise<{
    ok: boolean;
    disconnected: boolean;
    platform: 'qishui';
  }> {
    return this.request('/v1/connections/qishui', {
      method: 'DELETE'
    });
  }

  connectAppleMusic(payload: {
    developerToken: string;
    mediaUserToken: string;
    storefront: string;
  }): Promise<{ connection: PublicConnectionView; accountLabel: string | null }> {
    return this.request('/v1/connections/apple-music', {
      method: 'POST',
      body: JSON.stringify(payload)
    });
  }

  startAppleMusicWebLogin(): Promise<AppleMusicWebLoginResponse> {
    return this.request<AppleMusicWebLoginResponse>(
      '/v1/connections/apple-music/web-login/start',
      {
        method: 'POST',
        body: JSON.stringify({})
      }
    );
  }

  pollAppleMusicWebLogin(sessionId: string): Promise<AppleMusicWebLoginResponse> {
    return this.request<AppleMusicWebLoginResponse>(
      `/v1/connections/apple-music/web-login/${encodeURIComponent(sessionId)}`
    );
  }

  cancelAppleMusicWebLogin(sessionId: string): Promise<AppleMusicWebLoginResponse & { ok: boolean }> {
    return this.request<AppleMusicWebLoginResponse & { ok: boolean }>(
      `/v1/connections/apple-music/web-login/${encodeURIComponent(sessionId)}/cancel`,
      {
        method: 'POST',
        body: JSON.stringify({})
      }
    );
  }

  verifyAppleMusic(): Promise<{
    valid: boolean;
    accountLabel: string | null;
    latencyMs?: number;
    reason?: string;
    connection: PublicConnectionView | null;
  }> {
    return this.request('/v1/connections/apple-music/verify', {
      method: 'POST',
      body: JSON.stringify({})
    });
  }
}
