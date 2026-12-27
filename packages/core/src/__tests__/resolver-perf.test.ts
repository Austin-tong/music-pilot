import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  AesGcmSecretCipher,
  DefaultTrackResolver,
  SqliteVaultStore,
  type DecryptedPlatformAccount,
  type TargetAdapter
} from '../index.js';

const USER_ID = 'user-perf-test';
const MASTER_KEY = '1122334455667788112233445566778811223344556677881122334455667788';

function percentile(values: number[], p: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx] ?? 0;
}

describe('DefaultTrackResolver 性能基准 (L1 cache / L2 deterministic)', () => {
  let vault: SqliteVaultStore;
  let account: DecryptedPlatformAccount;
  let resolver: DefaultTrackResolver;

  beforeAll(() => {
    vault = new SqliteVaultStore({
      dbPath: ':memory:',
      cipher: new AesGcmSecretCipher(Buffer.from(MASTER_KEY, 'hex'))
    });
    vault.saveAccount({
      userId: USER_ID,
      platform: 'apple_music',
      status: 'connected',
      plaintextCredentials: JSON.stringify({ token: 'perf' })
    });
    const acc = vault.getAccount(USER_ID, 'apple_music');
    if (!acc) {
      throw new Error('account missing');
    }
    account = acc;

    for (let i = 0; i < 100; i += 1) {
      const isrc = `CNZ1203${String(i).padStart(5, '0')}`;
      const canonical = vault.upsertCanonicalTrack({
        userId: USER_ID,
        isrc,
        title: `缓存曲目${i}`,
        artist: '周杰伦',
        variantKind: 'original'
      });
      vault.linkPlatformItem({
        userId: USER_ID,
        canonicalTrackId: canonical.id,
        platform: 'qishui',
        role: 'source',
        platformTrackId: `qs-cache-${i}`,
        rawTitle: `缓存曲目${i}`,
        rawArtist: '周杰伦',
        syncStatus: 'synced'
      });
      vault.linkPlatformItem({
        userId: USER_ID,
        canonicalTrackId: canonical.id,
        platform: 'apple_music',
        role: 'target',
        platformTrackId: `am-cache-${i}`,
        rawTitle: `缓存曲目${i}`,
        rawArtist: '周杰伦',
        syncStatus: 'synced'
      });
    }

    resolver = new DefaultTrackResolver({ vaultStore: vault });
  });

  afterAll(() => {
    vault.close();
  });

  it('L1 缓存命中平均/P95 延迟 < 5ms 且 LLM token 严格为 0', async () => {
    const target: TargetAdapter = {
      id: 'apple_music',
      checkAuth: () => Promise.resolve({ valid: true, accountLabel: 'ok', expiresAt: null }),
      searchCatalog: () => Promise.resolve([]),
      addToLibrary: (_acc, id) =>
        Promise.resolve({ added: true, alreadyPresent: false, catalogTrackId: id })
    };

    const latencies: number[] = [];
    for (let i = 0; i < 200; i += 1) {
      const idx = i % 100;
      const start = performance.now();
      const res = await resolver.resolve(
        {
          platform: 'qishui',
          platformTrackId: `qs-cache-${idx}`,
          title: `缓存曲目${idx}`,
          artist: '周杰伦',
          album: null,
          isrc: null,
          durationMs: null,
          url: null
        },
        target,
        account,
        { userId: USER_ID, allowAgentFallback: false }
      );
      latencies.push(performance.now() - start);
      expect(res.kind).toBe('matched');
      expect(res.resolutionStage).toBe('cache');
      expect(res.usage.inputTokens).toBe(0);
      expect(res.usage.outputTokens).toBe(0);
    }

    const avg = latencies.reduce((a, b) => a + b, 0) / latencies.length;
    const p95 = percentile(latencies, 95);
    console.info(`[perf] L1 cache (n=200): avg=${avg.toFixed(3)}ms p95=${p95.toFixed(3)}ms`);
    expect(avg).toBeLessThan(5);
    expect(p95).toBeLessThan(5);
  });

  it('L2 确定性直配平均/P95 延迟 < 5ms 且 LLM token 严格为 0', async () => {
    const target: TargetAdapter = {
      id: 'apple_music',
      checkAuth: () => Promise.resolve({ valid: true, accountLabel: 'ok', expiresAt: null }),
      searchCatalog: (_acc, query) => {
        const title = query.split(' ')[0] ?? query;
        return Promise.resolve([
          {
            platform: 'apple_music',
            catalogTrackId: `am-det-${title}`,
            title,
            artist: '林俊杰',
            album: '专辑',
            releaseYear: 2020,
            isrc: null,
            url: null,
            variantKind: 'original'
          }
        ]);
      },
      addToLibrary: (_acc, id) =>
        Promise.resolve({ added: true, alreadyPresent: false, catalogTrackId: id })
    };

    const latencies: number[] = [];
    for (let i = 0; i < 200; i += 1) {
      const start = performance.now();
      const res = await resolver.resolve(
        {
          platform: 'netease',
          platformTrackId: `ne-det-${i}`,
          title: `直配曲目${i}`,
          artist: '林俊杰',
          album: null,
          isrc: null,
          durationMs: null,
          url: null
        },
        target,
        account,
        { userId: USER_ID, allowAgentFallback: false }
      );
      latencies.push(performance.now() - start);
      expect(res.kind).toBe('matched');
      expect(res.resolutionStage).toBe('deterministic');
      expect(res.usage.inputTokens).toBe(0);
      expect(res.usage.outputTokens).toBe(0);
    }

    const avg = latencies.reduce((a, b) => a + b, 0) / latencies.length;
    const p95 = percentile(latencies, 95);
    console.info(`[perf] L2 deterministic (n=200): avg=${avg.toFixed(3)}ms p95=${p95.toFixed(3)}ms`);
    expect(avg).toBeLessThan(5);
    expect(p95).toBeLessThan(5);
  });
});
