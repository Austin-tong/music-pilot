import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer as createHttpServer, type Server as HttpServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SpotifyTargetAdapter, SpotifyWebLoginManager } from '../../../adapters/spotify/src/index.js';
import {
  AesGcmSecretCipher,
  DefaultTrackResolver,
  OpenSourceEntitlementGate,
  SqliteVaultStore,
  SyncPipeline
} from '../../../core/src/index.js';
import { createServer } from '../index.js';

const MASTER_KEY = '223344556677889900aabbccddeeff11223344556677889900aabbccddeeff22';
const CLIENT_ID = 'sp-client-id-loopback';
const CLIENT_SECRET = 'sp-client-secret-loopback';
const INITIAL_ACCESS_TOKEN = 'SP-ACCESS-TOKEN-V1';
const REFRESHED_ACCESS_TOKEN = 'SP-ACCESS-TOKEN-V2';
const NEW_ACCESS_TOKEN = 'SP-ACCESS-TOKEN-RECONNECTED';
const INITIAL_REFRESH_TOKEN = 'SP-REFRESH-TOKEN-V1';
const REFRESHED_REFRESH_TOKEN = 'SP-REFRESH-TOKEN-V2';
const NEW_REFRESH_TOKEN = 'SP-REFRESH-TOKEN-RECONNECTED';

