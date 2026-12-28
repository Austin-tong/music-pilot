import {
  PiAiLlmGateway,
  type LlmCompletionRequest,
  type LlmCompletionResponse,
  type LlmConfigPublicView,
  type LlmGateway,
  type LlmHealthCheckResult,
  type LlmModelProfile,
  type VaultStore
} from '../../core/src/index.js';

export interface ByokEnvInput {
  MUSICPILOT_LLM_PROVIDER?: string;
  MUSICPILOT_LLM_MODEL?: string;
  MUSICPILOT_LLM_BASE_URL?: string;
  MUSICPILOT_LLM_API_KEY?: string;
}

export interface LlmPresetDefinition {
  id: string;
  name: string;
  sub: string;
  model: string;
  baseUrl: string;
  needKey: boolean;
}

export const LLM_PRESETS: readonly LlmPresetDefinition[] = [
  {
    id: 'deepseek',
    name: 'DeepSeek',
    sub: '性价比高',
    model: 'deepseek-chat',
    baseUrl: 'https://api.deepseek.com/v1',
    needKey: true
  },
  {
    id: 'openai',
    name: 'OpenAI',
    sub: '通用稳定',
    model: 'gpt-4o-mini',
    baseUrl: 'https://api.openai.com/v1',
    needKey: true
  },
  {
    id: 'gemini',
    name: 'Gemini',
    sub: '免费额度大',
    model: 'gemini-2.5-flash',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    needKey: true
  },
  {
    id: 'anthropic',
    name: 'Claude',
    sub: '理解准确',
    model: 'claude-3-5-haiku-latest',
    baseUrl: '',
    needKey: true
  },
  {
    id: 'ollama',
    name: '本机 Ollama',
    sub: '本地免密钥',
    model: 'qwen2.5:7b',
    baseUrl: 'http://127.0.0.1:11434/v1',
    needKey: false
  },
  {
    id: 'custom',
    name: '自定义接口',
    sub: '兼容中转站',
    model: 'your-model-id',
    baseUrl: 'https://your-gateway/v1',
    needKey: true
  }
];

export interface LlmRuntimeConfig {
  provider: string;
  modelId: string;
  baseUrl?: string | null;
  apiKey?: string | null;
}

export function normalizeBaseUrlKey(raw: string | null | undefined): string {
  if (!raw) {
    return '';
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return '';
  }
  try {
    const parsed = new URL(trimmed);
    const protocol = parsed.protocol.toLowerCase();
    const host = parsed.host.toLowerCase();
    const pathname = parsed.pathname.replace(/\/+$/, '');
    return `${protocol}//${host}${pathname}${parsed.search}`;
  } catch {
    return trimmed.replace(/\/+$/, '');
  }
}

export function shouldPreserveExistingApiKey(params: {
  existingProvider: string | null | undefined;
  existingBaseUrl: string | null | undefined;
  targetProvider: string;
  targetBaseUrl: string | null | undefined;
  clearApiKey?: boolean;
}): boolean {
  if (params.clearApiKey) {
    return false;
  }
  const targetProv = params.targetProvider.trim().toLowerCase();
  if (targetProv === 'ollama') {
    return false;
  }
  const existingProv = (params.existingProvider ?? '').trim().toLowerCase();
  if (!existingProv || existingProv !== targetProv) {
    return false;
  }
  return normalizeBaseUrlKey(params.existingBaseUrl) === normalizeBaseUrlKey(params.targetBaseUrl);
}

/**
 * 脱敏错误消息中可能回显的密钥文本。
 */
export function redactSecretText(text: string, secret?: string | null): string {
  let result = text;
  if (secret && secret.trim().length >= 4) {
    const trimmed = secret.trim();
    result = result.split(trimmed).join('***');
  }
  return result.replace(/sk-[a-zA-Z0-9_-]{8,}/g, 'sk-***');
}

function normalizeProvider(raw: string | null | undefined): string {
  const trimmed = (raw ?? '').trim().toLowerCase();
  if (!trimmed) {
    return 'openai';
  }
  return trimmed;
}

function isLocalEndpoint(provider: string, baseUrl: string | null | undefined, apiKey: string | null | undefined): boolean {
  if (!apiKey || apiKey.trim().length === 0) {
    return true;
  }
  if (provider === 'ollama') {
    return true;
  }
  if (baseUrl && /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/|$)/i.test(baseUrl)) {
    return true;
  }
  return false;
}

/**
 * 根据结构化配置构造 PiAiLlmGateway（packages/server 不直接引用任何特定 LLM SDK）。
 */
