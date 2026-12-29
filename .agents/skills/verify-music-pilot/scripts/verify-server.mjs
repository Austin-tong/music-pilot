#!/usr/bin/env node
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

function parseArgs(argv) {
  const opts = {
    host: '127.0.0.1',
    port: 0,
    dataDir: '',
    dbPath: '',
    evidenceDir: '',
    withAuth: false,
    password: '',
    seedDemo: true
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--host') opts.host = argv[++i] ?? opts.host;
    else if (arg === '--port') opts.port = Number(argv[++i] ?? '0');
    else if (arg === '--data-dir') opts.dataDir = argv[++i] ?? '';
    else if (arg === '--db-path') opts.dbPath = argv[++i] ?? '';
    else if (arg === '--evidence-dir') opts.evidenceDir = argv[++i] ?? '';
    else if (arg === '--with-auth') opts.withAuth = true;
    else if (arg === '--password') opts.password = argv[++i] ?? '';
    else if (arg === '--no-seed') opts.seedDemo = false;
  }
  return opts;
}

const opts = parseArgs(process.argv.slice(2));
const repoRoot = process.cwd();
const coreUrl = pathToFileURL(resolve(repoRoot, 'dist/packages/core/src/index.js')).href;
const serverUrl = pathToFileURL(resolve(repoRoot, 'dist/packages/server/src/server.js')).href;

const {
  AesGcmSecretCipher,
  DefaultTrackResolver,
  OpenSourceEntitlementGate,
  SqliteVaultStore,
  SyncPipeline
} = await import(coreUrl);
const { createServer } = await import(serverUrl);

const dataDir = resolve(opts.dataDir);
mkdirSync(dataDir, { recursive: true, mode: 0o700 });
const dbPath = opts.dbPath ? resolve(opts.dbPath) : join(dataDir, 'music-pilot.sqlite');
const masterKey = randomBytes(32).toString('base64');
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
  }
];

const mockAppleMusicAdapter = {
  id: 'apple_music',
  async verifyAccount() {
    return { valid: true };
  },
  async searchCatalog(_account, query) {
    const q = String(query ?? '').trim().toLowerCase();
    if (!q) return mockCatalog.slice(0, 3);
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
    return scored.length > 0 ? scored : mockCatalog.slice(0, 2);
  },
  async addToLibrary(_account, catalogTrackId) {
    savedLibraryIds.add(catalogTrackId);
    return {
      status: 'added',
      catalogTrackId,
      alreadyPresent: false
    };
  },
  async listLibraryTrackIds() {
    return Array.from(savedLibraryIds);
  }
};

const mockQishuiAdapter = {
  id: 'qishui',
  async verifyAccount() {
    return { valid: true };
  },
  async fetchLikedTracks() {
    return {
      tracks: [],
      cursor: null,
      hasMore: false
    };
  }
};

function seedDemoData() {
  const now = Date.now();
  vaultStore.saveAccount({
    userId: defaultUserId,
    platform: 'qishui',
    status: 'connected',
    plaintextCredentials: JSON.stringify({ sessionId: 'verify-mock-qishui' }),
    cursor: 'demo-cursor-1',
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
const targetAdapters = {
  apple_music: mockAppleMusicAdapter
};
const sourceAdapters = {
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
  logger: false,
  defaultUserId,
  auth: {
    adminPassword,
    cookieSecure: false
  }
});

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
