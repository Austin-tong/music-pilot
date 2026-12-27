import { mkdtempSync, rmSync } from 'node:fs';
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
  createServer,
  isLoopbackHost,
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
  });
});
