#!/usr/bin/env node
/**
 * music-pilot v2 一条命令可重复执行的确定性浏览器 E2E 回归套件。
 *
 * 覆盖 7 个真实用户路径场景（编译后的真实 Fastify + 真实 packages/web/dist +
 * 真实临时 SQLite + 回环确定性 mock）：
 *   1. 1280x800 / 390x844 双端三页布局与触控健康
 *   2. 音乐库筛选、详情抽屉换绑与最近红心横条复位
 *   3. 平台连接 AI 开关持久化 + 同步触发与幂等
 *   4. 管理员口令鉴权闭环（独立 --with-auth 实例）
 *   5. 真实 OS 进程重启持久化与全部实例服务端日志 / SQLite 敏感扫描
 *   6. 五平台连接卡片与按平台独立历史导入配置持久化 + 断开保曲库（独立 --multi-platform 实例）
 *   7. 多目标 429 冷却跨路由隔离 + Apple 搜歌零个人头 + 单曲 400 不阻塞 + 零恐吓文案（独立 --antiban-demo 实例）
 *
 * 用法：
 *   node .agents/skills/verify-music-pilot/scripts/run-e2e.mjs [选项]
 *
 * 选项：
 *   --evidence-dir <dir>     指定证据目录（保留截图与 report.json / report.md）
 *   --keep-evidence          保留自动创建的临时证据目录
 *   --port <n>               main 实例端口（默认 0 = 自动分配空闲端口）
 *   --chromium <path>        指定 Chromium 可执行文件
 *   --python <path>          指定已安装 playwright 的 Python 解释器
 *   --launch-timeout-ms <n>  实例就绪超时（默认 30000）
 *
 * 退出码：0 全部通过；1 存在失败；2 环境不可用（缺少浏览器驱动 / 构建产物 / 参数被路径安全拒绝）。
 */
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  canonicalizePath,
  getOverlapReason,
  getProtectedPathReason,
  getSymlinkPathReason
} from './path-safety.mjs';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(SCRIPT_DIR, '../../../..');
const LAUNCH = join(SCRIPT_DIR, 'launch.mjs');
const CLEANUP = join(SCRIPT_DIR, 'cleanup.mjs');
const DRIVER = join(SCRIPT_DIR, 'e2e-driver.py');
const EXPECTED_PHASES = ['main', 'persist', 'auth', 'v21', 'antiban', 'scan'];

/** 每个阶段必须完整执行、唯一且全部通过的固定步骤 ID 清单，防止漏跑整步仍假通过。 */
const EXPECTED_STEP_IDS = {
  main: [
    's1_desktop_layout',
    's1_mobile_layout',
    's1_clean_initial',
    's2_filter_and_rebind',
    's2_recent_strip_stable',
    's3_ai_switch_persistence',
    's3_sync_and_idempotency',
    's3_clean_final'
  ],
  persist: ['s5_tracks_survive', 's5_settings_survive', 's5_persist_clean'],
  auth: [
    's4_unauthenticated_401',
    's4_wrong_password',
    's4_correct_password',
    's4_logout_revokes',
    's4_auth_clean'
  ],
  v21: [
    's6_five_platforms_desktop',
    's6_five_platforms_mobile',
    's6_per_platform_import_persistence',
    's6_disconnect_preserves_vault',
    's6_v21_clean'
  ],
  antiban: [
    's7_multitarget_429_and_single_400',
    's7_apple_catalog_headers',
    's7_cross_route_429_isolation',
    's7_zero_scary_copy',
    's7_antiban_clean'
  ],
  scan: ['s5_scan_logs', 's5_scan_sqlite', 's5_scan_http_responses']
};

/** 证据目录内会被本脚本或驱动写入的全部产物基名（含 s1..s7 全部截图）。 */
const SCREENSHOT_BASENAMES = [
  's1-desktop-vault.png',
  's1-desktop-activity.png',
  's1-desktop-connections.png',
  's1-mobile-vault.png',
  's1-mobile-activity.png',
  's1-mobile-connections.png',
  's2-search.png',
  's2-attention.png',
  's2-rebind-qilixiang.png',
  's2-after-rebind.png',
  's2-strip-scrolled.png',
  's2-strip-reset.png',
  's3-ai-off.png',
  's3-ai-off-after-reload.png',
  's3-after-first-sync.png',
  's3-after-second-sync.png',
  's4-locked.png',
  's4-wrong-password.png',
  's4-unlocked.png',
  's4-logged-out.png',
  's5-tracks-after-restart.png',
  's5-settings-after-restart.png',
  's6-five-platforms-desktop.png',
  's6-five-platforms-mobile.png',
  's6-per-platform-import-persisted.png',
  's6-after-disconnect-vault-preserved.png',
  's7-antiban-vault.png',
  's7-antiban-activity.png'
];

const ARTIFACT_BASENAMES = [
  'report.json',
  'report.md',
  ...EXPECTED_PHASES.flatMap((phase) => [
    `phase-${phase}.config.json`,
    `phase-${phase}.result.json`
  ]),
  ...SCREENSHOT_BASENAMES
];

/**
 * 写入前守卫：产物路径若已是符号链接（含悬空链接），或解析后落入受保护目录，
 * 一律拒绝写入——否则 writeFileSync 会顺着链接把内容写进 ~/.music-pilot 等保护区。
 */
