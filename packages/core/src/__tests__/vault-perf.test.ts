import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { describe, expect, it } from 'vitest';
import {
  AesGcmSecretCipher,
  openSqliteConnection,
  runSqliteMigrations,
  SqliteVaultStore
} from '../index.js';

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const index = Math.min(
    sorted.length - 1,
    Math.ceil((p / 100) * sorted.length) - 1
  );
  return sorted[index] ?? 0;
}

describe('SqliteVaultStore 性能基准（10,000 条 canonical_tracks）', () => {
  it('关键词 + 状态分页查询 P95 < 20ms', () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'music-pilot-perf-'));
    const dbPath = join(tempDir, 'vault-perf.sqlite');
    const userId = 'perf-user';
    const totalTracks = 10_000;

    try {
      // 使用事务批量预置 10,000 条权威曲目与对应来源/目标条目
      const rawConn = openSqliteConnection(dbPath);
      runSqliteMigrations(rawConn);

      const insertTrack = rawConn.prepare(`
        INSERT INTO canonical_tracks (
          id, user_id, isrc, title, artist, album, release_year, variant_kind, created_at, updated_at, deleted_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
      `);
      const insertItem = rawConn.prepare(`
        INSERT INTO platform_items (
          id, user_id, canonical_track_id, platform, role, platform_track_id,
          raw_title, raw_artist, raw_album, raw_url, variant_kind, sync_status, match_reason, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, NULL, ?, ?)
      `);

      const artists = ['周杰伦', '陈奕迅', '林俊杰', '王菲', '宇多田光', '米津玄師', 'Taylor Swift', 'Radiohead'];
      const statuses = ['synced', 'synced', 'synced', 'unavailable', 'failed'];
      const nowBase = 1_700_000_000_000;

      const seed = rawConn.transaction(() => {
        for (let i = 0; i < totalTracks; i += 1) {
          const trackId = randomUUID();
          const artist = artists[i % artists.length] ?? '未知艺人';
          const status = statuses[i % statuses.length] ?? 'synced';
          const isrc = `CNX${String(i).padStart(9, '0')}`;
          const title = i % 17 === 0 ? `星辰大海 ${i}` : `曲目样本 ${i}`;
          const variantKind = i % 10 === 0 ? 'cover' : 'original';
          const ts = nowBase + i;

          insertTrack.run(
            trackId,
            userId,
            isrc,
            title,
            artist,
            `专辑 ${i % 200}`,
            2000 + (i % 25),
            'original',
            ts,
            ts
          );
          insertItem.run(
            randomUUID(),
            userId,
            trackId,
            'qishui',
            'source',
            `qs-${i}`,
            title,
            artist,
            `专辑 ${i % 200}`,
            variantKind,
            status,
            ts,
            ts
          );
          insertItem.run(
            randomUUID(),
            userId,
            trackId,
            'apple_music',
            'target',
            `am-${i}`,
            title,
            artist,
            `专辑 ${i % 200}`,
            'original',
            status,
            ts,
            ts
          );
        }
      });
      seed();
      rawConn.close();

      const store = new SqliteVaultStore({
        dbPath,
        cipher: new AesGcmSecretCipher(randomBytes(32))
      });

      // 预热
      store.queryTracks({ userId, keyword: '星辰', status: 'synced', limit: 20, offset: 0 });

      const samples: number[] = [];
      for (let i = 0; i < 60; i += 1) {
        const keyword = i % 2 === 0 ? '星辰' : '周杰伦';
        const status = i % 3 === 0 ? 'unavailable' : 'synced';
        const start = performance.now();
        const res = store.queryTracks({
          userId,
          keyword,
          status,
          limit: 20,
          offset: (i % 3) * 20
        });
        const elapsed = performance.now() - start;
        expect(res.total).toBeGreaterThan(0);
        samples.push(elapsed);
      }
      store.close();

      const sorted = [...samples].sort((a, b) => a - b);
      const p50 = percentile(sorted, 50);
      const p95 = percentile(sorted, 95);
      console.log(
        `[PERF] queryTracks (10,000 tracks, 60 runs): P50=${p50.toFixed(2)}ms, P95=${p95.toFixed(2)}ms`
      );
      expect(p95).toBeLessThan(20);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
