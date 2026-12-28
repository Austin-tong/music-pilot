import { PiAiLlmGateway, type LlmGateway } from '../../core/src/index.js';

export interface ByokEnvInput {
  MUSICPILOT_LLM_PROVIDER?: string;
  MUSICPILOT_LLM_MODEL?: string;
  MUSICPILOT_LLM_BASE_URL?: string;
  MUSICPILOT_LLM_API_KEY?: string;
}

/**
 * 从环境变量解析可选 BYOK LLM 网关配置。
 * - 未设置 MUSICPILOT_LLM_MODEL（或仅为空白）时返回 undefined（仅使用 cache / deterministic 解析）。
 * - 配置模型后构造 PiAiLlmGateway 并注入 DefaultTrackResolver。
 */
export function resolveLlmGatewayFromEnv(env: ByokEnvInput): LlmGateway | undefined {
  const modelId = env.MUSICPILOT_LLM_MODEL?.trim();
  if (!modelId) {
    return undefined;
  }

  const provider = env.MUSICPILOT_LLM_PROVIDER?.trim() || 'openai';
  const rawBaseUrl = env.MUSICPILOT_LLM_BASE_URL?.trim();
  const baseUrl = rawBaseUrl && rawBaseUrl.length > 0 ? rawBaseUrl : null;
  const rawApiKey = env.MUSICPILOT_LLM_API_KEY?.trim();
  const apiKey = rawApiKey && rawApiKey.length > 0 ? rawApiKey : undefined;

  return new PiAiLlmGateway({
    profiles: [
      {
        profileId: 'default-byok',
        provider,
        modelId,
        label: `BYOK (${provider}/${modelId})`,
        isLocal: !apiKey,
        baseUrl,
        apiKey
      }
    ],
    defaultProfileId: 'default-byok'
  });
}
