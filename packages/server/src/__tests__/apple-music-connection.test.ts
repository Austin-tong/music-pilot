import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer as createHttpServer, type Server as HttpServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AppleMusicWebAdapter } from '../../../adapters/apple-music/src/index.js';
import {
  AesGcmSecretCipher,
  DefaultTrackResolver,
  OpenSourceEntitlementGate,
  SqliteVaultStore,
  SyncPipeline
} from '../../../core/src/index.js';
import { createServer } from '../index.js';

const MASTER_KEY = '11223344556677889900aabbccddeeff11223344556677889900aabbccddeeff';
const VALID_DEV_TOKEN = 'WEB-DEV-TOKEN-VALID-999';
const VALID_USER_TOKEN = 'MEDIA-USER-TOKEN-VALID-888';

describe('Apple Music 凭证接入与 L3 离线回环活测 + Perf', () => {
  let tempDir: string;
  let dbPath: string;
  let vault: SqliteVaultStore;
  let server: FastifyInstance;
  let serverBaseUrl: string;
  let mockAmpServer: HttpServer;
  let mockAmpBaseUrl: string;
  let mockTokenValid: boolean;
  let mockStorefrontInvalidJson: boolean;
  let mockStorefrontDelayGate: { promise: Promise<void>; resolve: () => void } | null;
  let libraryAddedIds: string[];
  let searchCallCount: number;
  let addCallCount: number;

  beforeEach(async () => {
    mockTokenValid = true;
    mockStorefrontInvalidJson = false;
    mockStorefrontDelayGate = null;
    libraryAddedIds = [];
    searchCallCount = 0;
    addCallCount = 0;

    mockAmpServer = createHttpServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');

      if (req.method === 'GET' && url.pathname === '/v1/me/storefront') {
        const respond = () => {
          const auth = req.headers['authorization'];
          const userToken = req.headers['music-user-token'];
          const authorized =
            mockTokenValid &&
            ((auth === `Bearer ${VALID_DEV_TOKEN}` && userToken === VALID_USER_TOKEN) ||
              (auth === 'Bearer NEW-DEV-TOKEN' && userToken === 'NEW-USER-TOKEN'));

          if (mockStorefrontInvalidJson) {
            res.writeHead(200, { 'Content-Type': 'text/html' });
            res.end('<html>not json</html>');
            return;
          }

          if (!authorized) {
            res.writeHead(401, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ errors: [{ title: 'Unauthorized' }] }));
            return;
          }

          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ data: [{ id: 'cn' }] }));
        };

        const gate = mockStorefrontDelayGate;
        if (gate && req.headers['authorization'] === `Bearer ${VALID_DEV_TOKEN}`) {
          void gate.promise.then(respond);
          return;
        }
        respond();
        return;
      }

      const auth = req.headers['authorization'];
      const devAuthorized =
        mockTokenValid && (auth === `Bearer ${VALID_DEV_TOKEN}` || auth === 'Bearer NEW-DEV-TOKEN');

      if (req.method === 'GET' && url.pathname === '/v1/catalog/cn/search') {
        if (!devAuthorized) {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ errors: [{ title: 'Unauthorized' }] }));
          return;
        }
        // 公开目录搜索严格不得携带用户个人 token
        expect(req.headers['media-user-token']).toBeUndefined();
        expect(req.headers['music-user-token']).toBeUndefined();

        searchCallCount += 1;
        const term = url.searchParams.get('term') ?? '';
        const songs = term.includes('晴天')
          ? [
              {
                id: '1440857781',
                attributes: {
                  name: '晴天',
                  artistName: '周杰伦',
                  albumName: '叶惠美',
                  releaseDate: '2003-07-31',
                  isrc: 'CNZ120300001',
                  url: 'https://music.apple.com/cn/song/1440857781'
                }
              }
            ]
          : [];
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ results: { songs: { data: songs } } }));
        return;
      }

      const userToken = req.headers['music-user-token'];
      const authorized =
        mockTokenValid &&
        ((auth === `Bearer ${VALID_DEV_TOKEN}` && userToken === VALID_USER_TOKEN) ||
          (auth === 'Bearer NEW-DEV-TOKEN' && userToken === 'NEW-USER-TOKEN'));

      if (!authorized) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ errors: [{ title: 'Unauthorized' }] }));
        return;
      }

      if (req.method === 'POST' && url.pathname === '/v1/me/library') {
        addCallCount += 1;
        const songId = url.searchParams.get('ids[songs]');
        if (!songId) {
          res.writeHead(400);
          res.end();
          return;
        }
        libraryAddedIds.push(songId);
        res.writeHead(202);
        res.end();
        return;
      }

      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => {
      mockAmpServer.listen(0, '127.0.0.1', resolve);
    });
    const ampAddr = mockAmpServer.address();
    if (!ampAddr || typeof ampAddr === 'string') {
      throw new Error('mock amp server address unavailable');
    }
    mockAmpBaseUrl = `http://127.0.0.1:${ampAddr.port}`;

    tempDir = mkdtempSync(join(tmpdir(), 'music-pilot-am-e2e-'));
    dbPath = join(tempDir, 'vault.db');
    vault = new SqliteVaultStore({
      dbPath,
      cipher: new AesGcmSecretCipher(Buffer.from(MASTER_KEY, 'hex'))
    });

    const appleMusicAdapter = new AppleMusicWebAdapter({
      defaultApiBaseUrl: mockAmpBaseUrl,
      defaultOrigin: 'https://music.apple.com',
      timeoutMs: 10_000
    });

    const pipeline = new SyncPipeline({
      vaultStore: vault,
      trackResolver: new DefaultTrackResolver({ vaultStore: vault }),
      entitlementGate: new OpenSourceEntitlementGate(),
      targetAdapters: { apple_music: appleMusicAdapter }
    });

    server = createServer({
      vaultStore: vault,
      syncPipeline: pipeline,
      targetAdapters: { apple_music: appleMusicAdapter }
    });

    await server.listen({ host: '127.0.0.1', port: 0 });
    const addr = server.server.address();
    if (!addr || typeof addr === 'string') {
      throw new Error('server address unavailable');
    }
    serverBaseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterEach(async () => {
    await server.close();
    vault.close();
    await new Promise<void>((resolve, reject) => {
      mockAmpServer.close((err) => (err ? reject(err) : resolve()));
    });
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('跑通 L3 离线回环全链路并验证加密落盘、绝不回显 Token、verify 过期切换与 Perf < 50ms', async () => {
    // 1. 错误凭证拒绝入库且不回显 Token
    const badRes = await fetch(`${serverBaseUrl}/v1/connections/apple-music`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        developerToken: 'WRONG-DEV-TOKEN',
        mediaUserToken: 'WRONG-USER-TOKEN',
        storefront: 'cn',
        apiBaseUrl: mockAmpBaseUrl
      })
    });
    expect(badRes.status).toBe(401);
    const badText = await badRes.text();
    expect(badText).not.toContain('WRONG-DEV-TOKEN');
    expect(badText).not.toContain('WRONG-USER-TOKEN');
    expect(vault.listAccounts('local-user')).toHaveLength(0);

    // 2. 提交合法凭证 -> checkAuth 通过 -> 加密落盘 -> 不回显 Token
    const connectRes = await fetch(`${serverBaseUrl}/v1/connections/apple-music`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        developerToken: VALID_DEV_TOKEN,
        mediaUserToken: VALID_USER_TOKEN,
        storefront: 'cn',
        apiBaseUrl: mockAmpBaseUrl
      })
    });
    expect(connectRes.status).toBe(200);
    const connectText = await connectRes.text();
    expect(connectText).not.toContain(VALID_DEV_TOKEN);
    expect(connectText).not.toContain(VALID_USER_TOKEN);

    const connectJson = JSON.parse(connectText) as {
      connection: { status: string; hasCredentials: boolean; lastVerifiedAt: number | null };
      accountLabel: string;
      storefront: string;
    };
    expect(connectJson.connection.status).toBe('connected');
    expect(connectJson.connection.hasCredentials).toBe(true);
    expect(connectJson.connection.lastVerifiedAt).not.toBeNull();
    expect(connectJson.accountLabel).toBe('cn');
    expect(connectJson.storefront).toBe('cn');

    // 验证数据库密文带 v1: 前缀且不含明文 Token
    const rawAccount = vault.listAccounts('local-user')[0];
    expect(rawAccount?.encryptedCredentials.startsWith('v1:')).toBe(true);
    expect(rawAccount?.encryptedCredentials).not.toContain(VALID_DEV_TOKEN);
    expect(rawAccount?.encryptedCredentials).not.toContain(VALID_USER_TOKEN);

    // 3. POST /v1/vault/ingest -> 检索提取 ISRC -> POST /v1/me/library 返回 202
    const ingestRes = await fetch(`${serverBaseUrl}/v1/vault/ingest`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        targetPlatform: 'apple_music',
        items: [
          {
            platform: 'qishui',
            platformTrackId: 'qs-am-1',
            title: '晴天',
            artist: '周杰伦',
            album: '叶惠美'
          }
        ]
      })
    });
    expect(ingestRes.status).toBe(200);
    const ingestJson = (await ingestRes.json()) as {
      synced: number;
      results: Array<{ status: string; targetCatalogTrackId: string | null }>;
    };
    expect(ingestJson.synced).toBe(1);
    expect(ingestJson.results[0]?.status).toBe('synced');
    expect(ingestJson.results[0]?.targetCatalogTrackId).toBe('1440857781');
    expect(searchCallCount).toBe(1);
    expect(addCallCount).toBe(1);
    expect(libraryAddedIds).toEqual(['1440857781']);

    // 4. GET /v1/vault/tracks 呈现正版入库与 ISRC
    const tracksRes = await fetch(`${serverBaseUrl}/v1/vault/tracks`);
    expect(tracksRes.status).toBe(200);
    const tracksJson = (await tracksRes.json()) as {
      items: Array<{
        canonical: { isrc: string | null; title: string; releaseYear: number | null };
        aggregateStatus: string;
        targetItems: Array<{ platform: string; platformTrackId: string; syncStatus: string }>;
      }>;
    };
    expect(tracksJson.items).toHaveLength(1);
    expect(tracksJson.items[0]?.canonical.isrc).toBe('CNZ120300001');
    expect(tracksJson.items[0]?.canonical.releaseYear).toBe(2003);
    expect(tracksJson.items[0]?.aggregateStatus).toBe('synced');
    expect(tracksJson.items[0]?.targetItems[0]?.platformTrackId).toBe('1440857781');

    // 5. Perf: 单次目录检索 + 入库端到端耗时 < 50ms
    const account = vault.getAccount('local-user', 'apple_music');
    expect(account).not.toBeNull();
    const perfAdapter = new AppleMusicWebAdapter({ defaultApiBaseUrl: mockAmpBaseUrl });
    const start = performance.now();
    const found = await perfAdapter.searchCatalog(account!, '晴天 周杰伦');
    expect(found).toHaveLength(1);
    await perfAdapter.addToLibrary(account!, found[0]!.catalogTrackId);
    const elapsedMs = performance.now() - start;
    expect(elapsedMs).toBeLessThan(50);

    // 6. verify：在线时刷新 lastVerifiedAt，过期时标记为 expired
    const verifyOkRes = await fetch(`${serverBaseUrl}/v1/connections/apple-music/verify`, {
      method: 'POST'
    });
    expect(verifyOkRes.status).toBe(200);
    const verifyOkJson = (await verifyOkRes.json()) as {
      valid: boolean;
      connection: { status: string; lastVerifiedAt: number };
    };
    expect(verifyOkJson.valid).toBe(true);
    expect(verifyOkJson.connection.status).toBe('connected');

    mockTokenValid = false;
    const verifyExpiredRes = await fetch(`${serverBaseUrl}/v1/connections/apple-music/verify`, {
      method: 'POST'
    });
    expect(verifyExpiredRes.status).toBe(200);
    const verifyExpiredText = await verifyExpiredRes.text();
    expect(verifyExpiredText).not.toContain(VALID_DEV_TOKEN);
    expect(verifyExpiredText).not.toContain(VALID_USER_TOKEN);
    const verifyExpiredJson = JSON.parse(verifyExpiredText) as {
      valid: boolean;
      connection: { status: string };
    };
    expect(verifyExpiredJson.valid).toBe(false);
    expect(verifyExpiredJson.connection.status).toBe('expired');
  });

  it('回归(P1): 无效 JSON 200 返回 502 且绝不覆盖已有有效连接', async () => {
    const connectRes = await fetch(`${serverBaseUrl}/v1/connections/apple-music`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        developerToken: VALID_DEV_TOKEN,
        mediaUserToken: VALID_USER_TOKEN,
        storefront: 'cn',
        apiBaseUrl: mockAmpBaseUrl
      })
    });
    expect(connectRes.status).toBe(200);
    const savedBefore = vault.getAccount('local-user', 'apple_music');
    expect(savedBefore?.status).toBe('connected');

    mockStorefrontInvalidJson = true;

    const overwriteRes = await fetch(`${serverBaseUrl}/v1/connections/apple-music`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        developerToken: 'NEW-DEV-TOKEN',
        mediaUserToken: 'NEW-USER-TOKEN',
        storefront: 'cn',
        apiBaseUrl: mockAmpBaseUrl
      })
    });
    expect(overwriteRes.status).toBe(502);
    const overwriteJson = (await overwriteRes.json()) as { error: { code: string } };
    expect(overwriteJson.error.code).toBe('UPSTREAM_ERROR');

    const savedAfter = vault.getAccount('local-user', 'apple_music');
    expect(savedAfter?.status).toBe('connected');
    expect(savedAfter?.credentials).toBe(savedBefore?.credentials);

    const verifyRes = await fetch(`${serverBaseUrl}/v1/connections/apple-music/verify`, {
      method: 'POST'
    });
    expect(verifyRes.status).toBe(502);
    const afterVerify = vault.getAccount('local-user', 'apple_music');
    expect(afterVerify?.status).toBe('connected');
    expect(afterVerify?.credentials).toBe(savedBefore?.credentials);
  });

  it('回归(P1): 并发重连后迟到的 verify 结果不得回滚新凭据或错标为 expired', async () => {
    // 1. 先连接旧凭据
    const initialRes = await fetch(`${serverBaseUrl}/v1/connections/apple-music`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        developerToken: VALID_DEV_TOKEN,
        mediaUserToken: VALID_USER_TOKEN,
        storefront: 'cn',
        apiBaseUrl: mockAmpBaseUrl
      })
    });
    expect(initialRes.status).toBe(200);

    // 2. 挂起旧凭据的 verify 请求
    let releaseVerify!: () => void;
    mockStorefrontDelayGate = {
      promise: new Promise<void>((resolve) => {
        releaseVerify = resolve;
      }),
      resolve: () => releaseVerify()
    };

    const staleVerifyPromise = fetch(`${serverBaseUrl}/v1/connections/apple-music/verify`, {
      method: 'POST'
    });

    // 等旧 verify 进入上游等待
    await new Promise((resolve) => setTimeout(resolve, 30));

    // 3. 并发重连新凭据（立即返回 200）
    const reconnectRes = await fetch(`${serverBaseUrl}/v1/connections/apple-music`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        developerToken: 'NEW-DEV-TOKEN',
        mediaUserToken: 'NEW-USER-TOKEN',
        storefront: 'cn',
        apiBaseUrl: mockAmpBaseUrl
      })
    });
    expect(reconnectRes.status).toBe(200);

    // 4. 放行旧 verify，并让其上游返回 401（过期）
    mockStorefrontDelayGate = null;
    mockTokenValid = false;
    releaseVerify();

    const staleVerifyRes = await staleVerifyPromise;
    expect(staleVerifyRes.status).toBe(200);
    const staleVerifyJson = (await staleVerifyRes.json()) as {
      stale?: boolean;
      valid: boolean;
      connection: { status: string };
    };
    expect(staleVerifyJson.stale).toBe(true);
    expect(staleVerifyJson.valid).toBe(true);
    expect(staleVerifyJson.connection.status).toBe('connected');

    // 数据库中仍保留新凭据且状态为 connected
    const current = vault.getAccount('local-user', 'apple_music');
    expect(current?.status).toBe('connected');
    expect(current?.credentials).toContain('NEW-DEV-TOKEN');
    expect(current?.credentials).toContain('NEW-USER-TOKEN');
    expect(current?.credentials).not.toContain(VALID_DEV_TOKEN);
  });

  it('回归(P1): 直接启动编译后 main.js 时 POST /v1/connections/apple-music 真实可用', async () => {
    const cliTempDir = mkdtempSync(join(tmpdir(), 'music-pilot-main-am-'));
    const cliDbPath = join(cliTempDir, 'vault.db');
    const mainJsPath = join(process.cwd(), 'dist/packages/server/src/main.js');
    const base64Key = Buffer.from(MASTER_KEY, 'hex').toString('base64');

    const child = spawn(process.execPath, [mainJsPath], {
      env: {
        ...process.env,
        HOST: '127.0.0.1',
        PORT: '0',
        MUSICPILOT_DB_PATH: cliDbPath,
        MUSICPILOT_MASTER_KEY: base64Key
      },
      stdio: ['ignore', 'pipe', 'pipe']
    });

    try {
      const listeningUrl = await new Promise<string>((resolve, reject) => {
        let buffer = '';
        let stderr = '';
        const timer = setTimeout(() => {
          reject(new Error(`main.js 启动超时; stdout=${buffer}; stderr=${stderr}`));
        }, 10_000);

        child.stdout.on('data', (chunk: Buffer) => {
          buffer += chunk.toString('utf8');
          const match = /http:\/\/127\.0\.0\.1:(\d+)/.exec(buffer);
          if (match?.[1]) {
            clearTimeout(timer);
            resolve(`http://127.0.0.1:${match[1]}`);
          }
        });
        child.stderr.on('data', (chunk: Buffer) => {
          stderr += chunk.toString('utf8');
        });
        child.once('error', (err) => {
          clearTimeout(timer);
          reject(err);
        });
        child.once('exit', (code) => {
          clearTimeout(timer);
          reject(new Error(`main.js 提前退出 code=${String(code)} stderr=${stderr}`));
        });
      });

      const res = await fetch(`${listeningUrl}/v1/connections/apple-music`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          developerToken: VALID_DEV_TOKEN,
          mediaUserToken: VALID_USER_TOKEN,
          storefront: 'cn',
          apiBaseUrl: mockAmpBaseUrl
        })
      });
      expect(res.status).toBe(200);
      const text = await res.text();
      expect(text).not.toContain(VALID_DEV_TOKEN);
      expect(text).not.toContain(VALID_USER_TOKEN);
      const json = JSON.parse(text) as { connection: { status: string; hasCredentials: boolean } };
      expect(json.connection.status).toBe('connected');
      expect(json.connection.hasCredentials).toBe(true);
    } finally {
      child.kill('SIGTERM');
      await new Promise<void>((resolve) => {
        child.once('exit', () => resolve());
        setTimeout(resolve, 2_000);
      });
      rmSync(cliTempDir, { recursive: true, force: true });
    }
  });
});