function assertWritableArtifact(artifactPath) {
  const symlinkReason = getSymlinkPathReason(artifactPath);
  if (symlinkReason) {
    throw new Error(`拒绝写入证据产物：${symlinkReason}`);
  }
  const protectedReason = getProtectedPathReason(canonicalizePath(artifactPath));
  if (protectedReason) {
    throw new Error(`拒绝写入证据产物：${protectedReason}`);
  }
}

const PYTHON_PROBE = [
  'import json, sys',
  'from playwright.sync_api import sync_playwright',
  'exe = sys.argv[1] if len(sys.argv) > 1 and sys.argv[1] else None',
  'with sync_playwright() as p:',
  '    b = p.chromium.launch(headless=True, executable_path=exe)',
  '    v = b.version',
  '    b.close()',
  'print(json.dumps({"ok": True, "version": v}))'
].join('\n');

function parseArgs(argv) {
  const opts = {
    evidenceDir: '',
    keepEvidence: false,
    port: 0,
    chromium: process.env['MUSICPILOT_E2E_CHROMIUM'] ?? '',
    python: process.env['MUSICPILOT_E2E_PYTHON'] ?? '',
    launchTimeoutMs: 30_000
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--evidence-dir') opts.evidenceDir = resolve(argv[++i] ?? '');
    else if (arg === '--keep-evidence') opts.keepEvidence = true;
    else if (arg === '--port') opts.port = Number(argv[++i] ?? '0');
    else if (arg === '--chromium') opts.chromium = resolve(argv[++i] ?? '');
    else if (arg === '--python') opts.python = argv[++i] ?? '';
    else if (arg === '--launch-timeout-ms') opts.launchTimeoutMs = Number(argv[++i] ?? '30000');
  }
  return opts;
}

/** 活跃子进程句柄：信号到达时必须先终止它们，避免它们继续拉起新的 detached server。 */
const activeChildren = new Set();

/** 信号一旦到达就置位：此后任何新拉起的子进程都必须立刻终止，主流程也必须让出退出权。 */
let shuttingDown = false;
let shutdownPromise = null;

function trackChild(child) {
  activeChildren.add(child);
  child.on('exit', () => activeChildren.delete(child));
  child.on('error', () => activeChildren.delete(child));
  if (shuttingDown) {
    try {
      child.kill('SIGKILL');
    } catch {
      // 已退出
    }
  }
  return child;
}

function runNodeCapture(args, { label }) {
  return new Promise((resolvePromise) => {
    const child = trackChild(
      spawn(process.execPath, args, {
        cwd: REPO_ROOT,
        stdio: ['ignore', 'pipe', 'pipe']
      })
    );
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += String(chunk);
    });
    child.stderr.on('data', (chunk) => {
      stderr += String(chunk);
    });
    child.on('error', (err) => {
      resolvePromise({ code: -1, stdout, stderr: `${stderr}\n${err.message}` });
    });
    child.on('exit', (code) => {
      resolvePromise({ code: code ?? -1, stdout, stderr });
    });
  });
}

async function runNode(args, { label }) {
  const { code, stdout, stderr } = await runNodeCapture(args, { label });
  if (code === 0) return { stdout, stderr };
  throw new Error(`${label} 退出码 ${code}\nstdout: ${stdout.trim()}\nstderr: ${stderr.trim()}`);
}

function runDriver(python, args, { label }) {
  return new Promise((resolvePromise) => {
    const child = trackChild(
      spawn(python, args, {
        cwd: REPO_ROOT,
        stdio: ['ignore', 'pipe', 'pipe']
      })
    );
    let stdout = '';
    let stderr = '';
    const forward = (stream, chunk) => {
      for (const line of String(chunk).split('\n')) {
        if (line.trim()) stream.write(`[${label}] ${line}\n`);
      }
    };
    child.stdout.on('data', (chunk) => {
      stdout += String(chunk);
      forward(process.stdout, chunk);
    });
    child.stderr.on('data', (chunk) => {
      stderr += String(chunk);
      forward(process.stderr, chunk);
    });
    child.on('error', (err) => {
      resolvePromise({ code: -1, stdout, stderr: `${stderr}\n${err.message}` });
    });
    child.on('exit', (code) => {
      resolvePromise({ code: code ?? -1, stdout, stderr });
    });
  });
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitUntil(predicate, timeoutMs, intervalMs = 100) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  return predicate();
}

/** 不依赖 cleanup.mjs 的兜底停机：SIGTERM → 等待 → SIGKILL → 等待。 */
async function stopPidInline(pid) {
  if (!isPidAlive(pid)) return { pid, stopped: true, signal: null };
  try {
    process.kill(pid, 'SIGTERM');
  } catch {
    return { pid, stopped: !isPidAlive(pid), signal: 'SIGTERM' };
  }
  if (await waitUntil(() => !isPidAlive(pid), 3000)) {
    return { pid, stopped: true, signal: 'SIGTERM' };
  }
  try {
    process.kill(pid, 'SIGKILL');
  } catch {
    // 已退出
  }
  const stopped = await waitUntil(() => !isPidAlive(pid), 2000);
  return { pid, stopped, signal: 'SIGKILL' };
}

