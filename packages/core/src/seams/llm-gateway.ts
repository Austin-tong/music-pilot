import type { Api, Model, Tool } from '@mariozechner/pi-ai';
import type { UsageMetrics } from '../domain/types.js';

export interface LlmModelProfile {
  profileId: string;
  provider: string;
  modelId: string;
  label: string;
  isLocal: boolean;
  model: Model<Api>;
}

export interface LlmToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

export interface LlmMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  toolCallId?: string;
  toolName?: string;
  toolCalls?: LlmToolCall[];
}

export interface LlmCompleteRequest {
  profileId?: string;
  messages: LlmMessage[];
  tools?: Tool[];
  maxTokens?: number;
  temperature?: number;
}

export interface ModelTurnResult {
  text: string;
  toolCalls: LlmToolCall[];
  stopReason: 'stop' | 'tool_use' | 'length' | 'error';
  usage: UsageMetrics;
}

export interface LlmHealthCheckResult {
  ok: boolean;
  provider: string;
  modelId: string;
  latencyMs: number;
  message?: string;
}

/**
 * Seam 3：Provider 无关模型接口（面向 @mariozechner/pi-ai 封装）。
 * 抹平本地 OpenAI 兼容模型与云端 Provider 的鉴权、工具调用与 usage 字段差异。
 */
export interface LlmGateway {
  completeWithTools(request: LlmCompleteRequest): Promise<ModelTurnResult>;
  listConfiguredProfiles(): LlmModelProfile[];
  healthCheck(profileId?: string): Promise<LlmHealthCheckResult>;
}
