import { mkdirSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';

const CURRENT_DIR = dirname(fileURLToPath(import.meta.url));

/**
 * 定位 SQL 迁移目录（兼容源码运行与 dist/ 编译后运行）。
 */
export function resolveMigrationsDir(): string {
  const candidates = [
    resolve(CURRENT_DIR, '../../../drizzle'),
    resolve(CURRENT_DIR, '../../../../../../packages/core/drizzle')
  ];
  for (const dir of candidates) {
    try {
      const files = readdirSync(dir);
      if (files.some((f) => f.endsWith('.sql'))) {
        return dir;
      }
    } catch {
      // 继续尝试下一个候选路径
    }
  }
  throw new Error(`未找到 SQLite 迁移目录，已尝试: ${candidates.join(', ')}`);
}

function sleepSyncMs(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function enableWalWithRetry(sqlite: Database.Database): void {
  const maxAttempts = 20;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      sqlite.pragma('journal_mode = WAL');
      return;
    } catch (error) {
      const code =
        typeof error === 'object' && error !== null && 'code' in error
          ? String(error.code)
          : '';
      const isBusy =
        code === 'SQLITE_BUSY' ||
        code === 'SQLITE_LOCKED' ||
        (error instanceof Error && /database is locked/i.test(error.message));
      if (!isBusy || attempt === maxAttempts) {
        throw error;
      }
      sleepSyncMs(10 + Math.min(attempt * 5, 50));
    }
  }
}

/**
 * 打开 SQLite 连接并启用 WAL 模式与外键约束。
 */
export function openSqliteConnection(dbPath: string): Database.Database {
  if (dbPath !== ':memory:') {
    mkdirSync(dirname(resolve(dbPath)), { recursive: true });
  }
  const sqlite = new Database(dbPath);
  sqlite.pragma('busy_timeout = 5000');
  enableWalWithRetry(sqlite);
  sqlite.pragma('foreign_keys = ON');
  return sqlite;
}

/**
 * 执行幂等 SQL 迁移并记录已应用文件至 __schema_migrations。
 * 使用 BEGIN IMMEDIATE 事务避免多连接并发启动冲突。
 */
export function runSqliteMigrations(
  sqlite: Database.Database,
  migrationsDir = resolveMigrationsDir()
): string[] {
  const files = readdirSync(migrationsDir)
    .filter((file) => file.endsWith('.sql'))
    .sort();

  const applyAll = sqlite.transaction(() => {
    sqlite.exec(`
      CREATE TABLE IF NOT EXISTS "__schema_migrations" (
        "filename" text PRIMARY KEY NOT NULL,
        "applied_at" integer NOT NULL
      );
    `);

    const appliedRows = sqlite
      .prepare('SELECT filename FROM "__schema_migrations"')
      .all() as Array<{ filename: string }>;
    const applied = new Set(appliedRows.map((row) => row.filename));

    const newlyApplied: string[] = [];
    const insertMigration = sqlite.prepare(
      'INSERT INTO "__schema_migrations" (filename, applied_at) VALUES (?, ?)'
    );

    for (const file of files) {
      if (applied.has(file)) {
        continue;
      }
      const sqlText = readFileSync(join(migrationsDir, file), 'utf8');
      const statements = sqlText
        .split('--> statement-breakpoint')
        .map((chunk) => chunk.trim())
        .filter((chunk) => chunk.length > 0);

      for (const stmt of statements) {
        sqlite.exec(stmt);
      }
      insertMigration.run(file, Date.now());
      newlyApplied.push(file);
    }

    return newlyApplied;
  });

  return applyAll.immediate();
}
