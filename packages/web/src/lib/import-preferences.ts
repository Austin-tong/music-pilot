import { sanitizeErrorMessage, SOURCE_PLATFORMS } from './copy';
import type { SourcePlatformId } from './types';

export type SyncScope = 'now' | 'since_date' | 'all';

export interface SourceImportPreference {
  syncScope: SyncScope;
  sinceDate: string;
  lastImportHint: string | null;
}

export interface HistoryImportPreferences {
  selectedSource: SourcePlatformId;
  bySource: Partial<Record<SourcePlatformId, SourceImportPreference>>;
}

const STORAGE_KEY = 'music-pilot.history-import-preferences.v1';
const VALID_SCOPES: readonly SyncScope[] = ['now', 'since_date', 'all'];
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const MAX_HINT_LENGTH = 200;

export function getDefaultSinceDate(): string {
  const now = new Date();
  return `${now.getFullYear()}-01-01`;
}

export function getDefaultSourcePreference(): SourceImportPreference {
  return {
    syncScope: 'now',
    sinceDate: getDefaultSinceDate(),
    lastImportHint: null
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
  return { syncScope, sinceDate, lastImportHint };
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
