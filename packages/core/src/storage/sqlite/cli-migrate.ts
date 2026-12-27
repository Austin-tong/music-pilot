import { resolve } from 'node:path';
import { openSqliteConnection, runSqliteMigrations } from './migrate.js';

const dbPath = resolve(process.env.VAULT_DB_PATH ?? process.argv[2] ?? 'state/vault.sqlite');
const sqlite = openSqliteConnection(dbPath);
try {
  const applied = runSqliteMigrations(sqlite);
  console.log(
    JSON.stringify({
      ok: true,
      dbPath,
      applied
    })
  );
} finally {
  sqlite.close();
}
