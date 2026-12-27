import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  AesGcmSecretCipher,
  NotFoundError,
  SecretCipherError,
  SqliteVaultStore,
  ValidationError,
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

  it('边界 Zod 校验拦截非法 ISRC 与空标题', () => {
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
  });
});
