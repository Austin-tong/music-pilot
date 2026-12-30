#!/usr/bin/env node
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { getSymlinkPathReason } from './path-safety.mjs';

function parseArgs(argv) {
  const opts = {
    host: '127.0.0.1',
    port: 0,
    dataDir: '',
    dbPath: '',
    evidenceDir: '',
    withAuth: false,
    password: '',
    seedDemo: true,
    multiPlatform: false,
    antibanDemo: false,
    masterKeyFile: '',
    logRequests: true
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--host') opts.host = argv[++i] ?? opts.host;
    else if (arg === '--port') opts.port = Number(argv[++i] ?? '0');
    else if (arg === '--data-dir') opts.dataDir = argv[++i] ?? '';
    else if (arg === '--db-path') opts.dbPath = argv[++i] ?? '';
    else if (arg === '--evidence-dir') opts.evidenceDir = argv[++i] ?? '';
    else if (arg === '--master-key-file') opts.masterKeyFile = argv[++i] ?? '';
    else if (arg === '--with-auth') opts.withAuth = true;
    else if (arg === '--password') opts.password = argv[++i] ?? '';
    else if (arg === '--no-seed') opts.seedDemo = false;
    else if (arg === '--multi-platform') opts.multiPlatform = true;
    else if (arg === '--antiban-demo') opts.antibanDemo = true;
    else if (arg === '--no-log') opts.logRequests = false;
  }
  return opts;
}

const opts = parseArgs(process.argv.slice(2));
const repoRoot = process.cwd();
const coreUrl = pathToFileURL(resolve(repoRoot, 'dist/packages/core/src/index.js')).href;
const serverUrl = pathToFileURL(resolve(repoRoot, 'dist/packages/server/src/server.js')).href;
const appleWebAdapterUrl = pathToFileURL(
  resolve(repoRoot, 'dist/packages/adapters/apple-music/src/web-adapter.js')
).href;

const {
  AesGcmSecretCipher,
  DefaultTrackResolver,
  OpenSourceEntitlementGate,
  SqliteVaultStore,
  SyncPipeline,
  ValidationError
} = await import(coreUrl);
const { createServer } = await import(serverUrl);
const { AppleMusicWebAdapter } = await import(appleWebAdapterUrl);

const dataDir = resolve(opts.dataDir);
mkdirSync(dataDir, { recursive: true, mode: 0o700 });
const dbPath = opts.dbPath ? resolve(opts.dbPath) : join(dataDir, 'music-pilot.sqlite');
// 主密钥可跨进程重启复用（--master-key-file），保证同一临时 SQLite 内的加密凭据在重启后仍可解密。
const masterKeyFile = opts.masterKeyFile ? resolve(opts.masterKeyFile) : '';
let masterKey = masterKeyFile && existsSync(masterKeyFile) ? readFileSync(masterKeyFile, 'utf8').trim() : '';
if (!masterKey) {
  masterKey = randomBytes(32).toString('base64');
  if (masterKeyFile) {
    // 写入前守卫：目标若已是符号链接（含悬空链接），拒绝跟随写入，
    // 否则 writeFileSync 会顺着链接把主密钥落进受保护目录（例如 ~/.music-pilot）。
    const symlinkReason = getSymlinkPathReason(masterKeyFile);
    if (symlinkReason) {
      console.error(`[verify-server] 拒绝写入主密钥文件：${symlinkReason}`);
      process.exit(1);
    }
    writeFileSync(masterKeyFile, `${masterKey}\n`, { encoding: 'utf8', mode: 0o600 });
  }
}
const cipher = AesGcmSecretCipher.fromBase64Key(masterKey);
const vaultStore = new SqliteVaultStore({ dbPath, cipher });
const defaultUserId = 'default-user';

// 仅在外部平台边界使用确定性本机回环 mock（绝不访问真实音乐账号或外网）
const savedLibraryIds = new Set();

