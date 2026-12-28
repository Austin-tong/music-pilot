import { z } from 'zod';
import { AuthExpiredError } from '../domain/errors.js';
import { variantKindSchema } from '../domain/schemas.js';
import type { ResolutionStage, UsageMetrics, VariantKind } from '../domain/types.js';
import type { LlmGateway, LlmMessage, LlmToolDefinition } from '../seams/llm-gateway.js';
import type { TargetAdapter, TargetCatalogTrack } from '../seams/target-adapter.js';
import type {
  ResolutionContext,
  ResolutionResult,
  SourceTrackCandidate,
  TrackResolver
} from '../seams/track-resolver.js';
import type { DecryptedPlatformAccount, VaultStore } from '../seams/vault-store.js';
import { detectVariantKind, normalizeIsrc, normalizeText } from './normalize.js';

export interface DefaultTrackResolverOptions {
  vaultStore: VaultStore;
  llmGateway?: LlmGateway;
  defaultMaxAgentTurns?: number;
}

/**
 * 携带解析阶段与累计 token 用量的授权过期异常，
 * 供 SyncPipeline 熔断时完整保留 L3 已消耗用量与真实阶段。
 */
export class ResolverAuthExpiredError extends AuthExpiredError {
  readonly resolutionStage: ResolutionStage;
  readonly usage: UsageMetrics;

  constructor(
    platform: string,
    resolutionStage: ResolutionStage,
    usage: UsageMetrics,
    message = '目标平台授权已过期，请重新连接'
  ) {
    super(platform, message);
    this.resolutionStage = resolutionStage;
    this.usage = usage;
  }
}

const searchToolArgsSchema = z.object({
  query: z.string().trim().min(1).max(200)
});

const submitResolutionArgsSchema = z.discriminatedUnion('outcome', [
  z.object({
    outcome: z.literal('matched'),
    catalogTrackId: z.string().trim().min(1),
    canonicalTitle: z.string().trim().min(1).optional(),
    canonicalArtist: z.string().trim().min(1).optional(),
    canonicalAlbum: z.string().trim().min(1).nullable().optional(),
    canonicalIsrc: z.string().trim().min(1).nullable().optional(),
    canonicalReleaseYear: z.number().int().min(1900).max(2100).nullable().optional(),
    canonicalVariantKind: variantKindSchema.optional(),
    sourceVariantKind: variantKindSchema.optional(),
    reason: z.string().trim().min(1)
  }),
  z.object({
    outcome: z.literal('unavailable'),
    sourceVariantKind: variantKindSchema.optional(),
    reason: z.string().trim().min(1)
  })
]);

const AGENT_TOOLS: LlmToolDefinition[] = [
  {
    name: 'search_target_catalog',
    description: '只读检索目标平台曲库，返回候选曲目列表（含 catalogTrackId、标题、艺人、专辑、ISRC 与版本类型）。',
    parameters: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: '检索关键词（可使用原名、译名、艺人名或 ISRC）'
        }
      },
      required: ['query']
    }
  },
  {
    name: 'submit_resolution',
    description: '提交最终曲目解析裁决。仅可提交经 search_target_catalog 返回过的 catalogTrackId。',
    parameters: {
      type: 'object',
      properties: {
        outcome: {
          type: 'string',
          enum: ['matched', 'unavailable']
        },
        catalogTrackId: {
          type: 'string',
          description: 'matched 时必填，必须来自 search_target_catalog 返回结果'
        },
        canonicalTitle: { type: 'string' },
        canonicalArtist: { type: 'string' },
        canonicalAlbum: { type: 'string', nullable: true },
        canonicalIsrc: { type: 'string', nullable: true },
        canonicalReleaseYear: { type: 'number', nullable: true },
        canonicalVariantKind: {
          type: 'string',
          enum: ['original', 'cover', 'live', 'instrumental', 'remix', 'unofficial_clip']
        },
        sourceVariantKind: {
          type: 'string',
          enum: ['original', 'cover', 'live', 'instrumental', 'remix', 'unofficial_clip']
        },
        reason: {
          type: 'string',
          description: '中文简洁说明裁决依据'
        }
      },
      required: ['outcome', 'reason']
    }
  }
];

