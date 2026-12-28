#!/usr/bin/env node
/* global Buffer, console, process */
import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  writeFileSync
} from 'node:fs';
import { spawn } from 'node:child_process';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const DEFAULT_REPO_ROOT = resolve(SCRIPT_DIR, '..');
const DEFAULT_HOST = '127.0.0.1';
const DEFAULT_PORT = 8730;
const MASTER_KEY_BYTES = 32;

/**
 * 解析本机默认数据目录（优先读取 MUSICPILOT_DATA_DIR，否则 ~/.music-pilot）。
 */
export function resolveDataDir(env = process.env) {
  const custom = env['MUSICPILOT_DATA_DIR']?.trim();
  if (custom) {
    return resolve(custom);
  }
  return join(homedir(), '.music-pilot');
}

/**
 * 校验并归一化监听端口。
 */
export function resolvePort(env = process.env) {
  const raw = env['PORT']?.trim();
  if (!raw) {
    return DEFAULT_PORT;
  }
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
    throw new Error(`无效端口 PORT=${raw}，请提供 1-65535 之间的整数`);
  }
  return parsed;
}

/**
 * 确保主密钥可用：
 * 1) 若环境变量 MUSICPILOT_MASTER_KEY 已设置则直接尊重；
 * 2) 否则读取 <dataDir>/master.key；
 * 3) 若文件不存在则生成随机 32 字节 Base64 主密钥并以 0600 权限落盘。
 *
 * 返回值绝不包含在日志中，调用方严禁打印 masterKey 原文。
 */
export function ensureMasterKey({ dataDir, env = process.env }) {
  const envKey = env['MUSICPILOT_MASTER_KEY']?.trim();
  if (envKey) {
    const decoded = Buffer.from(envKey, 'base64');
    if (decoded.length !== MASTER_KEY_BYTES) {
      throw new Error('MUSICPILOT_MASTER_KEY 必须是 32 字节 Base64 字符串');
    }
    return {
      masterKey: envKey,
      source: 'env',
      created: false,
      keyPath: null
    };
  }

  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(dataDir, 0o700);
  } catch {
    // 忽略部分文件系统不支持 chmod 的情况
  }

  const keyPath = join(dataDir, 'master.key');
  if (existsSync(keyPath)) {
    const stored = readFileSync(keyPath, 'utf8').trim();
    const decoded = Buffer.from(stored, 'base64');
    if (decoded.length !== MASTER_KEY_BYTES) {
      throw new Error(`本地主密钥文件格式无效: ${keyPath}（期望 32 字节 Base64）`);
    }
    const mode = statSync(keyPath).mode & 0o777;
    if (mode !== 0o600) {
      try {
        chmodSync(keyPath, 0o600);
      } catch {
        // 忽略权限调整失败
      }
    }
    return {
      masterKey: stored,
      source: 'file',
      created: false,
      keyPath
    };
  }

  const generated = randomBytes(MASTER_KEY_BYTES).toString('base64');
  writeFileSync(keyPath, `${generated}\n`, { encoding: 'utf8', mode: 0o600 });
  try {
    chmodSync(keyPath, 0o600);
  } catch {
    // 忽略权限调整失败
  }

  return {
    masterKey: generated,
    source: 'file',
    created: true,
    keyPath
  };
}

/**
 * 检查编译产物是否就绪。
 */
export function checkBuildArtifacts(repoRoot = DEFAULT_REPO_ROOT) {
  const serverEntry = join(repoRoot, 'dist/packages/server/src/main.js');
  const migrateEntry = join(repoRoot, 'dist/packages/core/src/storage/sqlite/cli-migrate.js');
  const webIndex = join(repoRoot, 'packages/web/dist/index.html');
  const missing = [];
  if (!existsSync(serverEntry)) {
    missing.push('dist/packages/server/src/main.js');
  }
  if (!existsSync(migrateEntry)) {
    missing.push('dist/packages/core/src/storage/sqlite/cli-migrate.js');
  }
  if (!existsSync(webIndex)) {
    missing.push('packages/web/dist/index.html');
  }
  return {
    ok: missing.length === 0,
    missing,
    serverEntry,
    migrateEntry,
    webIndex
  };
}

/**
 * 生成不包含任何密钥原文的启动摘要文本。
 */
