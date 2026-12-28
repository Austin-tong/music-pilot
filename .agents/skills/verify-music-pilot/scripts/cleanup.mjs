#!/usr/bin/env node
import { existsSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';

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
  return { stateFile, dataDir };
}

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function stopPid(pid) {
  if (!Number.isInteger(pid) || pid <= 1) {
    return { stopped: false, reason: 'invalid_pid' };
  }
  if (!isPidAlive(pid)) {
    return { stopped: true, signal: null, alreadyExited: true };
  }
  try {
    process.kill(pid, 'SIGTERM');
  } catch {
    return { stopped: true, signal: 'SIGTERM', alreadyExited: true };
  }

  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) {
      return { stopped: true, signal: 'SIGTERM', alreadyExited: false };
    }
    await new Promise((r) => setTimeout(r, 100));
  }

  try {
    process.kill(pid, 'SIGKILL');
  } catch {
    return { stopped: true, signal: 'SIGKILL', alreadyExited: true };
  }

  const killDeadline = Date.now() + 2000;
  while (Date.now() < killDeadline) {
    if (!isPidAlive(pid)) {
      return { stopped: true, signal: 'SIGKILL', alreadyExited: false };
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  return { stopped: !isPidAlive(pid), signal: 'SIGKILL', alreadyExited: false };
}

const args = parseArgs(process.argv.slice(2));
if (!args.stateFile || !existsSync(args.stateFile)) {
  console.error(JSON.stringify({ ok: false, error: `state file not found: ${args.stateFile || '(missing --data-dir)'}` }));
  process.exit(1);
}

const meta = JSON.parse(readFileSync(args.stateFile, 'utf8'));
const targetDataDir = resolve(meta.dataDir);
const stopResult = await stopPid(meta.pid);

// 仅清理临时 dataDir，严禁删除 evidenceDir
rmSync(targetDataDir, { recursive: true, force: true });
const dataDirRemoved = !existsSync(targetDataDir);

let evidenceSummary = null;
if (meta.evidenceDir) {
  const exists = existsSync(meta.evidenceDir);
  evidenceSummary = {
    path: meta.evidenceDir,
    exists,
    files: exists ? readdirSync(meta.evidenceDir).sort() : []
  };
}

const ok = stopResult.stopped && dataDirRemoved;
console.log(
  JSON.stringify(
    {
      ok,
      pid: meta.pid,
      stopResult,
      dataDirRemoved,
      dataDir: targetDataDir,
      evidencePreserved: evidenceSummary
    },
    null,
    2
  )
);
process.exit(ok ? 0 : 1);
