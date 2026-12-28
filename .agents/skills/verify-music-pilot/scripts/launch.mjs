#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, openSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(SCRIPT_DIR, '../../../..');

function parseArgs(argv) {
  const runId = `${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
  const opts = {
    port: 0,
    dataDir: join(tmpdir(), `verify-music-pilot-data-${runId}`),
    evidenceDir: '',
    withAuth: false,
    password: '',
    seedDemo: true,
    timeoutMs: 15_000
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--port') opts.port = Number(argv[++i] ?? '0');
    else if (arg === '--data-dir') opts.dataDir = resolve(argv[++i]);
    else if (arg === '--evidence-dir') opts.evidenceDir = resolve(argv[++i]);
    else if (arg === '--with-auth') opts.withAuth = true;
    else if (arg === '--password') opts.password = argv[++i] ?? '';
    else if (arg === '--no-seed') opts.seedDemo = false;
    else if (arg === '--timeout-ms') opts.timeoutMs = Number(argv[++i] ?? '15000');
  }
  return opts;
}

function runCommand(cmd, args, env = {}) {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(cmd, args, {
      cwd: REPO_ROOT,
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let stderr = '';
    child.stderr.on('data', (chunk) => {
      stderr += String(chunk);
    });
    child.on('error', rejectPromise);
    child.on('exit', (code) => {
      if (code === 0) resolvePromise();
      else rejectPromise(new Error(`command failed (${code}): ${stderr.trim()}`));
    });
  });
}

async function waitForReady(stateFile, expectedAuth, expectedSeeded, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let lastError = 'instance metadata not written yet';

  while (Date.now() < deadline) {
    if (existsSync(stateFile)) {
      try {
        const meta = JSON.parse(readFileSync(stateFile, 'utf8'));
        const healthRes = await fetch(`${meta.url}/health`);
        if (!healthRes.ok) {
          lastError = `/health returned ${healthRes.status}`;
        } else {
          const health = await healthRes.json();
          if (health.status !== 'ok' || health.database !== 'connected') {
            lastError = `/health body unexpected: ${JSON.stringify(health)}`;
          } else {
            const pageRes = await fetch(`${meta.url}/`);
            const html = await pageRes.text();
            if (!pageRes.ok || !html.toLowerCase().includes('<div id="root"')) {
              lastError = `static web root not ready (status=${pageRes.status})`;
            } else {
              const authRes = await fetch(`${meta.url}/v1/auth/status`);
              const auth = await authRes.json();
              if (!authRes.ok || Boolean(auth.authEnabled) !== expectedAuth) {
                lastError = `/v1/auth/status mismatch: ${JSON.stringify(auth)}`;
              } else if (!expectedAuth && expectedSeeded) {
                const tracksRes = await fetch(`${meta.url}/v1/vault/tracks?limit=10`);
                const tracks = await tracksRes.json();
                if (!tracksRes.ok || (tracks.total ?? 0) < 1) {
                  lastError = `seeded tracks not visible yet: ${JSON.stringify(tracks)}`;
                } else {
                  return meta;
                }
              } else {
                return meta;
              }
            }
          }
        }
      } catch (err) {
        lastError = err instanceof Error ? err.message : String(err);
      }
    }
    await new Promise((r) => setTimeout(r, 150));
  }

  throw new Error(`verify-music-pilot launch timed out after ${timeoutMs}ms: ${lastError}`);
}

const opts = parseArgs(process.argv.slice(2));
const migrateEntry = join(REPO_ROOT, 'dist/packages/core/src/storage/sqlite/cli-migrate.js');
const serverEntry = join(REPO_ROOT, 'dist/packages/server/src/server.js');
const webIndex = join(REPO_ROOT, 'packages/web/dist/index.html');

if (!existsSync(migrateEntry) || !existsSync(serverEntry) || !existsSync(webIndex)) {
  console.error('Missing build artifacts (dist/ or packages/web/dist/). Run `npm run build` first.');
  process.exit(1);
}

mkdirSync(opts.dataDir, { recursive: true, mode: 0o700 });
if (opts.evidenceDir) {
  mkdirSync(opts.evidenceDir, { recursive: true });
}

const dbPath = join(opts.dataDir, 'music-pilot.sqlite');
await runCommand(process.execPath, [migrateEntry, dbPath], { VAULT_DB_PATH: dbPath });

const logPath = join(opts.dataDir, 'server.log');
const logFd = openSync(logPath, 'a');
const serverArgs = [
  join(SCRIPT_DIR, 'verify-server.mjs'),
  '--host',
  '127.0.0.1',
  '--port',
  String(opts.port),
  '--data-dir',
  opts.dataDir,
  '--db-path',
  dbPath
];
if (opts.evidenceDir) {
  serverArgs.push('--evidence-dir', opts.evidenceDir);
}
if (opts.withAuth) {
  serverArgs.push('--with-auth');
  if (opts.password) {
    serverArgs.push('--password', opts.password);
  }
}
if (!opts.seedDemo) {
  serverArgs.push('--no-seed');
}

const child = spawn(process.execPath, serverArgs, {
  cwd: REPO_ROOT,
  detached: true,
  stdio: ['ignore', logFd, logFd]
});
child.unref();

const stateFile = join(opts.dataDir, 'verify-instance.json');
try {
  const meta = await waitForReady(stateFile, opts.withAuth, opts.seedDemo, opts.timeoutMs);
  console.log(JSON.stringify({ ok: true, stateFile, logPath, ...meta }, null, 2));
} catch (error) {
  try {
    process.kill(child.pid, 'SIGTERM');
  } catch {
    // 忽略已退出进程
  }
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}
