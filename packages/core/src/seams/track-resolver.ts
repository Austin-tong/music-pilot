import type {
  PlatformId,
  ResolutionStage,
  UsageMetrics,
  VariantKind
} from '../domain/types.js';
import type { TargetAdapter, TargetCatalogTrack } from './target-adapter.js';
import type { DecryptedPlatformAccount } from './vault-store.js';

export interface SourceTrackCandidate {
  platform: PlatformId;
  platformTrackId: string;
  title: string;
  artist: string;
  album: string | null;
  isrc: string | null;
  durationMs: number | null;
  url: string | null;
  artworkUrl?: string | null;
  /** 源平台提供的收藏/点赞毫秒时间戳（若上游未返回则为 null/undefined）。 */
  collectedAt?: number | null;
  releaseYear?: number | null;
  hintVariantKind?: VariantKind;
}

export interface ResolutionContext {
  userId: string;
  allowAgentFallback: boolean;
  maxAgentTurns?: number;
}

export interface MatchedResolution {
  kind: 'matched';
  resolutionStage: ResolutionStage;
  canonical: {
    isrc: string | null;
    title: string;
    artist: string;
    album: string | null;
    releaseYear: number | null;
    artworkUrl?: string | null;
    variantKind: VariantKind;
  };
  sourceVariantKind: VariantKind;
  targetTrack: TargetCatalogTrack;
  reason: string;
  usage: UsageMetrics;
}

export interface UnavailableResolution {
  kind: 'unavailable';
  resolutionStage: ResolutionStage;
  sourceVariantKind: VariantKind;
  reason: string;
  triedQueries: string[];
  usage: UsageMetrics;
}

export type ResolutionResult = MatchedResolution | UnavailableResolution;

/**
 * Seam 2：三级控本解析器接口（cache -> deterministic -> agent）。
 * 返回判别联合明确区分 matched 与 unavailable，并携带规范化 token 计量与耗时。
 */
export interface TrackResolver {
  resolve(
    sourceItem: SourceTrackCandidate,
    targetAdapter: TargetAdapter,
    targetAccount: DecryptedPlatformAccount,
    context: ResolutionContext
  ): Promise<ResolutionResult>;
}
