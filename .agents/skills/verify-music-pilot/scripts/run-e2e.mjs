#!/usr/bin/env node
/**
 * music-pilot v2 一条命令可重复执行的确定性浏览器 E2E 回归套件。
 *
 * 覆盖 5 个真实用户路径场景（编译后的真实 Fastify + 真实 packages/web/dist +
 * 真实临时 SQLite + 回环确定性 mock）：
 *   1. 1280x800 / 390x844 双端三页布局与触控健康
 *   2. 音乐库筛选、详情抽屉换绑与最近红心横条复位
 *   3. 平台连接 AI 开关持久化 + 同步触发与幂等
 *   4. 管理员口令鉴权闭环（独立 --with-auth 实例）
 *   5. 真实 OS 进程重启持久化与服务端日志 / SQLite 敏感扫描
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
 * 退出码：0 全部通过；1 存在失败；2 环境不可用（缺少浏览器驱动 / 构建产物）。
 */
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(SCRIPT_DIR, '../../../..');
const LAUNCH = join(SCRIPT_DIR, 'launch.mjs');
const CLEANUP = join(SCRIPT_DIR, 'cleanup.mjs');
const DRIVER = join(SCRIPT_DIR, 'e2e-driver.py');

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

function runNode(args, { label }) {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(process.execPath, args, {
      cwd: REPO_ROOT,
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += String(chunk);
    });
    child.stderr.on('data', (chunk) => {
      stderr += String(chunk);
    });
    child.on('error', rejectPromise);
    child.on('exit', (code) => {
      if (code === 0) {
        resolvePromise({ stdout, stderr });
      } else {
        rejectPromise(
          new Error(`${label} 退出码 ${code}\nstdout: ${stdout.trim()}\nstderr: ${stderr.trim()}`)
        );
      }
    });
  });
}

