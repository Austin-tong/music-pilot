#!/usr/bin/env node
import { spawn } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  MANAGED_MARKER_FILE,
  canonicalizePath,
  getOverlapReason,
  getProtectedPathReason
} from './path-safety.mjs';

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
    multiPlatform: false,
    antibanDemo: false,
    timeoutMs: 15_000,
    reuseDataDir: false,
    masterKeyFile: ''
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--port') opts.port = Number(argv[++i] ?? '0');
    else if (arg === '--data-dir') opts.dataDir = resolve(argv[++i]);
    else if (arg === '--evidence-dir') opts.evidenceDir = resolve(argv[++i]);
    else if (arg === '--master-key-file') opts.masterKeyFile = resolve(argv[++i]);
    else if (arg === '--with-auth') opts.withAuth = true;
    else if (arg === '--password') opts.password = argv[++i] ?? '';
    else if (arg === '--no-seed') opts.seedDemo = false;
    else if (arg === '--multi-platform') opts.multiPlatform = true;
    else if (arg === '--antiban-demo') opts.antibanDemo = true;
    else if (arg === '--reuse-data-dir') opts.reuseDataDir = true;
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
const realDataDir = canonicalizePath(opts.dataDir);
const realEvidenceDir = opts.evidenceDir ? canonicalizePath(opts.evidenceDir) : '';

const protectedReason = getProtectedPathReason(realDataDir);
if (protectedReason) {
  console.error(JSON.stringify({ ok: false, error: protectedReason }));
  process.exit(1);
}

const overlapReason = getOverlapReason(realDataDir, realEvidenceDir);
if (overlapReason) {
  console.error(JSON.stringify({ ok: false, error: overlapReason }));
  process.exit(1);
}

// 外部传入的 --master-key-file 会被 verify-server.mjs 读取甚至创建，必须与 dataDir 同级做路径安全校验：
// 先解析符号链接得到真实路径，再拒绝根目录、用户主目录、~/.music-pilot 及其子路径。
const realMasterKeyFile = opts.masterKeyFile ? canonicalizePath(opts.masterKeyFile) : '';
if (realMasterKeyFile) {
  const keyProtectedReason = getProtectedPathReason(realMasterKeyFile);
  if (keyProtectedReason) {
    console.error(
      JSON.stringify({
        ok: false,
        error: `--master-key-file rejected: ${keyProtectedReason}`,
        masterKeyFile: realMasterKeyFile
      })
    );
    process.exit(1);
  }
}

if (existsSync(realDataDir)) {
  const stat = statSync(realDataDir);
  if (!stat.isDirectory()) {
    console.error(JSON.stringify({ ok: false, error: `dataDir is not a directory: ${realDataDir}` }));
    process.exit(1);
  }
  const entries = readdirSync(realDataDir);
  if (opts.reuseDataDir) {
    // 重启场景：仅允许复用带有本工具托管标记的 dataDir，绝不复用任意外部目录。
    if (!entries.includes(MANAGED_MARKER_FILE)) {
      console.error(
        JSON.stringify({
          ok: false,
          error: `refusing to reuse dataDir without managed marker (${MANAGED_MARKER_FILE}): ${realDataDir}`
        })
      );
      process.exit(1);
    }
  } else {
    const nonMarkerEntries = entries.filter((entry) => entry !== MANAGED_MARKER_FILE);
    if (nonMarkerEntries.length > 0) {
    console.error(
      JSON.stringify({
        ok: false,
        error: `refusing to use non-empty dataDir (may contain existing data): ${realDataDir}`,
        entries: nonMarkerEntries.slice(0, 10)
      })
    );
    process.exit(1);
    }
  }
}

const migrateEntry = join(REPO_ROOT, 'dist/packages/core/src/storage/sqlite/cli-migrate.js');
const serverEntry = join(REPO_ROOT, 'dist/packages/server/src/server.js');
const webIndex = join(REPO_ROOT, 'packages/web/dist/index.html');

if (!existsSync(migrateEntry) || !existsSync(serverEntry) || !existsSync(webIndex)) {
  console.error('Missing build artifacts (dist/ or packages/web/dist/). Run `npm run build` first.');
  process.exit(1);
}

mkdirSync(realDataDir, { recursive: true, mode: 0o700 });
writeFileSync(
  join(realDataDir, MANAGED_MARKER_FILE),
  JSON.stringify({ managedBy: 'verify-music-pilot', createdAt: Date.now() }) + '\n',
  { encoding: 'utf8', mode: 0o600 }
);

if (realEvidenceDir) {
  mkdirSync(realEvidenceDir, { recursive: true });
}

const dbPath = join(realDataDir, 'music-pilot.sqlite');
await runCommand(process.execPath, [migrateEntry, dbPath], { VAULT_DB_PATH: dbPath });

const stateFile = join(realDataDir, 'verify-instance.json');
if (opts.reuseDataDir && existsSync(stateFile)) {
  // 避免 waitForReady 读到上一代实例的过期元数据。
  rmSync(stateFile, { force: true });
}

const logPath = join(realDataDir, 'server.log');
const logFd = openSync(logPath, 'a');
const serverArgs = [
  join(SCRIPT_DIR, 'verify-server.mjs'),
  '--host',
  '127.0.0.1',
  '--port',
  String(opts.port),
  '--data-dir',
  realDataDir,
  '--db-path',
  dbPath
];
if (realEvidenceDir) {
  serverArgs.push('--evidence-dir', realEvidenceDir);
}
if (realMasterKeyFile) {
  serverArgs.push('--master-key-file', realMasterKeyFile);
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
if (opts.multiPlatform) {
  serverArgs.push('--multi-platform');
}
if (opts.antibanDemo) {
  serverArgs.push('--antiban-demo');
}

const child = spawn(process.execPath, serverArgs, {
  cwd: REPO_ROOT,
  detached: true,
  stdio: ['ignore', logFd, logFd]
});
// 在 unref 之前立刻落盘 detached 子进程 PID：即使 verify-instance.json 尚未写出，
// 上层编排器（run-e2e.mjs）也能在收到信号时按此文件停掉残留的 detached server。
try {
  writeFileSync(join(realDataDir, 'server.pid'), `${child.pid}\n`, {
    encoding: 'utf8',
    mode: 0o600
  });
} catch {
  // PID 落盘失败不应阻断启动；verify-instance.json 仍是主要元数据来源。
}
child.unref();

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
