import http from 'node:http';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AesGcmSecretCipher,
  DefaultTrackResolver,
  OpenSourceEntitlementGate,
  SqliteVaultStore,
  SyncPipeline,
  type TargetAdapter
} from '../../../core/src/index.js';
import {
  NeteaseQrLoginClient,
  NeteaseSourceAdapter
} from '../../../adapters/netease/src/index.js';
import { createServer } from '../server.js';

const MOCK_COOKIE = 'MUSIC_U=loopback_netease_secret_cookie_888; __csrf=csrf_secret_999';
const MOCK_UID = 987654321;
const MOCK_UNIKEY = 'f47ac10b-58cc-4372-a567-0e02b2c3d479';

interface MockSong {
  id: number;
  name: string;
  ar: Array<{ name: string }>;
  al: { name: string };
  dt: number;
}

describe('L3 离线回环：Mock 网易云桥 + 真实 Fastify + 临时 SQLite', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it('完整跑通 扫码 -> 建基线 -> 新增喜欢 -> 增量入库 -> 历史分页导入，隔离多用户 sessionId 且无新增巡检 < 50ms', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mp-netease-loopback-'));
    tempDirs.push(dir);
    const dbPath = join(dir, 'vault.db');

    let likedSongs: MockSong[] = [
      { id: 102, name: '历史老歌二', ar: [{ name: '歌手乙' }], al: { name: '专辑二' }, dt: 210000 },
      { id: 101, name: '历史老歌一', ar: [{ name: '歌手甲' }], al: { name: '专辑一' }, dt: 195000 }
    ];
    let likelistLagging = false;

    const mockBridge = http.createServer((req, res) => {
      const url = new URL(req.url ?? '/', `http://${req.headers.host ?? '127.0.0.1'}`);
      res.setHeader('content-type', 'application/json');

      if (url.pathname === '/login/qr/key') {
        res.end(JSON.stringify({ code: 200, data: { unikey: MOCK_UNIKEY } }));
        return;
      }
      if (url.pathname === '/login/qr/create') {
        res.end(
          JSON.stringify({
            code: 200,
            data: {
              qrurl: `https://music.163.com/login?codekey=${MOCK_UNIKEY}`,
              qrimg: 'data:image/png;base64,iVBORw0KGgo='
            }
          })
        );
        return;
      }
      if (url.pathname === '/login/qr/check') {
        res.end(JSON.stringify({ code: 803, cookie: MOCK_COOKIE }));
        return;
      }
      if (url.pathname === '/login/status') {
        const cookie = req.headers.cookie ?? '';
        if (!cookie.includes('MUSIC_U=')) {
          res.end(JSON.stringify({ data: { code: 200, account: null, profile: null } }));
          return;
        }
        res.end(
          JSON.stringify({
            data: {
              code: 200,
              account: { id: MOCK_UID },
              profile: { userId: MOCK_UID, nickname: '回环测试账号' }
            }
          })
        );
        return;
      }
      if (url.pathname === '/likelist') {
        const ids = likelistLagging ? likedSongs.slice(1).map((s) => s.id) : likedSongs.map((s) => s.id);
        res.end(JSON.stringify({ code: 200, ids }));
        return;
      }
      if (url.pathname === '/user/playlist') {
        res.end(
          JSON.stringify({
            code: 200,
            playlist: [{ id: 777, specialType: 5, userId: MOCK_UID }],
            more: false
          })
        );
        return;
      }
      if (url.pathname === '/playlist/track/all') {
        const offset = Number(url.searchParams.get('offset') ?? '0');
        const limit = Number(url.searchParams.get('limit') ?? '500');
        const slice = likedSongs.slice(offset, offset + limit).map((s) => ({ id: s.id }));
        res.end(JSON.stringify({ code: 200, songs: slice }));
        return;
      }
      if (url.pathname === '/song/detail') {
        const ids = new Set((url.searchParams.get('ids') ?? '').split(',').filter(Boolean));
        const songs = likedSongs.filter((s) => ids.has(String(s.id)));
        res.end(JSON.stringify({ code: 200, songs }));
        return;
      }

      res.statusCode = 404;
      res.end(JSON.stringify({ code: 404 }));
    });

    await new Promise<void>((resolve) => {
      mockBridge.listen(0, '127.0.0.1', () => resolve());
    });

    const address = mockBridge.address();
    if (!address || typeof address === 'string') {
      throw new Error('mock bridge 启动失败');
    }
    const bridgeBaseUrl = `http://127.0.0.1:${String(address.port)}`;

    const masterKey = Buffer.alloc(32, 7).toString('base64');
    const cipher = AesGcmSecretCipher.fromBase64Key(masterKey);
    const vaultStore = new SqliteVaultStore({ dbPath, cipher });
    const trackResolver = new DefaultTrackResolver({ vaultStore });
    const entitlementGate = new OpenSourceEntitlementGate();
    const targetAdapter: TargetAdapter = {
      id: 'apple_music',
      checkAuth: () => Promise.resolve({ valid: true, accountLabel: 'Apple Mock', expiresAt: null }),
      searchCatalog: (_account, query) =>
        Promise.resolve([
          {
            platform: 'apple_music',
            catalogTrackId: `am-${encodeURIComponent(query)}`,
            title: query,
            artist: 'Mock Artist',
            album: null,
            releaseYear: 2024,
            isrc: null,
            url: `https://music.apple.com/song/am-${encodeURIComponent(query)}`,
            variantKind: 'original'
          }
        ]),
      addToLibrary: (_account, catalogTrackId) =>
        Promise.resolve({
          added: true,
          alreadyPresent: false,
          catalogTrackId
        })
    };

    const syncPipeline = new SyncPipeline({
      vaultStore,
      trackResolver,
      entitlementGate,
      targetAdapters: { apple_music: targetAdapter }
    });
    const neteaseQrClient = new NeteaseQrLoginClient({ defaultBridgeBaseUrl: bridgeBaseUrl });
    const neteaseSourceAdapter = new NeteaseSourceAdapter({ defaultBridgeBaseUrl: bridgeBaseUrl });
    const app = createServer({
      vaultStore,
      syncPipeline,
      sourceAdapters: { netease: neteaseSourceAdapter },
      targetAdapters: { apple_music: targetAdapter },
      neteaseQrClient,
      neteaseSourceAdapter,
      defaultUserId: 'user-a'
    });

    try {
      // 准备目标账号连接
      vaultStore.saveAccount({
        userId: 'user-a',
        platform: 'apple_music',
        status: 'connected',
        plaintextCredentials: JSON.stringify({
          developerToken: 'dev',
          mediaUserToken: 'media',
          storefront: 'cn'
        }),
        cursor: null,
        lastVerifiedAt: Date.now()
      });

      // 1. 发起扫码（user-a）
      const startRes = await app.inject({
        method: 'POST',
        url: '/v1/connections/netease/qr/start',
        headers: { 'x-user-id': 'user-a' },
        payload: { bridgeBaseUrl }
      });
      expect(startRes.statusCode).toBe(200);
      const startBody = startRes.json<{ sessionId: string; qrUrl: string }>();
      expect(startBody.sessionId).toBeTruthy();

      // 2. 多用户隔离：user-b 无法轮询 user-a 的 sessionId
      const hijackRes = await app.inject({
        method: 'GET',
        url: `/v1/connections/netease/qr/${startBody.sessionId}`,
        headers: { 'x-user-id': 'user-b' }
      });
      expect(hijackRes.statusCode).toBe(404);

      // 3. user-a 轮询确认 -> 加密落盘并建立基线（绝不回传 cookie）
      const pollRes = await app.inject({
        method: 'GET',
        url: `/v1/connections/netease/qr/${startBody.sessionId}`,
        headers: { 'x-user-id': 'user-a' }
      });
      expect(pollRes.statusCode).toBe(200);
      expect(pollRes.body).not.toContain(MOCK_COOKIE);
      const pollBody = pollRes.json<{ status: string; baselineEstablished: boolean }>();
      expect(pollBody.status).toBe('confirmed');
      expect(pollBody.baselineEstablished).toBe(true);

      // 数据库文件中绝不包含明文 cookie
      const dbRaw = readFileSync(dbPath);
      expect(dbRaw.includes(Buffer.from('loopback_netease_secret_cookie_888'))).toBe(false);

      // 4. Perf：无新增增量巡检 < 50ms
      const t0 = performance.now();
      const idleSyncRes = await app.inject({
        method: 'POST',
        url: '/v1/sync/run',
        headers: { 'x-user-id': 'user-a' },
        payload: { sourcePlatform: 'netease', targetPlatform: 'apple_music' }
      });
      const elapsedMs = performance.now() - t0;
      expect(idleSyncRes.statusCode).toBe(200);
      expect(elapsedMs).toBeLessThan(50);

      // 5. 新增喜欢（并模拟 /likelist 滞后，依赖歌单交叉确认）
      likelistLagging = true;
      likedSongs = [
        {
          id: 103,
          name: '新收藏曲目',
          ar: [{ name: '新艺人' }],
          al: { name: '新专辑' },
          dt: 205000
        },
        ...likedSongs
      ];

      const deltaSyncRes = await app.inject({
        method: 'POST',
        url: '/v1/sync/run',
        headers: { 'x-user-id': 'user-a' },
        payload: { sourcePlatform: 'netease', targetPlatform: 'apple_music' }
      });
      expect(deltaSyncRes.statusCode).toBe(200);
      const tracksAfterDelta = await app.inject({
        method: 'GET',
        url: '/v1/vault/tracks',
        headers: { 'x-user-id': 'user-a' }
      });
      expect(tracksAfterDelta.json<{ total: number }>().total).toBe(1);

      // 6. 显式分批导入历史（每页 2 首）
      likelistLagging = false;
      const historyPage1 = await app.inject({
        method: 'POST',
        url: '/v1/connections/netease/import-history',
        headers: { 'x-user-id': 'user-a' },
        payload: { page: 1, pageSize: 2, targetPlatform: 'apple_music' }
      });
      expect(historyPage1.statusCode).toBe(200);
      expect(historyPage1.json<{ importedCount: number; hasMore: boolean }>().importedCount).toBe(2);
      expect(historyPage1.json<{ hasMore: boolean }>().hasMore).toBe(true);

      const historyPage2 = await app.inject({
        method: 'POST',
        url: '/v1/connections/netease/import-history',
        headers: { 'x-user-id': 'user-a' },
        payload: { page: 2, pageSize: 2, targetPlatform: 'apple_music' }
      });
      expect(historyPage2.statusCode).toBe(200);
      expect(historyPage2.json<{ importedCount: number; hasMore: boolean }>().importedCount).toBe(1);
      expect(historyPage2.json<{ hasMore: boolean }>().hasMore).toBe(false);

      // 7. 直接导入 Cookie + bridgeBaseUrl 路由验证（user-b）
      const directRes = await app.inject({
        method: 'POST',
        url: '/v1/connections/netease',
        headers: { 'x-user-id': 'user-b' },
        payload: { cookie: MOCK_COOKIE, bridgeBaseUrl }
      });
      expect(directRes.statusCode).toBe(200);
      expect(directRes.body).not.toContain(MOCK_COOKIE);
      expect(directRes.json<{ baselineEstablished: boolean }>().baselineEstablished).toBe(true);
    } finally {
      await app.close();
      vaultStore.close();
      await new Promise<void>((resolve) => mockBridge.close(() => resolve()));
    }
  });
});
