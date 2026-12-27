import type { AssistantMessage } from '@earendil-works/pi-ai';
import { describe, expect, it, vi } from 'vitest';
import { PiAiLlmGateway, ValidationError, type PiAiExecutorInput } from '../index.js';

function makeAssistantMessage(overrides: Partial<AssistantMessage> = {}): AssistantMessage {
  return {
    role: 'assistant',
    content: [{ type: 'text', text: 'OK' }],
    api: 'openai-completions',
    provider: 'ollama',
    model: 'qwen2.5:7b',
    usage: {
      input: 12,
      output: 5,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 17,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
    },
    stopReason: 'stop',
    timestamp: Date.now(),
    ...overrides
  };
}

describe('PiAiLlmGateway', () => {
  it('支持多档案配置并隐藏敏感 apiKey', () => {
    const gateway = new PiAiLlmGateway({
      profiles: [
        {
          profileId: 'local-ollama',
          provider: 'ollama',
          modelId: 'qwen2.5:7b',
          label: 'Local Ollama',
          isLocal: true,
          baseUrl: 'http://127.0.0.1:11434/v1'
        },
        {
          profileId: 'cloud-openai',
          provider: 'openai',
          modelId: 'gpt-4o-mini',
          label: 'OpenAI Mini',
          isLocal: false,
          apiKey: 'sk-secret-must-not-leak'
        }
      ],
      defaultProfileId: 'local-ollama',
      executor: () => Promise.resolve(makeAssistantMessage())
    });

    const profiles = gateway.listConfiguredProfiles();
    expect(profiles).toHaveLength(2);
    expect(JSON.stringify(profiles)).not.toContain('sk-secret-must-not-leak');
    expect(profiles[0]).toMatchObject({
      profileId: 'local-ollama',
      provider: 'ollama',
      modelId: 'qwen2.5:7b',
      isLocal: true,
      baseUrl: 'http://127.0.0.1:11434/v1'
    });
    expect(profiles[1]).toMatchObject({
      profileId: 'cloud-openai',
      provider: 'openai',
      modelId: 'gpt-4o-mini',
      isLocal: false
    });
  });

  it('正确映射工具调用与规范化 UsageMetrics（本地 OpenAI-compatible 与云端 Provider）', async () => {
    const seen: PiAiExecutorInput[] = [];
    const executor = vi.fn((input: PiAiExecutorInput) => {
      seen.push(input);
      return Promise.resolve(
        makeAssistantMessage({
          provider: input.model.provider,
          model: input.model.id,
          content: [
            { type: 'text', text: 'searching...' },
            {
              type: 'toolCall',
              id: 'call_1',
              name: 'search_target_catalog',
              arguments: { query: '晴天 周杰伦' }
            }
          ],
          stopReason: 'toolUse',
          usage: {
            input: 120,
            output: 34,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 154,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
          }
        })
      );
    });

    const gateway = new PiAiLlmGateway({
      profiles: [
        {
          profileId: 'local',
          provider: 'ollama',
          modelId: 'qwen2.5:7b',
          label: 'Local Qwen',
          isLocal: true,
          baseUrl: 'http://127.0.0.1:11434/v1'
        },
        {
          profileId: 'cloud',
          provider: 'anthropic',
          modelId: 'claude-sonnet-4-20250514',
          label: 'Claude Sonnet',
          isLocal: false,
          apiKey: 'sk-ant-test'
        }
      ],
      executor
    });

    const localRes = await gateway.completeWithTools({
      profileId: 'local',
      messages: [
        { role: 'system', content: 'You are a track resolver.' },
        { role: 'user', content: 'Match track' }
      ],
      tools: [
        {
          name: 'search_target_catalog',
          description: 'search',
          parameters: { type: 'object', properties: { query: { type: 'string' } } }
        }
      ],
      temperature: 0
    });

    expect(localRes.stopReason).toBe('tool_use');
    expect(localRes.text).toBe('searching...');
    expect(localRes.toolCalls).toEqual([
      { id: 'call_1', name: 'search_target_catalog', arguments: { query: '晴天 周杰伦' } }
    ]);
    expect(localRes.usage).toMatchObject({
      modelProvider: 'ollama',
      modelId: 'qwen2.5:7b',
      inputTokens: 120,
      outputTokens: 34
    });
    expect(localRes.usage.latencyMs).toBeGreaterThanOrEqual(0);
    expect(seen[0]?.model.api).toBe('openai-completions');
    expect(seen[0]?.apiKey).toBe('local-no-key');
    expect(seen[0]?.context.systemPrompt).toBe('You are a track resolver.');

    const cloudRes = await gateway.completeWithTools({
      profileId: 'cloud',
      messages: [{ role: 'user', content: 'ping' }]
    });
    expect(cloudRes.usage.modelProvider).toBe('anthropic');
    expect(seen[1]?.apiKey).toBe('sk-ant-test');
  });

  it('healthCheck 在模型正常与异常时返回结构化结果且不抛出', async () => {
    const okGateway = new PiAiLlmGateway({
      profiles: [
        {
          profileId: 'local',
          provider: 'ollama',
          modelId: 'qwen2.5:7b',
          label: 'Local',
          isLocal: true,
          baseUrl: 'http://127.0.0.1:11434/v1'
        }
      ],
      executor: () => Promise.resolve(makeAssistantMessage({ stopReason: 'stop' }))
    });
    const okHealth = await okGateway.healthCheck('local');
    expect(okHealth.ok).toBe(true);
    expect(okHealth.provider).toBe('ollama');
    expect(okHealth.modelId).toBe('qwen2.5:7b');

    const failGateway = new PiAiLlmGateway({
      profiles: [
        {
          profileId: 'local',
          provider: 'ollama',
          modelId: 'qwen2.5:7b',
          label: 'Local',
          isLocal: true,
          baseUrl: 'http://127.0.0.1:11434/v1'
        }
      ],
      executor: () => Promise.reject(new Error('connection refused'))
    });
    const failHealth = await failGateway.healthCheck('local');
    expect(failHealth.ok).toBe(false);
    expect(failHealth.message).toContain('connection refused');

    const missingHealth = await failGateway.healthCheck('does-not-exist');
    expect(missingHealth.ok).toBe(false);
    expect(missingHealth.message).toContain('does-not-exist');
  });

  it('拒绝非法档案配置与不存在的默认档案', () => {
    expect(
      () =>
        new PiAiLlmGateway({
          profiles: [
            {
              profileId: '',
              provider: 'ollama',
              modelId: 'qwen2.5:7b',
              label: 'Bad',
              isLocal: true
            }
          ]
        })
    ).toThrow(ValidationError);

    expect(
      () =>
        new PiAiLlmGateway({
          profiles: [
            {
              profileId: 'local',
              provider: 'ollama',
              modelId: 'qwen2.5:7b',
              label: 'Local',
              isLocal: true,
              baseUrl: 'http://127.0.0.1:11434/v1'
            }
          ],
          defaultProfileId: 'unknown'
        })
    ).toThrow(ValidationError);
  });
});
