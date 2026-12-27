import { describe, expect, it } from 'vitest';
import type {
  LlmCompletionRequest,
  LlmCompletionResponse,
  LlmGateway,
  LlmModelProfile
} from '../index.js';

describe('LlmGateway Seam (Provider 无关契约)', () => {
  it('不依赖 @earendil-works/pi-ai 即可实现并调用 LlmGateway', async () => {
    const profile: LlmModelProfile = {
      profileId: 'local-default',
      provider: 'ollama',
      modelId: 'qwen2.5:7b',
      label: 'Local Qwen',
      isLocal: true,
      baseUrl: 'http://127.0.0.1:11434/v1'
    };

    const fakeGateway: LlmGateway = {
      listConfiguredProfiles: () => [profile],
      healthCheck: () =>
        Promise.resolve({
          ok: true,
          provider: profile.provider,
          modelId: profile.modelId,
          latencyMs: 5
        }),
      completeWithTools: (
        _request: LlmCompletionRequest
      ): Promise<LlmCompletionResponse> =>
        Promise.resolve({
          text: 'matched',
          toolCalls: [
            {
              id: 'call-1',
              name: 'search_catalog',
              arguments: { query: '晴天 周杰伦' }
            }
          ],
          stopReason: 'tool_use',
          usage: {
            modelProvider: profile.provider,
            modelId: profile.modelId,
            inputTokens: 42,
            outputTokens: 18,
            latencyMs: 120
          }
        })
    };

    expect(fakeGateway.listConfiguredProfiles()).toHaveLength(1);
    const health = await fakeGateway.healthCheck('local-default');
    expect(health.ok).toBe(true);

    const res = await fakeGateway.completeWithTools({
      messages: [{ role: 'user', content: 'Match track' }],
      tools: [
        {
          name: 'search_catalog',
          description: 'Search target catalog',
          parameters: { type: 'object', properties: { query: { type: 'string' } } }
        }
      ]
    });
    expect(res.stopReason).toBe('tool_use');
    expect(res.usage.inputTokens).toBe(42);
  });
});