function probeBrowserDriver(opts) {
  // 显式传入 --python 时只探测它：覆盖参数不可用必须报错，绝不能静默回退到别的解释器。
  const candidates = (
    opts.python
      ? [opts.python]
      : [
          '/Users/tonry/.local/share/uv/tools/playwright/bin/python',
          'python3',
          'python'
        ]
  ).filter((item, index, list) => Boolean(item) && list.indexOf(item) === index);

  const failures = [];
  for (const candidate of candidates) {
    const result = spawnSync(candidate, ['-c', PYTHON_PROBE, opts.chromium], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      timeout: 120_000
    });
    if (result.error) {
      failures.push(`${candidate}: ${result.error.message}`);
      continue;
    }
    if (result.status === 0) {
      // 必须真的打印出探测 JSON：任何「退出码 0 但无输出」的可执行文件（例如 /usr/bin/true）
      // 都不能被当作可用驱动，否则后续阶段会在驱动未执行的情况下被误判为通过。
      let parsed = null;
      try {
        parsed = JSON.parse(result.stdout.trim());
      } catch {
        parsed = null;
      }
      if (parsed && parsed.ok === true) {
        return {
          ok: true,
          python: candidate,
          chromiumVersion: parsed.version ?? 'unknown',
          failures
        };
      }
      failures.push(`${candidate}: exit 0 但未输出有效探测结果（拒绝把空输出当作可用驱动）`);
      continue;
    }
    failures.push(`${candidate}: exit ${result.status} ${(result.stderr || '').trim().slice(0, 400)}`);
  }
  return { ok: false, python: '', chromiumVersion: '', failures };
}

const opts = parseArgs(process.argv.slice(2));
const startedAt = Date.now();
const runId = `${Date.now().toString(36)}-${randomBytes(6).toString('hex')}`;

// --------------------------------------------------------------------------- //
// P1-2：任何文件写入之前，先对外部传入的 --evidence-dir 做路径安全校验。
// --------------------------------------------------------------------------- //
const requestedEvidenceDir = opts.evidenceDir ? canonicalizePath(opts.evidenceDir) : '';
if (requestedEvidenceDir) {
  const protectedReason = getProtectedPathReason(requestedEvidenceDir);
  if (protectedReason) {
    console.error(`[e2e] 拒绝使用受保护的 --evidence-dir：${protectedReason}`);
    console.error('[e2e] 未创建、未写入任何文件。');
    process.exit(2);
  }

  // 复审 P1-2：证据目录内若预先存在指向受保护区的 report.json / report.md / 截图等产物符号链接，
  // 写入会顺着链接把内容写进外部目录或保护区。这里在任何写入之前一次性扫描并直接拒绝。
  const blockedArtifacts = [];
  const candidateNames = new Set(ARTIFACT_BASENAMES);
  if (existsSync(requestedEvidenceDir)) {
    try {
      for (const entry of readdirSync(requestedEvidenceDir)) {
        candidateNames.add(entry);
      }
    } catch {
      // 读取失败交由后续步骤处理
    }
  }
  for (const basename of candidateNames) {
    const artifactPath = join(requestedEvidenceDir, basename);
    const symlinkReason = getSymlinkPathReason(artifactPath);
    if (symlinkReason) {
      blockedArtifacts.push(symlinkReason);
      continue;
    }
    const artifactProtectedReason = getProtectedPathReason(canonicalizePath(artifactPath));
    if (artifactProtectedReason) {
      blockedArtifacts.push(artifactProtectedReason);
    }
  }
  if (blockedArtifacts.length > 0) {
    console.error('[e2e] 拒绝使用存在符号链接或受保护产物的 --evidence-dir：');
    for (const reason of blockedArtifacts) console.error(`  - ${reason}`);
    console.error('[e2e] 未创建、未写入任何文件。');
    process.exit(2);
  }
}

const requiredArtifacts = [
  join(REPO_ROOT, 'dist/packages/core/src/storage/sqlite/cli-migrate.js'),
  join(REPO_ROOT, 'dist/packages/server/src/server.js'),
  join(REPO_ROOT, 'packages/web/dist/index.html')
];
const missingArtifacts = requiredArtifacts.filter((item) => !existsSync(item));
if (missingArtifacts.length > 0) {
  console.error('缺少构建产物，无法运行 E2E：');
  for (const item of missingArtifacts) console.error(`  - ${item}`);
  console.error('请先执行 `npm run build`，再执行 `npm run test:e2e`。');
  process.exit(2);
}

const probe = probeBrowserDriver(opts);
if (!probe.ok) {
  console.error('未探测到可用的 Playwright Chromium 浏览器驱动，E2E 无法真实执行（拒绝静默假通过）。');
  console.error('已尝试的解释器与失败原因：');
  for (const item of probe.failures) console.error(`  - ${item}`);
  console.error('可操作修复：');
  console.error(
    '  1) 安装 Playwright Chromium：python3 -m pip install playwright && python3 -m playwright install chromium'
  );
  console.error('  2) 或用 --python <解释器路径> 指定已安装 playwright 的 Python；');
  console.error('  3) 或用 --chromium <Chromium 可执行文件路径> 指定本机已安装的 Chromium。');
  process.exit(2);
}

console.log(`[e2e] 浏览器驱动：${probe.python}（Chromium ${probe.chromiumVersion}）`);
console.log(`[e2e] runId：${runId}`);