const AGENT_SYSTEM_PROMPT = [
  '你是 music-pilot 的曲目解析 Agent，负责将源平台曲目精确匹配到目标平台的正规曲目资产。',
  '你只能使用两个工具：search_target_catalog（只读检索）与 submit_resolution（提交最终裁决）。',
  '匹配规则：',
  '1. 默认优先归一到目标平台的正规原版（original），同时保留 sourceVariantKind（例如 cover / live / remix）。',
  '2. 仅当该曲目确认为官方独立发行的现场/混音版（且无对应录音室原版）时，才以对应变体身份独立建档。',
  '3. 可尝试原名、中英文译名、去括号噪声、ISRC 等多种 query 检索。',
  '4. 若目标平台确无正版版权或无可靠匹配，请调用 submit_resolution 提交 outcome="unavailable" 并说明原因。',
  '5. 严禁编造未经 search_target_catalog 返回的 catalogTrackId。'
].join('\n');

function zeroUsage(latencyMs: number): UsageMetrics {
  return {
    modelProvider: null,
    modelId: null,
    inputTokens: 0,
    outputTokens: 0,
    latencyMs: Math.max(0, Math.round(latencyMs))
  };
}

function summarizeCandidates(candidates: TargetCatalogTrack[]): string {
  if (candidates.length === 0) {
    return JSON.stringify({ count: 0, candidates: [] });
  }
  return JSON.stringify({
    count: candidates.length,
    candidates: candidates.map((track) => ({
      catalogTrackId: track.catalogTrackId,
      title: track.title,
      artist: track.artist,
      album: track.album,
      releaseYear: track.releaseYear,
      isrc: track.isrc,
      variantKind: track.variantKind
    }))
  });
}

function buildCanonicalFromTarget(
  target: TargetCatalogTrack,
  source: SourceTrackCandidate,
  canonicalVariantKind: VariantKind
) {
  return {
    isrc: normalizeIsrc(target.isrc) ?? normalizeIsrc(source.isrc),
    title: target.title,
    artist: target.artist,
    album: target.album ?? source.album,
    releaseYear: target.releaseYear,
    artworkUrl: target.artworkUrl ?? source.artworkUrl ?? null,
    variantKind: canonicalVariantKind
  };
}

function stripVersionSuffix(title: string): string {
  return title
    .normalize('NFKC')
    .replace(/[(（[【][^()（）[\]【】]*[)）\]】]/g, ' ')
    .replace(/\s*[-–—]\s*(?:live|cover|remix|radio\s+edit|clip|cut|instrumental|karaoke|dj).*$/i, ' ')
    .trim();
}

function isMatchingBaseOriginal(
  source: SourceTrackCandidate,
  sourceVariant: VariantKind,
  hit: TargetCatalogTrack,
  hitVariant: VariantKind,
  candidate: TargetCatalogTrack
): boolean {
  const candidateVariant = detectVariantKind(
    candidate.title,
    candidate.album,
    candidate.variantKind
  );
  if (candidateVariant !== 'original') {
    return false;
  }
  const candArtist = normalizeText(candidate.artist);
  const candTitle = normalizeText(stripVersionSuffix(candidate.title));
  if (!candArtist || !candTitle) {
    return false;
  }

  const refTitles = [
    normalizeText(stripVersionSuffix(source.title)),
    normalizeText(stripVersionSuffix(hit.title))
  ].filter(Boolean);
  if (!refTitles.includes(candTitle)) {
    return false;
  }

  // 翻唱的原版通常是另一位艺人；live/remix/伴奏等变体则必须同艺人同基础曲名才视为干扰
  if (sourceVariant === 'cover' || hitVariant === 'cover') {
    return true;
  }

  const refArtists = [normalizeText(source.artist), normalizeText(hit.artist)].filter(Boolean);
  return refArtists.includes(candArtist);
}

/**
 * Seam 2 默认实现：三级控本解析漏斗（cache -> deterministic -> agent）。
 * L1/L2 路径严格保证 LLM token 为 0，L3 路径受最大轮次与只读工具白名单约束。
 */
export class DefaultTrackResolver implements TrackResolver {
  private readonly vaultStore: VaultStore;
  private readonly llmGateway: LlmGateway | undefined;
  private readonly defaultMaxAgentTurns: number;

