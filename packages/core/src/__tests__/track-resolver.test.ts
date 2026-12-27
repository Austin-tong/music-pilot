import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AesGcmSecretCipher,
  DefaultTrackResolver,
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
});
