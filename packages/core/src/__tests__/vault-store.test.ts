import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  AesGcmSecretCipher,
  ConflictError,
  NotFoundError,
  SecretCipherError,
  SqliteVaultStore,
  ValidationError,
  type SyncStatus,
  type VaultStore
} from '../index.js';

describe('SqliteVaultStore (VaultStore Seam)', () => {
  let tempDir: string;
  let dbPath: string;
  let cipher: AesGcmSecretCipher;
  let store: VaultStore;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'music-pilot-vault-test-'));
    dbPath = join(tempDir, 'vault.sqlite');
    cipher = new AesGcmSecretCipher(randomBytes(32));
    store = new SqliteVaultStore({ dbPath, cipher });
  });

  afterEach(() => {
    store.close();
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('ISRC 唯一锚定与幂等复用（含大小写归一化）', () => {
    const first = store.upsertCanonicalTrack({
      userId: 'user-a',
      isrc: 'twc950101234',
      title: '晴天',
      artist: '周杰伦',
      album: '叶惠美',
      releaseYear: 2003,
      now: 1_000
    });

    const second = store.upsertCanonicalTrack({
      userId: 'user-a',
      isrc: 'TWC950101234',
      title: '晴天',
      artist: '周杰伦',
      now: 2_000
    });

    expect(second.id).toBe(first.id);
    expect(second.isrc).toBe('TWC950101234');
    expect(second.album).toBe('叶惠美');
    expect(second.updatedAt).toBe(2_000);
    expect(store.findByIsrc('user-a', 'twc950101234')?.id).toBe(first.id);
  });

  it('同一 (user_id, platform, role, platform_track_id) 重复入库幂等', () => {
    const track = store.upsertCanonicalTrack({
      userId: 'user-a',
      isrc: 'CNB012300001',
      title: '稻香',
      artist: '周杰伦'
    });

    const first = store.linkPlatformItem({
      userId: 'user-a',
      canonicalTrackId: track.id,
      platform: 'qishui',
      role: 'source',
      platformTrackId: 'qs-1001',
      rawTitle: '稻香',
      rawArtist: '周杰伦',
      syncStatus: 'pending',
      now: 1_000
    });

    const duplicate = store.linkPlatformItem({
      userId: 'user-a',
      canonicalTrackId: track.id,
      platform: 'qishui',
      role: 'source',
      platformTrackId: 'qs-1001',
      rawTitle: '稻香 (原版)',
      rawArtist: '周杰伦',
      syncStatus: 'synced',
      matchReason: 'ISRC 精确命中',
      now: 2_000
    });

    expect(duplicate.id).toBe(first.id);
    expect(duplicate.rawTitle).toBe('稻香 (原版)');
    expect(duplicate.syncStatus).toBe('synced');
    expect(duplicate.matchReason).toBe('ISRC 精确命中');

    const detail = store.getTrackDetail('user-a', track.id);
    expect(detail?.sourceItems).toHaveLength(1);
  });

  it('支持多个源平台变体（cover/live）归挂到同一权威曲目并查出完整溯源', () => {
    const canonical = store.upsertCanonicalTrack({
      userId: 'user-a',
      isrc: 'JPP302100001',
      title: 'Lemon',
      artist: '米津玄師',
      album: 'STRAY SHEEP',
      variantKind: 'original'
    });

    store.linkPlatformItem({
      userId: 'user-a',
      canonicalTrackId: canonical.id,
      platform: 'qishui',
      role: 'source',
      platformTrackId: 'qs-cover-1',
      rawTitle: 'Lemon (Cover)',
      rawArtist: '某翻唱歌手',
      variantKind: 'cover',
      syncStatus: 'synced',
      matchReason: 'Agent 识别为翻唱并归一到原版'
    });

    store.linkPlatformItem({
      userId: 'user-a',
      canonicalTrackId: canonical.id,
      platform: 'netease',
      role: 'source',
      platformTrackId: 'ne-live-2',
      rawTitle: 'Lemon (Live)',
      rawArtist: '米津玄師',
      variantKind: 'live',
      syncStatus: 'synced',
      matchReason: 'Agent 识别为现场版并归一到原版'
    });

    store.linkPlatformItem({
      userId: 'user-a',
      canonicalTrackId: canonical.id,
      platform: 'apple_music',
      role: 'target',
      platformTrackId: 'am-1495763021',
      rawTitle: 'Lemon',
      rawArtist: '米津玄師',
      syncStatus: 'synced'
    });

    const found = store.findBySourceId('user-a', 'qishui', 'qs-cover-1');
    expect(found?.canonical.id).toBe(canonical.id);

    const detail = store.getTrackDetail('user-a', canonical.id);
    expect(detail).not.toBeNull();
    expect(detail?.sourceItems).toHaveLength(2);
    expect(detail?.sourceItems.map((i) => i.variantKind).sort()).toEqual([
      'cover',
      'live'
    ]);
    expect(detail?.targetItems).toHaveLength(1);

    const variantQuery = store.queryTracks({
      userId: 'user-a',
      variantOnly: true
    });
    expect(variantQuery.total).toBe(1);
    expect(variantQuery.items[0]?.hasVariantSource).toBe(true);
  });

  it('rebindTargetItem 支持事后换绑并更新目标条目与状态', () => {
    const canonical = store.upsertCanonicalTrack({
      userId: 'user-a',
      title: '七里香',
      artist: '周杰伦'
    });

    const initial = store.linkPlatformItem({
      userId: 'user-a',
      canonicalTrackId: canonical.id,
      platform: 'apple_music',
      role: 'target',
      platformTrackId: 'am-wrong',
      rawTitle: '七里香 (Live)',
      rawArtist: '周杰伦',
      syncStatus: 'failed',
      now: 1_000
    });

    const rebound = store.rebindTargetItem({
      userId: 'user-a',
      canonicalTrackId: canonical.id,
      platform: 'apple_music',
      newPlatformTrackId: 'am-right',
      rawTitle: '七里香',
      rawArtist: '周杰伦',
      rawAlbum: '七里香',
      rawUrl: 'https://music.apple.com/song/am-right',
      matchReason: '用户手动纠正为录音室原版',
      syncStatus: 'synced',
      now: 2_000
    });

    expect(rebound.id).toBe(initial.id);
    expect(rebound.platformTrackId).toBe('am-right');
    expect(rebound.syncStatus).toBe('synced');
    expect(rebound.matchReason).toBe('用户手动纠正为录音室原版');

    const queried = store.queryTracks({ userId: 'user-a', status: 'synced' });
    expect(queried.total).toBe(1);
  });

  it('严格按 user_id 实现多租户隔离', () => {
    const trackB = store.upsertCanonicalTrack({
      userId: 'user-b',
      isrc: 'USRC17607839',
      title: 'Bohemian Rhapsody',
      artist: 'Queen'
    });

    store.linkPlatformItem({
      userId: 'user-b',
      canonicalTrackId: trackB.id,
      platform: 'qishui',
      role: 'source',
      platformTrackId: 'qs-b-1',
      rawTitle: 'Bohemian Rhapsody',
      rawArtist: 'Queen',
      syncStatus: 'synced'
    });

    store.recordSyncEvent({
      userId: 'user-b',
      canonicalTrackId: trackB.id,
      sourcePlatform: 'qishui',
      targetPlatform: 'apple_music',
      resolutionStage: 'cache',
      status: 'synced'
    });

    expect(store.findByIsrc('user-a', 'USRC17607839')).toBeNull();
    expect(store.findBySourceId('user-a', 'qishui', 'qs-b-1')).toBeNull();
    expect(store.getTrackDetail('user-a', trackB.id)).toBeNull();
    expect(store.queryTracks({ userId: 'user-a' }).total).toBe(0);
    expect(store.listSyncEvents({ userId: 'user-a' }).total).toBe(0);

    expect(() =>
      store.rebindTargetItem({
        userId: 'user-a',
        canonicalTrackId: trackB.id,
        platform: 'apple_music',
        newPlatformTrackId: 'am-hijack',
        rawTitle: 'Hijacked',
        rawArtist: 'Attacker'
      })
    ).toThrow(NotFoundError);

    expect(() =>
      store.linkPlatformItem({
        userId: 'user-a',
        canonicalTrackId: trackB.id,
        platform: 'qishui',
        role: 'source',
        platformTrackId: 'qs-hijack',
        rawTitle: 'Hijacked',
        rawArtist: 'Attacker'
      })
    ).toThrow(NotFoundError);
  });

  it('saveAccount 加密落盘，底层 SQLite 行不含明文，错密钥或篡改必抛错', () => {
    const plaintext = '{"cookie":"sessionid=TOP_SECRET_COOKIE_999"}';
    store.saveAccount({
      userId: 'user-a',
      platform: 'qishui',
      status: 'connected',
      plaintextCredentials: plaintext,
      cursor: 'cursor-123',
      lastVerifiedAt: 5_000
    });

    // 直接读取底层 SQLite 行验证绝不含明文凭据
    const rawDb = new Database(dbPath, { readonly: true });
    try {
      const row = rawDb
        .prepare(
          'SELECT encrypted_credentials FROM platform_accounts WHERE user_id = ? AND platform = ?'
        )
        .get('user-a', 'qishui') as { encrypted_credentials: string };
      expect(row.encrypted_credentials.startsWith('v1:')).toBe(true);
      expect(row.encrypted_credentials).not.toContain('TOP_SECRET_COOKIE_999');
      expect(row.encrypted_credentials).not.toContain('sessionid');
    } finally {
      rawDb.close();
    }

    const decrypted = store.getAccount('user-a', 'qishui');
    expect(decrypted?.credentials).toBe(plaintext);
    expect(decrypted?.cursor).toBe('cursor-123');

    // 使用错密钥打开同一库，读取必抛 SecretCipherError
    const wrongCipher = new AesGcmSecretCipher(randomBytes(32));
    const wrongStore = new SqliteVaultStore({ dbPath, cipher: wrongCipher });
    try {
      expect(() => wrongStore.getAccount('user-a', 'qishui')).toThrow(
        SecretCipherError
      );
    } finally {
      wrongStore.close();
    }

    // 篡改密文后读取必抛 SecretCipherError
    const tamperDb = new Database(dbPath);
    try {
      tamperDb
        .prepare(
          "UPDATE platform_accounts SET encrypted_credentials = 'v1:AAAA' WHERE user_id = ? AND platform = ?"
        )
        .run('user-a', 'qishui');
    } finally {
      tamperDb.close();
    }
    expect(() => store.getAccount('user-a', 'qishui')).toThrow(
      SecretCipherError
    );
  });

  it('sync_events 支持写入与按时间倒序分页读取', () => {
    for (let i = 1; i <= 5; i += 1) {
      store.recordSyncEvent({
        userId: 'user-a',
        sourcePlatform: 'qishui',
        targetPlatform: 'apple_music',
        resolutionStage: i % 2 === 0 ? 'agent' : 'deterministic',
        status: i === 5 ? 'unavailable' : 'synced',
        reason: `event-${i}`,
        modelProvider: i % 2 === 0 ? 'openai' : null,
        modelId: i % 2 === 0 ? 'gpt-4o-mini' : null,
        inputTokens: i % 2 === 0 ? 120 : 0,
        outputTokens: i % 2 === 0 ? 45 : 0,
        latencyMs: i * 10,
        createdAt: i * 1_000
      });
    }

    const page1 = store.listSyncEvents({ userId: 'user-a', limit: 2, offset: 0 });
    expect(page1.total).toBe(5);
    expect(page1.items.map((e) => e.reason)).toEqual(['event-5', 'event-4']);

    const page2 = store.listSyncEvents({ userId: 'user-a', limit: 2, offset: 2 });
    expect(page2.items.map((e) => e.reason)).toEqual(['event-3', 'event-2']);
  });

  it('边界 Zod 校验拦截非法 ISRC、空标题与非 UUID 主键', () => {
    expect(() =>
      store.upsertCanonicalTrack({
        userId: 'user-a',
        isrc: 'INVALID',
        title: '测试',
        artist: '歌手'
      })
    ).toThrow(ValidationError);

    expect(() =>
      store.upsertCanonicalTrack({
        userId: 'user-a',
        title: '   ',
        artist: '歌手'
      })
    ).toThrow(ValidationError);

    expect(() =>
      store.upsertCanonicalTrack({
        id: 'not-a-uuid',
        userId: 'user-a',
        title: '测试',
        artist: '歌手'
      })
    ).toThrow(ValidationError);

    expect(() =>
      store.recordSyncEvent({
        id: 'bad-event-id',
        userId: 'user-a',
        sourcePlatform: 'qishui',
        resolutionStage: 'cache',
        status: 'synced'
      })
    ).toThrow(ValidationError);
  });

  it('recordSyncEvent 拦截跨用户或不存在的 canonicalTrackId，允许 null', () => {
    const trackB = store.upsertCanonicalTrack({
      userId: 'user-b',
      title: 'User B Song',
      artist: 'Artist B'
    });

    expect(() =>
      store.recordSyncEvent({
        userId: 'user-a',
        canonicalTrackId: trackB.id,
        sourcePlatform: 'qishui',
        resolutionStage: 'cache',
        status: 'synced'
      })
    ).toThrow(NotFoundError);

    expect(() =>
      store.recordSyncEvent({
        userId: 'user-a',
        canonicalTrackId: '00000000-0000-4000-8000-000000000000',
        sourcePlatform: 'qishui',
        resolutionStage: 'cache',
        status: 'synced'
      })
    ).toThrow(NotFoundError);

    expect(store.listSyncEvents({ userId: 'user-a' }).total).toBe(0);

    const nullTrackEvent = store.recordSyncEvent({
      userId: 'user-a',
      canonicalTrackId: null,
      sourcePlatform: 'qishui',
      resolutionStage: 'agent',
      status: 'failed',
      reason: '解析前失败'
    });
    expect(nullTrackEvent.canonicalTrackId).toBeNull();
    expect(store.listSyncEvents({ userId: 'user-a' }).total).toBe(1);
  });

  it('rebindTargetItem 在目标已被其他曲目占用时抛 ConflictError 且保留原绑定', () => {
    const track1 = store.upsertCanonicalTrack({
      userId: 'user-a',
      title: 'Track 1',
      artist: 'Artist'
    });
    const track2 = store.upsertCanonicalTrack({
      userId: 'user-a',
      title: 'Track 2',
      artist: 'Artist'
    });

    const target1 = store.linkPlatformItem({
      userId: 'user-a',
      canonicalTrackId: track1.id,
      platform: 'apple_music',
      role: 'target',
      platformTrackId: 'am-occupied',
      rawTitle: 'Track 1',
      rawArtist: 'Artist',
      syncStatus: 'synced'
    });

    expect(() =>
      store.rebindTargetItem({
        userId: 'user-a',
        canonicalTrackId: track2.id,
        platform: 'apple_music',
        newPlatformTrackId: 'am-occupied',
        rawTitle: 'Track 2',
        rawArtist: 'Artist'
      })
    ).toThrow(ConflictError);

    // 原绑定保持不变
    expect(store.getTrackDetail('user-a', track1.id)?.targetItems[0]?.id).toBe(
      target1.id
    );

    // 同曲目幂等换绑到自身当前目标 ID
    const idempotent = store.rebindTargetItem({
      userId: 'user-a',
      canonicalTrackId: track1.id,
      platform: 'apple_music',
      newPlatformTrackId: 'am-occupied',
      rawTitle: 'Track 1 (Remastered)',
      rawArtist: 'Artist',
      syncStatus: 'synced'
    });
    expect(idempotent.id).toBe(target1.id);
    expect(idempotent.rawTitle).toBe('Track 1 (Remastered)');
  });

  it('upsertCanonicalTrack 命中 ISRC 时正确更新显式 variantKind，跨用户复用主键抛 ConflictError', () => {
    const first = store.upsertCanonicalTrack({
      userId: 'user-a',
      isrc: 'USAAA2300001',
      title: 'Song A',
      artist: 'Artist A',
      variantKind: 'original'
    });

    const updated = store.upsertCanonicalTrack({
      userId: 'user-a',
      isrc: 'USAAA2300001',
      title: 'Song A',
      artist: 'Artist A',
      variantKind: 'live'
    });
    expect(updated.id).toBe(first.id);
    expect(updated.variantKind).toBe('live');

    // 未显式传 variantKind 时保留已有值
    const preserved = store.upsertCanonicalTrack({
      userId: 'user-a',
      isrc: 'USAAA2300001',
      title: 'Song A (v2)',
      artist: 'Artist A'
    });
    expect(preserved.variantKind).toBe('live');

    expect(() =>
      store.upsertCanonicalTrack({
        id: first.id,
        userId: 'user-b',
        title: 'Collision',
        artist: 'Attacker'
      })
    ).toThrow(ConflictError);
  });

  it('upsertCanonicalTrack 显式传他用户 id 且同时命中己方 ISRC 时仍抛 ConflictError', () => {
    const trackA = store.upsertCanonicalTrack({
      userId: 'user-a',
      isrc: 'USBBB2300001',
      title: 'User A Original',
      artist: 'Artist A'
    });
    const trackB = store.upsertCanonicalTrack({
      userId: 'user-b',
      isrc: 'USBBB2300001',
      title: 'User B Original',
      artist: 'Artist B'
    });

    expect(() =>
      store.upsertCanonicalTrack({
        id: trackB.id,
        userId: 'user-a',
        isrc: 'USBBB2300001',
        title: 'Overwrite Attempt',
        artist: 'Attacker'
      })
    ).toThrow(ConflictError);

    expect(store.getTrackDetail('user-a', trackA.id)?.canonical.title).toBe(
      'User A Original'
    );
    expect(store.getTrackDetail('user-b', trackB.id)?.canonical.title).toBe(
      'User B Original'
    );
  });

  it('queryTracks 在单事务 WAL 快照内返回一致的 total 与 aggregateStatus', () => {
    const t = store.upsertCanonicalTrack({
      userId: 'user-a',
      title: 'Snapshot Song',
      artist: 'Artist'
    });
    store.linkPlatformItem({
      userId: 'user-a',
      canonicalTrackId: t.id,
      platform: 'qishui',
      role: 'source',
      platformTrackId: 'qs-snap-1',
      rawTitle: 'Snapshot Song',
      rawArtist: 'Artist',
      syncStatus: 'pending'
    });

    const before = store.queryTracks({ userId: 'user-a', status: 'pending' });
    expect(before.total).toBe(1);
    expect(before.items[0]?.aggregateStatus).toBe('pending');

    store.linkPlatformItem({
      userId: 'user-a',
      canonicalTrackId: t.id,
      platform: 'apple_music',
      role: 'target',
      platformTrackId: 'am-snap-1',
      rawTitle: 'Snapshot Song',
      rawArtist: 'Artist',
      syncStatus: 'synced'
    });

    const afterSynced = store.queryTracks({ userId: 'user-a', status: 'synced' });
    expect(afterSynced.total).toBe(1);
    expect(afterSynced.items[0]?.aggregateStatus).toBe('synced');
    expect(store.queryTracks({ userId: 'user-a', status: 'pending' }).total).toBe(0);
  });

  it('queryTracks 状态筛选与 aggregateStatus 严格互斥一致（含 pending 与 mixed source）', () => {
    const tSynced = store.upsertCanonicalTrack({
      userId: 'user-a',
      title: 'T-Synced',
      artist: 'A'
    });
    store.linkPlatformItem({
      userId: 'user-a',
      canonicalTrackId: tSynced.id,
      platform: 'qishui',
      role: 'source',
      platformTrackId: 's-1',
      rawTitle: 'T-Synced',
      rawArtist: 'A',
      syncStatus: 'failed'
    });
    store.linkPlatformItem({
      userId: 'user-a',
      canonicalTrackId: tSynced.id,
      platform: 'apple_music',
      role: 'target',
      platformTrackId: 't-1',
      rawTitle: 'T-Synced',
      rawArtist: 'A',
      syncStatus: 'synced'
    });

    const tMixedUnavail = store.upsertCanonicalTrack({
      userId: 'user-a',
      title: 'T-MixedUnavail',
      artist: 'A'
    });
    store.linkPlatformItem({
      userId: 'user-a',
      canonicalTrackId: tMixedUnavail.id,
      platform: 'qishui',
      role: 'source',
      platformTrackId: 's-2a',
      rawTitle: 'T-MixedUnavail',
      rawArtist: 'A',
      syncStatus: 'failed'
    });
    store.linkPlatformItem({
      userId: 'user-a',
      canonicalTrackId: tMixedUnavail.id,
      platform: 'netease',
      role: 'source',
      platformTrackId: 's-2b',
      rawTitle: 'T-MixedUnavail',
      rawArtist: 'A',
      syncStatus: 'unavailable'
    });

    const tFailed = store.upsertCanonicalTrack({
      userId: 'user-a',
      title: 'T-Failed',
      artist: 'A'
    });
    store.linkPlatformItem({
      userId: 'user-a',
      canonicalTrackId: tFailed.id,
      platform: 'qishui',
      role: 'source',
      platformTrackId: 's-3',
      rawTitle: 'T-Failed',
      rawArtist: 'A',
      syncStatus: 'failed'
    });

    const tPending = store.upsertCanonicalTrack({
      userId: 'user-a',
      title: 'T-Pending',
      artist: 'A'
    });
    store.linkPlatformItem({
      userId: 'user-a',
      canonicalTrackId: tPending.id,
      platform: 'qishui',
      role: 'source',
      platformTrackId: 's-4',
      rawTitle: 'T-Pending',
      rawArtist: 'A',
      syncStatus: 'pending'
    });

    const tSuppressed = store.upsertCanonicalTrack({
      userId: 'user-a',
      title: 'T-Suppressed',
      artist: 'A'
    });
    store.linkPlatformItem({
      userId: 'user-a',
      canonicalTrackId: tSuppressed.id,
      platform: 'qishui',
      role: 'source',
      platformTrackId: 's-5',
      rawTitle: 'T-Suppressed',
      rawArtist: 'A',
      syncStatus: 'suppressed'
    });

    const expected: Record<SyncStatus, string[]> = {
      synced: ['T-Synced'],
      unavailable: ['T-MixedUnavail'],
      failed: ['T-Failed'],
      pending: ['T-Pending'],
      suppressed: ['T-Suppressed']
    };

    let sum = 0;
    for (const [status, titles] of Object.entries(expected) as Array<
      [SyncStatus, string[]]
    >) {
      const res = store.queryTracks({ userId: 'user-a', status });
      expect(res.total).toBe(titles.length);
      expect(res.items.map((item) => item.canonical.title)).toEqual(titles);
      expect(res.items.every((item) => item.aggregateStatus === status)).toBe(
        true
      );
      sum += res.total;
    }
    expect(sum).toBe(store.queryTracks({ userId: 'user-a' }).total);
  });

  it('queryTracks 按字面值转义 LIKE 通配符并支持非 ASCII 字符 Été', () => {
    store.upsertCanonicalTrack({
      userId: 'user-a',
      title: '100% Pure_Love\\Remix',
      artist: 'DJ'
    });
    store.upsertCanonicalTrack({
      userId: 'user-a',
      title: '1000 PureXLoveARemix',
      artist: 'DJ'
    });
    store.upsertCanonicalTrack({
      userId: 'user-a',
      title: 'Été d Amour',
      artist: 'Chanteuse'
    });

    expect(store.queryTracks({ userId: 'user-a', keyword: '100%' }).total).toBe(1);
    expect(store.queryTracks({ userId: 'user-a', keyword: 'Pure_Love' }).total).toBe(1);
    expect(store.queryTracks({ userId: 'user-a', keyword: 'Love\\Remix' }).total).toBe(1);
    expect(store.queryTracks({ userId: 'user-a', keyword: 'Été' }).total).toBe(1);
  });

  it('Bug C: queryTracks 默认按首次入库时间 createdAt 倒序、id 倒序，不被下游同步 updatedAt 打乱', () => {
    const t1 = store.upsertCanonicalTrack({
      userId: 'user-a',
      title: 'First-Oldest',
      artist: 'Artist 1',
      now: 1_000
    });
    const t2 = store.upsertCanonicalTrack({
      userId: 'user-a',
      title: 'Second-Middle',
      artist: 'Artist 2',
      now: 2_000
    });
    const t3 = store.upsertCanonicalTrack({
      userId: 'user-a',
      title: 'Third-Newest',
      artist: 'Artist 3',
      now: 3_000
    });

    // 模拟下游 Spotify 同步更新或手动换绑刷新了旧歌的 updatedAt
    store.rebindTargetItem({
      userId: 'user-a',
      canonicalTrackId: t1.id,
      platform: 'spotify',
      newPlatformTrackId: 'sp-1',
      rawTitle: 'First-Oldest',
      rawArtist: 'Artist 1',
      syncStatus: 'synced',
      now: 99_000
    });
    store.upsertCanonicalTrack({
      id: t2.id,
      userId: 'user-a',
      title: 'Second-Middle',
      artist: 'Artist 2',
      now: 88_000
    });

    const page = store.queryTracks({ userId: 'user-a', limit: 10, offset: 0 });
    expect(page.total).toBe(3);
    expect(page.items.map((item) => item.canonical.id)).toEqual([t3.id, t2.id, t1.id]);

    // 同 createdAt 时间戳时按 id 倒序保持稳定
    const tieA = store.upsertCanonicalTrack({
      id: '00000000-0000-4000-8000-000000000001',
      userId: 'user-a',
      title: 'Tie-A',
      artist: 'Artist',
      now: 5_000
    });
    const tieB = store.upsertCanonicalTrack({
      id: '00000000-0000-4000-8000-000000000002',
      userId: 'user-a',
      title: 'Tie-B',
      artist: 'Artist',
      now: 5_000
    });
    const pageWithTie = store.queryTracks({ userId: 'user-a', limit: 10, offset: 0 });
    expect(pageWithTie.items.map((item) => item.canonical.id)).toEqual([
      tieB.id,
      tieA.id,
      t3.id,
      t2.id,
      t1.id
    ]);
  });

  it('Bug D: 多目标场景下只要任一目标仍为 unavailable/failed，即使另一目标已 synced 也保留在「需留意」且不重复计数', () => {
    // 1. Apple Music 手动换绑 synced，但 Spotify 仍只有 unavailable 同步事件
    const tSpUnavail = store.upsertCanonicalTrack({
      userId: 'user-a',
      title: '撞地球',
      artist: '江砚歌'
    });
    store.linkPlatformItem({
      userId: 'user-a',
      canonicalTrackId: tSpUnavail.id,
      platform: 'qishui',
      role: 'source',
      platformTrackId: 'qs-unavail-1',
      rawTitle: '撞地球',
      rawArtist: '江砚歌',
      syncStatus: 'unavailable'
    });
    store.linkPlatformItem({
      userId: 'user-a',
      canonicalTrackId: tSpUnavail.id,
      platform: 'apple_music',
      role: 'target',
      platformTrackId: 'am-1',
      rawTitle: '撞地球',
      rawArtist: '江砚歌',
      syncStatus: 'synced'
    });
    store.recordSyncEvent({
      userId: 'user-a',
      canonicalTrackId: tSpUnavail.id,
      sourcePlatform: 'qishui',
      targetPlatform: 'apple_music',
      resolutionStage: 'cache',
      status: 'synced',
      reason: '手动替代为撞地球'
    });
    store.recordSyncEvent({
      userId: 'user-a',
      canonicalTrackId: tSpUnavail.id,
      sourcePlatform: 'qishui',
      targetPlatform: 'spotify',
      resolutionStage: 'agent',
      status: 'unavailable',
      reason: 'Spotify 暂无正版'
    });

    // 2. Apple Music synced，但 Spotify 存在 failed 目标条目
    const tSpFailed = store.upsertCanonicalTrack({
      userId: 'user-a',
      title: '海鸥',
      artist: 'Escape Plan'
    });
    store.linkPlatformItem({
      userId: 'user-a',
      canonicalTrackId: tSpFailed.id,
      platform: 'apple_music',
      role: 'target',
      platformTrackId: 'am-2',
      rawTitle: '海鸥',
      rawArtist: 'Escape Plan',
      syncStatus: 'synced'
    });
    store.linkPlatformItem({
      userId: 'user-a',
      canonicalTrackId: tSpFailed.id,
      platform: 'spotify',
      role: 'target',
      platformTrackId: 'sp-2',
      rawTitle: '海鸥',
      rawArtist: 'Escape Plan',
      syncStatus: 'failed'
    });

    // 3. 同时存在 Apple Music failed 与 Spotify unavailable -> 仅计入 failed，防止前端相加重复计数
    const tBoth = store.upsertCanonicalTrack({
      userId: 'user-a',
      title: '双目标异常',
      artist: 'Test'
    });
    store.recordSyncEvent({
      userId: 'user-a',
      canonicalTrackId: tBoth.id,
      sourcePlatform: 'qishui',
      targetPlatform: 'apple_music',
      resolutionStage: 'deterministic',
      status: 'failed',
      reason: '写入失败'
    });
    store.recordSyncEvent({
      userId: 'user-a',
      canonicalTrackId: tBoth.id,
      sourcePlatform: 'qishui',
      targetPlatform: 'spotify',
      resolutionStage: 'agent',
      status: 'unavailable',
      reason: '暂无正版'
    });

    // 4. Apple Music 原先 unavailable，手动换绑为 synced 且无其他目标未完成 -> 不再出现在 unavailable
    const tResolved = store.upsertCanonicalTrack({
      userId: 'user-a',
      title: '已解决曲目',
      artist: 'OK'
    });
    store.linkPlatformItem({
      userId: 'user-a',
      canonicalTrackId: tResolved.id,
      platform: 'qishui',
      role: 'source',
      platformTrackId: 'qs-resolved',
      rawTitle: '已解决曲目',
      rawArtist: 'OK',
      syncStatus: 'unavailable'
    });
    store.recordSyncEvent({
      userId: 'user-a',
      canonicalTrackId: tResolved.id,
      sourcePlatform: 'qishui',
      targetPlatform: 'apple_music',
      resolutionStage: 'agent',
      status: 'unavailable',
      reason: '首次暂无正版'
    });
    store.linkPlatformItem({
      userId: 'user-a',
      canonicalTrackId: tResolved.id,
      platform: 'apple_music',
      role: 'target',
      platformTrackId: 'am-resolved',
      rawTitle: '已解决曲目',
      rawArtist: 'OK',
      syncStatus: 'synced'
    });

    const unavailRes = store.queryTracks({ userId: 'user-a', status: 'unavailable' });
    const failedRes = store.queryTracks({ userId: 'user-a', status: 'failed' });
    expect(unavailRes.items.map((item) => item.canonical.title)).toEqual(['撞地球']);
    expect(failedRes.items.map((item) => item.canonical.title).sort()).toEqual(['双目标异常', '海鸥']);
    expect(unavailRes.total + failedRes.total).toBe(3);

    // 后续 Spotify 同步完成后，撞地球应从 unavailable 消失
    store.linkPlatformItem({
      userId: 'user-a',
      canonicalTrackId: tSpUnavail.id,
      platform: 'spotify',
      role: 'target',
      platformTrackId: 'sp-resolved-1',
      rawTitle: '撞地球',
      rawArtist: '江砚歌',
      syncStatus: 'synced'
    });
    expect(store.queryTracks({ userId: 'user-a', status: 'unavailable' }).total).toBe(0);
  });

  it('Bug E: listSyncEvents 与 getTrackDetail 关联返回真实的 trackTitle 与 trackArtist', () => {
    const track = store.upsertCanonicalTrack({
      userId: 'user-a',
      title: 'Hong Kong (feat. 王菲季候風)',
      artist: 'The Weeknd'
    });
    store.recordSyncEvent({
      userId: 'user-a',
      canonicalTrackId: track.id,
      sourcePlatform: 'qishui',
      targetPlatform: 'spotify',
      resolutionStage: 'cache',
      status: 'synced',
      reason: '命中已有来源映射缓存',
      createdAt: 10_000
    });
    store.recordSyncEvent({
      userId: 'user-a',
      canonicalTrackId: null,
      sourcePlatform: 'qishui',
      targetPlatform: 'spotify',
      resolutionStage: 'deterministic',
      status: 'failed',
      reason: '未入库曲目失败',
      createdAt: 9_000
    });

    const events = store.listSyncEvents({ userId: 'user-a', limit: 10, offset: 0 });
    expect(events.total).toBe(2);
    expect(events.items[0]).toMatchObject({
      resolutionStage: 'cache',
      trackTitle: 'Hong Kong (feat. 王菲季候風)',
      trackArtist: 'The Weeknd'
    });
    expect(events.items[1]).toMatchObject({
      canonicalTrackId: null,
      trackTitle: null,
      trackArtist: null
    });

    const detail = store.getTrackDetail('user-a', track.id);
    expect(detail?.recentEvents[0]).toMatchObject({
      trackTitle: 'Hong Kong (feat. 王菲季候風)',
      trackArtist: 'The Weeknd'
    });
  });

  it('Bug D 回归：sync_events 按 (user_id, canonical_track_id, target_platform) 仅判最新一条事件', () => {
    // ① Apple synced + Spotify 先 failed 后 unavailable -> failed=0, unavailable=1
    const tRetryUnavail = store.upsertCanonicalTrack({
      userId: 'user-a',
      title: '先失败后暂无正版',
      artist: 'Artist 1'
    });
    store.linkPlatformItem({
      userId: 'user-a',
      canonicalTrackId: tRetryUnavail.id,
      platform: 'apple_music',
      role: 'target',
      platformTrackId: 'am-retry-1',
      rawTitle: '先失败后暂无正版',
      rawArtist: 'Artist 1',
      syncStatus: 'synced'
    });
    store.recordSyncEvent({
      userId: 'user-a',
      canonicalTrackId: tRetryUnavail.id,
      sourcePlatform: 'qishui',
      targetPlatform: 'spotify',
      resolutionStage: 'deterministic',
      status: 'failed',
      reason: '首次写入失败',
      createdAt: 100
    });
    store.recordSyncEvent({
      userId: 'user-a',
      canonicalTrackId: tRetryUnavail.id,
      sourcePlatform: 'qishui',
      targetPlatform: 'spotify',
      resolutionStage: 'agent',
      status: 'unavailable',
      reason: '重试搜空暂无正版',
      createdAt: 101
    });

    // ② 无 Spotify target item 时先 failed(100) 后 synced(101) -> failed=0, unavailable=0
    const tFailedThenSynced = store.upsertCanonicalTrack({
      userId: 'user-a',
      title: '先失败后成功',
      artist: 'Artist 2'
    });
    store.recordSyncEvent({
      userId: 'user-a',
      canonicalTrackId: tFailedThenSynced.id,
      sourcePlatform: 'qishui',
      targetPlatform: 'spotify',
      resolutionStage: 'deterministic',
      status: 'failed',
      reason: '首次失败',
      createdAt: 100
    });
    store.recordSyncEvent({
      userId: 'user-a',
      canonicalTrackId: tFailedThenSynced.id,
      sourcePlatform: 'qishui',
      targetPlatform: 'spotify',
      resolutionStage: 'deterministic',
      status: 'synced',
      reason: '重试成功',
      createdAt: 101
    });

    // ③ 无 Spotify target item 时先 unavailable(100) 后 synced(101) -> failed=0, unavailable=0
    const tUnavailThenSynced = store.upsertCanonicalTrack({
      userId: 'user-a',
      title: '先暂无正版后成功',
      artist: 'Artist 3'
    });
    store.recordSyncEvent({
      userId: 'user-a',
      canonicalTrackId: tUnavailThenSynced.id,
      sourcePlatform: 'qishui',
      targetPlatform: 'spotify',
      resolutionStage: 'agent',
      status: 'unavailable',
      reason: '首次搜空',
      createdAt: 100
    });
    store.recordSyncEvent({
      userId: 'user-a',
      canonicalTrackId: tUnavailThenSynced.id,
      sourcePlatform: 'qishui',
      targetPlatform: 'spotify',
      resolutionStage: 'agent',
      status: 'synced',
      reason: '后续匹配成功',
      createdAt: 101
    });

    const failedRes = store.queryTracks({ userId: 'user-a', status: 'failed' });
    const unavailRes = store.queryTracks({ userId: 'user-a', status: 'unavailable' });

    expect(failedRes.total).toBe(0);
    expect(unavailRes.total).toBe(1);
    expect(unavailRes.items[0]?.canonical.id).toBe(tRetryUnavail.id);
  });
});