  constructor(options: DefaultTrackResolverOptions) {
    this.vaultStore = options.vaultStore;
    this.llmGateway = options.llmGateway;
    this.defaultMaxAgentTurns = options.defaultMaxAgentTurns ?? 5;
  }

  hasLlmGateway(): boolean {
    return this.llmGateway !== undefined;
  }

  async resolve(
    sourceItem: SourceTrackCandidate,
    targetAdapter: TargetAdapter,
    targetAccount: DecryptedPlatformAccount,
    context: ResolutionContext
  ): Promise<ResolutionResult> {
    const startedAt = performance.now();
    const sourceVariantKind = detectVariantKind(
      sourceItem.title,
      sourceItem.album,
      sourceItem.hintVariantKind
    );
    const normalizedSourceIsrc = normalizeIsrc(sourceItem.isrc);

    // L1：缓存 / 已有映射命中（零网络、零 token）
    const cached = this.tryCacheHit(context.userId, sourceItem, normalizedSourceIsrc, targetAdapter.id);
    if (cached) {
      return {
        kind: 'matched',
        resolutionStage: 'cache',
        canonical: {
          isrc: cached.canonical.isrc,
          title: cached.canonical.title,
          artist: cached.canonical.artist,
          album: cached.canonical.album,
          releaseYear: cached.canonical.releaseYear,
          artworkUrl: cached.canonical.artworkUrl ?? sourceItem.artworkUrl ?? null,
          variantKind: cached.canonical.variantKind
        },
        sourceVariantKind,
        targetTrack: cached.targetTrack,
        reason: cached.reason,
        usage: zeroUsage(performance.now() - startedAt)
      };
    }

    // L2：确定性精准直配（零 token）
    const defaultQuery = `${sourceItem.title} ${sourceItem.artist}`.trim();
    const triedQueries: string[] = [defaultQuery];
    const initialCandidates = await targetAdapter.searchCatalog(targetAccount, defaultQuery);

    const deterministicMatch = this.tryDeterministicMatch(
      sourceItem,
      sourceVariantKind,
      normalizedSourceIsrc,
      initialCandidates
    );
    if (deterministicMatch) {
      const detectedCanonicalVariant = detectVariantKind(
        deterministicMatch.track.title,
        deterministicMatch.track.album,
        deterministicMatch.track.variantKind
      );
      return {
        kind: 'matched',
        resolutionStage: 'deterministic',
        canonical: buildCanonicalFromTarget(
          deterministicMatch.track,
          sourceItem,
          detectedCanonicalVariant
        ),
        sourceVariantKind,
        targetTrack: deterministicMatch.track,
        reason: deterministicMatch.reason,
        usage: zeroUsage(performance.now() - startedAt)
      };
    }

    // 未允许 Agent 降级或当前用户未配置可用 LlmGateway，直接返回 unavailable（0 token，不报 Agent 调用失败）
    const llmConfiguredForUser =
      this.llmGateway !== undefined &&
      (typeof this.llmGateway.isConfiguredForUser === 'function'
        ? this.llmGateway.isConfiguredForUser(context.userId)
        : true);
    if (!context.allowAgentFallback || !llmConfiguredForUser) {
      return {
        kind: 'unavailable',
        resolutionStage: 'deterministic',
        sourceVariantKind,
        reason: llmConfiguredForUser
          ? '确定性匹配未命中且当前禁用 Agent 深度分辨'
          : '确定性匹配未命中且未配置 LlmGateway',
        triedQueries,
        usage: zeroUsage(performance.now() - startedAt)
      };
    }

    // L3：Agent 多轮只读工具调用分辨
    return this.runAgentLoop({
      sourceItem,
      sourceVariantKind,
      normalizedSourceIsrc,
      targetAdapter,
      targetAccount,
      context,
      initialQuery: defaultQuery,
      initialCandidates,
      triedQueries,
      startedAt
    });
  }