describe('Spotify OAuth2 连接路由与 L3 离线回环活测 + Perf', () => {
  let tempDir: string;
  let dbPath: string;
  let vault: SqliteVaultStore;
  let server: FastifyInstance;
  let serverBaseUrl: string;
  let mockAccountsServer: HttpServer;
  let mockAccountsBaseUrl: string;
  let mockApiServer: HttpServer;
  let mockApiBaseUrl: string;
  let tokenRefreshCount: number;
  let validAccessTokens: Set<string>;
  let searchCallCount: number;
  let addedTrackIds: string[];
  let mockMeDelayGate: { promise: Promise<void>; resolve: () => void } | null;

  beforeEach(async () => {
    tokenRefreshCount = 0;
    validAccessTokens = new Set([INITIAL_ACCESS_TOKEN, NEW_ACCESS_TOKEN]);
    searchCallCount = 0;
    addedTrackIds = [];
    mockMeDelayGate = null;

    mockAccountsServer = createHttpServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (req.method === 'POST' && url.pathname === '/api/token') {
        const chunks: Buffer[] = [];
        req.on('data', (chunk: Buffer) => chunks.push(chunk));
        req.on('end', () => {
          const body = new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
          const grantType = body.get('grant_type');
          if (grantType === 'authorization_code') {
            if (body.get('code') !== 'valid-oauth-code' || !body.get('code_verifier')) {
              res.writeHead(400, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ error: 'invalid_grant' }));
              return;
            }
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(
              JSON.stringify({
                access_token: INITIAL_ACCESS_TOKEN,
                refresh_token: INITIAL_REFRESH_TOKEN,
                expires_in: 3600,
                scope: 'user-library-modify user-library-read',
                token_type: 'Bearer'
              })
            );
            return;
          }

          if (grantType === 'refresh_token') {
            tokenRefreshCount += 1;
            const rt = body.get('refresh_token');
            if (rt !== INITIAL_REFRESH_TOKEN && rt !== REFRESHED_REFRESH_TOKEN) {
              res.writeHead(400, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ error: 'invalid_grant' }));
              return;
            }
            validAccessTokens.add(REFRESHED_ACCESS_TOKEN);
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(
              JSON.stringify({
                access_token: REFRESHED_ACCESS_TOKEN,
                refresh_token: REFRESHED_REFRESH_TOKEN,
                expires_in: 3600,
                token_type: 'Bearer'
              })
            );
            return;
          }

          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'unsupported_grant_type' }));
        });
        return;
      }

      res.writeHead(404);
      res.end();
    });

    mockApiServer = createHttpServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const auth = req.headers['authorization'] ?? '';
      const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';

      const handle = () => {
        if (!validAccessTokens.has(token)) {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { status: 401, message: 'Unauthorized' } }));
          return;
        }

        if (req.method === 'GET' && url.pathname === '/v1/me') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ id: 'sp-user-1', display_name: 'Music Pilot User' }));
          return;
        }

        if (req.method === 'GET' && url.pathname === '/v1/search') {
          searchCallCount += 1;
          const q = url.searchParams.get('q') ?? '';
          const items = q.includes('晴天')
            ? [
                {
                  id: 'sp-track-sunny',
                  name: '晴天',
                  artists: [{ name: '周杰伦' }],
                  album: { name: '叶惠美', release_date: '2003-07-31' },
                  external_ids: { isrc: 'CNZ120300001' },
                  external_urls: { spotify: 'https://open.spotify.com/track/sp-track-sunny' }
                }
              ]
            : q.includes('七里香')
              ? [
                  {
                    id: 'sp-track-qlx',
                    name: '七里香',
                    artists: [{ name: '周杰伦' }],
                    album: { name: '七里香', release_date: '2004-08-03' },
                    external_ids: { isrc: 'CNZ120400002' },
                    external_urls: { spotify: 'https://open.spotify.com/track/sp-track-qlx' }
                  }
                ]
              : [];
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ tracks: { items } }));
          return;
        }

        if (req.method === 'PUT' && url.pathname === '/v1/me/tracks') {
          const chunks: Buffer[] = [];
          req.on('data', (chunk: Buffer) => chunks.push(chunk));
          req.on('end', () => {
            const payload = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
              ids?: string[];
            };
            if (Array.isArray(payload.ids)) {
              addedTrackIds.push(...payload.ids);
            }
            res.writeHead(200);
            res.end();
          });
          return;
        }

        res.writeHead(404);
        res.end();
      };

      if (
        req.method === 'GET' &&
        url.pathname === '/v1/me' &&
        mockMeDelayGate &&
        token === INITIAL_ACCESS_TOKEN
      ) {
        void mockMeDelayGate.promise.then(handle);
        return;
      }

      handle();
    });

    await new Promise<void>((resolve) => {
      mockAccountsServer.listen(0, '127.0.0.1', resolve);
    });
    const accAddr = mockAccountsServer.address();
    if (!accAddr || typeof accAddr === 'string') {
      throw new Error('mock accounts address unavailable');
    }
    mockAccountsBaseUrl = `http://127.0.0.1:${accAddr.port}`;

    await new Promise<void>((resolve) => {
      mockApiServer.listen(0, '127.0.0.1', resolve);
    });
    const apiAddr = mockApiServer.address();
    if (!apiAddr || typeof apiAddr === 'string') {
      throw new Error('mock api address unavailable');
    }
    mockApiBaseUrl = `http://127.0.0.1:${apiAddr.port}`;

    tempDir = mkdtempSync(join(tmpdir(), 'music-pilot-sp-e2e-'));
    dbPath = join(tempDir, 'vault.db');
    vault = new SqliteVaultStore({
      dbPath,
      cipher: new AesGcmSecretCipher(Buffer.from(MASTER_KEY, 'hex'))
    });

    const spotifyAdapter = new SpotifyTargetAdapter({
      defaultApiBaseUrl: mockApiBaseUrl,
      defaultAccountsBaseUrl: mockAccountsBaseUrl,
      timeoutMs: 10_000,
      onCredentialsRefreshed: (account, updatedCredentials) => {
        const latest = vault.getAccount(account.userId, 'spotify');
        if (
          !latest ||
          latest.id !== account.id ||
          latest.updatedAt !== account.updatedAt ||
          latest.credentials !== account.credentials
        ) {
          return false;
        }
        const now = Date.now();
        vault.saveAccount({
          id: latest.id,
          userId: latest.userId,
          platform: 'spotify',
          status: 'connected',
          plaintextCredentials: updatedCredentials,
          cursor: latest.cursor,
          lastVerifiedAt: now,
          now
        });
        return true;
      }
    });

    const pipeline = new SyncPipeline({
      vaultStore: vault,
      trackResolver: new DefaultTrackResolver({ vaultStore: vault }),
      entitlementGate: new OpenSourceEntitlementGate(),
      targetAdapters: { spotify: spotifyAdapter }
    });

    server = createServer({
      vaultStore: vault,
      syncPipeline: pipeline,
      targetAdapters: { spotify: spotifyAdapter }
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
      mockAccountsServer.close((err) => (err ? reject(err) : resolve()));
    });
    await new Promise<void>((resolve, reject) => {
      mockApiServer.close((err) => (err ? reject(err) : resolve()));
    });
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('OAuth2 start -> callback（一次性 state、校验 userId）并绝不回显凭据', async () => {
    const startRes = await fetch(`${serverBaseUrl}/v1/connections/spotify/oauth/start`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-user-id': 'alice' },
      body: JSON.stringify({
        clientId: CLIENT_ID,
        clientSecret: CLIENT_SECRET,
        redirectUri: 'http://127.0.0.1:8730/callback',
        market: 'us',
        apiBaseUrl: mockApiBaseUrl,
        accountsBaseUrl: mockAccountsBaseUrl
      })
    });
    expect(startRes.status).toBe(200);
    const startText = await startRes.text();
    expect(startText).not.toContain(CLIENT_SECRET);
    const startJson = JSON.parse(startText) as { state: string; authUrl: string };
    expect(startJson.authUrl).toContain(mockAccountsBaseUrl);
    expect(startJson.authUrl).toContain('code_challenge_method=S256');

    // 其他 userId 不能消费 alice 的 state
    const wrongUserRes = await fetch(
      `${serverBaseUrl}/v1/connections/spotify/oauth/callback`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-user-id': 'bob' },
        body: JSON.stringify({ state: startJson.state, code: 'valid-oauth-code' })
      }
    );
    expect(wrongUserRes.status).toBe(400);

    // 正确 userId 回调成功并加密落盘
    const callbackRes = await fetch(
      `${serverBaseUrl}/v1/connections/spotify/oauth/callback`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-user-id': 'alice' },
        body: JSON.stringify({ state: startJson.state, code: 'valid-oauth-code' })
      }
    );
    expect(callbackRes.status).toBe(200);
    const callbackText = await callbackRes.text();
    expect(callbackText).not.toContain(INITIAL_ACCESS_TOKEN);
    expect(callbackText).not.toContain(INITIAL_REFRESH_TOKEN);
    expect(callbackText).not.toContain(CLIENT_SECRET);

    const saved = vault.listAccounts('alice')[0];
    expect(saved?.encryptedCredentials.startsWith('v1:')).toBe(true);

    // state 一次性消费，重放拒绝
    const replayRes = await fetch(
      `${serverBaseUrl}/v1/connections/spotify/oauth/callback`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-user-id': 'alice' },
        body: JSON.stringify({ state: startJson.state, code: 'valid-oauth-code' })
      }
    );
    expect(replayRes.status).toBe(400);
  });

  it('跑通 L3 离线回环全链路：直连 -> ingest -> ISRC -> PUT 入库 -> Token 过期自动刷新再入库 -> Perf < 50ms', async () => {
    const connectRes = await fetch(`${serverBaseUrl}/v1/connections/spotify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        clientId: CLIENT_ID,
        clientSecret: CLIENT_SECRET,
        accessToken: INITIAL_ACCESS_TOKEN,
        refreshToken: INITIAL_REFRESH_TOKEN,
        expiresAt: Date.now() + 3_600_000,
        market: 'US',
        apiBaseUrl: mockApiBaseUrl,
        accountsBaseUrl: mockAccountsBaseUrl
      })
    });
    expect(connectRes.status).toBe(200);
    const connectText = await connectRes.text();
    expect(connectText).not.toContain(INITIAL_ACCESS_TOKEN);
    expect(connectText).not.toContain(INITIAL_REFRESH_TOKEN);
    expect(connectText).not.toContain(CLIENT_SECRET);

    // 首次 ingest：检索提取 ISRC -> PUT /v1/me/tracks 入库
    const ingest1 = await fetch(`${serverBaseUrl}/v1/vault/ingest`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        targetPlatform: 'spotify',
        items: [
          {
            platform: 'qishui',
            platformTrackId: 'qs-sp-1',
            title: '晴天',
            artist: '周杰伦',
            album: '叶惠美'
          }
        ]
      })
    });
    expect(ingest1.status).toBe(200);
    const ingest1Json = (await ingest1.json()) as {
      synced: number;
      results: Array<{ status: string; targetCatalogTrackId: string | null }>;
    };
    expect(ingest1Json.synced).toBe(1);
    expect(ingest1Json.results[0]?.targetCatalogTrackId).toBe('sp-track-sunny');
    expect(searchCallCount).toBe(1);
    expect(addedTrackIds).toEqual(['sp-track-sunny']);

    // 使旧 accessToken 失效，第二次 ingest 自动刷新 Token 并入库且持久化新 Token
    validAccessTokens.delete(INITIAL_ACCESS_TOKEN);
    const ingest2 = await fetch(`${serverBaseUrl}/v1/vault/ingest`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        targetPlatform: 'spotify',
        items: [
          {
            platform: 'qishui',
            platformTrackId: 'qs-sp-2',
            title: '七里香',
            artist: '周杰伦',
            album: '七里香'
          }
        ]
      })
    });
    expect(ingest2.status).toBe(200);
    const ingest2Json = (await ingest2.json()) as {
      synced: number;
      results: Array<{ status: string; targetCatalogTrackId: string | null }>;
    };
    expect(ingest2Json.synced).toBe(1);
    expect(ingest2Json.results[0]?.targetCatalogTrackId).toBe('sp-track-qlx');
    expect(tokenRefreshCount).toBe(1);
    expect(addedTrackIds).toEqual(['sp-track-sunny', 'sp-track-qlx']);

    // 验证新 Token 已加密持久化落盘
    const persisted = vault.getAccount('local-user', 'spotify');
    expect(persisted?.credentials).toContain(REFRESHED_ACCESS_TOKEN);
    expect(persisted?.credentials).toContain(REFRESHED_REFRESH_TOKEN);

    // 验证 Vault 中 ISRC 与年份
    const tracksRes = await fetch(`${serverBaseUrl}/v1/vault/tracks`);
    const tracksJson = (await tracksRes.json()) as {
      items: Array<{ canonical: { isrc: string | null; releaseYear: number | null } }>;
    };
    expect(tracksJson.items).toHaveLength(2);
    const isrcs = tracksJson.items.map((item) => item.canonical.isrc).sort();
    expect(isrcs).toEqual(['CNZ120300001', 'CNZ120400002']);

    // Perf: 单曲目录检索 + 入库耗时 < 50ms
    const perfAdapter = new SpotifyTargetAdapter({
      defaultApiBaseUrl: mockApiBaseUrl,
      defaultAccountsBaseUrl: mockAccountsBaseUrl
    });
    const start = performance.now();
    const found = await perfAdapter.searchCatalog(persisted!, '晴天 周杰伦');
    expect(found).toHaveLength(1);
    await perfAdapter.addToLibrary(persisted!, found[0]!.catalogTrackId);
    const elapsedMs = performance.now() - start;
    expect(elapsedMs).toBeLessThan(50);
  });

  it('并发重连后迟到的 verify 结果不得回滚新凭据或错标为 expired', async () => {
    const initialRes = await fetch(`${serverBaseUrl}/v1/connections/spotify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        clientId: CLIENT_ID,
        accessToken: INITIAL_ACCESS_TOKEN,
        refreshToken: INITIAL_REFRESH_TOKEN,
        expiresAt: Date.now() + 3_600_000,
        apiBaseUrl: mockApiBaseUrl,
        accountsBaseUrl: mockAccountsBaseUrl
      })
    });
    expect(initialRes.status).toBe(200);

    let releaseVerify!: () => void;
    mockMeDelayGate = {
      promise: new Promise<void>((resolve) => {
        releaseVerify = resolve;
      }),
      resolve: () => releaseVerify()
    };

    const staleVerifyPromise = fetch(`${serverBaseUrl}/v1/connections/spotify/verify`, {
      method: 'POST'
    });
    await new Promise((resolve) => setTimeout(resolve, 30));

    const reconnectRes = await fetch(`${serverBaseUrl}/v1/connections/spotify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        clientId: CLIENT_ID,
        accessToken: NEW_ACCESS_TOKEN,
        refreshToken: NEW_REFRESH_TOKEN,
        expiresAt: Date.now() + 3_600_000,
        apiBaseUrl: mockApiBaseUrl,
        accountsBaseUrl: mockAccountsBaseUrl
      })
    });
    expect(reconnectRes.status).toBe(200);

    mockMeDelayGate = null;
    validAccessTokens.delete(INITIAL_ACCESS_TOKEN);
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

    const current = vault.getAccount('local-user', 'spotify');
    expect(current?.status).toBe('connected');
    expect(current?.credentials).toContain(NEW_ACCESS_TOKEN);
    expect(current?.credentials).not.toContain(INITIAL_ACCESS_TOKEN);
  });

  it('直接启动编译后 main.js 跑通 Spotify 完整回环（含自动刷新落盘）', async () => {
    const cliTempDir = mkdtempSync(join(tmpdir(), 'music-pilot-main-sp-'));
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

      const connectRes = await fetch(`${listeningUrl}/v1/connections/spotify`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          clientId: CLIENT_ID,
          clientSecret: CLIENT_SECRET,
          accessToken: INITIAL_ACCESS_TOKEN,
          refreshToken: INITIAL_REFRESH_TOKEN,
          expiresAt: Date.now() + 3_600_000,
          apiBaseUrl: mockApiBaseUrl,
          accountsBaseUrl: mockAccountsBaseUrl
        })
      });
      expect(connectRes.status).toBe(200);
      const connectText = await connectRes.text();
      expect(connectText).not.toContain(INITIAL_ACCESS_TOKEN);
      expect(connectText).not.toContain(INITIAL_REFRESH_TOKEN);

      const ingestRes = await fetch(`${listeningUrl}/v1/vault/ingest`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          targetPlatform: 'spotify',
          items: [
            {
              platform: 'qishui',
              platformTrackId: 'qs-main-1',
              title: '晴天',
              artist: '周杰伦',
              album: '叶惠美'
            }
          ]
        })
      });
      expect(ingestRes.status).toBe(200);
      const ingestJson = (await ingestRes.json()) as { synced: number };
      expect(ingestJson.synced).toBe(1);

      // 令旧 Token 过期，再次 ingest 触发真实 main.js 内自动刷新并落盘
      validAccessTokens.delete(INITIAL_ACCESS_TOKEN);
      const ingest2Res = await fetch(`${listeningUrl}/v1/vault/ingest`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          targetPlatform: 'spotify',
          items: [
            {
              platform: 'qishui',
              platformTrackId: 'qs-main-2',
              title: '七里香',
              artist: '周杰伦',
              album: '七里香'
            }
          ]
        })
      });
      expect(ingest2Res.status).toBe(200);
      const ingest2Json = (await ingest2Res.json()) as { synced: number };
      expect(ingest2Json.synced).toBe(1);
      expect(tokenRefreshCount).toBe(1);
    } finally {
      child.kill('SIGTERM');
      await new Promise<void>((resolve) => {
        child.once('exit', () => resolve());
        setTimeout(resolve, 2_000);
      });
      rmSync(cliTempDir, { recursive: true, force: true });
    }
  });

  it('回归(P1): 同 refreshToken 并发重连后旧 verify 刷新不得污染新凭据或缓存', async () => {
    const initialRes = await fetch(`${serverBaseUrl}/v1/connections/spotify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        clientId: CLIENT_ID,
        accessToken: INITIAL_ACCESS_TOKEN,
        refreshToken: INITIAL_REFRESH_TOKEN,
        expiresAt: Date.now() + 3_600_000,
        apiBaseUrl: mockApiBaseUrl,
        accountsBaseUrl: mockAccountsBaseUrl
      })
    });
    expect(initialRes.status).toBe(200);

    let releaseVerify!: () => void;
    mockMeDelayGate = {
      promise: new Promise<void>((resolve) => {
        releaseVerify = resolve;
      }),
      resolve: () => releaseVerify()
    };

    const staleVerifyPromise = fetch(`${serverBaseUrl}/v1/connections/spotify/verify`, {
      method: 'POST'
    });
    await new Promise((resolve) => setTimeout(resolve, 30));

    // 使用同一 refreshToken + 新 accessToken 重连
    const reconnectRes = await fetch(`${serverBaseUrl}/v1/connections/spotify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        clientId: CLIENT_ID,
        accessToken: NEW_ACCESS_TOKEN,
        refreshToken: INITIAL_REFRESH_TOKEN,
        expiresAt: Date.now() + 3_600_000,
        apiBaseUrl: mockApiBaseUrl,
        accountsBaseUrl: mockAccountsBaseUrl
      })
    });
    expect(reconnectRes.status).toBe(200);

    // 放行旧 verify，并让旧 accessToken 返回 401 以触发旧刷新
    mockMeDelayGate = null;
    validAccessTokens.delete(INITIAL_ACCESS_TOKEN);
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

    // Vault 中仍保留 [NEW_ACCESS_TOKEN, INITIAL_REFRESH_TOKEN]
    const current = vault.getAccount('local-user', 'spotify');
    const parsed = JSON.parse(current!.credentials) as {
      accessToken: string;
      refreshToken: string;
    };
    expect([parsed.accessToken, parsed.refreshToken]).toEqual([
      NEW_ACCESS_TOKEN,
      INITIAL_REFRESH_TOKEN
    ]);

    // 后续 verify 必须继续使用 NEW_ACCESS_TOKEN 验证成功（而非命中旧缓存的 REFRESHED_ACCESS_TOKEN）
    validAccessTokens.delete(REFRESHED_ACCESS_TOKEN);
    const nextVerify = await fetch(`${serverBaseUrl}/v1/connections/spotify/verify`, {
      method: 'POST'
    });
    expect(nextVerify.status).toBe(200);
    const nextVerifyJson = (await nextVerify.json()) as { valid: boolean };
    expect(nextVerifyJson.valid).toBe(true);
  });

  it('回归(P1): 首次直连名义未过期但 401 自动刷新成功后持久化轮换新凭据', async () => {
    validAccessTokens.delete(INITIAL_ACCESS_TOKEN);

    const connectRes = await fetch(`${serverBaseUrl}/v1/connections/spotify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        clientId: CLIENT_ID,
        accessToken: INITIAL_ACCESS_TOKEN,
        refreshToken: INITIAL_REFRESH_TOKEN,
        expiresAt: Date.now() + 3_600_000,
        apiBaseUrl: mockApiBaseUrl,
        accountsBaseUrl: mockAccountsBaseUrl
      })
    });
    expect(connectRes.status).toBe(200);
    expect(tokenRefreshCount).toBe(1);

    const saved = vault.getAccount('local-user', 'spotify');
    const parsed = JSON.parse(saved!.credentials) as {
      accessToken: string;
      refreshToken: string;
    };
    expect([parsed.accessToken, parsed.refreshToken]).toEqual([
      REFRESHED_ACCESS_TOKEN,
      REFRESHED_REFRESH_TOKEN
    ]);
  });

  it('回归(P1): verify 自身刷新后二次 /v1/me 仍返回 401 时必须判为 invalid/expired', async () => {
    // 专门创建一台把 REFRESHED_ACCESS_TOKEN 也判 401 的本地 mock API
    const rejectRefreshedApi = createHttpServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (req.method === 'GET' && url.pathname === '/v1/me') {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { status: 401, message: 'Unauthorized' } }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => {
      rejectRefreshedApi.listen(0, '127.0.0.1', resolve);
    });
    const addr = rejectRefreshedApi.address();
    if (!addr || typeof addr === 'string') {
      throw new Error('reject api address unavailable');
    }
    const rejectApiUrl = `http://127.0.0.1:${addr.port}`;

    try {
      const seededCreds = JSON.stringify({
        clientId: CLIENT_ID,
        accessToken: INITIAL_ACCESS_TOKEN,
        refreshToken: INITIAL_REFRESH_TOKEN,
        expiresAt: Date.now() + 3_600_000,
        apiBaseUrl: rejectApiUrl,
        accountsBaseUrl: mockAccountsBaseUrl
      });
      vault.saveAccount({
        userId: 'verify-fail-user',
        platform: 'spotify',
        status: 'connected',
        plaintextCredentials: seededCreds,
        cursor: null,
        lastVerifiedAt: Date.now()
      });

      const verifyRes = await fetch(`${serverBaseUrl}/v1/connections/spotify/verify`, {
        method: 'POST',
        headers: { 'x-user-id': 'verify-fail-user' }
      });
      expect(verifyRes.status).toBe(200);
      const verifyJson = (await verifyRes.json()) as {
        valid: boolean;
        stale?: boolean;
        connection: { status: string };
      };
      expect(verifyJson.stale).toBeUndefined();
      expect(verifyJson.valid).toBe(false);
      expect(verifyJson.connection.status).toBe('expired');

      const after = vault.getAccount('verify-fail-user', 'spotify');
      expect(after?.status).toBe('expired');
    } finally {
      await new Promise<void>((resolve, reject) => {
        rejectRefreshedApi.close((err) => (err ? reject(err) : resolve()));
      });
    }
  });
});

