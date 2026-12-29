import type { UsageMetrics } from '../domain/types.js';

export interface LlmModelProfile {
  profileId: string;
  provider: string;
  modelId: string;
  label: string;
  isLocal: boolean;
  baseUrl?: string | null;
}

export interface LlmToolDefinition {
  name: string;
  description: string;
  /** JSON Schema 参数定义，Provider 无关。 */
  parameters: Record<string, unknown>;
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

export interface LlmCompletionRequest {
  userId?: string;
  profileId?: string;
  messages: LlmMessage[];
  tools?: LlmToolDefinition[];
  maxTokens?: number;
  temperature?: number;
}

export interface LlmCompletionResponse {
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
 * Seam 3：Provider 无关模型接口。
 * 不变量：公共契约禁止泄露任何特定 LLM SDK 类型（包括 @earendil-works/pi-ai）。
 */
export interface LlmGateway {
  completeWithTools(request: LlmCompletionRequest): Promise<LlmCompletionResponse>;
  listConfiguredProfiles(userId?: string): LlmModelProfile[];
  healthCheck(profileId?: string, userId?: string): Promise<LlmHealthCheckResult>;
  isConfiguredForUser?(userId?: string): boolean;
}
