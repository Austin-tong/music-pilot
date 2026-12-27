import type { EntitlementTier } from '../domain/types.js';

export interface SyncAllowanceResult {
  allowed: boolean;
  tier: EntitlementTier;
  remaining: number | null;
  reason?: string;
}

/**
 * Seam 7：权益与配额门禁接口。
 * Phase 1/2 默认恒放行，Phase 3 接入订阅制与配额控制。
 */
export interface EntitlementGate {
  checkSyncAllowance(userId: string, count: number): SyncAllowanceResult;
}
