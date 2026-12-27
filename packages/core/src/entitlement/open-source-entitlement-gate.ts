import type {
  EntitlementGate,
  SyncAllowanceResult
} from '../seams/entitlement-gate.js';

/**
 * 开源版默认权益门禁：Phase 1/2 恒返回放行，预留统一结构便于 Phase 3 替换为订阅制实现。
 */
export class OpenSourceEntitlementGate implements EntitlementGate {
  checkSyncAllowance(_userId: string, _count: number): SyncAllowanceResult {
    return {
      allowed: true,
      tier: 'open_source',
      remaining: null
    };
  }
}
