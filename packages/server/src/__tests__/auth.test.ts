import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  AesGcmSecretCipher,
  DefaultTrackResolver,
  OpenSourceEntitlementGate,
  SqliteVaultStore,
  SyncPipeline
} from '../../../core/src/index.js';
import {
  createAuthController,
  createServer,
  DEFAULT_MAX_TRACKED_LOGIN_KEYS,
  isLoopbackHost,
  normalizeAdminPassword,
  resolveLlmGatewayFromEnv,
  SESSION_COOKIE_NAME,
  validateAuthStartupConfig
} from '../index.js';

const MASTER_KEY_HEX = '11223344556677889900aabbccddeeff11223344556677889900aabbccddeeff';
const ADMIN_PASSWORD = 'super-secret-admin-password-2026';

function extractCookiePair(setCookieHeader: string | string[] | undefined): string | null {
  const raw = Array.isArray(setCookieHeader) ? setCookieHeader[0] : setCookieHeader;
  if (!raw) {
    return null;
  }
  const firstSegment = raw.split(';')[0]?.trim();
  return firstSegment && firstSegment.startsWith(`${SESSION_COOKIE_NAME}=`) ? firstSegment : null;
}

describe('可选管理员口令鉴权与启动安全防线 (ADR-0003)', () => {
  let tempDir: string;
  let vault: SqliteVaultStore;
  let server: FastifyInstance | null = null;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'music-pilot-auth-test-'));
    vault = new SqliteVaultStore({
      dbPath: join(tempDir, 'vault.db'),
      cipher: new AesGcmSecretCipher(Buffer.from(MASTER_KEY_HEX, 'hex'))
    });
  });

  afterEach(async () => {
    if (server) {
      await server.close();
      server = null;
    }
    vault.close();
    rmSync(tempDir, { recursive: true, force: true });
  });

  function buildServer(auth?: {
    adminPassword?: string;
    cookieSecure?: boolean;
    maxLoginAttempts?: number;
    loginBlockMs?: number;
  }): FastifyInstance {
    const pipeline = new SyncPipeline({
      vaultStore: vault,
      trackResolver: new DefaultTrackResolver({ vaultStore: vault }),
      entitlementGate: new OpenSourceEntitlementGate()
    });
    return createServer({
      vaultStore: vault,
      syncPipeline: pipeline,
      auth
    });
  }

  it('本机免登录模式：未设置管理员口令时保持零门槛访问', async () => {
    server = buildServer();

    const statusRes = await server.inject({ method: 'GET', url: '/v1/auth/status' });
    expect(statusRes.statusCode).toBe(200);
    expect(statusRes.json()).toEqual({
      authEnabled: false,
      authenticated: true,
      mode: 'local'
    });

    const tracksRes = await server.inject({ method: 'GET', url: '/v1/vault/tracks' });
    expect(tracksRes.statusCode).toBe(200);
    expect(tracksRes.json()).toMatchObject({ items: [], total: 0 });
  });

  it('口令模式：/health 免鉴权，/v1/* 未授权返回 401，支持 Cookie 与 Bearer 及登出吊销', async () => {
    server = buildServer({ adminPassword: ADMIN_PASSWORD });

    // 1. /health 始终公开，且不泄露敏感信息
    const healthRes = await server.inject({ method: 'GET', url: '/health' });
    expect(healthRes.statusCode).toBe(200);
    expect(healthRes.body).not.toContain(ADMIN_PASSWORD);
    expect(healthRes.body).not.toContain(MASTER_KEY_HEX);

    // 2. 登录前状态
    const preStatusRes = await server.inject({ method: 'GET', url: '/v1/auth/status' });
    expect(preStatusRes.statusCode).toBe(200);
    expect(preStatusRes.json()).toEqual({
      authEnabled: true,
      authenticated: false,
      mode: 'password'
    });

    // 3. 未授权访问 /v1/* 统一返回 401 UNAUTHORIZED
    const unauthTracks = await server.inject({ method: 'GET', url: '/v1/vault/tracks' });
    expect(unauthTracks.statusCode).toBe(401);
    expect(unauthTracks.json()).toMatchObject({ error: { code: 'UNAUTHORIZED' } });

    const unauthConnections = await server.inject({ method: 'GET', url: '/v1/connections' });
    expect(unauthConnections.statusCode).toBe(401);
    expect(unauthConnections.json()).toMatchObject({ error: { code: 'UNAUTHORIZED' } });

    const forgedRes = await server.inject({
      method: 'GET',
      url: '/v1/vault/tracks',
      headers: { authorization: 'Bearer forged.invalid.token' }
    });
    expect(forgedRes.statusCode).toBe(401);
    expect(forgedRes.json()).toMatchObject({ error: { code: 'UNAUTHORIZED' } });

    // 4. 错误口令返回 401，不泄露真实口令
    const wrongRes = await server.inject({
      method: 'POST',
      url: '/v1/auth/login',
      payload: { password: 'wrong-password' }
    });
    expect(wrongRes.statusCode).toBe(401);
    expect(wrongRes.json()).toMatchObject({ error: { code: 'UNAUTHORIZED' } });
    expect(wrongRes.body).not.toContain(ADMIN_PASSWORD);

    // 5. 正确口令登录，拿到签名 HttpOnly Cookie 和 Bearer Token
    const loginRes = await server.inject({
      method: 'POST',
      url: '/v1/auth/login',
      payload: { password: ADMIN_PASSWORD }
    });
    expect(loginRes.statusCode).toBe(200);
    expect(loginRes.body).not.toContain(ADMIN_PASSWORD);
    const loginBody = loginRes.json<{
      authEnabled: boolean;
      authenticated: boolean;
      mode: string;
      token: string;
      expiresAt: number;
    }>();
    expect(loginBody.authEnabled).toBe(true);
    expect(loginBody.authenticated).toBe(true);
    expect(loginBody.mode).toBe('password');
    expect(typeof loginBody.token).toBe('string');
    expect(loginBody.expiresAt).toBeGreaterThan(Date.now());

    const rawSetCookie = String(loginRes.headers['set-cookie']);
    expect(rawSetCookie).toContain('HttpOnly');
    expect(rawSetCookie).toContain('SameSite=Lax');
    const cookiePair = extractCookiePair(loginRes.headers['set-cookie']);
    expect(cookiePair).not.toBeNull();

    // 6. 使用 Cookie 访问业务接口成功
    const cookieTracks = await server.inject({
      method: 'GET',
      url: '/v1/vault/tracks',
      headers: { cookie: cookiePair ?? '' }
    });
    expect(cookieTracks.statusCode).toBe(200);

    // 7. 使用 Bearer Token 访问业务接口与状态接口成功
    const bearerTracks = await server.inject({
      method: 'GET',
      url: '/v1/vault/tracks?limit=10',
      headers: { authorization: `Bearer ${loginBody.token}` }
    });
    expect(bearerTracks.statusCode).toBe(200);

    const postStatus = await server.inject({
      method: 'GET',
      url: '/v1/auth/status',
      headers: { authorization: `Bearer ${loginBody.token}` }
    });
    expect(postStatus.statusCode).toBe(200);
    expect(postStatus.json()).toEqual({
      authEnabled: true,
      authenticated: true,
      mode: 'password'
    });

    // 8. 登出后吊销会话并清除 Cookie
    const logoutRes = await server.inject({
      method: 'POST',
      url: '/v1/auth/logout',
      headers: { authorization: `Bearer ${loginBody.token}` }
    });
    expect(logoutRes.statusCode).toBe(200);
    expect(String(logoutRes.headers['set-cookie'])).toContain('Max-Age=0');

    const afterLogoutBearer = await server.inject({
      method: 'GET',
      url: '/v1/vault/tracks',
      headers: { authorization: `Bearer ${loginBody.token}` }
    });
    expect(afterLogoutBearer.statusCode).toBe(401);

    const afterLogoutCookie = await server.inject({
      method: 'GET',
      url: '/v1/vault/tracks',
      headers: { cookie: cookiePair ?? '' }
    });
    expect(afterLogoutCookie.statusCode).toBe(401);
  });

  it('登录失败触发轻量速率限制（429 RATE_LIMITED）', async () => {
    server = buildServer({
      adminPassword: ADMIN_PASSWORD,
      maxLoginAttempts: 3,
      loginBlockMs: 60_000
    });

    const first = await server.inject({
      method: 'POST',
      url: '/v1/auth/login',
      payload: { password: 'bad-1' }
    });
    expect(first.statusCode).toBe(401);

    const second = await server.inject({
      method: 'POST',
      url: '/v1/auth/login',
      payload: { password: 'bad-2' }
    });
    expect(second.statusCode).toBe(401);

    const third = await server.inject({
      method: 'POST',
      url: '/v1/auth/login',
      payload: { password: 'bad-3' }
    });
    expect(third.statusCode).toBe(429);
    expect(third.json()).toMatchObject({ error: { code: 'RATE_LIMITED' } });
    expect(Number(third.headers['retry-after'])).toBeGreaterThan(0);

    // 封锁窗口内即使传入正确口令也应返回 429
    const blockedGood = await server.inject({
      method: 'POST',
      url: '/v1/auth/login',
      payload: { password: ADMIN_PASSWORD }
    });
    expect(blockedGood.statusCode).toBe(429);
  });

  it('启动安全防线：非回环地址缺少口令时默认拒绝启动', () => {
    expect(isLoopbackHost('127.0.0.1')).toBe(true);
    expect(isLoopbackHost('localhost')).toBe(true);
    expect(isLoopbackHost('::1')).toBe(true);
    expect(isLoopbackHost('[::1]')).toBe(true);
    expect(isLoopbackHost('0.0.0.0')).toBe(false);
    expect(isLoopbackHost('::')).toBe(false);
    expect(isLoopbackHost('192.168.1.10')).toBe(false);

    expect(() => validateAuthStartupConfig({ host: '127.0.0.1' })).not.toThrow();
    expect(() => validateAuthStartupConfig({ host: 'localhost' })).not.toThrow();
    expect(() => validateAuthStartupConfig({ host: '0.0.0.0' })).toThrow(/MUSICPILOT_ADMIN_PASSWORD/);
    expect(() => validateAuthStartupConfig({ host: '192.168.1.10' })).toThrow(
      /MUSICPILOT_ADMIN_PASSWORD/
    );
    expect(() =>
      validateAuthStartupConfig({ host: '0.0.0.0', adminPassword: ADMIN_PASSWORD })
    ).not.toThrow();
    expect(() =>
      validateAuthStartupConfig({ host: '0.0.0.0', allowInsecureRemote: true })
    ).not.toThrow();

    // P1 回归：空串或纯空白口令一律视为未配置有效口令，必须拒绝非回环绑定
    expect(normalizeAdminPassword(undefined)).toBeUndefined();
    expect(normalizeAdminPassword('')).toBeUndefined();
    expect(normalizeAdminPassword('   \t\n  ')).toBeUndefined();
    expect(normalizeAdminPassword('  keep spaces  ')).toBe('  keep spaces  ');
    expect(() => validateAuthStartupConfig({ host: '0.0.0.0', adminPassword: '' })).toThrow(
      /MUSICPILOT_ADMIN_PASSWORD/
    );
    expect(() => validateAuthStartupConfig({ host: '0.0.0.0', adminPassword: '   \t  ' })).toThrow(
      /MUSICPILOT_ADMIN_PASSWORD/
    );

    // 有效口令保留原始空格，不裁剪合法口令字符
    const spacedAuth = createAuthController({ adminPassword: '  keep spaces  ' });
    expect(spacedAuth.enabled).toBe(true);
    expect(spacedAuth.verifyPassword('  keep spaces  ')).toBe(true);
    expect(spacedAuth.verifyPassword('keep spaces')).toBe(false);
  });

  it('P2/P3 回归：鉴权在 onRequest 阶段执行，空 JSON POST 与 /V1/* 大小写路径均返回 401', async () => {
    server = buildServer({ adminPassword: ADMIN_PASSWORD });

    const emptyJsonPost = await server.inject({
      method: 'POST',
      url: '/v1/vault/ingest',
      headers: { 'content-type': 'application/json' },
      payload: ''
    });
    expect(emptyJsonPost.statusCode).toBe(401);
    expect(emptyJsonPost.json()).toMatchObject({ error: { code: 'UNAUTHORIZED' } });

    const upperCaseGet = await server.inject({
      method: 'GET',
      url: '/V1/vault/tracks'
    });
    expect(upperCaseGet.statusCode).toBe(401);
    expect(upperCaseGet.json()).toMatchObject({ error: { code: 'UNAUTHORIZED' } });

    const mixedCaseGet = await server.inject({
      method: 'GET',
      url: '/v1/VAULT/tracks'
    });
    expect(mixedCaseGet.statusCode).toBe(401);
    expect(mixedCaseGet.json()).toMatchObject({ error: { code: 'UNAUTHORIZED' } });
  });

  it('P2 回归：loginAttempts 限流 Map 遵守硬容量上限（默认 512，LRU 淘汰最旧键）', () => {
    expect(DEFAULT_MAX_TRACKED_LOGIN_KEYS).toBe(512);
    const auth = createAuthController({
      adminPassword: ADMIN_PASSWORD,
      maxLoginAttempts: 2,
      loginBlockMs: 60_000,
      maxTrackedKeys: 512
    });

    // 连续触发 600 个不同 IP 失败：前 88 个最旧 IP 应被淘汰，最新 IP 仍受限流保护
    for (let i = 0; i < 600; i += 1) {
      auth.recordLoginFailure(`10.0.0.${i}`);
    }

    // 最旧 IP 已被淘汰，再次失败仍处于允许重试状态（第 1 次失败，未触发 2 次封锁）
    expect(auth.checkLoginRateLimit('10.0.0.0').allowed).toBe(true);
    expect(auth.recordLoginFailure('10.0.0.0').allowed).toBe(true);

    // 最新 IP 仍在容量内，第 2 次失败应立即触发封锁
    expect(auth.recordLoginFailure('10.0.0.599').allowed).toBe(false);
    expect(auth.checkLoginRateLimit('10.0.0.599').allowed).toBe(false);
  });

  it('P3 回归：BYOK 环境变量与 PiAiLlmGateway 接线对齐且不泄露 apiKey', () => {
    expect(resolveLlmGatewayFromEnv({})).toBeUndefined();
    expect(resolveLlmGatewayFromEnv({ MUSICPILOT_LLM_MODEL: '   ' })).toBeUndefined();

    const gateway = resolveLlmGatewayFromEnv({
      MUSICPILOT_LLM_PROVIDER: 'openai',
      MUSICPILOT_LLM_MODEL: 'gpt-4o-mini',
      MUSICPILOT_LLM_BASE_URL: 'https://api.openai.com/v1',
      MUSICPILOT_LLM_API_KEY: 'sk-never-leak-this-key'
    });
    expect(gateway).toBeDefined();
    const profiles = gateway?.listConfiguredProfiles() ?? [];
    expect(profiles).toHaveLength(1);
    expect(profiles[0]).toMatchObject({
      profileId: 'default-byok',
      provider: 'openai',
      modelId: 'gpt-4o-mini',
      isLocal: false,
      baseUrl: 'https://api.openai.com/v1'
    });
    expect(JSON.stringify(profiles)).not.toContain('sk-never-leak-this-key');
  });

  it('P1 回归：恢复脚本通过 PRAGMA integrity_check 校验（完好归档/坏 tar/截断 100 字节 SQLite）', () => {
    const restoreDir = mkdtempSync(join(tmpdir(), 'music-pilot-restore-test-'));
    try {
      const dataDir = join(restoreDir, 'data');
      const backupDir = join(restoreDir, 'backup');
      const srcDir = join(restoreDir, 'src');
      execFileSync('mkdir', ['-p', dataDir, backupDir, srcDir]);

      // 生成真实的原始 SQLite 库与待恢复 SQLite 库
      const originalDb = join(dataDir, 'music-pilot.sqlite');
      const origStore = new SqliteVaultStore({
        dbPath: originalDb,
        cipher: new AesGcmSecretCipher(Buffer.from(MASTER_KEY_HEX, 'hex'))
      });
      origStore.upsertCanonicalTrack({
        userId: 'local-user',
        title: 'Original Track',
        artist: 'Original Artist',
        album: null,
        isrc: null,
        variantKind: 'original'
      });
      origStore.close();
      const origBytes = readFileSync(originalDb);
      writeFileSync(`${originalDb}-wal`, 'stale-wal');
      writeFileSync(`${originalDb}-shm`, 'stale-shm');

      const restoreScript = `
        stage="$DATA_DIR/.restore-tmp"
        rm -rf "$stage" && mkdir -p "$stage"
        trap 'rm -rf "$stage"' EXIT
        tar xzf "$BACKUP_TAR" -C "$stage"
        test -s "$stage/music-pilot.sqlite"
        node -e '
          const Database = require("better-sqlite3");
          const db = new Database(process.env.DATA_DIR + "/.restore-tmp/music-pilot.sqlite", { readonly: true, fileMustExist: true });
          try {
            const res = db.pragma("integrity_check", { simple: true });
            if (res !== "ok") throw new Error("integrity_check failed: " + res);
          } finally {
            db.close();
          }
        '
        mv -f "$stage/music-pilot.sqlite" "$DATA_DIR/music-pilot.sqlite"
        rm -f "$DATA_DIR/music-pilot.sqlite-wal" "$DATA_DIR/music-pilot.sqlite-shm"
      `;

      // 1) 坏 tar 归档：必须非零退出且保留原库
      const badTar = join(backupDir, 'bad-tar.tar.gz');
      writeFileSync(badTar, 'not-a-valid-tar-archive');
      const badTarRes = spawnSync('sh', ['-eu', '-c', restoreScript], {
        env: { ...process.env, DATA_DIR: dataDir, BACKUP_TAR: badTar }
      });
      expect(badTarRes.status).not.toBe(0);
      expect(readFileSync(originalDb).equals(origBytes)).toBe(true);
      expect(existsSync(`${originalDb}-wal`)).toBe(true);
      expect(existsSync(join(dataDir, '.restore-tmp'))).toBe(false);

      // 2) 合法 tar 但内含截断到 100 字节的损坏 SQLite：必须非零退出且保留原库
      writeFileSync(join(srcDir, 'music-pilot.sqlite'), origBytes.subarray(0, 100));
      const truncatedTar = join(backupDir, 'truncated-sqlite.tar.gz');
      execFileSync('tar', ['czf', truncatedTar, '-C', srcDir, 'music-pilot.sqlite']);
      const truncatedRes = spawnSync('sh', ['-eu', '-c', restoreScript], {
        env: { ...process.env, DATA_DIR: dataDir, BACKUP_TAR: truncatedTar }
      });
      expect(truncatedRes.status).not.toBe(0);
      expect(readFileSync(originalDb).equals(origBytes)).toBe(true);
      expect(existsSync(`${originalDb}-wal`)).toBe(true);
      expect(existsSync(join(dataDir, '.restore-tmp'))).toBe(false);

      // 3) 完好 SQLite 归档：退出 0、原子替换并清理旧 -wal/-shm
      const goodSrcDb = join(srcDir, 'music-pilot.sqlite');
      rmSync(goodSrcDb, { force: true });
      const goodStore = new SqliteVaultStore({
        dbPath: goodSrcDb,
        cipher: new AesGcmSecretCipher(Buffer.from(MASTER_KEY_HEX, 'hex'))
      });
      goodStore.upsertCanonicalTrack({
        userId: 'local-user',
        title: 'Restored Track',
        artist: 'Restored Artist',
        album: null,
        isrc: null,
        variantKind: 'original'
      });
      goodStore.close();
      const goodBytes = readFileSync(goodSrcDb);
      const goodTar = join(backupDir, 'good.tar.gz');
      execFileSync('tar', ['czf', goodTar, '-C', srcDir, 'music-pilot.sqlite']);

      const goodRes = spawnSync('sh', ['-eu', '-c', restoreScript], {
        env: { ...process.env, DATA_DIR: dataDir, BACKUP_TAR: goodTar }
      });
      expect(goodRes.status).toBe(0);
      expect(readFileSync(originalDb).equals(goodBytes)).toBe(true);
      expect(existsSync(`${originalDb}-wal`)).toBe(false);
      expect(existsSync(`${originalDb}-shm`)).toBe(false);
      expect(existsSync(join(dataDir, '.restore-tmp'))).toBe(false);
    } finally {
      rmSync(restoreDir, { recursive: true, force: true });
    }
  });
});
