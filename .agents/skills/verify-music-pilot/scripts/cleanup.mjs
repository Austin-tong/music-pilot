#!/usr/bin/env node
import { existsSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  MANAGED_MARKER_FILE,
  canonicalizePath,
  getOverlapReason,
  getProtectedPathReason
} from './path-safety.mjs';

function parseArgs(argv) {
  let stateFile = '';
  let dataDir = '';
  let keepDataDir = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--state-file') stateFile = resolve(argv[++i]);
    else if (arg === '--data-dir') dataDir = resolve(argv[++i]);
    else if (arg === '--keep-data-dir') keepDataDir = true;
  }
  if (!stateFile && dataDir) {
    stateFile = join(dataDir, 'verify-instance.json');
  }
  return { stateFile, dataDir, keepDataDir };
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
const stopResult = await stopPid(meta.pid);

const realDataDir = canonicalizePath(meta.dataDir);
const realEvidenceDir = meta.evidenceDir ? canonicalizePath(meta.evidenceDir) : '';

const protectedReason = getProtectedPathReason(realDataDir);
const overlapReason = getOverlapReason(realDataDir, realEvidenceDir);
const markerPath = join(realDataDir, MANAGED_MARKER_FILE);
const hasMarker = existsSync(markerPath);

const refusalReason =
  protectedReason ||
  overlapReason ||
  (!hasMarker ? `missing managed marker file (${MANAGED_MARKER_FILE}) in dataDir: ${realDataDir}` : null);

if (refusalReason && !args.keepDataDir) {
  console.error(
    JSON.stringify(
      {
        ok: false,
        pid: meta.pid,
        stopResult,
        refusedDeletion: true,
        dataDirRemoved: false,
        dataDir: realDataDir,
        error: refusalReason
      },
      null,
      2
    )
  );
  process.exit(1);
}

// 仅清理已校验为专属管理的临时 dataDir，严禁删除 evidenceDir
if (args.keepDataDir) {
  // 重启场景：只停进程，保留临时 dataDir 供下一代实例复用。
  console.log(
    JSON.stringify(
      {
        ok: stopResult.stopped,
        pid: meta.pid,
        stopResult,
        dataDirRemoved: false,
        dataDirKept: true,
        dataDir: realDataDir,
        evidencePreserved: null
      },
      null,
      2
    )
  );
  process.exit(stopResult.stopped ? 0 : 1);
}

rmSync(realDataDir, { recursive: true, force: true });
const dataDirRemoved = !existsSync(realDataDir);

let evidenceSummary = null;
if (realEvidenceDir) {
  const exists = existsSync(realEvidenceDir);
  evidenceSummary = {
    path: realEvidenceDir,
    exists,
    files: exists ? readdirSync(realEvidenceDir).sort() : []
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
      dataDir: realDataDir,
      evidencePreserved: evidenceSummary
    },
    null,
    2
  )
);
process.exit(ok ? 0 : 1);