const tempRoot = mkdtempSync(join(tmpdir(), 'verify-music-pilot-e2e-'));
const mainDataDir = join(tempRoot, 'main');
const authDataDir = join(tempRoot, 'auth');
const v21DataDir = join(tempRoot, 'v21');
const antibanDataDir = join(tempRoot, 'antiban');
const evidenceDir = requestedEvidenceDir || join(tempRoot, 'evidence');
const evidenceIsTemp = !requestedEvidenceDir;
const keepEvidence = Boolean(requestedEvidenceDir) || opts.keepEvidence;

if (requestedEvidenceDir) {
  for (const [label, dir] of [
    ['main', mainDataDir],
    ['auth', authDataDir],
    ['v21', v21DataDir],
    ['antiban', antibanDataDir]
  ]) {
    const overlapReason = getOverlapReason(canonicalizePath(dir), requestedEvidenceDir);
    if (overlapReason) {
      console.error(`[e2e] 拒绝使用与临时数据目录重叠的 --evidence-dir（${label}）：${overlapReason}`);
      rmSync(tempRoot, { recursive: true, force: true });
      process.exit(2);
    }
  }
}

mkdirSync(evidenceDir, { recursive: true });

const authPassword = `e2e-admin-${randomBytes(8).toString('hex')}`;

const SECRETS = [
  'verify-mock-qishui',
  'verify-mock-netease',
  'verify-mock-qq',
  'verify-mock-spotify',
  'verify-mock-spotify-refresh',
  'verify-mock-dev-token',
  'verify-mock-user-token',
  'verify-pass-123',
  authPassword
];

/** @type {{name: string, dataDir: string, stateFile: string}[]} */
const registeredDataDirs = [];
/** @type {{name: string, dataDir: string, stateFile: string, pid: number, url: string, port: number, logPath: string, dbPath: string, seedTrackIds: Record<string, string>}[]} */
const instances = [];
const recordedPids = new Set();
const phaseResults = [];
let cleanupSummary = null;
let cleanedUp = false;

/**
 * P1-3：必须在调用 launch.mjs **之前**登记目标 dataDir，
 * 这样即使信号在就绪等待期间到达，也能按 verify-instance.json / server.pid 停掉 detached server。
 */
function registerDataDir(name, dataDir) {
  const entry = { name, dataDir, stateFile: join(dataDir, 'verify-instance.json') };
  registeredDataDirs.push(entry);
  return entry;
}

function readStateMeta(stateFile) {
  if (!existsSync(stateFile)) return null;
  try {
    return JSON.parse(readFileSync(stateFile, 'utf8'));
  } catch {
    return null;
  }
}

/** 收集某个已登记 dataDir 上可能残留的 detached server PID（状态文件 + server.pid 双来源）。 */
function collectDataDirPids(entry) {
  const pids = new Set();
  const meta = readStateMeta(entry.stateFile);
  if (meta && Number.isInteger(meta.pid) && meta.pid > 1) pids.add(meta.pid);
  const pidFile = join(entry.dataDir, 'server.pid');
  if (existsSync(pidFile)) {
    try {
      const raw = Number(readFileSync(pidFile, 'utf8').trim());
      if (Number.isInteger(raw) && raw > 1) pids.add(raw);
    } catch {
      // 忽略损坏的 PID 文件
    }
  }
  return [...pids];
}

async function launchInstance(name, args, dataDir) {
  // 先登记再拉起：登记失败窗口内的信号也能被安全清理。
  const entry = registerDataDir(name, dataDir);
  const { stdout } = await runNode([LAUNCH, ...args], { label: `launch:${name}` });
  const meta = JSON.parse(stdout);
  const instance = {
    name,
    dataDir: meta.dataDir,
    stateFile: meta.stateFile,
    pid: meta.pid,
    url: meta.url,
    port: meta.port,
    logPath: meta.logPath,
    dbPath: meta.dbPath,
    seedTrackIds: meta.seedTrackIds ?? {}
  };
  instances.push(instance);
  recordedPids.add(meta.pid);
  if (shuttingDown) {
    // 信号在就绪等待期间到达：立刻停掉这个刚拉起的 detached server，绝不留活口。
    await stopPidInline(meta.pid);
  }
  console.log(`[e2e] 实例 ${name} 已就绪：${meta.url}（pid ${meta.pid}）`);
  void entry;
  return instance;
}

/** 调用 cleanup.mjs 并**检查真实返回结果**（停机是否成功、数据目录是否真的被删除）。 */
async function stopInstance(instance, { keepDataDir }) {
  const args = [CLEANUP, '--state-file', instance.stateFile];
  if (keepDataDir) args.push('--keep-data-dir');
  const { code, stdout, stderr } = await runNodeCapture(args, {
    label: `cleanup:${instance.name}`
  });
  let parsed = null;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    parsed = null;
  }
  const stopped = Boolean(parsed?.stopResult?.stopped);
  const dataDirRemoved = keepDataDir ? false : Boolean(parsed?.dataDirRemoved);
  const ok = code === 0 && Boolean(parsed?.ok) && stopped && (keepDataDir || dataDirRemoved);
  return {
    name: instance.name,
    ok,
    exitCode: code,
    stopResult: parsed?.stopResult ?? null,
    dataDirRemoved,
    dataDirKept: keepDataDir,
    dataDir: parsed?.dataDir ?? instance.dataDir,
    error: ok ? null : (parsed?.error ?? stderr.trim() ?? `cleanup 退出码 ${code}`)
  };
}

