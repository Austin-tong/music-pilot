#!/usr/bin/env node
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import Database from 'better-sqlite3';

function parseArgs(argv) {
  let stateFile = '';
  let dataDir = '';
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--state-file') stateFile = resolve(argv[++i]);
    else if (arg === '--data-dir') dataDir = resolve(argv[++i]);
  }
  if (!stateFile && dataDir) {
    stateFile = join(dataDir, 'verify-instance.json');
  }
  return { stateFile };
}

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

const { stateFile } = parseArgs(process.argv.slice(2));
if (!stateFile || !existsSync(stateFile)) {
  console.error(JSON.stringify({ ok: false, error: `state file not found: ${stateFile || '(missing --data-dir)'}` }));
  process.exit(1);
}

const meta = JSON.parse(readFileSync(stateFile, 'utf8'));
const checks = [];

const pidAlive = isPidAlive(meta.pid);
checks.push({ name: 'process_alive', ok: pidAlive, pid: meta.pid });

let healthOk = false;
let healthBody = null;
try {
  const res = await fetch(`${meta.url}/health`);
  healthBody = await res.json();
  healthOk = res.ok && healthBody.status === 'ok' && healthBody.database === 'connected';
} catch (err) {
  healthBody = { error: err instanceof Error ? err.message : String(err) };
}
checks.push({ name: 'health_endpoint', ok: healthOk, url: `${meta.url}/health`, detail: healthBody });

let webOk = false;
let webStatus = 0;
try {
  const res = await fetch(`${meta.url}/`);
  webStatus = res.status;
  const html = await res.text();
  webOk = res.ok && html.toLowerCase().includes('<div id="root"');
} catch {
  webOk = false;
}
checks.push({ name: 'web_index', ok: webOk, status: webStatus });

let authOk = false;
let authBody = null;
try {
  const res = await fetch(`${meta.url}/v1/auth/status`);
  authBody = await res.json();
  authOk = res.ok && Boolean(authBody.authEnabled) === Boolean(meta.authEnabled);
} catch (err) {
  authBody = { error: err instanceof Error ? err.message : String(err) };
}
checks.push({ name: 'auth_status', ok: authOk, detail: authBody });

let dbOk = false;
let migrations = [];
let trackCount = 0;
try {
  const db = new Database(meta.dbPath, { readonly: true, fileMustExist: true });
  try {
    migrations = db
      .prepare('SELECT filename FROM "__schema_migrations" ORDER BY filename')
      .all()
      .map((row) => row.filename);
    const row = db.prepare('SELECT COUNT(*) AS cnt FROM canonical_tracks').get();
    trackCount = Number(row.cnt ?? 0);
    dbOk = migrations.includes('0000_init.sql') && migrations.includes('0001_pr5_l1_web.sql');
  } finally {
    db.close();
  }
} catch (err) {
  dbOk = false;
  migrations = [err instanceof Error ? err.message : String(err)];
}
checks.push({ name: 'sqlite_migrations', ok: dbOk, dbPath: meta.dbPath, migrations, trackCount });

const allOk = checks.every((c) => c.ok);
console.log(JSON.stringify({ ok: allOk, url: meta.url, port: meta.port, dataDir: meta.dataDir, checks }, null, 2));
process.exit(allOk ? 0 : 1);
