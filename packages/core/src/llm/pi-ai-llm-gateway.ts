import {
  createModels,
  createProvider,
  envApiKeyAuth,
  type Api,
  type AssistantMessage,
  type Context,
  type JsonObject,
  type Message,
  type Model,
  type MutableModels,
  type Tool,
  type ToolCall
} from '@earendil-works/pi-ai';
import { stream, streamSimple } from '@earendil-works/pi-ai/api/openai-completions';
import { builtinModels } from '@earendil-works/pi-ai/providers/all';
import { z } from 'zod';
import { ValidationError } from '../domain/errors.js';
import type {
  LlmCompletionRequest,
  LlmCompletionResponse,
  LlmGateway,
  LlmHealthCheckResult,
  LlmMessage,
  LlmModelProfile,
  LlmToolCall
} from '../seams/llm-gateway.js';

/**
 * 单个模型档案配置。
 * 支持本地 OpenAI-compatible 服务（Ollama / LM Studio 等）与主流云端 Provider。
 */
export interface LlmProfileConfig extends LlmModelProfile {
  /** 可选 API Key；本地无鉴权模型可省略。绝不会通过 listConfiguredProfiles() 暴露。 */
  apiKey?: string;
  /** 可选自定义 API 协议标识，默认本地为 openai-completions。 */
  api?: string;
  /** 默认最大输出 token。 */
  maxTokens?: number;
  /** 上下文窗口大小。 */
  contextWindow?: number;
  /** 可选额外请求头。 */
  headers?: Record<string, string>;
}

export interface PiAiExecutorInput {
  model: Model<Api>;
  context: Context;
  apiKey?: string;
  maxTokens?: number;
  temperature?: number;
  timeoutMs?: number;
  headers?: Record<string, string>;
}

/** 可注入的底层执行器，供离线单元测试替换真实网络调用。 */
export type PiAiExecutor = (input: PiAiExecutorInput) => Promise<AssistantMessage>;

export interface PiAiLlmGatewayOptions {
  profiles: LlmProfileConfig[];
  defaultProfileId?: string;
  executor?: PiAiExecutor;
  timeoutMs?: number;
}

const llmProfileConfigSchema = z.object({
  profileId: z.string().trim().min(1),
  provider: z.string().trim().min(1),
  modelId: z.string().trim().min(1),
  label: z.string().trim().min(1),
  isLocal: z.boolean(),
  baseUrl: z.string().trim().url().nullable().optional(),
  apiKey: z.string().min(1).optional(),
  api: z.string().trim().min(1).optional(),
  maxTokens: z.number().int().positive().optional(),
  contextWindow: z.number().int().positive().optional(),
  headers: z.record(z.string()).optional()
});

const EMPTY_COST = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0
};

function toJsonObject(value: Record<string, unknown>): JsonObject {
  return value as JsonObject;
}

function toPiContext(messages: LlmMessage[], tools?: LlmCompletionRequest['tools']): Context {
  const systemParts: string[] = [];
  const piMessages: Message[] = [];
  const baseTs = Date.now();

  for (let i = 0; i < messages.length; i += 1) {
    const msg = messages[i];
    if (!msg) {
      continue;
    }
    const timestamp = baseTs + i;

    if (msg.role === 'system') {
      systemParts.push(msg.content);
      continue;
    }

    if (msg.role === 'user') {
      piMessages.push({
        role: 'user',
        content: msg.content,
        timestamp
      });
      continue;
    }

    if (msg.role === 'assistant') {
      const content: Array<{ type: 'text'; text: string } | ToolCall> = [];
      if (msg.content.length > 0) {
        content.push({ type: 'text', text: msg.content });
      }
      if (msg.toolCalls && msg.toolCalls.length > 0) {
        for (const tc of msg.toolCalls) {
          content.push({
            type: 'toolCall',
            id: tc.id,
            name: tc.name,
            arguments: toJsonObject(tc.arguments)
          });
        }
      }
      piMessages.push({
        role: 'assistant',
        content,
        api: 'openai-completions',
        provider: 'music-pilot',
        model: 'history',
        usage: {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 0,
          cost: { ...EMPTY_COST, total: 0 }
        },
        stopReason: msg.toolCalls && msg.toolCalls.length > 0 ? 'toolUse' : 'stop',
        timestamp
      });
      continue;
    }

    piMessages.push({
      role: 'toolResult',
      toolCallId: msg.toolCallId ?? `tool-${i}`,
      toolName: msg.toolName ?? 'tool',
      content: [{ type: 'text', text: msg.content }],
      isError: false,
      timestamp
    });
  }

  const piTools: Tool[] | undefined =
    tools && tools.length > 0
      ? tools.map((tool) => ({
          name: tool.name,
          description: tool.description,
          parameters: tool.parameters
        }))
      : undefined;

  return {
    systemPrompt: systemParts.length > 0 ? systemParts.join('\n\n') : undefined,
    messages: piMessages,
    tools: piTools
  };
}