async function runPhase(phase, config) {
  const configPath = join(evidenceDir, `phase-${phase}.config.json`);
  const outPath = join(evidenceDir, `phase-${phase}.result.json`);
  assertWritableArtifact(configPath);
  assertWritableArtifact(outPath);
  writeFileSync(
    configPath,
    `${JSON.stringify({ ...config, evidenceDir, runId }, null, 2)}\n`,
    'utf8'
  );
  // P1-1：先删除上一轮遗留的结果文件，杜绝「驱动未执行却读到旧成功结果」的假通过。
  rmSync(outPath, { force: true });
  const started = Date.now();
  console.log(`\n[e2e] === phase ${phase} ===`);
  const { code } = await runDriver(
    probe.python,
    [DRIVER, '--phase', phase, '--config', configPath, '--out', outPath, '--run-id', runId],
    { label: phase }
  );

  let payload = { phase, ok: false, steps: [], screenshots: [] };
  let freshness = 'ok';
  if (!existsSync(outPath)) {
    freshness = 'missing';
    payload = { phase, ok: false, steps: [], screenshots: [], fatal: '驱动未写出结果文件' };
  } else {
    try {
      payload = JSON.parse(readFileSync(outPath, 'utf8'));
    } catch {
      freshness = 'unparsable';
      payload = { phase, ok: false, steps: [], screenshots: [], fatal: '结果 JSON 解析失败' };
    }
  }
  // P1-1：结果文件必须由本次运行写出（runId 一致），否则一律判 FAIL。
  if (freshness === 'ok' && payload.runId !== runId) {
    freshness = 'stale';
  }
  const fresh = freshness === 'ok';
  const steps = Array.isArray(payload.steps) ? payload.steps : [];
  const expectedIds = EXPECTED_STEP_IDS[phase] ?? [];
  const expectedSet = new Set(expectedIds);
  const seenCounts = new Map();
  const unexpectedSteps = [];
  for (const step of steps) {
    const id = typeof step?.id === 'string' && step.id.length > 0 ? step.id : null;
    if (!id) {
      unexpectedSteps.push(`(missing-id:${step?.name ?? 'unknown'})`);
      continue;
    }
    seenCounts.set(id, (seenCounts.get(id) ?? 0) + 1);
    if (!expectedSet.has(id)) {
      unexpectedSteps.push(id);
    }
  }
  const missingSteps = expectedIds.filter((id) => !seenCounts.has(id));
  const duplicateSteps = [...seenCounts.entries()]
    .filter(([, count]) => count > 1)
    .map(([id]) => id);
  const failedStepIds = steps
    .filter((step) => !step?.ok)
    .map((step) => step?.id ?? step?.name ?? 'unknown');
  const contractOk =
    missingSteps.length === 0 &&
    duplicateSteps.length === 0 &&
    unexpectedSteps.length === 0 &&
    failedStepIds.length === 0;
  const contractErrors = [];
  if (missingSteps.length > 0) contractErrors.push(`缺少必跑步骤: ${missingSteps.join(', ')}`);
  if (duplicateSteps.length > 0) contractErrors.push(`重复步骤: ${duplicateSteps.join(', ')}`);
  if (unexpectedSteps.length > 0) contractErrors.push(`未登记步骤: ${unexpectedSteps.join(', ')}`);
  const fatal = fresh
    ? (payload.fatal ?? (contractErrors.length > 0 ? contractErrors.join('；') : null))
    : `结果文件不可信（${freshness}）：${payload.fatal ?? '驱动未真实执行本次阶段'}`;

  phaseResults.push({
    phase,
    ok: fresh && Boolean(payload.ok) && contractOk && code === 0,
    exitCode: code,
    durationMs: Date.now() - started,
    steps,
    expectedStepCount: expectedIds.length,
    missingSteps,
    duplicateSteps,
    unexpectedSteps,
    screenshots: payload.screenshots ?? [],
    fatal,
    resultFreshness: freshness,
    resultRunId: payload.runId ?? null
  });
  return payload;
}

function listResidualTempArtifacts() {
  if (!existsSync(tempRoot)) return [];
  const leftovers = [];
  const flagged = new Set(['server.log', 'verify-instance.json', 'server.pid', 'master.key']);
  const walk = (dir, depth) => {
    if (depth > 3) return;
    let entries = [];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full, depth + 1);
      } else if (flagged.has(entry.name) || /\.sqlite(-wal|-shm)?$/.test(entry.name)) {
        leftovers.push(full);
      }
    }
  };
  walk(tempRoot, 0);
  return leftovers;
}