function runDriver(python, args, { label }) {
  return new Promise((resolvePromise) => {
    const child = spawn(python, args, {
      cwd: REPO_ROOT,
      stdio: ['ignore', 'pipe', 'pipe']
    });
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

function probeBrowserDriver(opts) {
  const candidates = [
    opts.python,
    '/Users/tonry/.local/share/uv/tools/playwright/bin/python',
    'python3',
    'python'
  ].filter((item, index, list) => Boolean(item) && list.indexOf(item) === index);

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
      let version = 'unknown';
      try {
        version = JSON.parse(result.stdout.trim()).version ?? 'unknown';
      } catch {
        // 探测脚本已成功，版本解析失败不影响可用性
      }
      return { ok: true, python: candidate, chromiumVersion: version, failures };
    }
    failures.push(`${candidate}: exit ${result.status} ${(result.stderr || '').trim().slice(0, 400)}`);
  }
  return { ok: false, python: '', chromiumVersion: '', failures };
}

const opts = parseArgs(process.argv.slice(2));
const startedAt = Date.now();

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

const tempRoot = mkdtempSync(join(tmpdir(), 'verify-music-pilot-e2e-'));
const evidenceDir = opts.evidenceDir || join(tempRoot, 'evidence');
const evidenceIsTemp = !opts.evidenceDir;
const keepEvidence = Boolean(opts.evidenceDir) || opts.keepEvidence;
mkdirSync(evidenceDir, { recursive: true });

const mainDataDir = join(tempRoot, 'main');
const authDataDir = join(tempRoot, 'auth');
const authPassword = `e2e-admin-${randomBytes(8).toString('hex')}`;

const SECRETS = [
  'verify-mock-qishui',
  'verify-mock-dev-token',
  'verify-mock-user-token',
  'verify-pass-123',
  authPassword
];

/** @type {{name: string, dataDir: string, stateFile: string, pid: number, url: string, port: number, logPath: string, dbPath: string, seedTrackIds: Record<string, string>}[]} */
const instances = [];
const recordedPids = new Set();
const phaseResults = [];
let cleanupSummary = null;
let cleanedUp = false;

async function launchInstance(name, args) {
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
  console.log(`[e2e] 实例 ${name} 已就绪：${meta.url}（pid ${meta.pid}）`);
  return instance;
}

async function stopInstance(instance, { keepDataDir }) {
  const args = [CLEANUP, '--state-file', instance.stateFile];
  if (keepDataDir) args.push('--keep-data-dir');
  try {
    const { stdout } = await runNode(args, { label: `cleanup:${instance.name}` });
    return JSON.parse(stdout);
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

async function runPhase(phase, config) {
  const configPath = join(evidenceDir, `phase-${phase}.config.json`);
  const outPath = join(evidenceDir, `phase-${phase}.result.json`);
  writeFileSync(configPath, `${JSON.stringify({ ...config, evidenceDir }, null, 2)}\n`, 'utf8');
  const started = Date.now();
  console.log(`\n[e2e] === phase ${phase} ===`);
  const { code } = await runDriver(
    probe.python,
    [DRIVER, '--phase', phase, '--config', configPath, '--out', outPath],
    { label: phase }
  );
  let payload = { phase, ok: false, steps: [] };
  if (existsSync(outPath)) {
    try {
      payload = JSON.parse(readFileSync(outPath, 'utf8'));
    } catch {
      payload = { phase, ok: false, steps: [], fatal: '结果 JSON 解析失败' };
    }
  }
  phaseResults.push({
    phase,
    ok: Boolean(payload.ok) && code === 0,
    exitCode: code,
    durationMs: Date.now() - started,
    steps: payload.steps ?? [],
    screenshots: payload.screenshots ?? [],
    fatal: payload.fatal ?? null
  });
  return payload;
}

async function cleanupProcessesAndData() {
  if (cleanedUp) return cleanupSummary;
  cleanedUp = true;

  const stopResults = [];
  const seenDataDirs = new Set();
  for (const instance of instances) {
    if (seenDataDirs.has(instance.dataDir)) continue;
    seenDataDirs.add(instance.dataDir);
    stopResults.push(await stopInstance(instance, { keepDataDir: false }));
  }

  // 兜底：无论状态文件是否被覆盖，都按记录 PID 再确认一次零残留。
  for (const pid of recordedPids) {
    if (!isPidAlive(pid)) continue;
    try {
      process.kill(pid, 'SIGTERM');
    } catch {
      // 已退出
    }
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline && isPidAlive(pid)) {
      await new Promise((r) => setTimeout(r, 100));
    }
    if (isPidAlive(pid)) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // 已退出
      }
    }
  }

  const residualPids = [...recordedPids].filter((pid) => isPidAlive(pid));
  const residualDataDirs = [...seenDataDirs].filter((dir) => existsSync(dir));
  for (const dir of residualDataDirs) {
    // 仅当目录位于本次创建的临时根内才允许删除。
    if (dir.startsWith(tempRoot)) {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  cleanupSummary = {
    stopResults,
    residualPids,
    residualDataDirs: residualDataDirs.filter((dir) => existsSync(dir)),
    evidenceDir,
    evidenceKept: keepEvidence
  };
  return cleanupSummary;
}

function finalizeEvidence() {
  if (keepEvidence) return;
  if (evidenceIsTemp) {
    rmSync(evidenceDir, { recursive: true, force: true });
  }
  rmSync(tempRoot, { recursive: true, force: true });
}

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => {
    void cleanupProcessesAndData().finally(() => {
      finalizeEvidence();
      process.exit(130);
    });
  });
}

let fatalError = null;

try {
  const mainInstance = await launchInstance('main', [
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
  ]);

  await runPhase('main', {
    url: mainInstance.url,
    dbPath: mainInstance.dbPath,
    seedTrackIds: mainInstance.seedTrackIds,
    chromiumPath: opts.chromium || null
  });

  // 场景 5：真实 OS 进程重启，连接同一临时 SQLite（复用主密钥，保留换绑与设置副作用）。
  console.log('\n[e2e] 停止 main 实例进程（保留临时 SQLite）以验证真实重启持久化');
  await stopInstance(mainInstance, { keepDataDir: true });
  const restarted = await launchInstance('main-restarted', [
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
  ]);

  await runPhase('persist', {
    url: restarted.url,
    dbPath: restarted.dbPath,
    chromiumPath: opts.chromium || null
  });

  const authInstance = await launchInstance('auth', [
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
  ]);

  await runPhase('auth', {
    url: authInstance.url,
    authPassword,
    chromiumPath: opts.chromium || null
  });

  await runPhase('scan', {
    secrets: SECRETS,
    logPaths: [...new Set(instances.map((item) => item.logPath))],
    dbPaths: [...new Set(instances.map((item) => item.dbPath))],
    chromiumPath: opts.chromium || null
  });
} catch (error) {
  fatalError = error instanceof Error ? error.message : String(error);
  console.error(`\n[e2e] 运行期致命错误：${fatalError}`);
} finally {
  cleanupSummary = await cleanupProcessesAndData();
}

