import { sanitizeErrorMessage, SOURCE_PLATFORMS } from './copy';
import type { PublicConnectionView, SourcePlatformId } from './types';

export type SyncScope = 'now' | 'since_date' | 'all';

export interface ImportResumeState {
  /** 公开账号绑定标识（仅含连接记录 ID 与创建时间，严禁包含任何凭据/Cookie/Token）。 */
  bindingKey: string;
  syncScope: Exclude<SyncScope, 'now'>;
  sinceDate: string;
  nextCursor: string | null;
  nextPage: number;
  importSessionId: string | null;
  processedCount: number;
}

export interface SourceImportPreference {
  syncScope: SyncScope;
  sinceDate: string;
  lastImportHint: string | null;
  resumeState?: ImportResumeState | null;
}

export interface HistoryImportPreferences {
  selectedSource: SourcePlatformId;
  bySource: Partial<Record<SourcePlatformId, SourceImportPreference>>;
}

const STORAGE_KEY = 'music-pilot.history-import-preferences.v1';
const VALID_SCOPES: readonly SyncScope[] = ['now', 'since_date', 'all'];
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const MAX_HINT_LENGTH = 200;
const MAX_BINDING_KEY_LENGTH = 200;
const MAX_CURSOR_LENGTH = 512;
const MAX_SESSION_ID_LENGTH = 256;

export function buildConnectionBindingKey(conn: PublicConnectionView | undefined): string | null {
  if (!conn || conn.status !== 'connected') {
    return null;
  }
  const id = conn.id.trim();
  if (!id || id.length > MAX_BINDING_KEY_LENGTH - 32) {
    return null;
  }
  const createdAt = Number.isFinite(conn.createdAt) ? Math.trunc(conn.createdAt) : 0;
  return `${id}:${createdAt}`;
}

export function doesResumeMatchContext(
  resume: ImportResumeState | null | undefined,
  context: {
    bindingKey: string | null;
    mode: Exclude<SyncScope, 'now'>;
    sinceDate: string;
  }
): resume is ImportResumeState {
  if (!resume || !context.bindingKey) {
    return false;
  }
  if (resume.bindingKey !== context.bindingKey) {
    return false;
  }
  if (resume.syncScope !== context.mode) {
    return false;
  }
  if (context.mode === 'since_date' && resume.sinceDate !== context.sinceDate) {
    return false;
  }
  return Boolean(resume.nextCursor || resume.nextPage > 1);
}

export function getDefaultSinceDate(): string {
  const now = new Date();
  return `${now.getFullYear()}-01-01`;
}

export function getDefaultSourcePreference(): SourceImportPreference {
  return {
    syncScope: 'now',
    sinceDate: getDefaultSinceDate(),
    lastImportHint: null,
    resumeState: null
  };
}

function isSourcePlatformId(value: unknown): value is SourcePlatformId {
  return typeof value === 'string' && (SOURCE_PLATFORMS as readonly string[]).includes(value);
}

function isSyncScope(value: unknown): value is SyncScope {
  return typeof value === 'string' && (VALID_SCOPES as readonly string[]).includes(value);
}

function sanitizeHint(value: unknown): string | null {
  if (typeof value !== 'string') {
    return null;
  }
  const trimmed = sanitizeErrorMessage(value, '').trim();
  if (!trimmed) {
    return null;
  }
  return trimmed.slice(0, MAX_HINT_LENGTH);
}

function sanitizeBoundedToken(value: unknown, maxLength: number): string | null {
  if (typeof value !== 'string') {
    return null;
  }
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maxLength) {
    return null;
  }
  return trimmed;
}