  private tryCacheHit(
    userId: string,
    sourceItem: SourceTrackCandidate,
    normalizedSourceIsrc: string | null,
    targetPlatform: TargetAdapter['id']
  ): {
    canonical: {
      isrc: string | null;
      title: string;
      artist: string;
      album: string | null;
      releaseYear: number | null;
      artworkUrl: string | null;
      variantKind: VariantKind;
    };
    targetTrack: TargetCatalogTrack;
    reason: string;
  } | null {
    const bySource = this.vaultStore.findBySourceId(
      userId,
      sourceItem.platform,
      sourceItem.platformTrackId
    );
    const byIsrc = !bySource && normalizedSourceIsrc
      ? this.vaultStore.findByIsrc(userId, normalizedSourceIsrc)
      : null;

    const canonical = bySource?.canonical ?? byIsrc;
    if (!canonical) {
      return null;
    }

    const detail = this.vaultStore.getTrackDetail(userId, canonical.id);
    const syncedTarget = detail?.targetItems.find(
      (item) => item.platform === targetPlatform && item.syncStatus === 'synced'
    );
    if (!syncedTarget) {
      return null;
    }

    const reason = bySource
      ? `命中已有来源映射缓存 (${sourceItem.platform}:${sourceItem.platformTrackId})`
      : `命中已有 ISRC 缓存 (${normalizedSourceIsrc ?? canonical.isrc ?? 'unknown'})`;

    return {
      canonical,
      targetTrack: {
        platform: syncedTarget.platform,
        catalogTrackId: syncedTarget.platformTrackId,
        title: syncedTarget.rawTitle,
        artist: syncedTarget.rawArtist,
        album: syncedTarget.rawAlbum,
        releaseYear: canonical.releaseYear,
        isrc: canonical.isrc,
        url: syncedTarget.rawUrl,
        variantKind: syncedTarget.variantKind
      },
      reason
    };
  }

  private tryDeterministicMatch(
    sourceItem: SourceTrackCandidate,
    sourceVariantKind: VariantKind,
    normalizedSourceIsrc: string | null,
    candidates: TargetCatalogTrack[]
  ): { track: TargetCatalogTrack; reason: string } | null {
    if (candidates.length === 0) {
      return null;
    }

    // 1) ISRC 精准一致；若命中本身为变体，仅当同目录结果存在同艺人同基础曲名的原版时才交由 L3 执行原版归一
    if (normalizedSourceIsrc) {
      const isrcHit = candidates.find(
        (candidate) => normalizeIsrc(candidate.isrc) === normalizedSourceIsrc
      );
      if (isrcHit) {
        const hitVariant = detectVariantKind(isrcHit.title, isrcHit.album, isrcHit.variantKind);
        const hasMatchingOriginal = candidates.some((candidate) =>
          isMatchingBaseOriginal(sourceItem, sourceVariantKind, isrcHit, hitVariant, candidate)
        );
        const shouldDeferToAgent =
          (sourceVariantKind !== 'original' || hitVariant !== 'original') && hasMatchingOriginal;
        if (!shouldDeferToAgent) {
          return {
            track: isrcHit,
            reason: `ISRC 精准直配命中 (${normalizedSourceIsrc})`
          };
        }
        return null;
      }
    }

    // 2) 标准化曲名 + 艺人完全一致，且双方均为明确原版（主动排除 cover/live/instrumental/remix 等）
    if (sourceVariantKind !== 'original') {
      return null;
    }

    const sourceTitleNorm = normalizeText(sourceItem.title);
    const sourceArtistNorm = normalizeText(sourceItem.artist);
    if (!sourceTitleNorm || !sourceArtistNorm) {
      return null;
    }

    const exactOriginals = candidates.filter((candidate) => {
      const candidateVariant = detectVariantKind(
        candidate.title,
        candidate.album,
        candidate.variantKind
      );
      if (candidateVariant !== 'original') {
        return false;
      }
      return (
        normalizeText(candidate.title) === sourceTitleNorm &&
        normalizeText(candidate.artist) === sourceArtistNorm
      );
    });

    if (exactOriginals.length === 1 && exactOriginals[0]) {
      return {
        track: exactOriginals[0],
        reason: '标准化曲名与艺人完全一致，且双方均为原版'
      };
    }

    return null;
  }

