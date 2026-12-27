import { describe, expect, it } from 'vitest';
import { OpenSourceEntitlementGate } from '../index.js';

describe('OpenSourceEntitlementGate (EntitlementGate Seam)', () => {
  it('Phase 1/2 恒返回放行且不限制数量', () => {
    const gate = new OpenSourceEntitlementGate();
    expect(gate.checkSyncAllowance('user-local', 1)).toEqual({
      allowed: true,
      tier: 'open_source',
      remaining: null
    });
    expect(gate.checkSyncAllowance('user-other', 10_000)).toEqual({
      allowed: true,
      tier: 'open_source',
      remaining: null
    });
  });
});