function normalizeImportResumeState(raw: unknown): ImportResumeState | null {
  if (!raw || typeof raw !== 'object') {
    return null;
  }
  const obj = raw as Record<string, unknown>;
  const bindingKey = sanitizeBoundedToken(obj.bindingKey, MAX_BINDING_KEY_LENGTH);
  if (!bindingKey) {
    return null;
  }
  const syncScope = obj.syncScope;
  if (syncScope !== 'since_date' && syncScope !== 'all') {
    return null;
  }
  const sinceDate =
    syncScope === 'since_date'
      ? typeof obj.sinceDate === 'string' && DATE_PATTERN.test(obj.sinceDate)
        ? obj.sinceDate
        : null
      : '';
  if (sinceDate === null) {
    return null;
  }
  const nextCursor = sanitizeBoundedToken(obj.nextCursor, MAX_CURSOR_LENGTH);
  const nextPage =
    typeof obj.nextPage === 'number' && Number.isFinite(obj.nextPage) && obj.nextPage >= 1
      ? Math.trunc(obj.nextPage)
      : 1;
  if (!nextCursor && nextPage <= 1) {
    return null;
  }
  const importSessionId = sanitizeBoundedToken(obj.importSessionId, MAX_SESSION_ID_LENGTH);
  const processedCount =
    typeof obj.processedCount === 'number' &&
    Number.isFinite(obj.processedCount) &&
    obj.processedCount >= 0
      ? Math.trunc(obj.processedCount)
      : 0;
  return {
    bindingKey,
    syncScope,
    sinceDate,
    nextCursor,
    nextPage,
    importSessionId,
    processedCount
  };
}

function normalizeSourcePreference(raw: unknown): SourceImportPreference {
  const fallback = getDefaultSourcePreference();
  if (!raw || typeof raw !== 'object') {
    return fallback;
  }
  const obj = raw as Record<string, unknown>;
  const syncScope = isSyncScope(obj.syncScope) ? obj.syncScope : fallback.syncScope;
  const sinceDate =
    typeof obj.sinceDate === 'string' && DATE_PATTERN.test(obj.sinceDate)
      ? obj.sinceDate
      : fallback.sinceDate;
  const lastImportHint = sanitizeHint(obj.lastImportHint);
  const resumeState = normalizeImportResumeState(obj.resumeState);
  return {
    syncScope,
    sinceDate,
    lastImportHint,
    resumeState:
      resumeState &&
      resumeState.syncScope === syncScope &&
      (syncScope !== 'since_date' || resumeState.sinceDate === sinceDate)
        ? resumeState
        : null
  };
}

export function loadHistoryImportPreferences(): HistoryImportPreferences {
  const fallback: HistoryImportPreferences = {
    selectedSource: 'qishui',
    bySource: {}
  };
  if (typeof window === 'undefined') {
    return fallback;
  }
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) {
      return fallback;
    }
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object') {
      return fallback;
    }
    const obj = parsed as Record<string, unknown>;
    const selectedSource = isSourcePlatformId(obj.selectedSource) ? obj.selectedSource : 'qishui';
    const bySource: Partial<Record<SourcePlatformId, SourceImportPreference>> = {};
    if (obj.bySource && typeof obj.bySource === 'object') {
      const sourceMap = obj.bySource as Record<string, unknown>;
      for (const platform of SOURCE_PLATFORMS) {
        if (platform in sourceMap) {
          bySource[platform] = normalizeSourcePreference(sourceMap[platform]);
        }
      }
    }
    return { selectedSource, bySource };
  } catch {
    return fallback;
  }
}

export function saveHistoryImportPreferences(prefs: HistoryImportPreferences): void {
  if (typeof window === 'undefined') {
    return;
  }
  try {
    const sanitizedBySource: Partial<Record<SourcePlatformId, SourceImportPreference>> = {};
    for (const platform of SOURCE_PLATFORMS) {
      const entry = prefs.bySource[platform];
      if (entry) {
        sanitizedBySource[platform] = normalizeSourcePreference(entry);
      }
    }
    const payload: HistoryImportPreferences = {
      selectedSource: isSourcePlatformId(prefs.selectedSource) ? prefs.selectedSource : 'qishui',
      bySource: sanitizedBySource
    };
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(payload));
  } catch {
    // 隐私模式或存储受限时静默降级为内存态
  }
}
