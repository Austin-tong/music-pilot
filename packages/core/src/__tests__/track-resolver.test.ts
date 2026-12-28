import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AesGcmSecretCipher,
  AuthExpiredError,
  DefaultTrackResolver,
  detectVariantKind,
  hasVariantNoise,
  ResolverAuthExpiredError,
  SqliteVaultStore,
  type DecryptedPlatformAccount,
  type LlmCompletionRequest,
  type LlmCompletionResponse,
  type LlmGateway,
  type SourceTrackCandidate,
  type TargetAdapter,
  type TargetCatalogTrack
} from '../index.js';

const USER_ID = 'user-resolver-test';
const MASTER_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

function makeAccount(vault: SqliteVaultStore): DecryptedPlatformAccount {
  vault.saveAccount({
    userId: USER_ID,
    platform: 'apple_music',
    status: 'connected',
    plaintextCredentials: JSON.stringify({ token: 'fake-am-token' })
  });
  const acc = vault.getAccount(USER_ID, 'apple_music');
  if (!acc) {
    throw new Error('account missing');
  }
  return acc;
}

function makeFakeTarget(
  searchFn: (query: string) => Promise<TargetCatalogTrack[]>
): TargetAdapter {
  return {
    id: 'apple_music',
    checkAuth: () => Promise.resolve({ valid: true, accountLabel: 'test', expiresAt: null }),
    searchCatalog: (_account, query) => searchFn(query),
    addToLibrary: (_account, catalogTrackId) =>
      Promise.resolve({ added: true, alreadyPresent: false, catalogTrackId })
  };
}

function makeFakeLlm(
  handler: (req: LlmCompletionRequest, callIndex: number) => LlmCompletionResponse
): { gateway: LlmGateway; calls: LlmCompletionRequest[] } {
  const calls: LlmCompletionRequest[] = [];
  const gateway: LlmGateway = {
    listConfiguredProfiles: () => [
      {
        profileId: 'test',
        provider: 'test-provider',
        modelId: 'test-model',
        label: 'Test Model',
        isLocal: true
      }
    ],
    healthCheck: () =>
      Promise.resolve({ ok: true, provider: 'test-provider', modelId: 'test-model', latencyMs: 1 }),
    completeWithTools: (req) => {
      calls.push(req);
      return Promise.resolve(handler(req, calls.length - 1));
    }
  };
  return { gateway, calls };
}

