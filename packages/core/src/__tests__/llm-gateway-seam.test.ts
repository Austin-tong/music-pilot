import { describe, expectTypeOf, it } from 'vitest';
import type {
  LlmCompletionRequest,
  LlmCompletionResponse,
  LlmGateway,
  LlmHealthCheckResult,
  LlmModelProfile
} from '../index.js';

describe('LlmGateway Seam (Provider 无关类型契约)', () => {
  it('LlmGateway 接口在不依赖特定 LLM SDK 的情况下保持完整签名契约', () => {
    expectTypeOf<LlmGateway['listConfiguredProfiles']>().returns.toEqualTypeOf<
      LlmModelProfile[]
    >();
    expectTypeOf<LlmGateway['healthCheck']>().parameter(0).toEqualTypeOf<string | undefined>();
    expectTypeOf<LlmGateway['healthCheck']>().returns.toEqualTypeOf<
      Promise<LlmHealthCheckResult>
    >();
    expectTypeOf<LlmGateway['completeWithTools']>().parameter(0).toEqualTypeOf<
      LlmCompletionRequest
    >();
    expectTypeOf<LlmGateway['completeWithTools']>().returns.toEqualTypeOf<
      Promise<LlmCompletionResponse>
    >();
  });
});
