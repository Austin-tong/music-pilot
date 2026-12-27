import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';
import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import {
  AesGcmSecretCipher,
  openSqliteConnection,
  runSqliteMigrations,
  SqliteVaultStore
} from '../index.js';

describe('SqliteVaultStore Live 磁盘持久化与重启回读', () => {
  it('启用 WAL 与外键约束，写入后关闭并重新打开数据完整无损', () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'music-pilot-live-'));
    const dbPath = join(tempDir, 'vault-live.sqlite');
    const key = randomBytes(32);

    try {
      // 1. 执行真实磁盘迁移
      const conn = openSqliteConnection(dbPath);
      const journalMode = conn.pragma('journal_mode', { simple: true });
      const foreignKeys = conn.pragma('foreign_keys', { simple: true });
      const appliedFirst = runSqliteMigrations(conn);
      const appliedSecond = runSqliteMigrations(conn);
      conn.close();

      expect(existsSync(dbPath)).toBe(true);
      expect(String(journalMode).toLowerCase()).toBe('wal');
      expect(foreignKeys).toBe(1);
      expect(appliedFirst).toContain('0000_init.sql');
      expect(appliedSecond).toEqual([]);

      // 2. 写入完整业务数据并关闭实例
      const store1 = new SqliteVaultStore({
        dbPath,
        cipher: new AesGcmSecretCipher(key)
      });
      const track = store1.upsertCanonicalTrack({
        userId: 'local-owner',
        isrc: 'CNZ102300099',
        title: '夜曲',
        artist: '周杰伦',
        album: '十一月的萧邦',
        releaseYear: 2005
      });
      store1.linkPlatformItem({
        userId: 'local-owner',
        canonicalTrackId: track.id,
        platform: 'qishui',
        role: 'source',
        platformTrackId: 'qs-live-99',
        rawTitle: '夜曲',
        rawArtist: '周杰伦',
        syncStatus: 'synced'
      });
      store1.linkPlatformItem({
        userId: 'local-owner',
        canonicalTrackId: track.id,
        platform: 'apple_music',
        role: 'target',
        platformTrackId: 'am-live-99',
        rawTitle: '夜曲',
        rawArtist: '周杰伦',
        syncStatus: 'synced'
      });
      store1.saveAccount({
        userId: 'local-owner',
        platform: 'apple_music',
        status: 'connected',
        plaintextCredentials: 'music-user-token-live-xyz',
        cursor: 'v1'
      });
      store1.recordSyncEvent({
        userId: 'local-owner',
        canonicalTrackId: track.id,
        sourcePlatform: 'qishui',
        targetPlatform: 'apple_music',
        resolutionStage: 'deterministic',
        status: 'synced',
        reason: 'live roundtrip'
      });
      store1.close();

      // 3. 重新打开校验完整回读与密文安全
      const store2 = new SqliteVaultStore({
        dbPath,
        cipher: new AesGcmSecretCipher(key)
      });
      const detail = store2.getTrackDetail('local-owner', track.id);
      expect(detail?.canonical.title).toBe('夜曲');
      expect(detail?.canonical.isrc).toBe('CNZ102300099');
      expect(detail?.sourceItems).toHaveLength(1);
      expect(detail?.targetItems).toHaveLength(1);
      expect(detail?.recentEvents).toHaveLength(1);
      expect(store2.getAccount('local-owner', 'apple_music')?.credentials).toBe(
        'music-user-token-live-xyz'
      );
      store2.close();

      // 4. 确认底层表结构确实包含全部 5 张核心表
      const inspectDb = new Database(dbPath, { readonly: true });
      try {
        const tables = inspectDb
          .prepare(
            "SELECT name FROM sqlite_master WHERE type='table' ORDER BY name"
          )
          .all() as Array<{ name: string }>;
        const names = tables.map((t) => t.name);
        expect(names).toContain('canonical_tracks');
        expect(names).toContain('platform_items');
        expect(names).toContain('sync_events');
        expect(names).toContain('platform_accounts');
        expect(names).toContain('entitlements');
      } finally {
        inspectDb.close();
      }
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('多连接并发 migrate / upsert / link / saveAccount 零异常且返回同一记录', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'music-pilot-concurrent-'));
    const dbPath = join(tempDir, 'vault-concurrent.sqlite');
    const key = randomBytes(32);

    try {
      // 并发执行迁移
      const conns = Array.from({ length: 4 }, () => openSqliteConnection(dbPath));
      await Promise.all(
        conns.map((conn) => Promise.resolve().then(() => runSqliteMigrations(conn)))
      );
      for (const conn of conns) {
        expect(conn.pragma('busy_timeout', { simple: true })).toBe(5000);
        conn.close();
      }

      // 多连接并发写入同一业务键
      const stores = Array.from(
        { length: 4 },
        () =>
          new SqliteVaultStore({
            dbPath,
            cipher: new AesGcmSecretCipher(key)
          })
      );
      try {
        const tracks = await Promise.all(
          stores.map((s) =>
            Promise.resolve().then(() =>
              s.upsertCanonicalTrack({
                userId: 'concurrent-user',
                isrc: 'CNZ102399999',
                title: '并发测试',
                artist: '测试艺人'
              })
            )
          )
        );
        const firstTrackId = tracks[0]?.id;
        expect(tracks.every((t) => t.id === firstTrackId)).toBe(true);

        const items = await Promise.all(
          stores.map((s) =>
            Promise.resolve().then(() =>
              s.linkPlatformItem({
                userId: 'concurrent-user',
                canonicalTrackId: firstTrackId ?? '',
                platform: 'qishui',
                role: 'source',
                platformTrackId: 'qs-concurrent-1',
                rawTitle: '并发测试',
                rawArtist: '测试艺人',
                syncStatus: 'synced'
              })
            )
          )
        );
        const firstItemId = items[0]?.id;
        expect(items.every((i) => i.id === firstItemId)).toBe(true);

        const accounts = await Promise.all(
          stores.map((s) =>
            Promise.resolve().then(() =>
              s.saveAccount({
                userId: 'concurrent-user',
                platform: 'qishui',
                status: 'connected',
                plaintextCredentials: 'concurrent-secret'
              })
            )
          )
        );
        const firstAccountId = accounts[0]?.id;
        expect(accounts.every((a) => a.id === firstAccountId)).toBe(true);
      } finally {
        for (const s of stores) {
          s.close();
        }
      }
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('4 个 worker 线程屏障冷开全新磁盘库并迁移零报错', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'music-pilot-cold-wal-'));
    const dbPath = join(tempDir, 'vault-cold.sqlite');
    const barrierBuf = new SharedArrayBuffer(4);
    const workerCount = 4;
    const migrateModuleUrl = pathToFileURL(
      resolve('dist/packages/core/src/storage/sqlite/migrate.js')
    ).href;

    const workerScript = `
      import { workerData, parentPort } from 'node:worker_threads';
      import { openSqliteConnection, runSqliteMigrations } from ${JSON.stringify(migrateModuleUrl)};
      const arr = new Int32Array(workerData.barrierBuf);
      const arrived = Atomics.add(arr, 0, 1) + 1;
      if (arrived < workerData.workerCount) {
        Atomics.wait(arr, 0, arrived, 5000);
      } else {
        Atomics.notify(arr, 0, workerData.workerCount);
      }
      const conn = openSqliteConnection(workerData.dbPath);
      const applied = runSqliteMigrations(conn);
      const mode = conn.pragma('journal_mode', { simple: true });
      conn.close();
      parentPort.postMessage({ ok: true, applied, mode });
    `;

    try {
      const results = await Promise.all(
        Array.from(
          { length: workerCount },
          () =>
            new Promise<{ ok: boolean; applied: string[]; mode: string }>(
              (resolve, reject) => {
                const worker = new Worker(workerScript, {
                  eval: true,
                  workerData: { dbPath, barrierBuf, workerCount }
                });
                worker.once('message', (msg) =>
                  resolve(msg as { ok: boolean; applied: string[]; mode: string })
                );
                worker.once('error', reject);
                worker.once('exit', (code) => {
                  if (code !== 0) {
                    reject(new Error(`worker exited with code ${code}`));
                  }
                });
              }
            )
        )
      );

      expect(results).toHaveLength(workerCount);
      expect(results.every((r) => r.ok && String(r.mode).toLowerCase() === 'wal')).toBe(
        true
      );
      const appliedCounts = results.filter((r) => r.applied.includes('0000_init.sql'));
      expect(appliedCounts).toHaveLength(1);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