async function cleanupProcessesAndData({ emergency = false } = {}) {
  if (cleanedUp) return cleanupSummary;
  cleanedUp = true;

  const stopResults = [];
  const seenDataDirs = new Set();

  // 1) 已成功就绪的实例：走 cleanup.mjs 并核对其真实停机/删除结果。
  //    紧急停机下不拉起 cleanup.mjs（它会作为新子进程被立刻终止），改为纯内联停机。
  if (!emergency) {
    for (const instance of instances) {
      if (seenDataDirs.has(instance.dataDir)) continue;
      seenDataDirs.add(instance.dataDir);
      stopResults.push(await stopInstance(instance, { keepDataDir: false }));
    }
  }

  // 2) 已登记但 launch 未返回（就绪等待期间超时/失败/被信号打断）的 dataDir：
  //    直接从 verify-instance.json / server.pid 收集 PID 兜底停机。
  for (const entry of registeredDataDirs) {
    if (seenDataDirs.has(entry.dataDir)) continue;
    seenDataDirs.add(entry.dataDir);
    const pids = collectDataDirPids(entry);
    for (const pid of pids) recordedPids.add(pid);
    // 停机是否成功由下方 inlineStops 与 verifyResiduals 权威判定，这里只登记来源。
    stopResults.push({
      name: entry.name,
      ok: true,
      exitCode: null,
      stopResult: null,
      dataDirRemoved: false,
      dataDirKept: false,
      dataDir: entry.dataDir,
      error:
        pids.length === 0
          ? null
          : emergency
            ? '紧急停机：改用内联停机'
            : 'launch 未返回，改用内联停机'
    });
  }

  // 3) 无论状态文件是否被覆盖，都按已记录 PID 再确认一次零残留。
  const inlineStops = [];
  for (const pid of [...recordedPids]) {
    inlineStops.push(await stopPidInline(pid));
  }

  // 4) 删除所有已登记 dataDir（仅限本次自建的临时根内）。
  const removalFailures = [];
  for (const entry of registeredDataDirs) {
    if (!existsSync(entry.dataDir)) continue;
    if (!resolve(entry.dataDir).startsWith(resolve(tempRoot))) {
      removalFailures.push(`${entry.dataDir} 不在本次临时根内，拒绝删除`);
      continue;
    }
    try {
      rmSync(entry.dataDir, { recursive: true, force: true });
    } catch (error) {
      removalFailures.push(
        `${entry.dataDir}: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }

  cleanupSummary = {
    stopResults,
    inlineStops,
    removalFailures,
    evidenceDir,
    evidenceKept: keepEvidence
  };
  return cleanupSummary;
}

/** 停机 + 删除临时数据目录 + 删除临时证据/临时根（保留显式要求的证据）。 */
function finalizeEvidence() {
  if (!keepEvidence && evidenceIsTemp) {
    rmSync(evidenceDir, { recursive: true, force: true });
  }
  if (!existsSync(tempRoot)) return;
  if (keepEvidence && evidenceIsTemp) {
    // 证据目录位于临时根内且需要保留：只保留证据目录，其余一律清掉。
    for (const entry of readdirSync(tempRoot)) {
      const full = join(tempRoot, entry);
      if (resolve(full) === resolve(evidenceDir)) continue;
      rmSync(full, { recursive: true, force: true });
    }
    return;
  }
  rmSync(tempRoot, { recursive: true, force: true });
}

/** 在 finalizeEvidence 之后做最终零残留核查；任何残留都不得被报成 0。 */
function verifyResiduals({ emergency = false } = {}) {
  const residualPids = [...recordedPids].filter((pid) => isPidAlive(pid));
  const uniqueDataDirs = [...new Set(registeredDataDirs.map((entry) => entry.dataDir))];
  const residualDataDirs = uniqueDataDirs.filter((dir) => existsSync(dir));
  const residualArtifacts = listResidualTempArtifacts();
  const tempRootShouldBeGone = !(keepEvidence && evidenceIsTemp);
  const residualTempRoots = tempRootShouldBeGone && existsSync(tempRoot) ? [tempRoot] : [];
  const stopFailures = (cleanupSummary?.stopResults ?? []).filter((item) => !item.ok);
  const inlineFailures = (cleanupSummary?.inlineStops ?? []).filter((item) => !item.stopped);
  const removalFailures = cleanupSummary?.removalFailures ?? [];
  // 紧急停机下 cleanup.mjs 可能被本次停机自身终止，其失败只作告警；
  // 权威判定始终是「实际残留的进程 / 目录 / 文件」。
  const stopFailuresFatal = emergency ? [] : stopFailures;
  return {
    residualPids,
    residualDataDirs,
    residualArtifacts,
    residualTempRoots,
    stopFailures,
    stopFailuresFatal,
    inlineFailures,
    removalFailures,
    ok:
      residualPids.length === 0 &&
      residualDataDirs.length === 0 &&
      residualArtifacts.length === 0 &&
      residualTempRoots.length === 0 &&
      stopFailuresFatal.length === 0 &&
      inlineFailures.length === 0 &&
      removalFailures.length === 0
  };
}

/** P1-3：信号到达时先杀子进程，再按记录 PID 停掉所有已登记 dataDir 的 detached server，最后清理退出。 */
async function emergencyShutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.error(`\n[e2e] 收到 ${signal}，开始紧急停机与清理…`);

  for (const child of [...activeChildren]) {
    try {
      child.kill('SIGTERM');
    } catch {
      // 已退出
    }
  }
  await waitUntil(() => activeChildren.size === 0, 3000);
  for (const child of [...activeChildren]) {
    try {
      child.kill('SIGKILL');
    } catch {
      // 已退出
    }
  }
  await waitUntil(() => activeChildren.size === 0, 2000);

  for (const entry of registeredDataDirs) {
    for (const pid of collectDataDirPids(entry)) recordedPids.add(pid);
  }

  await cleanupProcessesAndData({ emergency: true });
  finalizeEvidence();
  const residuals = verifyResiduals({ emergency: true });
  if (!residuals.ok) {
    console.error('[e2e] 紧急停机后仍有残留：');
    console.error(JSON.stringify(residuals, null, 2));
  } else {
    console.error('[e2e] 紧急停机完成：零残留进程与零残留临时数据。');
  }
  process.exit(130);
}

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => {
    if (!shutdownPromise) shutdownPromise = emergencyShutdown(signal);
    void shutdownPromise;
  });
}

let fatalError = null;

try {
  const mainInstance = await launchInstance(
    'main',
    [
      '--port',
      String(opts.port),
      '--data-dir',
      mainDataDir,
      '--evidence-dir',
      evidenceDir,
      '--master-key-file',
      join(mainDataDir, 'master.key'),
      '--timeout-ms',
      String(opts.launchTimeoutMs)
    ],
    mainDataDir
  );

  await runPhase('main', {
    url: mainInstance.url,
    dbPath: mainInstance.dbPath,
    seedTrackIds: mainInstance.seedTrackIds,
    chromiumPath: opts.chromium || null
  });

  // 场景 5：真实 OS 进程重启，连接同一临时 SQLite（复用主密钥，保留换绑与设置副作用）。
  console.log('\n[e2e] 停止 main 实例进程（保留临时 SQLite）以验证真实重启持久化');
  const stopMain = await stopInstance(mainInstance, { keepDataDir: true });
  if (!stopMain.ok) {
    throw new Error(`停止 main 实例失败，重启持久化验证不可信：${JSON.stringify(stopMain)}`);
  }

  const restarted = await launchInstance(
    'main-restarted',
    [
      '--port',
      '0',
      '--data-dir',
      mainDataDir,
      '--evidence-dir',
      evidenceDir,
      '--master-key-file',
      join(mainDataDir, 'master.key'),
      '--reuse-data-dir',
      '--no-seed',
      '--timeout-ms',
      String(opts.launchTimeoutMs)
    ],
    mainDataDir
  );

  await runPhase('persist', {
    url: restarted.url,
    dbPath: restarted.dbPath,
    chromiumPath: opts.chromium || null
  });

  const authInstance = await launchInstance(
    'auth',
    [
      '--port',
      '0',
      '--data-dir',
      authDataDir,
      '--evidence-dir',
      evidenceDir,
      '--master-key-file',
      join(authDataDir, 'master.key'),
      '--with-auth',
      '--password',
      authPassword,
      '--timeout-ms',
      String(opts.launchTimeoutMs)
    ],
    authDataDir
  );

  await runPhase('auth', {
    url: authInstance.url,
    authPassword,
    chromiumPath: opts.chromium || null
  });

  const v21Instance = await launchInstance(
    'v21',
    [
      '--port',
      '0',
      '--data-dir',
      v21DataDir,
      '--evidence-dir',
      evidenceDir,
      '--master-key-file',
      join(v21DataDir, 'master.key'),
      '--multi-platform',
      '--timeout-ms',
      String(opts.launchTimeoutMs)
    ],
    v21DataDir
  );

  await runPhase('v21', {
    url: v21Instance.url,
    dbPath: v21Instance.dbPath,
    chromiumPath: opts.chromium || null
  });

  const antibanInstance = await launchInstance(
    'antiban',
    [
      '--port',
      '0',
      '--data-dir',
      antibanDataDir,
      '--evidence-dir',
      evidenceDir,
      '--master-key-file',
      join(antibanDataDir, 'master.key'),
      '--antiban-demo',
      '--timeout-ms',
      String(opts.launchTimeoutMs)
    ],
    antibanDataDir
  );

  await runPhase('antiban', {
    url: antibanInstance.url,
    dbPath: antibanInstance.dbPath,
    chromiumPath: opts.chromium || null
  });

  await runPhase('scan', {
    secrets: SECRETS,
    logPaths: [...new Set(instances.map((item) => item.logPath))],
    dbPaths: [...new Set(instances.map((item) => item.dbPath))],
    scanTargets: [
      { name: restarted.name, url: restarted.url },
      { name: v21Instance.name, url: v21Instance.url },
      { name: antibanInstance.name, url: antibanInstance.url, expect429Search: true }
    ],
    authScanTarget: {
      name: authInstance.name,
      url: authInstance.url,
      authPassword
    },
    chromiumPath: opts.chromium || null
  });
} catch (error) {
  if (!shuttingDown) {
    fatalError = error instanceof Error ? error.message : String(error);
    console.error(`\n[e2e] 运行期致命错误：${fatalError}`);
  }
} finally {
  if (!shuttingDown) {
    cleanupSummary = await cleanupProcessesAndData();
  }
}

// 信号已接管：必须等紧急停机流程跑完（它负责停掉 detached server 并清理），
// 主流程绝不能抢先 process.exit(1) 把残留进程留在后台。
if (shuttingDown) {
  await shutdownPromise;
  process.exit(130);
}

const totalDurationMs = Date.now() - startedAt;
const allPhasesOk = EXPECTED_PHASES.every((phase) =>
  phaseResults.some(
    (item) =>
      item.phase === phase &&
      item.ok &&
      (item.missingSteps?.length ?? 0) === 0 &&
      (item.duplicateSteps?.length ?? 0) === 0 &&
      (item.unexpectedSteps?.length ?? 0) === 0
  )
);
const allPhasesFresh = phaseResults.every((item) => item.resultFreshness === 'ok');
finalizeEvidence();
const residuals = verifyResiduals();
const cleanupOk = residuals.ok;
const ok = fatalError === null && allPhasesOk && allPhasesFresh && cleanupOk;

const report = {
  ok,
  runId,
  startedAt,
  totalDurationMs,
  browser: { python: probe.python, chromiumVersion: probe.chromiumVersion },
  tempRoot,
  evidenceDir,
  instances: instances.map((item) => ({
    name: item.name,
    url: item.url,
    pid: item.pid,
    dataDir: item.dataDir,
    dbPath: item.dbPath,
    logPath: item.logPath
  })),
  phases: phaseResults,
  cleanup: { ...cleanupSummary, residuals },
  fatalError
};

const reportJsonPath = join(evidenceDir, 'report.json');
const reportMdPath = join(evidenceDir, 'report.md');
if (keepEvidence) {
  try {
    assertWritableArtifact(reportJsonPath);
    assertWritableArtifact(reportMdPath);
    writeFileSync(reportJsonPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
    const lines = [
      '# music-pilot v2 E2E 回归报告',
      '',
      `- 结论：${ok ? '通过' : '失败'}`,
      `- runId：${runId}`,
      `- 总耗时：${(totalDurationMs / 1000).toFixed(1)}s`,
      `- 浏览器驱动：${probe.python}（Chromium ${probe.chromiumVersion}）`,
      `- 临时根目录：${tempRoot}`,
      `- 证据目录：${evidenceDir}`,
      '',
      '## 分阶段结果',
      '',
      '| 阶段 | 结论 | 耗时 | 步骤 | 结果新鲜度 |',
      '| --- | --- | --- | --- | --- |'
    ];
    for (const phase of phaseResults) {
      const passed = phase.steps.filter((step) => step.ok).length;
      lines.push(
        `| ${phase.phase} | ${phase.ok ? '通过' : '失败'} | ${(phase.durationMs / 1000).toFixed(1)}s | ${passed}/${phase.expectedStepCount ?? phase.steps.length} | ${phase.resultFreshness} |`
      );
    }
    lines.push('', '## 步骤明细', '');
    for (const phase of phaseResults) {
      lines.push(`### ${phase.phase}`, '');
      for (const step of phase.steps) {
        lines.push(
          `- ${step.ok ? '✅' : '❌'} ${step.name}${step.ok ? '' : ` — ${step.error ?? ''}`}`
        );
      }
      if (phase.fatal) lines.push(`- ❌ 致命错误：${phase.fatal}`);
      lines.push('');
    }
    lines.push('## 清理', '');
    lines.push(`- 残留进程：${residuals.residualPids.length}`);
    lines.push(`- 残留临时数据目录：${residuals.residualDataDirs.length}`);
    lines.push(`- 残留临时文件：${residuals.residualArtifacts.length}`);
    lines.push(`- 残留临时根目录：${residuals.residualTempRoots.length}`);
    lines.push(`- cleanup.mjs 停机/删除失败：${residuals.stopFailures.length}`);
    lines.push(`- 证据目录保留：${keepEvidence ? '是' : '否'}`);
    writeFileSync(reportMdPath, `${lines.join('\n')}\n`, 'utf8');
  } catch (error) {
    // 报告写入失败不影响退出码判定，但必须留下可见错误。
    console.error(
      `[e2e] 报告写入失败：${error instanceof Error ? error.message : String(error)}`
    );
  }
}

console.log('\n[e2e] ===== 汇总 =====');
for (const phase of phaseResults) {
  const passed = phase.steps.filter((step) => step.ok).length;
  console.log(
    `  ${phase.ok ? 'PASS' : 'FAIL'}  ${phase.phase.padEnd(8)} ${passed}/${phase.expectedStepCount ?? phase.steps.length} 步骤  ${(phase.durationMs / 1000).toFixed(1)}s`
  );
  for (const step of phase.steps.filter((item) => !item.ok)) {
    console.log(`        ✗ ${step.name}: ${step.error ?? ''}`);
  }
  if (phase.fatal) console.log(`        ✗ 致命错误: ${phase.fatal}`);
}
const missingPhases = EXPECTED_PHASES.filter(
  (phase) => !phaseResults.some((item) => item.phase === phase)
);
if (missingPhases.length > 0) {
  console.log(`  FAIL  未执行的阶段: ${missingPhases.join(', ')}`);
}
if (fatalError) console.log(`  FAIL  运行期致命错误: ${fatalError}`);
console.log(
  `  ${cleanupOk ? 'PASS' : 'FAIL'}  cleanup  残留进程 ${residuals.residualPids.length} / 残留临时目录 ${residuals.residualDataDirs.length} / 残留临时文件 ${residuals.residualArtifacts.length} / 残留临时根 ${residuals.residualTempRoots.length}`
);
if (!cleanupOk) {
  console.log(`        ✗ ${JSON.stringify(residuals)}`);
}
console.log(`  总耗时 ${(totalDurationMs / 1000).toFixed(1)}s`);
if (keepEvidence) {
  console.log(`  证据目录：${evidenceDir}`);
  console.log(`  报告：${reportJsonPath}`);
  console.log(`  报告：${reportMdPath}`);
}

process.exit(ok ? 0 : 1);