const mockCatalog = [
  {
    catalogTrackId: 'am-1001',
    title: '晴天',
    artist: '周杰伦',
    album: '叶惠美',
    releaseYear: 2003,
    isrc: 'TWK970300101',
    artworkUrl: null,
    url: 'https://music.apple.com/cn/album/1001',
    variantKind: 'original'
  },
  {
    catalogTrackId: 'am-1002',
    title: '稻香',
    artist: '周杰伦',
    album: '魔杰座',
    releaseYear: 2008,
    isrc: 'TWK970800102',
    artworkUrl: null,
    url: 'https://music.apple.com/cn/album/1002',
    variantKind: 'original'
  },
  {
    catalogTrackId: 'am-1003',
    title: '夜曲',
    artist: '周杰伦',
    album: '十一月的萧邦',
    releaseYear: 2005,
    isrc: 'TWK970500103',
    artworkUrl: null,
    url: 'https://music.apple.com/cn/album/1003',
    variantKind: 'original'
  },
  {
    catalogTrackId: 'am-1003-live',
    title: '夜曲 (Live)',
    artist: '周杰伦',
    album: '地表最强演唱会',
    releaseYear: 2019,
    isrc: null,
    artworkUrl: null,
    url: 'https://music.apple.com/cn/album/1003-live',
    variantKind: 'live'
  },
  {
    catalogTrackId: 'am-1004',
    title: '七里香',
    artist: '周杰伦',
    album: '七里香',
    releaseYear: 2004,
    isrc: 'TWK970400104',
    artworkUrl: null,
    url: 'https://music.apple.com/cn/album/1004',
    variantKind: 'original'
  },
  {
    catalogTrackId: 'am-1005',
    title: '简单爱',
    artist: '周杰伦',
    album: '范特西',
    releaseYear: 2001,
    isrc: 'TWK970100105',
    artworkUrl: null,
    url: 'https://music.apple.com/cn/album/1005',
    variantKind: 'original'
  }
];

// Seam 5 要求每条目录候选都带 platform 字段。
const toCatalogTrack = (item) => ({ platform: 'apple_music', ...item });
// 在 Set 去重之前按平台/曲目记录真实外部 addToLibrary 调用尝试次数（区分首轮新增、重复调用与失败）。
const writeStats = {
  totalCalls: 0,
  byPlatform: {
    apple_music: { total: 0, added: 0, alreadyPresent: 0, failed: 0, byTrack: {} },
    spotify: { total: 0, added: 0, alreadyPresent: 0, failed: 0, byTrack: {} }
  }
};
const recordWriteAttempt = (platform, catalogTrackId, outcome) => {
  writeStats.totalCalls += 1;
  const plat = writeStats.byPlatform[platform];
  if (!plat) return;
  plat.total += 1;
  plat[outcome] += 1;
  if (!plat.byTrack[catalogTrackId]) {
    plat.byTrack[catalogTrackId] = { total: 0, added: 0, alreadyPresent: 0, failed: 0 };
  }
  plat.byTrack[catalogTrackId].total += 1;
  plat.byTrack[catalogTrackId][outcome] += 1;
};

const antibanStats = {
  appleSearchCalls: 0,
  spotifySearchCalls: 0,
  spotifyAddedIds: [],
  capturedAppleRequests: []
};

const normalizeFetchHeaders = (headersInit) => {
  const out = {};
  if (!headersInit) return out;
  if (headersInit instanceof Headers) {
    headersInit.forEach((value, key) => {
      out[key.toLowerCase()] = value;
    });
    return out;
  }
  if (Array.isArray(headersInit)) {
    for (const [key, value] of headersInit) {
      out[String(key).toLowerCase()] = String(value);
    }
    return out;
  }
  for (const [key, value] of Object.entries(headersInit)) {
    if (value !== undefined) {
      out[key.toLowerCase()] = String(value);
    }
  }
  return out;
};

