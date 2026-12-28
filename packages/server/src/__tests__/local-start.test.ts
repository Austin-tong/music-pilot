import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  checkBuildArtifacts,
  ensureMasterKey,
  formatStartupBanner,
  resolveDataDir,
  resolvePort
} from '../../../../scripts/local-start.mjs';

const REPO_ROOT = resolve(import.meta.dirname, '../../../..');
const VERIFY_SCRIPTS_DIR = join(REPO_ROOT, '.agents/skills/verify-music-pilot/scripts');

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'mp-local-start-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('local-start.mjs', () => {
  it('首次启动在临时数据目录自动生成 32 字节 Base64 master.key 并设置 0600 权限', () => {
    const dataDir = join(createTempDir(), 'nested-vault');
    const first = ensureMasterKey({ dataDir, env: {} });

    expect(first.source).toBe('file');
    expect(first.created).toBe(true);
    expect(first.keyPath).toBe(join(dataDir, 'master.key'));
    expect(Buffer.from(first.masterKey, 'base64')).toHaveLength(32);

    const fileContent = readFileSync(first.keyPath!, 'utf8').trim();
    expect(fileContent).toBe(first.masterKey);
    expect(statSync(first.keyPath!).mode & 0o777).toBe(0o600);
    expect(statSync(dataDir).mode & 0o777).toBe(0o700);
  });

  it('二次启动复用已存在的 master.key 并修正过宽权限为 0600', () => {
    const dataDir = createTempDir();
    const first = ensureMasterKey({ dataDir, env: {} });
    chmodSync(first.keyPath!, 0o644);

    const second = ensureMasterKey({ dataDir, env: {} });
    expect(second.source).toBe('file');
    expect(second.created).toBe(false);
    expect(second.masterKey).toBe(first.masterKey);
    expect(statSync(first.keyPath!).mode & 0o777).toBe(0o600);
  });

  it('已提供 MUSICPILOT_MASTER_KEY 环境变量时优先使用且不落盘', () => {
    const dataDir = join(createTempDir(), 'env-only');
    const envKey = Buffer.alloc(32, 7).toString('base64');

    const result = ensureMasterKey({
      dataDir,
      env: { MUSICPILOT_MASTER_KEY: envKey }
    });

    expect(result.source).toBe('env');
    expect(result.created).toBe(false);
    expect(result.keyPath).toBeNull();
    expect(result.masterKey).toBe(envKey);
  });

  it('主密钥长度无效时抛出明确错误', () => {
    const dataDir = createTempDir();
    expect(() =>
      ensureMasterKey({
        dataDir,
        env: { MUSICPILOT_MASTER_KEY: 'not-a-valid-32-byte-key' }
      })
    ).toThrow(/32 字节/);

    writeFileSync(join(dataDir, 'master.key'), 'bad-key\n', { mode: 0o600 });
    expect(() => ensureMasterKey({ dataDir, env: {} })).toThrow(/格式无效/);
  });

  it('端口与数据目录解析支持默认值与环境变量覆盖', () => {
    expect(resolvePort({})).toBe(8730);
    expect(resolvePort({ PORT: '9001' })).toBe(9001);
    expect(() => resolvePort({ PORT: '0' })).toThrow(/无效端口/);
    expect(() => resolvePort({ PORT: 'abc' })).toThrow(/无效端口/);

    const customDir = createTempDir();
    expect(resolveDataDir({ MUSICPILOT_DATA_DIR: customDir })).toBe(customDir);
  });

  it('构建产物缺失时友好报错且不崩溃', () => {
    const emptyRepo = createTempDir();
    const res = checkBuildArtifacts(emptyRepo);
    expect(res.ok).toBe(false);
    expect(res.missing).toContain('dist/packages/server/src/main.js');
    expect(res.missing).toContain('packages/web/dist/index.html');
  });

  it('启动摘要文本包含可点击地址与功能状态，绝不包含主密钥原文', () => {
    const secret = Buffer.alloc(32, 42).toString('base64');
    const banner = formatStartupBanner({
      url: 'http://127.0.0.1:8730',
      dataDir: '/tmp/mp-demo',
      dbPath: '/tmp/mp-demo/music-pilot.sqlite',
      keySource: 'file',
      keyCreated: true,
      authEnabled: false,
      aiConfigured: false
    });

    expect(banner).toContain('http://127.0.0.1:8730');
    expect(banner).toContain('本机免登录模式');
    expect(banner).not.toContain(secret);
    expect(banner).not.toContain('MASTER_KEY=');
  });

  it('HOST=0.0.0.0 且未设管理员口令时退出 1 且不打印启动成功提示', () => {
    const dataDir = createTempDir();
    const res = spawnSync(process.execPath, [join(REPO_ROOT, 'scripts/local-start.mjs')], {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        HOST: '0.0.0.0',
        PORT: '18730',
        MUSICPILOT_DATA_DIR: dataDir,
        MUSICPILOT_ADMIN_PASSWORD: '',
        MUSICPILOT_ALLOW_INSECURE_REMOTE: 'false'
      },
      encoding: 'utf8',
      timeout: 15_000
    });

    expect(res.status).toBe(1);
    expect(res.stdout).not.toContain('music-pilot v2 已启动');
    expect(res.stderr).toContain('MUSICPILOT_ADMIN_PASSWORD');
  });
});