describe('Spotify 一键网页登录路由生命周期与代次防复活', () => {
  it('start -> get -> delete 完整生命周期且响应零泄密；start 途中 DELETE 触发代次防复活', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'music-pilot-sp-weblogin-route-'));
    const dbFile = join(dir, 'vault.db');
    const localVault = new SqliteVaultStore({
      dbPath: dbFile,
      cipher: new AesGcmSecretCipher(Buffer.from(MASTER_KEY, 'hex'))
    });
    const spotifyAdapter = new SpotifyTargetAdapter();
    const pipeline = new SyncPipeline({
      vaultStore: localVault,
      trackResolver: new DefaultTrackResolver({ vaultStore: localVault }),
      entitlementGate: new OpenSourceEntitlementGate(),
      targetAdapters: { spotify: spotifyAdapter }
    });

    const sessions = new Map<
      string,
      {
        sessionId: string;
        userId: string;
        status: 'waiting' | 'confirmed' | 'expired' | 'failed';
        message: string;
        market: string | null;
        accountLabel: string | null;
        expiresAt: number;
        tokenExpiresAt: number | null;
      }
    >();
    const deferred: { release: (() => void) | null } = { release: null };
    let delayNextStart = false;
    let cancelCalls = 0;

    const fakeManager = {
      startSession: async (userId: string) => {
        if (delayNextStart) {
          await new Promise<void>((resolve) => {
            deferred.release = resolve;
          });
          delayNextStart = false;
        }
        const session = {
          sessionId: `sp-sess-${sessions.size + 1}`,
          userId,
          status: 'waiting' as const,
          message: '请在弹出的 Spotify 网页完成登录',
          market: null,
          accountLabel: null,
          expiresAt: Date.now() + 180_000,
          tokenExpiresAt: null
        };
        sessions.set(session.sessionId, session);
        const { userId: _omit, ...pub } = session;
        return pub;
      },
      getSession: (userId: string, sessionId: string) => {
        const s = sessions.get(sessionId);
        if (!s || s.userId !== userId) return null;
        const { userId: _omit, ...pub } = s;
        return pub;
      },
      cancelSession: (userId: string, sessionId: string) => {
        cancelCalls += 1;
        const s = sessions.get(sessionId);
        if (!s || s.userId !== userId) return Promise.resolve(null);
        s.status = 'expired';
        s.message = '已取消网页登录';
        const { userId: _omit, ...pub } = s;
        return Promise.resolve(pub);
      },
      cancelUserSessions: (userId: string) => {
        for (const s of sessions.values()) {
          if (s.userId === userId && s.status === 'waiting') {
            s.status = 'expired';
          }
        }
        return Promise.resolve();
      },
      closeAll: () => Promise.resolve()
    } as unknown as SpotifyWebLoginManager;

    const localServer = createServer({
      vaultStore: localVault,
      syncPipeline: pipeline,
      targetAdapters: { spotify: spotifyAdapter },
      spotifyWebLoginManager: fakeManager
    });

    await localServer.listen({ host: '127.0.0.1', port: 0 });
    const addr = localServer.server.address();
    if (!addr || typeof addr === 'string') {
      throw new Error('server address unavailable');
    }
    const base = `http://127.0.0.1:${addr.port}`;

    try {
      // 1) start -> get -> delete
      const startRes = await fetch(`${base}/v1/connections/spotify/web-login/start`, {
        method: 'POST',
        headers: { 'x-user-id': 'alice' }
      });
      expect(startRes.status).toBe(200);
      const startJson = (await startRes.json()) as { sessionId: string; status: string };
      expect(startJson.status).toBe('waiting');

      const getRes = await fetch(
        `${base}/v1/connections/spotify/web-login/${startJson.sessionId}`,
        { headers: { 'x-user-id': 'alice' } }
      );
      expect(getRes.status).toBe(200);
      const getText = await getRes.text();
      expect(getText).not.toContain('sp_dc');
      expect(getText).not.toContain('accessToken');

      const delRes = await fetch(
        `${base}/v1/connections/spotify/web-login/${startJson.sessionId}`,
        { method: 'DELETE', headers: { 'x-user-id': 'alice' } }
      );
      expect(delRes.status).toBe(200);
      expect(((await delRes.json()) as { status: string }).status).toBe('expired');
      expect(cancelCalls).toBe(1);

      // 2) start 途中 DELETE /v1/connections/spotify -> 启动完成后立即取消、绝不复活
      delayNextStart = true;
      const pendingStart = fetch(`${base}/v1/connections/spotify/web-login/start`, {
        method: 'POST',
        headers: { 'x-user-id': 'bob' }
      });
      await new Promise((r) => setTimeout(r, 20));
      const disconnectRes = await fetch(`${base}/v1/connections/spotify`, {
        method: 'DELETE',
        headers: { 'x-user-id': 'bob' }
      });
      expect(disconnectRes.status).toBe(200);
      deferred.release?.();

      const afterRes = await pendingStart;
      expect(afterRes.status).toBe(200);
      const afterJson = (await afterRes.json()) as { status: string };
      expect(afterJson.status).toBe('expired');
      expect(cancelCalls).toBe(2);
    } finally {
      await localServer.close();
      localVault.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