  private async runAgentLoop(params: {
    sourceItem: SourceTrackCandidate;
    sourceVariantKind: VariantKind;
    normalizedSourceIsrc: string | null;
    targetAdapter: TargetAdapter;
    targetAccount: DecryptedPlatformAccount;
    context: ResolutionContext;
    initialQuery: string;
    initialCandidates: TargetCatalogTrack[];
    triedQueries: string[];
    startedAt: number;
  }): Promise<ResolutionResult> {
    const gateway = this.llmGateway;
    if (!gateway) {
      return {
        kind: 'unavailable',
        resolutionStage: 'agent',
        sourceVariantKind: params.sourceVariantKind,
        reason: '未配置 LlmGateway',
        triedQueries: params.triedQueries,
        usage: zeroUsage(performance.now() - params.startedAt)
      };
    }

    const maxTurns = Math.max(1, params.context.maxAgentTurns ?? this.defaultMaxAgentTurns);
    const knownCandidates = new Map<string, TargetCatalogTrack>();
    for (const candidate of params.initialCandidates) {
      knownCandidates.set(candidate.catalogTrackId, candidate);
    }

    let modelProvider: string | null = null;
    let modelId: string | null = null;
    let inputTokens = 0;
    let cachedInputTokens = 0;
    let outputTokens = 0;

    const buildUsage = (): UsageMetrics => ({
      modelProvider,
      modelId,
      inputTokens,
      ...(cachedInputTokens > 0 ? { cachedInputTokens } : {}),
      outputTokens,
      latencyMs: Math.max(0, Math.round(performance.now() - params.startedAt))
    });

    const messages: LlmMessage[] = [
      { role: 'system', content: AGENT_SYSTEM_PROMPT },
      {
        role: 'user',
        content: JSON.stringify({
          sourceTrack: {
            platform: params.sourceItem.platform,
            platformTrackId: params.sourceItem.platformTrackId,
            title: params.sourceItem.title,
            artist: params.sourceItem.artist,
            album: params.sourceItem.album,
            isrc: params.normalizedSourceIsrc,
            durationMs: params.sourceItem.durationMs,
            detectedVariantKind: params.sourceVariantKind
          },
          targetPlatform: params.targetAdapter.id,
          initialSearch: {
            query: params.initialQuery,
            results: JSON.parse(summarizeCandidates(params.initialCandidates)) as unknown
          }
        })
      }
    ];

    for (let turn = 0; turn < maxTurns; turn += 1) {
      let response;
      try {
        response = await gateway.completeWithTools({
          userId: params.context.userId,
          messages,
          tools: AGENT_TOOLS,
          temperature: 0
        });
      } catch {
        return {
          kind: 'unavailable',
          resolutionStage: 'agent',
          sourceVariantKind: params.sourceVariantKind,
          reason: 'Agent 服务调用失败，请稍后重试',
          triedQueries: params.triedQueries,
          usage: buildUsage()
        };
      }

      modelProvider = response.usage.modelProvider ?? modelProvider;
      modelId = response.usage.modelId ?? modelId;
      inputTokens += response.usage.inputTokens;
      cachedInputTokens += response.usage.cachedInputTokens ?? 0;
      outputTokens += response.usage.outputTokens;

      if (response.stopReason === 'error') {
        return {
          kind: 'unavailable',
          resolutionStage: 'agent',
          sourceVariantKind: params.sourceVariantKind,
          reason: 'Agent 返回错误状态，已安全降级',
          triedQueries: params.triedQueries,
          usage: buildUsage()
        };
      }

      if (response.toolCalls.length === 0) {
        return {
          kind: 'unavailable',
          resolutionStage: 'agent',
          sourceVariantKind: params.sourceVariantKind,
          reason: 'Agent 未提交结构化裁决',
          triedQueries: params.triedQueries,
          usage: buildUsage()
        };
      }

      messages.push({
        role: 'assistant',
        content: response.text,
        toolCalls: response.toolCalls
      });

      for (const toolCall of response.toolCalls) {
        if (toolCall.name === 'search_target_catalog') {
          const parsedArgs = searchToolArgsSchema.safeParse(toolCall.arguments);
          if (!parsedArgs.success) {
            messages.push({
              role: 'tool',
              toolCallId: toolCall.id,
              toolName: toolCall.name,
              content: JSON.stringify({ error: '参数不合法：query 必须为非空字符串' })
            });
            continue;
          }

          const query = parsedArgs.data.query;
          if (!params.triedQueries.includes(query)) {
            params.triedQueries.push(query);
          }

          let results: TargetCatalogTrack[];
          try {
            results = await params.targetAdapter.searchCatalog(params.targetAccount, query);
          } catch (error) {
            if (error instanceof AuthExpiredError) {
              throw new ResolverAuthExpiredError(
                error.platform,
                'agent',
                buildUsage(),
                '目标平台授权已过期，请重新连接'
              );
            }
            // 严禁将适配器原始异常消息（可能包含凭据/token）回传给 LLM
            messages.push({
              role: 'tool',
              toolCallId: toolCall.id,
              toolName: toolCall.name,
              content: JSON.stringify({
                error: '目录检索失败，请稍后重试'
              })
            });
            continue;
          }

          for (const candidate of results) {
            knownCandidates.set(candidate.catalogTrackId, candidate);
          }

          messages.push({
            role: 'tool',
            toolCallId: toolCall.id,
            toolName: toolCall.name,
            content: summarizeCandidates(results)
          });
          continue;
        }

        if (toolCall.name === 'submit_resolution') {
          const parsedSubmission = submitResolutionArgsSchema.safeParse(toolCall.arguments);
          if (!parsedSubmission.success) {
            return {
              kind: 'unavailable',
              resolutionStage: 'agent',
              sourceVariantKind: params.sourceVariantKind,
              reason: `Agent 裁决参数校验失败: ${parsedSubmission.error.issues.map((i) => i.message).join('; ')}`,
              triedQueries: params.triedQueries,
              usage: buildUsage()
            };
          }

          const submission = parsedSubmission.data;
          const resolvedSourceVariant = submission.sourceVariantKind ?? params.sourceVariantKind;

          if (submission.outcome === 'unavailable') {
            return {
              kind: 'unavailable',
              resolutionStage: 'agent',
              sourceVariantKind: resolvedSourceVariant,
              reason: submission.reason,
              triedQueries: params.triedQueries,
              usage: buildUsage()
            };
          }

          const targetTrack = knownCandidates.get(submission.catalogTrackId);
          if (!targetTrack) {
            return {
              kind: 'unavailable',
              resolutionStage: 'agent',
              sourceVariantKind: resolvedSourceVariant,
              reason: `Agent 提交了未经检索确认的 catalogTrackId: ${submission.catalogTrackId}`,
              triedQueries: params.triedQueries,
              usage: buildUsage()
            };
          }

          // 仅接受来自所选目录候选或已校验来源的真实 ISRC，严禁使用 Agent 自行捏造的 ISRC
          const resolvedIsrc = normalizeIsrc(targetTrack.isrc) ?? params.normalizedSourceIsrc;

          // 若 Agent 省略 canonicalVariantKind，保留候选的真实变体类型而非静默标为 original
          const detectedTargetVariant = detectVariantKind(
            targetTrack.title,
            targetTrack.album,
            targetTrack.variantKind
          );
          const canonicalVariant = submission.canonicalVariantKind ?? detectedTargetVariant;

          return {
            kind: 'matched',
            resolutionStage: 'agent',
            canonical: {
              isrc: resolvedIsrc,
              title: submission.canonicalTitle ?? targetTrack.title,
              artist: submission.canonicalArtist ?? targetTrack.artist,
              album:
                submission.canonicalAlbum !== undefined
                  ? submission.canonicalAlbum
                  : (targetTrack.album ?? params.sourceItem.album),
              releaseYear:
                submission.canonicalReleaseYear !== undefined
                  ? submission.canonicalReleaseYear
                  : targetTrack.releaseYear,
              artworkUrl: targetTrack.artworkUrl ?? params.sourceItem.artworkUrl ?? null,
              variantKind: canonicalVariant
            },
            sourceVariantKind: resolvedSourceVariant,
            targetTrack,
            reason: submission.reason,
            usage: buildUsage()
          };
        }

        // 拒绝任何未知工具（防止越权写库）
        messages.push({
          role: 'tool',
          toolCallId: toolCall.id,
          toolName: toolCall.name,
          content: JSON.stringify({ error: `不支持的工具: ${toolCall.name}` })
        });
      }
    }

    return {
      kind: 'unavailable',
      resolutionStage: 'agent',
      sourceVariantKind: params.sourceVariantKind,
      reason: `Agent 超过最大轮次上限 (${maxTurns}) 未完成裁决，安全降级为 unavailable`,
      triedQueries: params.triedQueries,
      usage: buildUsage()
    };
  }
}