// antiban 模式走真实编译后的 AppleMusicWebAdapter，注入回环 fetchImpl 抓取真实出站 HTTP headers。
const antibanAppleAdapter = new AppleMusicWebAdapter({
  timeoutMs: 5_000,
  fetchImpl: async (input, init) => {
    const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const headers = normalizeFetchHeaders(init?.headers);
    const kind = urlStr.includes('/v1/catalog/')
      ? 'catalog_search'
      : urlStr.includes('/v1/me/storefront')
        ? 'personal_check_auth'
        : 'other';
    antibanStats.capturedAppleRequests.push({
      kind,
      method: (init?.method ?? 'GET').toUpperCase(),
      url: urlStr,
      headerKeys: Object.keys(headers).sort(),
      hasMediaUserToken: Boolean(headers['media-user-token']),
      hasMusicUserToken: Boolean(headers['music-user-token']),
      userAgent: headers['user-agent'] ?? ''
    });
    if (kind === 'catalog_search') {
      antibanStats.appleSearchCalls += 1;
      return new Response(JSON.stringify({ errors: [{ title: 'Too Many Requests' }] }), {
        status: 429,
        headers: {
          'content-type': 'application/json',
          'retry-after': '60'
        }
      });
    }
    if (kind === 'personal_check_auth') {
      return new Response(JSON.stringify({ data: [{ id: 'cn' }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      });
    }
    return new Response(JSON.stringify({ data: [] }), {
      status: 200,
      headers: { 'content-type': 'application/json' }
    });
  }
});

const mockAppleMusicAdapter = {
  id: 'apple_music',
  async checkAuth() {
    return { valid: true, accountLabel: 'Apple Music 验证账号', expiresAt: null };
  },
  async searchCatalog(_account, query) {
    antibanStats.appleSearchCalls += 1;
    const q = String(query ?? '').trim().toLowerCase();
    if (!q) return mockCatalog.slice(0, 3).map(toCatalogTrack);
    const tokens = q.split(/\s+/).filter(Boolean);
    const scored = mockCatalog
      .map((item) => {
        const titleLower = item.title.toLowerCase();
        const hay = `${item.title} ${item.artist} ${item.album ?? ''}`.toLowerCase();
        const matches = tokens.filter((token) => hay.includes(token)).length;
        const titleHits = tokens.filter((token) => titleLower.includes(token)).length;
        return { item, score: titleHits * 10 + matches };
      })
      .filter((entry) => entry.score > 0)
      .sort((a, b) => b.score - a.score)
      .map((entry) => entry.item);
    return (scored.length > 0 ? scored : mockCatalog.slice(0, 2)).map(toCatalogTrack);
  },
  // Seam 5 不变量：幂等、只增不删。已在库时必须返回 alreadyPresent: true。
  async addToLibrary(_account, catalogTrackId) {
    const alreadyPresent = savedLibraryIds.has(catalogTrackId);
    savedLibraryIds.add(catalogTrackId);
    recordWriteAttempt('apple_music', catalogTrackId, alreadyPresent ? 'alreadyPresent' : 'added');
    return { added: !alreadyPresent, alreadyPresent, catalogTrackId };
  }
};

const mockSpotifySavedIds = new Set();
const mockSpotifyCatalog = [
  {
    platform: 'spotify',
    catalogTrackId: 'sp-1001',
    title: '晴天',
    artist: '周杰伦',
    album: '叶惠美',
    releaseYear: 2003,
    isrc: 'TWK970300101',
    artworkUrl: null,
    url: 'https://open.spotify.com/track/sp-1001',
    variantKind: 'original'
  },
  {
    platform: 'spotify',
    catalogTrackId: 'sp-bad-400',
    title: '单曲异常测试',
    artist: '测试歌手',
    album: '测试专辑',
    releaseYear: 2024,
    isrc: 'XXBAD2400400',
    artworkUrl: null,
    url: 'https://open.spotify.com/track/sp-bad-400',
    variantKind: 'original'
  },
  {
    platform: 'spotify',
    catalogTrackId: 'sp-1002',
    title: '稻香',
    artist: '周杰伦',
    album: '魔杰座',
    releaseYear: 2008,
    isrc: 'TWK970800102',
    artworkUrl: null,
    url: 'https://open.spotify.com/track/sp-1002',
    variantKind: 'original'
  }
];

const mockSpotifyAdapter = {
  id: 'spotify',
  async checkAuth() {
    return { valid: true, accountLabel: 'Spotify 验证账号', expiresAt: null };
  },
  async searchCatalog(_account, query) {
    antibanStats.spotifySearchCalls += 1;
    const q = String(query ?? '').trim().toLowerCase();
    if (!q) return mockSpotifyCatalog.map((item) => ({ ...item }));
    const matches = mockSpotifyCatalog.filter((item) =>
      `${item.title} ${item.artist} ${item.album ?? ''}`.toLowerCase().includes(q)
    );
    return (matches.length > 0 ? matches : mockSpotifyCatalog).map((item) => ({ ...item }));
  },
  async addToLibrary(_account, catalogTrackId) {
    if (opts.antibanDemo && catalogTrackId === 'sp-bad-400') {
      recordWriteAttempt('spotify', catalogTrackId, 'failed');
      throw new ValidationError('目标平台暂时无法收录该曲目 (400)');
    }
    const alreadyPresent = mockSpotifySavedIds.has(catalogTrackId);
    mockSpotifySavedIds.add(catalogTrackId);
    if (!alreadyPresent) {
      antibanStats.spotifyAddedIds.push(catalogTrackId);
    }
    recordWriteAttempt('spotify', catalogTrackId, alreadyPresent ? 'alreadyPresent' : 'added');
    return { added: !alreadyPresent, alreadyPresent, catalogTrackId };
  }
};

// 确定性回环点赞页：1 首已在库（验证幂等跳过）+ 1 首全新（验证确定性直配与写入）。
// nextCursor 恒为 null，因此 /v1/sync/run 不会写回游标，重复运行完全可复现。
const MOCK_LIKED_ITEMS = [
  {
    platform: 'qishui',
    platformTrackId: 'qs-11111111-1111-4111-8111-111111111101',
    title: '晴天',
    artist: '周杰伦',
    album: '叶惠美',
    isrc: 'TWK970300101',
    durationMs: 269_000,
    url: 'https://qishui.example/track/qingtian',
    artworkUrl: null,
    collectedAt: null,
    releaseYear: 2003,
    hintVariantKind: 'original'
  },
  {
    platform: 'qishui',
    platformTrackId: 'qs-simple-love-0001',
    title: '简单爱',
    artist: '周杰伦',
    album: '范特西',
    isrc: 'TWK970100105',
    durationMs: 268_000,
    url: 'https://qishui.example/track/simple-love',
    artworkUrl: null,
    collectedAt: null,
    releaseYear: 2001,
    hintVariantKind: 'original'
  }
];

const ANTIBAN_MOCK_LIKED_ITEMS = [
  {
    platform: 'qishui',
    platformTrackId: 'qs-ab-1001',
    title: '晴天',
    artist: '周杰伦',
    album: '叶惠美',
    isrc: 'TWK970300101',
    durationMs: 269_000,
    url: 'https://qishui.example/track/ab-qingtian',
    artworkUrl: null,
    collectedAt: null,
    releaseYear: 2003,
    hintVariantKind: 'original'
  },
  {
    platform: 'qishui',
    platformTrackId: 'qs-ab-bad-400',
    title: '单曲异常测试',
    artist: '测试歌手',
    album: '测试专辑',
    isrc: 'XXBAD2400400',
    durationMs: 180_000,
    url: 'https://qishui.example/track/ab-bad-400',
    artworkUrl: null,
    collectedAt: null,
    releaseYear: 2024,
    hintVariantKind: 'original'
  },
  {
    platform: 'qishui',
    platformTrackId: 'qs-ab-1002',
    title: '稻香',
    artist: '周杰伦',
    album: '魔杰座',
    isrc: 'TWK970800102',
    durationMs: 223_000,
    url: 'https://qishui.example/track/ab-daoxiang',
    artworkUrl: null,
    collectedAt: null,
    releaseYear: 2008,
    hintVariantKind: 'original'
  }
];

const mockQishuiAdapter = {
  id: 'qishui',
  async checkAuth() {
    return { valid: true, accountLabel: '汽水验证账号', expiresAt: null };
  },
  async fetchLikesSince() {
    if (opts.antibanDemo) {
      return {
        items: ANTIBAN_MOCK_LIKED_ITEMS.map((item) => ({ ...item })),
        nextCursor: 'antiban-cursor-after',
        hasMore: false
      };
    }
    return { items: MOCK_LIKED_ITEMS.map((item) => ({ ...item })), nextCursor: null, hasMore: false };
  },
  async fetchAllLikesPaged(_account, page) {
    if (page > 0) {
      return { items: [], nextCursor: null, hasMore: false };
    }
    return { items: MOCK_LIKED_ITEMS.map((item) => ({ ...item })), nextCursor: null, hasMore: false };
  }
};

const createEmptySourceAdapter = (id, label) => ({
  id,
  async checkAuth() {
    return { valid: true, accountLabel: label, expiresAt: null };
  },
  async fetchLikesSince() {
    return { items: [], nextCursor: null, hasMore: false };
  },
  async fetchAllLikesPaged() {
    return { items: [], nextCursor: null, hasMore: false };
  }
});

const mockNeteaseAdapter = createEmptySourceAdapter('netease', '网易云验证账号');
const mockQqAdapter = createEmptySourceAdapter('qq', 'QQ 音乐验证账号');

function seedDemoData() {
  const now = Date.now();
  vaultStore.saveAccount({
    userId: defaultUserId,
    platform: 'qishui',
    status: 'connected',
    plaintextCredentials: JSON.stringify({ sessionId: 'verify-mock-qishui' }),
    cursor: opts.antibanDemo ? 'antiban-cursor-before' : 'demo-cursor-1',
    lastVerifiedAt: now,
    now
  });
  vaultStore.saveAccount({
    userId: defaultUserId,
    platform: 'apple_music',
    status: 'connected',
    plaintextCredentials: JSON.stringify({
      developerToken: 'verify-mock-dev-token',
      mediaUserToken: 'verify-mock-user-token',
      storefront: 'cn'
    }),
    cursor: null,
    lastVerifiedAt: now,
    now
  });
  if (opts.multiPlatform || opts.antibanDemo) {
    vaultStore.saveAccount({
      userId: defaultUserId,
      platform: 'spotify',
      status: 'connected',
      plaintextCredentials: JSON.stringify({
        accessToken: 'verify-mock-spotify',
        refreshToken: 'verify-mock-spotify-refresh'
      }),
      cursor: null,
      lastVerifiedAt: now,
      now
    });
  }
  if (opts.multiPlatform) {
    vaultStore.saveAccount({
      userId: defaultUserId,
      platform: 'netease',
      status: 'connected',
      plaintextCredentials: JSON.stringify({ cookie: 'verify-mock-netease' }),
      cursor: 'netease-cursor-1',
      lastVerifiedAt: now,
      now
    });
    vaultStore.saveAccount({
      userId: defaultUserId,
      platform: 'qq',
      status: 'connected',
      plaintextCredentials: JSON.stringify({ cookie: 'verify-mock-qq' }),
      cursor: 'qq-cursor-1',
      lastVerifiedAt: now,
      now
    });
  }

  const tracks = [
    {
      id: '11111111-1111-4111-8111-111111111101',
      title: '晴天',
      artist: '周杰伦',
      album: '叶惠美',
      releaseYear: 2003,
      isrc: 'TWK970300101',
      status: 'synced',
      stage: 'deterministic',
      targetId: 'am-1001',
      reason: 'ISRC 精确匹配并已写入 Apple Music',
      ts: now - 10 * 60_000
    },
    {
      id: '11111111-1111-4111-8111-111111111102',
      title: '稻香',
      artist: '周杰伦',
      album: '魔杰座',
      releaseYear: 2008,
      isrc: 'TWK970800102',
      status: 'synced',
      stage: 'cache',
      targetId: 'am-1002',
      reason: '复用历史归属记忆并已确认在库',
      ts: now - 20 * 60_000
    },
    {
      id: '11111111-1111-4111-8111-111111111103',
      title: '夜曲',
      artist: '周杰伦',
      album: '十一月的萧邦',
      releaseYear: 2005,
      isrc: null,
      status: 'failed',
      stage: 'deterministic',
      targetId: null,
      reason: '目标写入暂时失败，请重试或手动挑选替代',
      ts: now - 3 * 60_000
    },
    {
      id: '11111111-1111-4111-8111-111111111104',
      title: '七里香',
      artist: '周杰伦',
      album: '七里香',
      releaseYear: 2004,
      isrc: null,
      status: 'unavailable',
      stage: 'agent',
      targetId: null,
      reason: '暂未找到可靠正版版本，请从相似候选中手动确认',
      ts: now - 5 * 60_000
    }
  ];

  const seededIds = {};
  for (const t of tracks) {
    const canonical = vaultStore.upsertCanonicalTrack({
      id: t.id,
      userId: defaultUserId,
      isrc: t.isrc,
      title: t.title,
      artist: t.artist,
      album: t.album,
      releaseYear: t.releaseYear,
      variantKind: 'original',
      now: t.ts
    });
    seededIds[t.title] = canonical.id;

    vaultStore.linkPlatformItem({
      userId: defaultUserId,
      canonicalTrackId: canonical.id,
      platform: 'qishui',
      role: 'source',
      platformTrackId: `qs-${t.id}`,
      rawTitle: t.title,
      rawArtist: t.artist,
      rawAlbum: t.album,
      variantKind: 'original',
      syncStatus: t.status,
      matchReason: t.reason,
      now: t.ts
    });

    if (t.targetId) {
      savedLibraryIds.add(t.targetId);
      vaultStore.linkPlatformItem({
        userId: defaultUserId,
        canonicalTrackId: canonical.id,
        platform: 'apple_music',
        role: 'target',
        platformTrackId: t.targetId,
        rawTitle: t.title,
        rawArtist: t.artist,
        rawAlbum: t.album,
        rawUrl: `https://music.apple.com/cn/album/${t.targetId}`,
        variantKind: 'original',
        syncStatus: 'synced',
        matchReason: t.reason,
        now: t.ts
      });
    }

    vaultStore.recordSyncEvent({
      userId: defaultUserId,
      canonicalTrackId: canonical.id,
      sourcePlatform: 'qishui',
      targetPlatform: 'apple_music',
      resolutionStage: t.stage,
      status: t.status,
      reason: t.reason,
      latencyMs: 120,
      now: t.ts
    });
  }

  return seededIds;
}

const seedIds = opts.seedDemo ? seedDemoData() : {};

const trackResolver = new DefaultTrackResolver({ vaultStore });
const entitlementGate = new OpenSourceEntitlementGate();
const targetAdapters = opts.antibanDemo
  ? {
      apple_music: antibanAppleAdapter,
      spotify: mockSpotifyAdapter
    }
  : opts.multiPlatform
    ? {
        apple_music: mockAppleMusicAdapter,
        spotify: mockSpotifyAdapter
      }
    : {
        apple_music: mockAppleMusicAdapter
      };
const sourceAdapters = opts.multiPlatform
  ? {
      qishui: mockQishuiAdapter,
      netease: mockNeteaseAdapter,
      qq: mockQqAdapter
    }
  : {
      qishui: mockQishuiAdapter
    };
const syncPipeline = new SyncPipeline({
  vaultStore,
  trackResolver,
  entitlementGate,
  targetAdapters
});

const adminPassword = opts.withAuth
  ? opts.password || process.env['MUSICPILOT_ADMIN_PASSWORD'] || 'verify-pass-123'
  : undefined;

const app = createServer({
  vaultStore,
  syncPipeline,
  sourceAdapters,
  targetAdapters,
  aiConfigured: false,
  logger: opts.logRequests,
  defaultUserId,
  auth: {
    adminPassword,
    cookieSecure: false
  }
});

// 仅在隔离 mock 边界暴露非敏感计数，供 E2E 核对真实外部写入次数与幂等零增量。
app.get('/__verify/write-stats', async () => writeStats);

if (opts.antibanDemo) {
  // 仅在隔离 mock 边界暴露非敏感计数与请求头键名，供 E2E 验证防封号契约。
  app.get('/__verify/antiban-stats', async () => antibanStats);
}

const shutdown = async () => {
  try {
    await app.close();
  } finally {
    vaultStore.close();
  }
  process.exit(0);
};

process.once('SIGTERM', () => void shutdown());
process.once('SIGINT', () => void shutdown());

const address = await app.listen({ host: opts.host, port: opts.port });
const parsedUrl = new URL(address);
const actualPort = Number(parsedUrl.port);
const instanceMeta = {
  pid: process.pid,
  host: opts.host,
  port: actualPort,
  url: `http://${opts.host}:${actualPort}`,
  dataDir,
  dbPath,
  evidenceDir: opts.evidenceDir ? resolve(opts.evidenceDir) : null,
  authEnabled: Boolean(adminPassword),
  seeded: opts.seedDemo,
  seedTrackIds: seedIds,
  startedAt: Date.now()
};

const stateFile = join(dataDir, 'verify-instance.json');
if (existsSync(dataDir)) {
  writeFileSync(stateFile, JSON.stringify(instanceMeta, null, 2) + '\n', {
    encoding: 'utf8',
    mode: 0o600
  });
}