export function buildLlmGatewayFromConfig(config: LlmRuntimeConfig): PiAiLlmGateway {
  const provider = normalizeProvider(config.provider);
  const modelId = config.modelId.trim();
  const rawBaseUrl = config.baseUrl && config.baseUrl.trim().length > 0 ? config.baseUrl.trim() : null;
  const isBuiltinAnthropic =
    provider === 'anthropic' &&
    (!rawBaseUrl || /^https:\/\/api\.anthropic\.com\/?$/i.test(rawBaseUrl));
  const baseUrl = isBuiltinAnthropic ? null : rawBaseUrl;
  const apiKey = config.apiKey && config.apiKey.trim().length > 0 ? config.apiKey.trim() : undefined;

  const compatProvider =
    provider === 'openai-compatible' ||
    provider === 'ollama' ||
    provider === 'deepseek' ||
    provider === 'gemini'
      ? 'openai'
      : provider;

  return new PiAiLlmGateway({
    profiles: [
      {
        profileId: 'default-byok',
        provider: compatProvider,
        modelId,
        label: `BYOK (${provider}/${modelId})`,
        isLocal: isBuiltinAnthropic ? false : isLocalEndpoint(provider, baseUrl, apiKey),
        baseUrl,
        apiKey
      }
    ],
    defaultProfileId: 'default-byok'
  });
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

  return buildLlmGatewayFromConfig({
    provider: env.MUSICPILOT_LLM_PROVIDER?.trim() || 'openai',
    modelId,
    baseUrl: env.MUSICPILOT_LLM_BASE_URL?.trim() || null,
    apiKey: env.MUSICPILOT_LLM_API_KEY?.trim() || null
  });
}

function formatEnvApiKeyHint(apiKey: string | undefined): string | null {
  if (!apiKey) {
    return null;
  }
  const trimmed = apiKey.trim();
  if (trimmed.length === 0) {
    return null;
  }
  if (trimmed.length >= 10) {
    return `${trimmed.slice(0, 3)}...${trimmed.slice(-4)}`;
  }
  if (trimmed.length >= 5) {
    return `...${trimmed.slice(-3)}`;
  }
  return '****';
}

export interface HotReloadLlmGatewayOptions {
  vaultStore: VaultStore;
  defaultUserId?: string;
  env?: ByokEnvInput;
  /** 可选工厂覆盖，便于单元测试注入假网关。 */
  gatewayFactory?: (config: LlmRuntimeConfig) => LlmGateway;
}

export interface HotReloadLlmGatewayController extends LlmGateway {
  invalidate(userId?: string): void;
  hasConfiguredGateway(userId?: string): boolean;
  getPublicConfig(userId?: string): LlmConfigPublicView;
  resolveRuntimeConfig(userId?: string): { config: LlmRuntimeConfig | null; source: 'ui' | 'env' | 'none' };
  testConfig(config: LlmRuntimeConfig): Promise<{ ok: boolean; latencyMs: number; message: string }>;
}

/**
 * 热重载 LlmGateway 代理：每次调用优先读取 UI 持久化配置（VaultStore 加密存储），
 * 无 UI 配置时回落启动环境变量，保存配置后立刻生效、免重启服务。
 */