describe('verify-music-pilot path safety', () => {
  it('launch.mjs 拒绝 evidenceDir 与 dataDir 相同且保留原文件', () => {
    const sharedDir = createTempDir();
    const sentinel = join(sharedDir, 'keep-me.txt');
    writeFileSync(sentinel, 'precious-evidence', 'utf8');

    const res = spawnSync(
      process.execPath,
      [
        join(VERIFY_SCRIPTS_DIR, 'launch.mjs'),
        '--data-dir',
        sharedDir,
        '--evidence-dir',
        sharedDir
      ],
      { cwd: REPO_ROOT, encoding: 'utf8', timeout: 10_000 }
    );

    expect(res.status).toBe(1);
    expect(existsSync(sentinel)).toBe(true);
    expect(readFileSync(sentinel, 'utf8')).toBe('precious-evidence');
  });

  it('launch.mjs 拒绝 evidenceDir 嵌套在 dataDir 内且保留原文件', () => {
    const dataDir = createTempDir();
    const nestedEvidence = join(dataDir, 'evidence');
    mkdirSync(nestedEvidence, { recursive: true });
    const sentinel = join(nestedEvidence, 'proof.png');
    writeFileSync(sentinel, 'proof-bytes', 'utf8');

    const res = spawnSync(
      process.execPath,
      [
        join(VERIFY_SCRIPTS_DIR, 'launch.mjs'),
        '--data-dir',
        dataDir,
        '--evidence-dir',
        nestedEvidence
      ],
      { cwd: REPO_ROOT, encoding: 'utf8', timeout: 10_000 }
    );

    expect(res.status).toBe(1);
    expect(existsSync(sentinel)).toBe(true);
    expect(readFileSync(sentinel, 'utf8')).toBe('proof-bytes');
  });

  it('launch.mjs 同样拒绝形如 <dataDir>/..proof 的双点前缀嵌套目录（Issue #47）', () => {
    const dataDir = createTempDir();
    const dotDotProof = join(dataDir, '..proof');
    mkdirSync(dotDotProof, { recursive: true });
    const sentinel = join(dotDotProof, 'proof.png');
    writeFileSync(sentinel, 'dotdot-proof-bytes', 'utf8');

    const res = spawnSync(
      process.execPath,
      [
        join(VERIFY_SCRIPTS_DIR, 'launch.mjs'),
        '--data-dir',
        dataDir,
        '--evidence-dir',
        dotDotProof
      ],
      { cwd: REPO_ROOT, encoding: 'utf8', timeout: 10_000 }
    );

    expect(res.status).toBe(1);
    expect(existsSync(sentinel)).toBe(true);
    expect(readFileSync(sentinel, 'utf8')).toBe('dotdot-proof-bytes');
  });

  it('launch.mjs 拒绝临时 HOME 下已含文件的 ~/.music-pilot 且原文件完好', () => {
    const fakeHome = createTempDir();
    const fakeVault = join(fakeHome, '.music-pilot');
    mkdirSync(fakeVault, { recursive: true });
    const sentinel = join(fakeVault, 'music-pilot.sqlite');
    writeFileSync(sentinel, 'real-user-db', 'utf8');

    const res = spawnSync(
      process.execPath,
      [
        join(VERIFY_SCRIPTS_DIR, 'launch.mjs'),
        '--data-dir',
        fakeVault
      ],
      {
        cwd: REPO_ROOT,
        env: { ...process.env, HOME: fakeHome },
        encoding: 'utf8',
        timeout: 10_000
      }
    );

    expect(res.status).toBe(1);
    expect(existsSync(sentinel)).toBe(true);
    expect(readFileSync(sentinel, 'utf8')).toBe('real-user-db');
  });

  it('cleanup.mjs 在缺失托管标记、重叠证据目录或指向 ~/.music-pilot 时拒绝删除', () => {
    const unmanagedDir = createTempDir();
    const sentinel = join(unmanagedDir, 'keep.txt');
    writeFileSync(sentinel, 'do-not-delete', 'utf8');
    const stateFile = join(unmanagedDir, 'verify-instance.json');
    writeFileSync(
      stateFile,
      JSON.stringify({
        pid: 999999,
        dataDir: unmanagedDir,
        evidenceDir: null
      }),
      'utf8'
    );

    const res1 = spawnSync(
      process.execPath,
      [join(VERIFY_SCRIPTS_DIR, 'cleanup.mjs'), '--state-file', stateFile],
      { cwd: REPO_ROOT, encoding: 'utf8', timeout: 10_000 }
    );
    expect(res1.status).toBe(1);
    expect(existsSync(sentinel)).toBe(true);

    // 即使写入标记文件，若 evidenceDir 位于 dataDir 内也必须拒绝删除
    const nestedEvidence = join(unmanagedDir, 'proof');
    mkdirSync(nestedEvidence, { recursive: true });
    writeFileSync(join(unmanagedDir, '.verify-music-pilot-managed'), '{}', 'utf8');
    writeFileSync(
      stateFile,
      JSON.stringify({
        pid: 999999,
        dataDir: unmanagedDir,
        evidenceDir: nestedEvidence
      }),
      'utf8'
    );

    const res2 = spawnSync(
      process.execPath,
      [join(VERIFY_SCRIPTS_DIR, 'cleanup.mjs'), '--state-file', stateFile],
      { cwd: REPO_ROOT, encoding: 'utf8', timeout: 10_000 }
    );
    expect(res2.status).toBe(1);
    expect(existsSync(sentinel)).toBe(true);

    // 即使写入标记文件，若指向临时 HOME 的 ~/.music-pilot 也必须拒绝删除
    const fakeHome = createTempDir();
    const fakeVault = join(fakeHome, '.music-pilot');
    mkdirSync(fakeVault, { recursive: true });
    const vaultSentinel = join(fakeVault, 'master.key');
    writeFileSync(vaultSentinel, 'secret-key', 'utf8');
    writeFileSync(join(fakeVault, '.verify-music-pilot-managed'), '{}', 'utf8');
    const vaultState = join(fakeVault, 'verify-instance.json');
    writeFileSync(
      vaultState,
      JSON.stringify({
        pid: 999999,
        dataDir: fakeVault,
        evidenceDir: null
      }),
      'utf8'
    );

    const res3 = spawnSync(
      process.execPath,
      [join(VERIFY_SCRIPTS_DIR, 'cleanup.mjs'), '--state-file', vaultState],
      {
        cwd: REPO_ROOT,
        env: { ...process.env, HOME: fakeHome },
        encoding: 'utf8',
        timeout: 10_000
      }
    );
    expect(res3.status).toBe(1);
    expect(existsSync(vaultSentinel)).toBe(true);
  });
});
