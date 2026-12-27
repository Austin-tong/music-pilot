import { spawn } from 'node:child_process';
import http from 'node:http';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AesGcmSecretCipher,
  DEFAULT_SCHEDULER_INTERVAL_MS,
  DefaultTrackResolver,
  OpenSourceEntitlementGate,
  SqliteVaultStore,
  SyncPipeline,
  SyncScheduler,
  type TargetAdapter
} from '../../../core/src/index.js';
import {
  QqMusicSourceAdapter,
  QqQrLoginClient
} from '../../../adapters/qq/src/index.js';
import { createServer } from '../server.js';

const SECRET_KEY_A = 'qq_secret_key_user_a_111111';
const SECRET_KEY_B = 'qq_secret_key_user_b_222222';
const SECRET_QR_KEY = 'qq_secret_key_qr_333333';

interface MockQqSong {
  mid: string;
  title: string;
  singer: Array<{ name: string }>;
  album: { name: string; time_public: string };
  interval: number;
  isrc?: string;
}

describe('L3 本机回环 E2E：QQ 音乐 SourceAdapter + Fastify + SQLite + SyncScheduler', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it('直连建基线 -> 新增点赞增量同步 -> 换绑不同用户重建基线 -> 迟到 verify 不覆盖并发重连 -> 无新点赞 <50ms 且零定时器泄漏', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mp-qq-loopback-'));
    tempDirs.push(dir);
    const dbPath = join(dir, 'vault.db');

    let userASongs: MockQqSong[] = [
      {
        mid: 'qq-old-2',
        title: 'QQ 老歌二',
        singer: [{ name: '艺人乙' }],
        album: { name: '老专辑二', time_public: '2020-01-01' },
        interval: 210,
        isrc: 'CNQ012000002'
      },
      {
        mid: 'qq-old-1',
        title: 'QQ 老歌一',
        singer: [{ name: '艺人甲' }],
        album: { name: '老专辑一', time_public: '2019-05-05' },
        interval: 195,
        isrc: 'CNQ011900001'
      }
    ];
    const userBSongs: MockQqSong[] = [
      {
        mid: 'qq-b-old-1',
        title: 'B用户老歌',
        singer: [{ name: '艺人B' }],
        album: { name: 'B专辑', time_public: '2021-03-03' },
        interval: 200,
        isrc: 'CNQ012100001'
      }
    ];

    let delayNextVerifyMs = 0;
    let forceVerifyExpired = false;
    let verifyStartedResolve: (() => void) | null = null;
    let releaseVerify: (() => void) | null = null;
    const verifyGate = new Promise<void>((resolveGate) => {
      releaseVerify = resolveGate;
    });

    const mockServer = http.createServer((req, res) => {
      const url = new URL(req.url ?? '/', `http://${req.headers.host ?? '127.0.0.1'}`);
      if (url.pathname === '/cgi-bin/musicu.fcg' && req.method === 'POST') {
        let rawBody = '';
        req.on('data', (chunk: Buffer) => {
          rawBody += chunk.toString('utf8');
        });
        req.on('end', () => {
          const parsed = JSON.parse(rawBody) as {
            comm?: { uin?: string };
            req_0?: { param?: { song_begin?: number; song_num?: number; uin?: string } };
          };
          const uin = parsed.req_0?.param?.uin ?? parsed.comm?.uin ?? '';
          const begin = parsed.req_0?.param?.song_begin ?? 0;
          const num = parsed.req_0?.param?.song_num ?? 50;

          const sendResult = () => {
            if (forceVerifyExpired && num === 1 && uin === '10001') {
              res.writeHead(200, { 'content-type': 'application/json' });
              res.end(
                JSON.stringify({
                  code: 1000,
                  req_0: { code: 1000, data: null }
                })
              );
              return;
            }
            const list = uin === '20002' ? userBSongs : userASongs;
            const slice = list.slice(begin, begin + num);
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(
              JSON.stringify({
                code: 0,
                req_0: {
                  code: 0,
                  data: {
                    dirinfo: {
                      id: 201,
                      title: '我喜欢',
                      songnum: list.length,
                      creator: { uin, name: uin === '20002' ? 'UserB' : 'UserA' }
                    },
                    songlist: slice,
                    total_song_num: list.length
                  }
                }
              })
            );
          };

          if (delayNextVerifyMs > 0 && num === 1 && uin === '10001') {
            delayNextVerifyMs = 0;
            verifyStartedResolve?.();
            void verifyGate.then(sendResult);
            return;
          }

          sendResult();
        });
        return;
      }

      if (url.pathname === '/ptqrshow') {
        res.writeHead(200, {
          'content-type': 'application/json',
          'set-cookie': 'qrsig=loopback_qrsig; Path=/'
        });
        res.end(JSON.stringify({ qrUrl: 'http://127.0.0.1/qr/qq' }));
        return;
      }

      if (url.pathname === '/ptqrlogin') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            code: 0,
            status: 'confirmed',
            uin: '30003',
            qmKeyst: SECRET_QR_KEY,
            nickname: 'QRUser'
          })
        );
        return;
      }

      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolveListen) => {
      mockServer.listen(0, '127.0.0.1', () => resolveListen());
    });
    const addr = mockServer.address();
    if (!addr || typeof addr === 'string') {
      throw new Error('Failed to bind mock QQ server');
    }
    const baseUrl = `http://127.0.0.1:${String(addr.port)}`;

    const cipher = AesGcmSecretCipher.fromBase64Key(
      Buffer.from('0123456789abcdef0123456789abcdef').toString('base64')
    );
    const vaultStore = new SqliteVaultStore({ dbPath, cipher });
    const trackResolver = new DefaultTrackResolver({ vaultStore });
    const entitlementGate = new OpenSourceEntitlementGate();

    const targetAdapter: TargetAdapter = {
      id: 'apple_music',
      checkAuth: vi.fn(() => Promise.resolve({ valid: true, accountLabel: 'AM', expiresAt: null })),
      searchCatalog: vi.fn((_acc, query: string) => {
        const pool = [...userASongs, ...userBSongs];
        const matched = pool.find((t) => (t.isrc && query.includes(t.isrc)) || query.includes(t.title));
        if (!matched) {
          return Promise.resolve([]);
        }
        return Promise.resolve([
          {
            platform: 'apple_music' as const,
            catalogTrackId: `am-${matched.mid}`,
            title: matched.title,
            artist: matched.singer[0]?.name ?? '未知艺人',
            album: matched.album.name,
            releaseYear: 2024,
            isrc: matched.isrc ?? null,
            url: null,
            variantKind: 'original' as const
          }
        ]);
      }),
      addToLibrary: vi.fn((_acc, id: string) =>
        Promise.resolve({ catalogTrackId: id, added: true, alreadyPresent: false })
      )
    };

    const syncPipeline = new SyncPipeline({
      vaultStore,
      trackResolver,
      entitlementGate,
      targetAdapters: { apple_music: targetAdapter }
    });
    vaultStore.saveAccount({
      userId: 'local-user',
      platform: 'apple_music',
      status: 'connected',
      plaintextCredentials: JSON.stringify({ token: 'am-loopback-token' })
    });

    const qqSourceAdapter = new QqMusicSourceAdapter({ baseUrl });
    const qqQrClient = new QqQrLoginClient({ baseUrl, minPollIntervalMs: 0 });
    let virtualNow = Date.now();
    const scheduler = new SyncScheduler({
      vaultStore,
      syncPipeline,
      sourceAdapters: { qq: qqSourceAdapter },
      targetPlatform: 'apple_music',
      now: () => virtualNow
    });

    const app = createServer({
      vaultStore,
      syncPipeline,
      sourceAdapters: { qq: qqSourceAdapter },
      qqSourceAdapter,
      qqQrClient,
      syncScheduler: scheduler
    });

    try {
      await app.ready();

      // 1. 直连 UserA 建立基线，响应绝不泄露凭据
      const connectARes = await app.inject({
        method: 'POST',
        url: '/v1/connections/qq',
        payload: { cookie: `uin=o0010001; qm_keyst=${SECRET_KEY_A}` }
      });
      expect(connectARes.statusCode).toBe(200);
      expect(connectARes.body).not.toContain(SECRET_KEY_A);
      const connectABody = connectARes.json<{
        baselineEstablished: boolean;
        userSwitched: boolean;
        connection: { cursor: string | null; status: string };
      }>();
      expect(connectABody.baselineEstablished).toBe(true);
      expect(connectABody.userSwitched).toBe(false);
      expect(connectABody.connection.cursor).toBeTruthy();

      // 落盘必须是 v1: 密文
      const rawAcc = vaultStore.listAccounts('local-user').find((a) => a.platform === 'qq');
      expect(rawAcc?.encryptedCredentials.startsWith('v1:')).toBe(true);
      expect(rawAcc?.encryptedCredentials).not.toContain(SECRET_KEY_A);
      expect(vaultStore.queryTracks({ userId: 'local-user' }).total).toBe(0);

      // 2. 无新增点赞单轮耗时 < 50ms
      const noopStart = performance.now();
      const noopTick = await scheduler.tickSource('qq');
      const noopMs = performance.now() - noopStart;
      expect(noopTick.status).toBe('completed');
      expect(noopTick.fetchedCount).toBe(0);
      expect(noopMs).toBeLessThan(50);

      // 3. 新增点赞 1 首 -> 调度器增量捕获进入 Vault
      userASongs = [
        {
          mid: 'qq-new-3',
          title: 'QQ 新增歌曲',
          singer: [{ name: '艺人丙' }],
          album: { name: '新专辑', time_public: '2024-08-08' },
          interval: 225,
          isrc: 'CNQ012400003'
        },
        ...userASongs
      ];
      virtualNow += DEFAULT_SCHEDULER_INTERVAL_MS;
      const deltaTick = await scheduler.tickSource('qq');
      expect(deltaTick.status).toBe('completed');
      expect(deltaTick.fetchedCount).toBe(1);
      expect(vaultStore.queryTracks({ userId: 'local-user' }).total).toBe(1);

      // 4. 迟到 verify 401 不得覆盖并发重连的新凭据
      const verifyStarted = new Promise<void>((resolveStarted) => {
        verifyStartedResolve = resolveStarted;
      });
      delayNextVerifyMs = 1;
      forceVerifyExpired = true;

      const slowVerifyPromise = app.inject({
        method: 'POST',
        url: '/v1/connections/qq/verify'
      });
      await verifyStarted;

      // 在 verify 慢请求未返回期间，并发换绑 UserB（清空旧游标并立即建立新基线）
      const rebindBRes = await app.inject({
        method: 'POST',
        url: '/v1/connections/qq',
        payload: { uin: '20002', qmKeyst: SECRET_KEY_B }
      });
      expect(rebindBRes.statusCode).toBe(200);
      expect(rebindBRes.body).not.toContain(SECRET_KEY_B);
      const rebindBBody = rebindBRes.json<{
        userSwitched: boolean;
        baselineEstablished: boolean;
        connection: { cursor: string | null };
      }>();
      expect(rebindBBody.userSwitched).toBe(true);
      expect(rebindBBody.baselineEstablished).toBe(true);
      expect(rebindBBody.connection.cursor).toContain('qq-b-old-1');

      // 释放迟到的 UserA 401 verify 结果
      if (releaseVerify) {
        (releaseVerify as () => void)();
      }
      const verifyRes = await slowVerifyPromise;
      expect(verifyRes.statusCode).toBe(200);
      const verifyBody = verifyRes.json<{ stale?: boolean; valid: boolean }>();
      expect(verifyBody.stale).toBe(true);
      expect(verifyBody.valid).toBe(true);

      // 确认数据库里仍是 UserB 的 connected 凭据，未被 401 覆盖
      const latestAcc = vaultStore.getAccount('local-user', 'qq');
      expect(latestAcc?.status).toBe('connected');
      expect(latestAcc?.credentials).toContain('20002');
      expect(latestAcc?.cursor).toContain('qq-b-old-1');

      // 5. 分批导入历史
      const importRes = await app.inject({
        method: 'POST',
        url: '/v1/connections/qq/import-history',
        payload: { offset: 0, limit: 10, targetPlatform: 'apple_music' }
      });
      expect(importRes.statusCode).toBe(200);
      expect(importRes.json<{ importedCount: number }>().importedCount).toBe(1);

      // 6. 零定时器泄漏
      await scheduler.stop();
      expect(scheduler.getActiveTimerCount()).toBe(0);
    } finally {
      await scheduler.stop();
      await app.close();
      vaultStore.close();
      await new Promise<void>((resolveClose) => {
        mockServer.close(() => resolveClose());
      });
    }
  });

  it('慢扫码确认不得覆盖并发直连写入的新凭据', async () => {
    const cipher = AesGcmSecretCipher.fromBase64Key(
      Buffer.from('fedcba9876543210fedcba9876543210').toString('base64')
    );
    const vaultStore = new SqliteVaultStore({ dbPath: ':memory:', cipher });
    const trackResolver = new DefaultTrackResolver({ vaultStore });
    const entitlementGate = new OpenSourceEntitlementGate();
    const syncPipeline = new SyncPipeline({
      vaultStore,
      trackResolver,
      entitlementGate
    });

    let enteredQrPoll!: () => void;
    let releaseQrPoll!: () => void;
    const qrEntered = new Promise<void>((resolveEnter) => {
      enteredQrPoll = resolveEnter;
    });
    const qrGate = new Promise<void>((resolveRelease) => {
      releaseQrPoll = resolveRelease;
    });

    const mockFetch = vi.fn((input: string | URL | Request) => {
      const url = new URL(
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      );
      if (url.pathname === '/ptqrshow') {
        return Promise.resolve(
          new Response(JSON.stringify({ qrUrl: 'http://127.0.0.1/qr/slow' }), {
            status: 200,
            headers: {
              'content-type': 'application/json',
              'set-cookie': 'qrsig=slow_qrsig; Path=/'
            }
          })
        );
      }
      if (url.pathname === '/ptqrlogin') {
        enteredQrPoll();
        return qrGate.then(
          () =>
            new Response(
              JSON.stringify({
                code: 0,
                status: 'confirmed',
                uin: '30003',
                qmKeyst: SECRET_QR_KEY
              }),
              { status: 200, headers: { 'content-type': 'application/json' } }
            )
        );
      }
      if (url.pathname === '/cgi-bin/musicu.fcg') {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              code: 0,
              req_0: {
                code: 0,
                data: {
                  dirinfo: { id: 201, creator: { uin: '40004', name: 'DirectUser' } },
                  songlist: [],
                  total_song_num: 0
                }
              }
            }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          )
        );
      }
      return Promise.resolve(new Response('not found', { status: 404 }));
    }) as unknown as typeof fetch;

    const qqQrClient = new QqQrLoginClient({
      baseUrl: 'http://127.0.0.1:19999',
      fetchImpl: mockFetch,
      minPollIntervalMs: 0
    });
    const qqSourceAdapter = new QqMusicSourceAdapter({
      baseUrl: 'http://127.0.0.1:19999',
      fetchImpl: mockFetch
    });

    const app = createServer({
      vaultStore,
      syncPipeline,
      sourceAdapters: { qq: qqSourceAdapter },
      qqQrClient,
      qqSourceAdapter
    });

    try {
      const startRes = await app.inject({ method: 'POST', url: '/v1/connections/qq/qr/start' });
      const { sessionId } = startRes.json<{ sessionId: string }>();

      const slowPoll = app.inject({ method: 'GET', url: `/v1/connections/qq/qr/${sessionId}` });
      await qrEntered;

      // 慢扫码确认期间，用户并发完成直连
      const directRes = await app.inject({
        method: 'POST',
        url: '/v1/connections/qq',
        payload: { uin: '40004', qmKeyst: SECRET_KEY_B }
      });
      expect(directRes.statusCode).toBe(200);

      releaseQrPoll();
      const pollRes = await slowPoll;
      expect(pollRes.statusCode).toBe(200);
      expect(pollRes.json<{ stale?: boolean }>().stale).toBe(true);

      const saved = vaultStore.getAccount('local-user', 'qq');
      expect(saved?.credentials).toContain('40004');
      expect(saved?.credentials).not.toContain('30003');
    } finally {
      await app.close();
      vaultStore.close();
    }
  });

  it('编译产物 dist/packages/server/src/main.js 可独立启动并通过 /health 探活', async () => {
    const mainJsPath = resolve(process.cwd(), 'dist/packages/server/src/main.js');
    if (!existsSync(mainJsPath)) {
      throw new Error(`未找到编译产物: ${mainJsPath}，请先运行 npm run build`);
    }

    const dir = mkdtempSync(join(tmpdir(), 'mp-qq-main-dist-'));
    tempDirs.push(dir);
    const dbPath = join(dir, 'vault.db');
    const port = 18730 + Math.floor(Math.random() * 1000);
    const masterKey = Buffer.from('abcdef0123456789abcdef0123456789').toString('base64');

    const child = spawn(process.execPath, [mainJsPath], {
      env: {
        ...process.env,
        HOST: '127.0.0.1',
        PORT: String(port),
        MUSICPILOT_DB_PATH: dbPath,
        MUSICPILOT_MASTER_KEY: masterKey
      },
      stdio: ['ignore', 'pipe', 'pipe']
    });

    try {
      await new Promise<void>((resolveReady, rejectReady) => {
        const timeout = setTimeout(() => rejectReady(new Error('main.js 启动超时')), 5_000);
        child.stdout.on('data', (chunk: Buffer) => {
          if (chunk.toString('utf8').includes('listening on')) {
            clearTimeout(timeout);
            resolveReady();
          }
        });
        child.once('exit', (code) => {
          clearTimeout(timeout);
          rejectReady(new Error(`main.js 提前退出: ${String(code)}`));
        });
      });

      const res = await fetch(`http://127.0.0.1:${String(port)}/health`);
      expect(res.status).toBe(200);
      const body = (await res.json()) as { status: string; database: string };
      expect(body.status).toBe('ok');
      expect(body.database).toBe('connected');
    } finally {
      child.kill('SIGTERM');
      await new Promise<void>((resolveExit) => {
        child.once('exit', () => resolveExit());
      });
    }
  });
});