function mapStopReason(reason: AssistantMessage['stopReason']): LlmCompletionResponse['stopReason'] {
  if (reason === 'toolUse') {
    return 'tool_use';
  }
  if (reason === 'stop') {
    return 'stop';
  }
  if (reason === 'length') {
    return 'length';
  }
  return 'error';
}

function extractTextAndToolCalls(message: AssistantMessage): {
  text: string;
  toolCalls: LlmToolCall[];
} {
  const texts: string[] = [];
  const toolCalls: LlmToolCall[] = [];

  for (const part of message.content) {
    if (part.type === 'text') {
      texts.push(part.text);
    } else if (part.type === 'toolCall') {
      toolCalls.push({
        id: part.id,
        name: part.name,
        arguments: { ...part.arguments }
      });
    }
  }

  return {
    text: texts.join(''),
    toolCalls
  };
}

function sanitizeProfile(profile: LlmProfileConfig): LlmModelProfile {
  return {
    profileId: profile.profileId,
    provider: profile.provider,
    modelId: profile.modelId,
    label: profile.label,
    isLocal: profile.isLocal,
    baseUrl: profile.baseUrl ?? null
  };
}

function isCompatProfile(profile: LlmProfileConfig): boolean {
  if (
    profile.provider === 'anthropic' &&
    (!profile.baseUrl || /^https:\/\/api\.anthropic\.com\/?$/i.test(profile.baseUrl)) &&
    profile.api !== 'openai-completions'
  ) {
    return false;
  }
  return profile.isLocal || Boolean(profile.baseUrl) || profile.api === 'openai-completions';
}

function buildCustomModel(profile: LlmProfileConfig): Model<Api> {
  const api: Api = profile.api ?? 'openai-completions';
  const baseUrl = profile.baseUrl ?? 'http://127.0.0.1:11434/v1';
  return {
    id: profile.modelId,
    name: profile.label,
    api,
    provider: profile.provider,
    baseUrl,
    input: ['text'],
    reasoning: false,
    cost: { ...EMPTY_COST },
    contextWindow: profile.contextWindow ?? 32_768,
    maxTokens: profile.maxTokens ?? 4_096,
    headers: profile.headers
  };
}

/**
 * 基于 @earendil-works/pi-ai 的 Provider 无关 LlmGateway 实现。
 * 所有 SDK 类型与 Provider 注册细节严格收口于 packages/core/src/llm/。
 */
export class PiAiLlmGateway implements LlmGateway {
  private readonly profiles = new Map<string, LlmProfileConfig>();
  private readonly defaultProfileId: string | undefined;
  private readonly executor: PiAiExecutor | undefined;
  private readonly timeoutMs: number | undefined;
  private readonly models: MutableModels;
  private readonly compatModels: MutableModels;

  constructor(options: PiAiLlmGatewayOptions) {
    this.models = builtinModels();
    this.compatModels = createModels();
    this.executor = options.executor;
    this.timeoutMs = options.timeoutMs;

    for (const rawProfile of options.profiles) {
      const parsed = llmProfileConfigSchema.safeParse(rawProfile);
      if (!parsed.success) {
        const detail = parsed.error.issues
          .map((issue) => `${issue.path.join('.') || 'profile'}: ${issue.message}`)
          .join('; ');
        throw new ValidationError(`LLM 档案配置不合法: ${detail}`);
      }
      const profile: LlmProfileConfig = {
        ...rawProfile,
        profileId: parsed.data.profileId,
        provider: parsed.data.provider,
        modelId: parsed.data.modelId,
        label: parsed.data.label,
        isLocal: parsed.data.isLocal,
        baseUrl: parsed.data.baseUrl ?? null
      };
      this.profiles.set(profile.profileId, profile);

      // 自定义 OpenAI-compatible / 本地档案独立挂载到 compatModels，避免被内置 openai Provider 劫持到 /v1/responses
      if (isCompatProfile(profile)) {
        const customModel = buildCustomModel(profile);
        if (!this.compatModels.getProvider(profile.provider)) {
          this.compatModels.setProvider(
            createProvider({
              id: profile.provider,
              name: profile.label,
              baseUrl: customModel.baseUrl,
              headers: profile.headers,
              auth: { apiKey: envApiKeyAuth(profile.provider, []) },
              models: [customModel],
              api: { stream, streamSimple }
            })
          );
        }
      }
    }

    if (options.defaultProfileId !== undefined) {
      const trimmedDefault = options.defaultProfileId.trim();
      if (!trimmedDefault || !this.profiles.has(trimmedDefault)) {
        throw new ValidationError(`默认 LLM 档案不存在: ${options.defaultProfileId}`);
      }
      this.defaultProfileId = trimmedDefault;
    } else {
      const firstKey = this.profiles.keys().next();
      this.defaultProfileId = firstKey.done ? undefined : firstKey.value;
    }
  }

