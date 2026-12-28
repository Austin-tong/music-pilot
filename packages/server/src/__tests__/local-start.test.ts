import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  checkBuildArtifacts,
  ensureMasterKey,
  formatStartupBanner,
  resolveDataDir,
  resolvePort
} from '../../../../scripts/local-start.mjs';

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
});