export function formatStartupBanner({
  url,
  dataDir,
  dbPath,
  keySource,
  keyCreated,
  authEnabled,
  aiConfigured
}) {
  const keySummary =
    keySource === 'env'
      ? '已使用环境变量 MUSICPILOT_MASTER_KEY'
      : keyCreated
        ? `已自动生成加密主密钥 (${join(dataDir, 'master.key')}，权限 0600)`
        : `已读取本地加密主密钥 (${join(dataDir, 'master.key')})`;

  const lines = [
    '',
    'music-pilot v2 已启动',
    `  控制台地址: ${url}`,
    `  数据目录:   ${dataDir}`,
    `  数据库文件: ${dbPath}`,
    `  加密密钥:   ${keySummary}`,
    `  访问口令:   ${authEnabled ? '已启用管理员口令保护' : '本机免登录模式'}`,
    `  AI 兜底:    ${aiConfigured ? '已配置 BYOK 模型' : '未配置（仅使用复用记忆与精确直配）'}`,
    '',
    '下一步：打开上方地址，在「平台连接」中扫码连接汽水音乐并配置 Apple Music。',
    '按 Ctrl+C 可安全停止服务。',
    ''
  ];
  return lines.join('\n');
}

function runMigration(migrateEntry, dbPath) {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(process.execPath, [migrateEntry, dbPath], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, VAULT_DB_PATH: dbPath }
    });
    let stderr = '';
    child.stderr.on('data', (chunk) => {
      stderr += String(chunk);
    });
    child.on('error', rejectPromise);
    child.on('exit', (code) => {
      if (code === 0) {
        resolvePromise();
      } else {
        rejectPromise(new Error(`数据库迁移失败 (exit ${code}): ${stderr.trim()}`));
      }
    });
  });
}

function isMainModule() {
  const invoked = process.argv[1];
  if (!invoked) return false;
  return import.meta.url === pathToFileURL(resolve(invoked)).href;
}

async function main() {
  const repoRoot = DEFAULT_REPO_ROOT;
  const artifacts = checkBuildArtifacts(repoRoot);
  if (!artifacts.ok) {
    console.error('尚未检测到完整的编译产物，缺少：');
    for (const item of artifacts.missing) {
      console.error(`  - ${item}`);
    }
    console.error('请先运行：npm run build');
    process.exit(1);
  }

  const host = process.env['HOST']?.trim() || DEFAULT_HOST;
  let port;
  try {
    port = resolvePort(process.env);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }

  const dataDir = resolveDataDir(process.env);
  const dbPath = process.env['MUSICPILOT_DB_PATH']?.trim()
    ? resolve(process.env['MUSICPILOT_DB_PATH'].trim())
    : join(dataDir, 'music-pilot.sqlite');

  let keyInfo;
  try {
    keyInfo = ensureMasterKey({ dataDir, env: process.env });
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }

  try {
    await runMigration(artifacts.migrateEntry, dbPath);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }

  const adminPassword = process.env['MUSICPILOT_ADMIN_PASSWORD'];
  const authEnabled = Boolean(adminPassword && adminPassword.trim().length > 0);
  const aiConfigured = Boolean(process.env['MUSICPILOT_LLM_MODEL']?.trim());
  const displayHost = host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host;
  const url = `http://${displayHost}:${port}`;

  const banner = formatStartupBanner({
    url,
    dataDir,
    dbPath,
    keySource: keyInfo.source,
    keyCreated: keyInfo.created,
    authEnabled,
    aiConfigured
  });

  const serverProcess = spawn(process.execPath, [artifacts.serverEntry], {
    cwd: repoRoot,
    stdio: ['ignore', 'pipe', 'inherit'],
    env: {
      ...process.env,
      HOST: host,
      PORT: String(port),
      MUSICPILOT_DB_PATH: dbPath,
      MUSICPILOT_MASTER_KEY: keyInfo.masterKey
    }
  });

  let bannerPrinted = false;
  let stdoutBuffer = '';
  serverProcess.stdout?.on('data', (chunk) => {
    const text = String(chunk);
    process.stdout.write(text);
    if (!bannerPrinted) {
      stdoutBuffer += text;
      if (stdoutBuffer.includes('music-pilot server listening on')) {
        bannerPrinted = true;
        stdoutBuffer = '';
        console.log(banner);
      } else if (stdoutBuffer.length > 4096) {
        stdoutBuffer = stdoutBuffer.slice(-1024);
      }
    }
  });

  const forwardSignal = (signal) => {
    if (!serverProcess.killed) {
      serverProcess.kill(signal);
    }
  };
  process.once('SIGINT', () => forwardSignal('SIGINT'));
  process.once('SIGTERM', () => forwardSignal('SIGTERM'));

  serverProcess.on('exit', (code, signal) => {
    if (signal) {
      process.kill(process.pid, signal);
      return;
    }
    process.exit(code ?? 0);
  });
}

if (isMainModule()) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