export function createHotReloadLlmGateway(
  options: HotReloadLlmGatewayOptions
): HotReloadLlmGatewayController {
  const defaultUserId = options.defaultUserId ?? 'local-user';
  const env = options.env ?? {};
  const factory = options.gatewayFactory ?? buildLlmGatewayFromConfig;
  const cache = new Map<string, { fingerprint: string; gateway: LlmGateway }>();

  const getEnvConfig = (): LlmRuntimeConfig | null => {
    const modelId = env.MUSICPILOT_LLM_MODEL?.trim();
    if (!modelId) {
      return null;
    }
    return {
      provider: env.MUSICPILOT_LLM_PROVIDER?.trim() || 'openai',
      modelId,
      baseUrl: env.MUSICPILOT_LLM_BASE_URL?.trim() || null,
      apiKey: env.MUSICPILOT_LLM_API_KEY?.trim() || null
    };
  };

  const resolveRuntimeConfig = (
    userId: string = defaultUserId
  ): { config: LlmRuntimeConfig | null; source: 'ui' | 'env' | 'none' } => {
    const decrypted = options.vaultStore.getDecryptedLlmSettings?.(userId);
    if (decrypted && decrypted.modelId && decrypted.modelId.trim().length > 0) {
      return {
        config: {
          provider: decrypted.provider?.trim() || 'openai-compatible',
          modelId: decrypted.modelId.trim(),
          baseUrl: decrypted.baseUrl ?? null,
          apiKey: decrypted.apiKey ?? null
        },
        source: 'ui'
      };
    }

    const envConfig = getEnvConfig();
    if (envConfig) {
      return { config: envConfig, source: 'env' };
    }

    return { config: null, source: 'none' };
  };

  const getActiveGateway = (userId: string = defaultUserId): LlmGateway | null => {
    const { config, source } = resolveRuntimeConfig(userId);
    if (!config) {
      cache.delete(userId);
      return null;
    }
    const fingerprint = `${source}|${config.provider}|${config.baseUrl ?? ''}|${config.modelId}|${config.apiKey ?? ''}`;
    const existing = cache.get(userId);
    if (existing && existing.fingerprint === fingerprint) {
      return existing.gateway;
    }
    const gateway = factory(config);
    cache.set(userId, { fingerprint, gateway });
    return gateway;
  };

  const getPublicConfig = (userId: string = defaultUserId): LlmConfigPublicView => {
    const decrypted = options.vaultStore.getDecryptedLlmSettings?.(userId);
    if (decrypted && decrypted.modelId && decrypted.modelId.trim().length > 0) {
      return {
        provider: decrypted.provider?.trim() || 'openai-compatible',
        baseUrl: decrypted.baseUrl ?? null,
        modelId: decrypted.modelId.trim(),
        hasApiKey: decrypted.hasApiKey,
        apiKeyHint: decrypted.apiKeyHint,
        source: 'ui'
      };
    }

    const envConfig = getEnvConfig();
    if (envConfig) {
      return {
        provider: envConfig.provider,
        baseUrl: envConfig.baseUrl ?? null,
        modelId: envConfig.modelId,
        hasApiKey: Boolean(envConfig.apiKey),
        apiKeyHint: formatEnvApiKeyHint(envConfig.apiKey ?? undefined),
        source: 'env'
      };
    }

    return {
      provider: null,
      baseUrl: null,
      modelId: null,
      hasApiKey: false,
      apiKeyHint: null,
      source: 'none'
    };
  };

  const testConfig = async (
    config: LlmRuntimeConfig
  ): Promise<{ ok: boolean; latencyMs: number; message: string }> => {
    const startedAt = performance.now();
    try {
      const gateway = factory(config);
      const res = await gateway.healthCheck('default-byok');
      const latencyMs = res.latencyMs ?? Math.max(0, Math.round(performance.now() - startedAt));
      if (res.ok) {
        return {
          ok: true,
          latencyMs,
          message: `模型连通正常（${String(latencyMs)} ms）`
        };
      }
      const safeDetail = res.message
        ? redactSecretText(res.message, config.apiKey)
        : '模型返回异常状态';
      return {
        ok: false,
        latencyMs,
        message: `模型连通失败：${safeDetail}`
      };
    } catch (error) {
      const latencyMs = Math.max(0, Math.round(performance.now() - startedAt));
      const rawMsg = error instanceof Error ? error.message : '未知错误';
      return {
        ok: false,
        latencyMs,
        message: `模型连通失败：${redactSecretText(rawMsg, config.apiKey)}`
      };
    }
  };

  return {
    invalidate(userId?: string): void {
      if (userId) {
        cache.delete(userId);
      } else {
        cache.clear();
      }
    },
    hasConfiguredGateway(userId?: string): boolean {
      return resolveRuntimeConfig(userId).config !== null;
    },
    isConfiguredForUser(userId?: string): boolean {
      return resolveRuntimeConfig(userId ?? defaultUserId).config !== null;
    },
    getPublicConfig,
    resolveRuntimeConfig,
    testConfig,
    listConfiguredProfiles(userId?: string): LlmModelProfile[] {
      const gw = getActiveGateway(userId ?? defaultUserId);
      return gw ? gw.listConfiguredProfiles(userId ?? defaultUserId) : [];
    },
    async completeWithTools(request: LlmCompletionRequest): Promise<LlmCompletionResponse> {
      const targetUserId = request.userId ?? defaultUserId;
      const gw = getActiveGateway(targetUserId);
      if (!gw) {
        throw new Error('尚未配置可用的 AI 模型');
      }
      return gw.completeWithTools(request);
    },
    async healthCheck(profileId?: string, userId?: string): Promise<LlmHealthCheckResult> {
      const targetUserId = userId ?? defaultUserId;
      const gw = getActiveGateway(targetUserId);
      if (!gw) {
        return {
          ok: false,
          provider: 'none',
          modelId: 'none',
          latencyMs: 0,
          message: '尚未配置可用的 AI 模型'
        };
      }
      return gw.healthCheck(profileId, targetUserId);
    }
  };
}