describe('DefaultTrackResolver 三级控本漏斗', () => {
  let vault: SqliteVaultStore;
  let account: DecryptedPlatformAccount;

  beforeEach(() => {
    vault = new SqliteVaultStore({
      dbPath: ':memory:',
      cipher: new AesGcmSecretCipher(Buffer.from(MASTER_KEY, 'hex'))
    });
    account = makeAccount(vault);
  });

  afterEach(() => {
    vault.close();
  });

  it('L1 缓存命中：零网络检索、零 LLM token', async () => {
    const canonical = vault.upsertCanonicalTrack({
      userId: USER_ID,
      isrc: 'CNZ120300001',
      title: '晴天',
      artist: '周杰伦',
      album: '叶惠美',
      variantKind: 'original'
    });
    vault.linkPlatformItem({
      userId: USER_ID,
      canonicalTrackId: canonical.id,
      platform: 'qishui',
      role: 'source',
      platformTrackId: 'qs-1',
      rawTitle: '晴天',
      rawArtist: '周杰伦',
      syncStatus: 'synced'
    });
    vault.linkPlatformItem({
      userId: USER_ID,
      canonicalTrackId: canonical.id,
      platform: 'apple_music',
      role: 'target',
      platformTrackId: 'am-1001',
      rawTitle: '晴天',
      rawArtist: '周杰伦',
      syncStatus: 'synced'
    });

    const searchSpy = vi.fn(() => Promise.resolve([] as TargetCatalogTrack[]));
    const { gateway, calls } = makeFakeLlm(() => {
      throw new Error('L1 缓存命中绝不应调用 LLM');
    });
    const resolver = new DefaultTrackResolver({ vaultStore: vault, llmGateway: gateway });

    const source: SourceTrackCandidate = {
      platform: 'qishui',
      platformTrackId: 'qs-1',
      title: '晴天',
      artist: '周杰伦',
      album: '叶惠美',
      isrc: 'CNZ120300001',
      durationMs: 269000,
      url: null
    };

    const res = await resolver.resolve(source, makeFakeTarget(searchSpy), account, {
      userId: USER_ID,
      allowAgentFallback: true
    });

    expect(res.kind).toBe('matched');
    expect(res.resolutionStage).toBe('cache');
    expect(res.usage.inputTokens).toBe(0);
    expect(res.usage.outputTokens).toBe(0);
    expect(searchSpy).not.toHaveBeenCalled();
    expect(calls).toHaveLength(0);
  });

  it('L2 ISRC 精准直配：零 LLM token', async () => {
    const { gateway, calls } = makeFakeLlm(() => {
      throw new Error('L2 确定性直配不应调用 LLM');
    });
    const target = makeFakeTarget(() =>
      Promise.resolve([
        {
          platform: 'apple_music',
          catalogTrackId: 'am-2002',
          title: 'Sunny Day (International)',
          artist: 'Jay Chou',
          album: 'Yeh Hui-Mei',
          releaseYear: 2003,
          isrc: 'CNZ120300002',
          url: 'https://music.apple.com/song/2002',
          variantKind: 'original'
        }
      ])
    );

    const resolver = new DefaultTrackResolver({ vaultStore: vault, llmGateway: gateway });
    const res = await resolver.resolve(
      {
        platform: 'qishui',
        platformTrackId: 'qs-2',
        title: '晴天',
        artist: '周杰伦',
        album: '叶惠美',
        isrc: 'cnz120300002',
        durationMs: 269000,
        url: null
      },
      target,
      account,
      { userId: USER_ID, allowAgentFallback: true }
    );

    expect(res.kind).toBe('matched');
    if (res.kind === 'matched') {
      expect(res.resolutionStage).toBe('deterministic');
      expect(res.targetTrack.catalogTrackId).toBe('am-2002');
      expect(res.usage.inputTokens).toBe(0);
      expect(res.usage.outputTokens).toBe(0);
    }
    expect(calls).toHaveLength(0);
  });

  it('L2 标准化曲名与艺人原版直配：主动排除 Live/Cover/Remix 干扰项', async () => {
    const { gateway, calls } = makeFakeLlm(() => {
      throw new Error('L2 确定性直配不应调用 LLM');
    });
    const target = makeFakeTarget(() =>
      Promise.resolve([
        {
          platform: 'apple_music',
          catalogTrackId: 'am-live',
          title: '七里香 (Live)',
          artist: '周杰伦',
          album: '2004 Live',
          releaseYear: 2004,
          isrc: null,
          url: null,
          variantKind: 'live'
        },
        {
          platform: 'apple_music',
          catalogTrackId: 'am-orig',
          title: '七里香',
          artist: '周杰伦',
          album: '七里香',
          releaseYear: 2004,
          isrc: null,
          url: null,
          variantKind: 'original'
        }
      ])
    );

    const resolver = new DefaultTrackResolver({ vaultStore: vault, llmGateway: gateway });
    const res = await resolver.resolve(
      {
        platform: 'qishui',
        platformTrackId: 'qs-3',
        title: '七里香',
        artist: '周杰伦',
        album: '七里香',
        isrc: null,
        durationMs: 299000,
        url: null
      },
      target,
      account,
      { userId: USER_ID, allowAgentFallback: true }
    );

    expect(res.kind).toBe('matched');
    if (res.kind === 'matched') {
      expect(res.resolutionStage).toBe('deterministic');
      expect(res.targetTrack.catalogTrackId).toBe('am-orig');
      expect(res.usage.inputTokens).toBe(0);
    }
    expect(calls).toHaveLength(0);
  });

  it('L3 Agent 多轮工具调用：翻唱/译名归一到目标正版原版且仅暴露只读工具', async () => {
    const { gateway, calls } = makeFakeLlm((_req, idx) => {
      if (idx === 0) {
        return {
          text: '',
          stopReason: 'tool_use',
          toolCalls: [
            {
              id: 't1',
              name: 'search_target_catalog',
              arguments: { query: 'Red Bean Faye Wong' }
            }
          ],
          usage: { modelProvider: 'test-provider', modelId: 'test-model', inputTokens: 80, outputTokens: 20, latencyMs: 10 }
        };
      }
      return {
        text: '',
        stopReason: 'tool_use',
        toolCalls: [
          {
            id: 't2',
            name: 'submit_resolution',
            arguments: {
              outcome: 'matched',
              catalogTrackId: 'am-red-bean',
              canonicalTitle: '红豆',
              canonicalArtist: '王菲',
              canonicalVariantKind: 'original',
              sourceVariantKind: 'cover',
              reason: '源曲目为翻唱版，归一至目标平台王菲正规原版'
            }
          }
        ],
        usage: { modelProvider: 'test-provider', modelId: 'test-model', inputTokens: 120, outputTokens: 35, latencyMs: 15 }
      };
    });

    const target = makeFakeTarget((query) => {
      if (query.includes('Red Bean')) {
        return Promise.resolve([
          {
            platform: 'apple_music',
            catalogTrackId: 'am-red-bean',
            title: '红豆',
            artist: '王菲',
            album: '唱游',
            releaseYear: 1998,
            isrc: 'HKC019800100',
            url: null,
            variantKind: 'original'
          }
        ]);
      }
      return Promise.resolve([]);
    });

    const resolver = new DefaultTrackResolver({ vaultStore: vault, llmGateway: gateway });
    const res = await resolver.resolve(
      {
        platform: 'qishui',
        platformTrackId: 'qs-cover-1',
        title: '红豆 (翻唱版)',
        artist: '某网红翻唱',
        album: null,
        isrc: null,
        durationMs: null,
        url: null
      },
      target,
      account,
      { userId: USER_ID, allowAgentFallback: true }
    );

    expect(calls[0]?.tools?.map((t) => t.name)).toEqual([
      'search_target_catalog',
      'submit_resolution'
    ]);
    expect(res.kind).toBe('matched');
    if (res.kind === 'matched') {
      expect(res.resolutionStage).toBe('agent');
      expect(res.canonical.variantKind).toBe('original');
      expect(res.sourceVariantKind).toBe('cover');
      expect(res.targetTrack.catalogTrackId).toBe('am-red-bean');
      expect(res.usage.inputTokens).toBe(200);
      expect(res.usage.outputTokens).toBe(55);
    }
  });

  it('L3 Agent：官方独立 Live 建档', async () => {
    const { gateway } = makeFakeLlm(() => ({
      text: '',
      stopReason: 'tool_use',
      toolCalls: [
        {
          id: 't1',
          name: 'submit_resolution',
          arguments: {
            outcome: 'matched',
            catalogTrackId: 'am-unplugged',
            canonicalVariantKind: 'live',
            sourceVariantKind: 'live',
            reason: '官方独立发行 MTV Unplugged 现场专辑曲目，无对应录音室原版'
          }
        }
      ],
      usage: { modelProvider: 'test-provider', modelId: 'test-model', inputTokens: 90, outputTokens: 25, latencyMs: 12 }
    }));

    const target = makeFakeTarget(() =>
      Promise.resolve([
        {
          platform: 'apple_music',
          catalogTrackId: 'am-unplugged',
          title: 'Hotel California (Live on MTV)',
          artist: 'Eagles',
          album: 'Hell Freezes Over',
          releaseYear: 1994,
          isrc: null,
          url: null,
          variantKind: 'live'
        }
      ])
    );

    const resolver = new DefaultTrackResolver({ vaultStore: vault, llmGateway: gateway });
    const res = await resolver.resolve(
      {
        platform: 'netease',
        platformTrackId: 'ne-live-1',
        title: 'Hotel California (Live on MTV)',
        artist: 'Eagles',
        album: 'Hell Freezes Over',
        isrc: null,
        durationMs: null,
        url: null
      },
      target,
      account,
      { userId: USER_ID, allowAgentFallback: true }
    );

    expect(res.kind).toBe('matched');
    if (res.kind === 'matched') {
      expect(res.canonical.variantKind).toBe('live');
      expect(res.sourceVariantKind).toBe('live');
    }
  });

  it('L3 Agent：目标无版权返回 unavailable，超轮次上限安全降级', async () => {
    const { gateway: unavailLlm } = makeFakeLlm(() => ({
      text: '',
      stopReason: 'tool_use',
      toolCalls: [
        {
          id: 't1',
          name: 'submit_resolution',
          arguments: {
            outcome: 'unavailable',
            reason: '目标平台无此曲目正版版权'
          }
        }
      ],
      usage: { modelProvider: 'test-provider', modelId: 'test-model', inputTokens: 50, outputTokens: 12, latencyMs: 8 }
    }));

    const resolver1 = new DefaultTrackResolver({ vaultStore: vault, llmGateway: unavailLlm });
    const res1 = await resolver1.resolve(
      {
        platform: 'qq',
        platformTrackId: 'qq-unavail',
        title: '神秘小众曲目',
        artist: '未知艺人',
        album: null,
        isrc: null,
        durationMs: null,
        url: null
      },
      makeFakeTarget(() => Promise.resolve([])),
      account,
      { userId: USER_ID, allowAgentFallback: true }
    );
    expect(res1.kind).toBe('unavailable');
    expect(res1.resolutionStage).toBe('agent');
    expect(res1.reason).toContain('版权');

    // 超轮次上限
    const { gateway: loopLlm } = makeFakeLlm((_req, idx) => ({
      text: '',
      stopReason: 'tool_use',
      toolCalls: [
        {
          id: `search-${idx}`,
          name: 'search_target_catalog',
          arguments: { query: `attempt-${idx}` }
        }
      ],
      usage: { modelProvider: 'test-provider', modelId: 'test-model', inputTokens: 30, outputTokens: 10, latencyMs: 5 }
    }));
    const resolver2 = new DefaultTrackResolver({
      vaultStore: vault,
      llmGateway: loopLlm,
      defaultMaxAgentTurns: 2
    });
    const res2 = await resolver2.resolve(
      {
        platform: 'qq',
        platformTrackId: 'qq-loop',
        title: '一直循环',
        artist: '测试艺人',
        album: null,
        isrc: null,
        durationMs: null,
        url: null
      },
      makeFakeTarget(() => Promise.resolve([])),
      account,
      { userId: USER_ID, allowAgentFallback: true }
    );
    expect(res2.kind).toBe('unavailable');
    expect(res2.resolutionStage).toBe('agent');
    expect(res2.reason).toContain('最大轮次上限');
    expect(res2.usage.inputTokens).toBe(60);
  });

  it('回归：规范化区分正文词与版本标签、支持全角/繁体且 hasVariantNoise 无状态', () => {
    expect(detectVariantKind('Live and Let Die')).toBe('original');
    expect(detectVariantKind('Cover Me')).toBe('original');
    expect(detectVariantKind('晴天 (Ｌｉｖｅ)')).toBe('live');
    expect(detectVariantKind('晴天（ＤＪ版）')).toBe('remix');
    expect(detectVariantKind('红豆 現場版')).toBe('live');
    expect(detectVariantKind('红豆 [Cover]')).toBe('cover');
    expect(detectVariantKind('晴天 伴奏')).toBe('instrumental');

    expect([
      hasVariantNoise('Track (Remastered)'),
      hasVariantNoise('Track (Remastered)'),
      hasVariantNoise('Track (Remastered)'),
      hasVariantNoise('Track (Remastered)')
    ]).toEqual([true, true, true, true]);
  });

  it('同版优先：ISRC 命中官方 Live 且目标库同时存在原版时，L2 直接命中官方 Live（0 LLM token）', async () => {
    const { gateway, calls } = makeFakeLlm(() => {
      throw new Error('同版优先 ISRC 命中正式 Live 时不应调用 LLM');
    });

    const resolver = new DefaultTrackResolver({ vaultStore: vault, llmGateway: gateway });
    const res = await resolver.resolve(
      {
        platform: 'qishui',
        platformTrackId: 'qs-live-isrc',
        title: '七里香 (Live)',
        artist: '周杰伦',
        album: '2004 Live',
        isrc: 'TWK970400101',
        durationMs: null,
        url: null,
        hintVariantKind: 'live'
      },
      makeFakeTarget(() =>
        Promise.resolve([
          {
            platform: 'apple_music',
            catalogTrackId: 'am-orig',
            title: '七里香',
            artist: '周杰伦',
            album: '七里香',
            releaseYear: 2004,
            isrc: 'TWK970400100',
            url: null,
            variantKind: 'original'
          },
          {
            platform: 'apple_music',
            catalogTrackId: 'am-live',
            title: '七里香 (Live)',
            artist: '周杰伦',
            album: '2004 Live',
            releaseYear: 2004,
            isrc: 'TWK970400101',
            url: null,
            variantKind: 'live'
          }
        ])
      ),
      account,
      { userId: USER_ID, allowAgentFallback: true }
    );

    expect(calls).toHaveLength(0);
    expect(res.kind).toBe('matched');
    if (res.kind === 'matched') {
      expect(res.resolutionStage).toBe('deterministic');
      expect(res.targetTrack.catalogTrackId).toBe('am-live');
      expect(res.canonical.variantKind).toBe('live');
      expect(res.sourceVariantKind).toBe('live');
      expect(res.usage.inputTokens).toBe(0);
      expect(res.usage.outputTokens).toBe(0);
    }
  });

  it('同版优先：无 ISRC 时标准化曲名+艺人+同版型唯一精确直配官方 Live 与正式翻唱（0 LLM token）', async () => {
    const { gateway, calls } = makeFakeLlm(() => {
      throw new Error('目标库存在唯一同款正式版本时不应调用 LLM');
    });

    const resolver = new DefaultTrackResolver({ vaultStore: vault, llmGateway: gateway });

    // 官方 Live 同版命中，不被强替为原版
    const liveRes = await resolver.resolve(
      {
        platform: 'netease',
        platformTrackId: 'ne-live-no-isrc',
        title: '七里香 (Live)',
        artist: '周杰伦',
        album: '2004 Live',
        isrc: null,
        durationMs: null,
        url: null
      },
      makeFakeTarget(() =>
        Promise.resolve([
          {
            platform: 'apple_music',
            catalogTrackId: 'am-orig',
            title: '七里香',
            artist: '周杰伦',
            album: '七里香',
            releaseYear: 2004,
            isrc: null,
            url: null,
            variantKind: 'original'
          },
          {
            platform: 'apple_music',
            catalogTrackId: 'am-live',
            title: '七里香 (Live)',
            artist: '周杰伦',
            album: '2004 Live',
            releaseYear: 2004,
            isrc: null,
            url: null,
            variantKind: 'live'
          }
        ])
      ),
      account,
      { userId: USER_ID, allowAgentFallback: true }
    );

    expect(liveRes.kind).toBe('matched');
    if (liveRes.kind === 'matched') {
      expect(liveRes.resolutionStage).toBe('deterministic');
      expect(liveRes.targetTrack.catalogTrackId).toBe('am-live');
      expect(liveRes.canonical.variantKind).toBe('live');
      expect(liveRes.sourceVariantKind).toBe('live');
      expect(liveRes.usage.inputTokens).toBe(0);
    }

    // 正式翻唱同版命中，不被强替为原版
    const coverRes = await resolver.resolve(
      {
        platform: 'qishui',
        platformTrackId: 'qs-cover-no-isrc',
        title: '红豆 (Cover)',
        artist: '某正式翻唱歌手',
        album: null,
        isrc: null,
        durationMs: null,
        url: null
      },
      makeFakeTarget(() =>
        Promise.resolve([
          {
            platform: 'apple_music',
            catalogTrackId: 'am-orig',
            title: '红豆',
            artist: '王菲',
            album: '唱游',
            releaseYear: 1998,
            isrc: null,
            url: null,
            variantKind: 'original'
          },
          {
            platform: 'apple_music',
            catalogTrackId: 'am-cover',
            title: '红豆 (Cover)',
            artist: '某正式翻唱歌手',
            album: null,
            releaseYear: 2022,
            isrc: null,
            url: null,
            variantKind: 'cover'
          }
        ])
      ),
      account,
      { userId: USER_ID, allowAgentFallback: true }
    );

    expect(coverRes.kind).toBe('matched');
    if (coverRes.kind === 'matched') {
      expect(coverRes.resolutionStage).toBe('deterministic');
      expect(coverRes.targetTrack.catalogTrackId).toBe('am-cover');
      expect(coverRes.canonical.variantKind).toBe('cover');
      expect(coverRes.sourceVariantKind).toBe('cover');
      expect(coverRes.usage.inputTokens).toBe(0);
    }

    expect(calls).toHaveLength(0);
  });

  it('原版回退：目标库无同款 Live 或源为抖音非官方剪辑时交由 L3 Agent 回退原版，且 Prompt 包含同版优先与原版回退规则', async () => {
    const { gateway, calls } = makeFakeLlm((_req, idx) => ({
      text: '',
      stopReason: 'tool_use',
      toolCalls: [
        {
          id: `t-fallback-${idx}`,
          name: 'submit_resolution',
          arguments: {
            outcome: 'matched',
            catalogTrackId: 'am-orig',
            canonicalVariantKind: 'original',
            reason: '目标库无同款版本或源为非官方剪辑，优雅回退到正式原版'
          }
        }
      ],
      usage: { modelProvider: 'test-provider', modelId: 'test-model', inputTokens: 40, outputTokens: 15, latencyMs: 5 }
    }));

    const resolver = new DefaultTrackResolver({ vaultStore: vault, llmGateway: gateway });

    // 场景 A：目标库仅有原版，无同款官方 Live
    const missingLiveRes = await resolver.resolve(
      {
        platform: 'netease',
        platformTrackId: 'ne-live-fallback',
        title: '七里香 (Live)',
        artist: '周杰伦',
        album: null,
        isrc: null,
        durationMs: null,
        url: null
      },
      makeFakeTarget(() =>
        Promise.resolve([
          {
            platform: 'apple_music',
            catalogTrackId: 'am-orig',
            title: '七里香',
            artist: '周杰伦',
            album: '七里香',
            releaseYear: 2004,
            isrc: null,
            url: null,
            variantKind: 'original'
          }
        ])
      ),
      account,
      { userId: USER_ID, allowAgentFallback: true }
    );

    expect(missingLiveRes.kind).toBe('matched');
    if (missingLiveRes.kind === 'matched') {
      expect(missingLiveRes.resolutionStage).toBe('agent');
      expect(missingLiveRes.targetTrack.catalogTrackId).toBe('am-orig');
      expect(missingLiveRes.canonical.variantKind).toBe('original');
      expect(missingLiveRes.sourceVariantKind).toBe('live');
    }

    // 场景 B：源为抖音非官方 DJ 慢摇剪辑（unofficial_clip），即使带相同 ISRC 也交由 L3 回退
    const clipRes = await resolver.resolve(
      {
        platform: 'qishui',
        platformTrackId: 'qs-unofficial-clip',
        title: '七里香 (抖音DJ慢摇剪辑)',
        artist: '周杰伦',
        album: null,
        isrc: 'TWK970400100',
        durationMs: null,
        url: null,
        hintVariantKind: 'unofficial_clip'
      },
      makeFakeTarget(() =>
        Promise.resolve([
          {
            platform: 'apple_music',
            catalogTrackId: 'am-orig',
            title: '七里香',
            artist: '周杰伦',
            album: '七里香',
            releaseYear: 2004,
            isrc: 'TWK970400100',
            url: null,
            variantKind: 'original'
          }
        ])
      ),
      account,
      { userId: USER_ID, allowAgentFallback: true }
    );

    expect(clipRes.kind).toBe('matched');
    if (clipRes.kind === 'matched') {
      expect(clipRes.resolutionStage).toBe('agent');
      expect(clipRes.targetTrack.catalogTrackId).toBe('am-orig');
      expect(clipRes.canonical.variantKind).toBe('original');
      expect(clipRes.sourceVariantKind).toBe('unofficial_clip');
    }

    expect(calls).toHaveLength(2);
    const systemPrompt = calls[0]?.messages.find((m) => m.role === 'system')?.content ?? '';
    expect(systemPrompt).toContain('同版优先');
    expect(systemPrompt).toContain('Exact-Variant First');
    expect(systemPrompt).toContain('原版回退');
    expect(systemPrompt).toContain('Canonical Fallback');
    expect(systemPrompt).toContain('unofficial_clip');
    expect(systemPrompt).not.toContain('默认优先归一到目标平台的正规原版');
  });

  it('回归：Agent 省略 canonicalVariantKind 保留候选变体、强制使用目录真实 ISRC、且异常消息脱敏', async () => {
    const { gateway } = makeFakeLlm((req, idx) => {
      if (idx === 0) {
        return {
          text: '',
          stopReason: 'tool_use',
          toolCalls: [
            {
              id: 't-search-fail',
              name: 'search_target_catalog',
              arguments: { query: 'broken query' }
            }
          ],
          usage: { modelProvider: 'test-provider', modelId: 'test-model', inputTokens: 30, outputTokens: 10, latencyMs: 5 }
        };
      }
      // 断言上一步检索错误没有泄露 token 到 LLM 上下文
      expect(JSON.stringify(req.messages)).not.toContain('SUPER-SECRET-TOKEN');
      return {
        text: '',
        stopReason: 'tool_use',
        toolCalls: [
          {
            id: 't-submit',
            name: 'submit_resolution',
            arguments: {
              outcome: 'matched',
              catalogTrackId: 'am-live-real',
              canonicalIsrc: 'ZZZ999999999',
              reason: '独立官方 Live'
            }
          }
        ],
        usage: { modelProvider: 'test-provider', modelId: 'test-model', inputTokens: 40, outputTokens: 12, latencyMs: 5 }
      };
    });

    const resolver = new DefaultTrackResolver({ vaultStore: vault, llmGateway: gateway });
    const res = await resolver.resolve(
      {
        platform: 'netease',
        platformTrackId: 'ne-live-isrc',
        title: 'Hotel California (Live)',
        artist: 'Eagles',
        album: null,
        isrc: null,
        durationMs: null,
        url: null
      },
      makeFakeTarget((query) => {
        if (query === 'broken query') {
          return Promise.reject(new Error('upstream failed token=SUPER-SECRET-TOKEN'));
        }
        return Promise.resolve([
          {
            platform: 'apple_music',
            catalogTrackId: 'am-live-real',
            title: 'Hotel California (Live)',
            artist: 'Eagles',
            album: 'Hell Freezes Over',
            releaseYear: 1994,
            isrc: 'USEE19400001',
            url: null,
            variantKind: 'live'
          }
        ]);
      }),
      account,
      { userId: USER_ID, allowAgentFallback: true }
    );

    expect(res.kind).toBe('matched');
    if (res.kind === 'matched') {
      expect(res.canonical.variantKind).toBe('live');
      expect(res.canonical.isrc).toBe('USEE19400001');
    }
  });

  it('二轮回归：Agent 捏造未经目录/来源验证的 ISRC 必须被忽略', async () => {
    const { gateway } = makeFakeLlm(() => ({
      text: '',
      stopReason: 'tool_use',
      toolCalls: [
        {
          id: 't-forge-isrc',
          name: 'submit_resolution',
          arguments: {
            outcome: 'matched',
            catalogTrackId: 'am-no-isrc',
            canonicalIsrc: 'USZZZ9999999',
            reason: '无 ISRC 候选'
          }
        }
      ],
      usage: { modelProvider: 'openai', modelId: 'gpt-4o-mini', inputTokens: 30, outputTokens: 10, latencyMs: 5 }
    }));

    const resolver = new DefaultTrackResolver({ vaultStore: vault, llmGateway: gateway });
    const res = await resolver.resolve(
      {
        platform: 'qishui',
        platformTrackId: 'qs-no-isrc-agent',
        title: '无ISRC变体 (Live)',
        artist: '歌手A',
        album: null,
        isrc: null,
        durationMs: null,
        url: null
      },
      makeFakeTarget(() =>
        Promise.resolve([
          {
            platform: 'apple_music',
            catalogTrackId: 'am-no-isrc',
            title: '无ISRC变体 (Live)',
            artist: '歌手A',
            album: null,
            releaseYear: 2024,
            isrc: null,
            url: null,
            variantKind: 'live'
          }
        ])
      ),
      account,
      { userId: USER_ID, allowAgentFallback: true }
    );

    expect(res.kind).toBe('matched');
    if (res.kind === 'matched') {
      expect(res.canonical.isrc).toBeNull();
    }
  });

  it('二轮回归：L2 ISRC 命中变体时不受无关艺人原版干扰；识别 Radio Edit / Clip / Live 版', async () => {
    expect(detectVariantKind('Song - Radio Edit')).toBe('remix');
    expect(detectVariantKind('Song - Clip')).toBe('unofficial_clip');
    expect(detectVariantKind('Song - Live 版')).toBe('live');
    expect(detectVariantKind('Live and Let Die')).toBe('original');
    expect(detectVariantKind('Cover Me')).toBe('original');
    expect(detectVariantKind('Not Now John', 'The Final Cut')).toBe('original');
    expect(detectVariantKind('First Cut')).toBe('original');
    expect(detectVariantKind('Song (Cut)')).toBe('unofficial_clip');
    expect(detectVariantKind('Song - Short Cut')).toBe('unofficial_clip');

    const { gateway, calls } = makeFakeLlm(() => {
      throw new Error('无关艺人原版不应触发 L3 Agent');
    });
    const resolver = new DefaultTrackResolver({ vaultStore: vault, llmGateway: gateway });
    const finalCutRes = await resolver.resolve(
      {
        platform: 'qishui',
        platformTrackId: 'qs-final-cut',
        title: 'Not Now John',
        artist: 'Pink Floyd',
        album: 'The Final Cut',
        isrc: null,
        durationMs: null,
        url: null
      },
      makeFakeTarget(() =>
        Promise.resolve([
          {
            platform: 'apple_music',
            catalogTrackId: 'am-not-now-john',
            title: 'Not Now John',
            artist: 'Pink Floyd',
            album: 'The Final Cut',
            releaseYear: 1983,
            isrc: null,
            url: null,
            variantKind: 'original'
          }
        ])
      ),
      account,
      { userId: USER_ID, allowAgentFallback: false }
    );
    expect(finalCutRes.kind).toBe('matched');
    if (finalCutRes.kind === 'matched') {
      expect(finalCutRes.resolutionStage).toBe('deterministic');
      expect(finalCutRes.targetTrack.catalogTrackId).toBe('am-not-now-john');
    }

    const res = await resolver.resolve(
      {
        platform: 'qishui',
        platformTrackId: 'qs-isrc-live',
        title: 'A (Live)',
        artist: 'Artist A',
        album: null,
        isrc: 'USAAA2400001',
        durationMs: null,
        url: null
      },
      makeFakeTarget(() =>
        Promise.resolve([
          {
            platform: 'apple_music',
            catalogTrackId: 'am-a-live',
            title: 'A (Live)',
            artist: 'Artist A',
            album: null,
            releaseYear: 2024,
            isrc: 'USAAA2400001',
            url: null,
            variantKind: 'live'
          },
          {
            platform: 'apple_music',
            catalogTrackId: 'am-unrelated-b',
            title: 'B',
            artist: 'Artist B',
            album: null,
            releaseYear: 2024,
            isrc: 'USBBB2400002',
            url: null,
            variantKind: 'original'
          }
        ])
      ),
      account,
      { userId: USER_ID, allowAgentFallback: true }
    );

    expect(calls).toHaveLength(0);
    expect(res.kind).toBe('matched');
    if (res.kind === 'matched') {
      expect(res.resolutionStage).toBe('deterministic');
      expect(res.targetTrack.catalogTrackId).toBe('am-a-live');
    }
  });

  it('回归：L3 检索期间抛出 AuthExpiredError 保留已累计模型用量', async () => {
    const { gateway } = makeFakeLlm(() => ({
      text: '',
      stopReason: 'tool_use',
      toolCalls: [
        {
          id: 't-search-exp',
          name: 'search_target_catalog',
          arguments: { query: 'retry query' }
        }
      ],
      usage: { modelProvider: 'openai', modelId: 'gpt-4o-mini', inputTokens: 88, outputTokens: 22, latencyMs: 10 }
    }));

    const resolver = new DefaultTrackResolver({ vaultStore: vault, llmGateway: gateway });
    await expect(
      resolver.resolve(
        {
          platform: 'qishui',
          platformTrackId: 'qs-l3-exp',
          title: '需要 L3 的歌',
          artist: '歌手',
          album: null,
          isrc: null,
          durationMs: null,
          url: null
        },
        makeFakeTarget((query) => {
          if (query === 'retry query') {
            return Promise.reject(new AuthExpiredError('apple_music', 'token=LEAKED'));
          }
          return Promise.resolve([]);
        }),
        account,
        { userId: USER_ID, allowAgentFallback: true }
      )
    ).rejects.toMatchObject({
      name: ResolverAuthExpiredError.name,
      resolutionStage: 'agent',
      usage: {
        modelProvider: 'openai',
        modelId: 'gpt-4o-mini',
        inputTokens: 88,
        outputTokens: 22
      }
    });
  });

  it('P1-1 回归：同 ISRC 多候选时按同版筛选（原版排在同码 Live 前仍命中 Live；仅原版无同码 Live 交由 L3）', async () => {
    // 场景 1：原版与 Live 同 ISRC 且原版排在前面 -> L2 选中同码 Live（0 LLM token）
    const { gateway: noCallLlm, calls: noCalls } = makeFakeLlm(() => {
      throw new Error('同码存在唯一同版 Live 时不应调用 LLM');
    });
    const resolverNoCall = new DefaultTrackResolver({ vaultStore: vault, llmGateway: noCallLlm });
    const sameIsrcLiveRes = await resolverNoCall.resolve(
      {
        platform: 'qishui',
        platformTrackId: 'qs-same-isrc-live',
        title: '七里香 (Live)',
        artist: '周杰伦',
        album: '2004 Live',
        isrc: 'TWK970400100',
        durationMs: null,
        url: null
      },
      makeFakeTarget(() =>
        Promise.resolve([
          {
            platform: 'apple_music',
            catalogTrackId: 'am-orig-same-isrc',
            title: '七里香',
            artist: '周杰伦',
            album: '七里香',
            releaseYear: 2004,
            isrc: 'TWK970400100',
            url: null,
            variantKind: 'original'
          },
          {
            platform: 'apple_music',
            catalogTrackId: 'am-live-same-isrc',
            title: '七里香 (Live)',
            artist: '周杰伦',
            album: '2004 Live',
            releaseYear: 2004,
            isrc: 'TWK970400100',
            url: null,
            variantKind: 'live'
          }
        ])
      ),
      account,
      { userId: USER_ID, allowAgentFallback: true }
    );

    expect(noCalls).toHaveLength(0);
    expect(sameIsrcLiveRes.kind).toBe('matched');
    if (sameIsrcLiveRes.kind === 'matched') {
      expect(sameIsrcLiveRes.resolutionStage).toBe('deterministic');
      expect(sameIsrcLiveRes.targetTrack.catalogTrackId).toBe('am-live-same-isrc');
      expect(sameIsrcLiveRes.canonical.variantKind).toBe('live');
      expect(sameIsrcLiveRes.sourceVariantKind).toBe('live');
      expect(sameIsrcLiveRes.usage.inputTokens).toBe(0);
    }

    // 场景 2：Live 与原版同 ISRC 但目录里只有原版（无同码 Live）-> 交由 L3 Agent 裁决
    const { gateway: fallbackLlm, calls: fallbackCalls } = makeFakeLlm(() => ({
      text: '',
      stopReason: 'tool_use',
      toolCalls: [
        {
          id: 't-isrc-mismatch-variant',
          name: 'submit_resolution',
          arguments: {
            outcome: 'matched',
            catalogTrackId: 'am-orig-only',
            canonicalVariantKind: 'original',
            sourceVariantKind: 'live',
            reason: '同码目录仅存在原版，经 Agent 裁决回退原版'
          }
        }
      ],
      usage: { modelProvider: 'test-provider', modelId: 'test-model', inputTokens: 35, outputTokens: 12, latencyMs: 5 }
    }));
    const resolverFallback = new DefaultTrackResolver({ vaultStore: vault, llmGateway: fallbackLlm });
    const onlyOrigRes = await resolverFallback.resolve(
      {
        platform: 'qishui',
        platformTrackId: 'qs-same-isrc-only-orig',
        title: '七里香 (Live)',
        artist: '周杰伦',
        album: '2004 Live',
        isrc: 'TWK970400100',
        durationMs: null,
        url: null
      },
      makeFakeTarget(() =>
        Promise.resolve([
          {
            platform: 'apple_music',
            catalogTrackId: 'am-orig-only',
            title: '七里香',
            artist: '周杰伦',
            album: '七里香',
            releaseYear: 2004,
            isrc: 'TWK970400100',
            url: null,
            variantKind: 'original'
          }
        ])
      ),
      account,
      { userId: USER_ID, allowAgentFallback: true }
    );

    expect(fallbackCalls).toHaveLength(1);
    expect(onlyOrigRes.kind).toBe('matched');
    if (onlyOrigRes.kind === 'matched') {
      expect(onlyOrigRes.resolutionStage).toBe('agent');
      expect(onlyOrigRes.targetTrack.catalogTrackId).toBe('am-orig-only');
      expect(onlyOrigRes.sourceVariantKind).toBe('live');
    }
  });

  it('P1-2 回归：无 hintVariantKind 时非官方剪辑/抖音变体特征优先于 remix/cover/live 并一律走 L3 原版回退', async () => {
    expect(detectVariantKind('七里香 (抖音DJ慢摇剪辑)')).toBe('unofficial_clip');
    expect(detectVariantKind('七里香 (抖音加速版剪辑)')).toBe('unofficial_clip');
    expect(detectVariantKind('七里香 (快手片段)')).toBe('unofficial_clip');
    expect(detectVariantKind('七里香 (慢速版)')).toBe('unofficial_clip');
    expect(detectVariantKind('七里香 (DJ慢摇)')).toBe('unofficial_clip');
    expect(detectVariantKind('Song (Sped Up)')).toBe('unofficial_clip');
    expect(detectVariantKind('Song (Slowed + Reverb)')).toBe('unofficial_clip');
    expect(detectVariantKind('Song (Nightcore)')).toBe('unofficial_clip');
    expect(detectVariantKind('Song (TikTok Remix)')).toBe('unofficial_clip');
    expect(detectVariantKind('Song (0.8x)')).toBe('unofficial_clip');
    expect(detectVariantKind('Song (1.2x)')).toBe('unofficial_clip');

    const { gateway, calls } = makeFakeLlm((_req, idx) => ({
      text: '',
      stopReason: 'tool_use',
      toolCalls: [
        {
          id: `t-clip-fallback-${idx}`,
          name: 'submit_resolution',
          arguments: {
            outcome: 'matched',
            catalogTrackId: 'am-orig',
            canonicalVariantKind: 'original',
            reason: '非官方剪辑经 L3 Agent 回退到正式原版'
          }
        }
      ],
      usage: { modelProvider: 'test-provider', modelId: 'test-model', inputTokens: 30, outputTokens: 10, latencyMs: 4 }
    }));

    const resolver = new DefaultTrackResolver({ vaultStore: vault, llmGateway: gateway });

    // 无 hint：抖音DJ慢摇剪辑，即使误标原版 ISRC 也走 L3
    const djClipRes = await resolver.resolve(
      {
        platform: 'qishui',
        platformTrackId: 'qs-no-hint-dj-clip',
        title: '七里香 (抖音DJ慢摇剪辑)',
        artist: '周杰伦',
        album: null,
        isrc: 'TWK970400100',
        durationMs: null,
        url: null
      },
      makeFakeTarget(() =>
        Promise.resolve([
          {
            platform: 'apple_music',
            catalogTrackId: 'am-orig',
            title: '七里香',
            artist: '周杰伦',
            album: '七里香',
            releaseYear: 2004,
            isrc: 'TWK970400100',
            url: null,
            variantKind: 'original'
          }
        ])
      ),
      account,
      { userId: USER_ID, allowAgentFallback: true }
    );

    expect(djClipRes.kind).toBe('matched');
    if (djClipRes.kind === 'matched') {
      expect(djClipRes.resolutionStage).toBe('agent');
      expect(djClipRes.sourceVariantKind).toBe('unofficial_clip');
      expect(djClipRes.targetTrack.catalogTrackId).toBe('am-orig');
      expect(djClipRes.canonical.variantKind).toBe('original');
    }

    // 无 hint：抖音加速版剪辑，即使目录里存在同名剪辑也绝不在 L2 直配
    const spedClipRes = await resolver.resolve(
      {
        platform: 'qishui',
        platformTrackId: 'qs-no-hint-sped-clip',
        title: '七里香 (抖音加速版剪辑)',
        artist: '周杰伦',
        album: null,
        isrc: null,
        durationMs: null,
        url: null
      },
      makeFakeTarget(() =>
        Promise.resolve([
          {
            platform: 'apple_music',
            catalogTrackId: 'am-same-clip',
            title: '七里香 (抖音加速版剪辑)',
            artist: '周杰伦',
            album: null,
            releaseYear: 2025,
            isrc: null,
            url: null,
            variantKind: 'unofficial_clip'
          },
          {
            platform: 'apple_music',
            catalogTrackId: 'am-orig',
            title: '七里香',
            artist: '周杰伦',
            album: '七里香',
            releaseYear: 2004,
            isrc: null,
            url: null,
            variantKind: 'original'
          }
        ])
      ),
      account,
      { userId: USER_ID, allowAgentFallback: true }
    );

    expect(spedClipRes.kind).toBe('matched');
    if (spedClipRes.kind === 'matched') {
      expect(spedClipRes.resolutionStage).toBe('agent');
      expect(spedClipRes.sourceVariantKind).toBe('unofficial_clip');
      expect(spedClipRes.targetTrack.catalogTrackId).toBe('am-orig');
      expect(spedClipRes.canonical.variantKind).toBe('original');
    }

    expect(calls).toHaveLength(2);
  });
});