const totalDurationMs = Date.now() - startedAt;
const allPhasesOk = phaseResults.length > 0 && phaseResults.every((item) => item.ok);
const cleanupOk =
  cleanupSummary !== null &&
  cleanupSummary.residualPids.length === 0 &&
  cleanupSummary.residualDataDirs.length === 0;
const ok = fatalError === null && allPhasesOk && cleanupOk;

const report = {
  ok,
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
  cleanup: cleanupSummary,
  fatalError
};

const reportJsonPath = join(evidenceDir, 'report.json');
const reportMdPath = join(evidenceDir, 'report.md');
try {
  writeFileSync(reportJsonPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  const lines = [
    '# music-pilot v2 E2E 回归报告',
    '',
    `- 结论：${ok ? '通过' : '失败'}`,
    `- 总耗时：${(totalDurationMs / 1000).toFixed(1)}s`,
    `- 浏览器驱动：${probe.python}（Chromium ${probe.chromiumVersion}）`,
    `- 临时根目录：${tempRoot}`,
    `- 证据目录：${evidenceDir}`,
    '',
    '## 分阶段结果',
    '',
    '| 阶段 | 结论 | 耗时 | 步骤 |',
    '| --- | --- | --- | --- |'
  ];
  for (const phase of phaseResults) {
    const passed = phase.steps.filter((step) => step.ok).length;
    lines.push(
      `| ${phase.phase} | ${phase.ok ? '通过' : '失败'} | ${(phase.durationMs / 1000).toFixed(1)}s | ${passed}/${phase.steps.length} |`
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
  lines.push(`- 残留进程：${cleanupSummary ? cleanupSummary.residualPids.length : '未知'}`);
  lines.push(`- 残留临时数据目录：${cleanupSummary ? cleanupSummary.residualDataDirs.length : '未知'}`);
  lines.push(`- 证据目录保留：${keepEvidence ? '是' : '否'}`);
  writeFileSync(reportMdPath, `${lines.join('\n')}\n`, 'utf8');
} catch {
  // 报告写入失败不影响退出码判定。
}

console.log('\n[e2e] ===== 汇总 =====');
for (const phase of phaseResults) {
  const passed = phase.steps.filter((step) => step.ok).length;
  console.log(
    `  ${phase.ok ? 'PASS' : 'FAIL'}  ${phase.phase.padEnd(8)} ${passed}/${phase.steps.length} 步骤  ${(phase.durationMs / 1000).toFixed(1)}s`
  );
  for (const step of phase.steps.filter((item) => !item.ok)) {
    console.log(`        ✗ ${step.name}: ${step.error ?? ''}`);
  }
  if (phase.fatal) console.log(`        ✗ 致命错误: ${phase.fatal}`);
}
if (fatalError) console.log(`  FAIL  运行期致命错误: ${fatalError}`);
console.log(
  `  ${cleanupOk ? 'PASS' : 'FAIL'}  cleanup  残留进程 ${cleanupSummary?.residualPids.length ?? '?'} / 残留临时目录 ${cleanupSummary?.residualDataDirs.length ?? '?'}`
);
console.log(`  总耗时 ${(totalDurationMs / 1000).toFixed(1)}s`);
if (keepEvidence) {
  console.log(`  证据目录：${evidenceDir}`);
  console.log(`  报告：${reportJsonPath}`);
  console.log(`  报告：${reportMdPath}`);
}

finalizeEvidence();
process.exit(ok ? 0 : 1);