  listConfiguredProfiles(): LlmModelProfile[] {
    return Array.from(this.profiles.values()).map(sanitizeProfile);
  }

  async completeWithTools(request: LlmCompletionRequest): Promise<LlmCompletionResponse> {
    const profile = this.resolveProfile(request.profileId);
    const model = this.resolveModel(profile);
    const context = toPiContext(request.messages, request.tools);
    const apiKey = profile.apiKey ?? (profile.isLocal ? 'local-no-key' : undefined);
    const startedAt = performance.now();

    const message = await this.invokeModel(profile, {
      model,
      context,
      apiKey,
      maxTokens: request.maxTokens ?? profile.maxTokens,
      temperature: request.temperature,
      timeoutMs: this.timeoutMs,
      headers: profile.headers
    });

    const latencyMs = Math.max(0, Math.round(performance.now() - startedAt));
    const { text, toolCalls } = extractTextAndToolCalls(message);
    const cachedInputTokens = Math.max(0, Math.round(message.usage.cacheRead ?? 0));
    const cacheWriteTokens = Math.max(0, Math.round(message.usage.cacheWrite ?? 0));
    const uncachedInputTokens = Math.max(0, Math.round(message.usage.input ?? 0));
    const inputTokens = uncachedInputTokens + cachedInputTokens + cacheWriteTokens;

    return {
      text,
      toolCalls,
      stopReason: mapStopReason(message.stopReason),
      usage: {
        modelProvider: profile.provider,
        modelId: profile.modelId,
        inputTokens,
        ...(cachedInputTokens > 0 ? { cachedInputTokens } : {}),
        outputTokens: Math.max(0, Math.round(message.usage.output)),
        latencyMs
      }
    };
  }

  async healthCheck(profileId?: string): Promise<LlmHealthCheckResult> {
    const startedAt = performance.now();
    let profile: LlmProfileConfig;
    try {
      profile = this.resolveProfile(profileId);
    } catch (error) {
      return {
        ok: false,
        provider: 'unknown',
        modelId: 'unknown',
        latencyMs: Math.max(0, Math.round(performance.now() - startedAt)),
        message: error instanceof Error ? error.message : String(error)
      };
    }

    try {
      const response = await this.completeWithTools({
        profileId: profile.profileId,
        messages: [{ role: 'user', content: 'Reply with OK.' }],
        maxTokens: 16,
        temperature: 0
      });
      const ok = response.stopReason !== 'error';
      return {
        ok,
        provider: profile.provider,
        modelId: profile.modelId,
        latencyMs: response.usage.latencyMs,
        message: ok ? undefined : (response.text || '模型返回错误状态')
      };
    } catch (error) {
      return {
        ok: false,
        provider: profile.provider,
        modelId: profile.modelId,
        latencyMs: Math.max(0, Math.round(performance.now() - startedAt)),
        message: error instanceof Error ? error.message : String(error)
      };
    }
  }

  private resolveProfile(profileId?: string): LlmProfileConfig {
    const key = profileId !== undefined ? profileId.trim() : this.defaultProfileId;
    if (!key) {
      throw new ValidationError('未配置任何 LLM 模型档案');
    }
    const profile = this.profiles.get(key);
    if (!profile) {
      throw new ValidationError(`未找到 LLM 模型档案: ${key}`);
    }
    return profile;
  }

  private resolveModel(profile: LlmProfileConfig): Model<Api> {
    if (isCompatProfile(profile)) {
      return buildCustomModel(profile);
    }

    const builtin = this.models.getModel(profile.provider, profile.modelId);
    if (builtin) {
      return builtin;
    }

    // 即使未在静态目录中找到，也回退到结构化模型描述，兼容云端最新模型 ID
    return {
      id: profile.modelId,
      name: profile.label,
      api: profile.api ?? 'openai-completions',
      provider: profile.provider,
      baseUrl: profile.baseUrl ?? '',
      input: ['text'],
      reasoning: false,
      cost: { ...EMPTY_COST },
      contextWindow: profile.contextWindow ?? 128_000,
      maxTokens: profile.maxTokens ?? 4_096,
      headers: profile.headers
    };
  }

  private async invokeModel(profile: LlmProfileConfig, input: PiAiExecutorInput): Promise<AssistantMessage> {
    if (this.executor) {
      return this.executor(input);
    }
    const registry = isCompatProfile(profile) ? this.compatModels : this.models;
    return registry.completeSimple(input.model, input.context, {
      apiKey: input.apiKey,
      maxTokens: input.maxTokens,
      temperature: input.temperature,
      timeoutMs: input.timeoutMs,
      headers: input.headers
    });
  }
}
