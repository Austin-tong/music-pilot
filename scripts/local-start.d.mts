export interface MasterKeyResult {
  masterKey: string;
  source: 'env' | 'file';
  created: boolean;
  keyPath: string | null;
}

export interface BuildArtifactsCheck {
  ok: boolean;
  missing: string[];
  serverEntry: string;
  migrateEntry: string;
  webIndex: string;
}

export interface StartupBannerInput {
  url: string;
  dataDir: string;
  dbPath: string;
  keySource: 'env' | 'file';
  keyCreated: boolean;
  authEnabled: boolean;
  aiConfigured: boolean;
}

export function resolveDataDir(env?: Record<string, string | undefined>): string;
export function resolvePort(env?: Record<string, string | undefined>): number;
export function ensureMasterKey(input: {
  dataDir: string;
  env?: Record<string, string | undefined>;
}): MasterKeyResult;
export function checkBuildArtifacts(repoRoot?: string): BuildArtifactsCheck;
export function formatStartupBanner(input: StartupBannerInput): string;
