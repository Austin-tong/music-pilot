import { setImmediate } from 'node:timers/promises';
import { describe, expect, it, vi } from 'vitest';
import {
  AesGcmSecretCipher, OpenSourceEntitlementGate, SqliteVaultStore,
  SyncPipeline, SyncScheduler, type TrackResolver, type TargetAdapter
} from '../../../core/src/index.js';
import {
  QishuiSourceAdapter, parseBaselineCursor, serializeBaselineCursor, serializeQishuiCredentials
} from '../../../adapters/qishui/src/index.js';
import { createServer } from '../server.js';

function gate() {
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  return { wait, release };
}

function page(ids: string[], next?: string) {
  return Response.json({
    status_code: 0, has_more: !!next, next_cursor: next,
    mixed_collections: ids.map(id => ({ playable: { id, name: id, artist: '测试' } }))
  });
}

function fixture(mode: string, cap = 10) {
  const userId = 'local-user';
  const targetPlatform = 'apple_music';
  const vaultStore = new SqliteVaultStore({
    dbPath: ':memory:', cipher: AesGcmSecretCipher.fromBase64Key(Buffer.alloc(32, 4).toString('base64'))
  });
  const save = (cursor: string, id = 'old') => vaultStore.saveAccount({
    userId, platform: 'qishui', status: 'connected', cursor,
    plaintextCredentials: serializeQishuiCredentials({
      platformUserId: id, sessionId: id, cookie: 'sessionid=' + id,
      device: { deviceId: '1', installId: '2', aid: '386088' }
    })
  });
  save('A');
  vaultStore.saveAccount({ userId, platform: targetPlatform, status: 'connected', plaintextCredentials: '{}' });
  const writes: string[] = [];
  const resolved: string[] = [];
  const hooks = {
    fetch: vi.fn((_key: string) => Promise.resolve(page(['X', 'Y', 'A']))),
    resolve: vi.fn((_id: string) => Promise.resolve())
  };
  const trackResolver: TrackResolver = {
    async resolve(item) {
      const id = item.platformTrackId;
      resolved.push(id);
      await hooks.resolve(id);
      const canonical = {
        title: id, artist: '测试', album: null, releaseYear: null, isrc: null, variantKind: 'original' as const
      };
      return {
        kind: 'matched', resolutionStage: 'deterministic', sourceVariantKind: 'original', canonical,
        targetTrack: { ...canonical, platform: targetPlatform, catalogTrackId: id, url: null },
        reason: '测试', usage: { modelProvider: null, modelId: null, inputTokens: 0, outputTokens: 0, latencyMs: 1 }
      };
    }
  };
  const target: TargetAdapter = {
    id: targetPlatform, checkAuth: vi.fn(), searchCatalog: vi.fn(),
    addToLibrary: (_account, catalogTrackId) => {
      writes.push(catalogTrackId);
      return Promise.resolve({ added: true, alreadyPresent: false, catalogTrackId });
    }
  };
  const syncPipeline = new SyncPipeline({
    vaultStore, trackResolver, entitlementGate: new OpenSourceEntitlementGate(),
    targetAdapters: { apple_music: target }
  });
  const run = async () => {
    const adapter = new QishuiSourceAdapter({
      ...(cap === 1 ? { maxDeltaPages: 1 } : {}),
      fetchImpl: input => hooks.fetch(new URL(input instanceof Request ? input.url : input).searchParams.get('cursor') ?? '')
    });
    const deps = { vaultStore, syncPipeline, sourceAdapters: { qishui: adapter } };
    if (mode === 'scheduler') {
      const scheduler = new SyncScheduler({ ...deps, targetPlatform });
      try {
        return (await scheduler.tickSource('qishui')).status === 'failed';
      } finally {
        await scheduler.stop();
      }
    }
    const app = createServer(deps);
    try {
      const res = await app.inject({ method: 'POST', url: '/v1/sync/run', payload: { targetPlatform } });
      return res.statusCode >= 400;
    } finally {
      await app.close();
    }
  };
  const hold = () => syncPipeline.ingestAndSync(userId, [{
    platform: 'qq', platformTrackId: 'H', title: 'H', artist: '测试', album: null,
    isrc: null, durationMs: null, url: null
  }], { targetPlatform, dryRun: true });
  return {
    hooks, run, save, writes, resolved, hold,
    cursor: () => parseBaselineCursor(vaultStore.getAccount(userId, 'qishui')?.cursor ?? null),
    events: () => vaultStore.listSyncEvents({ userId, limit: 10 }).total,
    tracks: () => vaultStore.queryTracks({ userId }).total,
    close: () => vaultStore.close()
  };
}

describe.each(['manual', 'scheduler'])('汽水增量 %s', mode => {
  it.each(['queue', 'resolve', 'fetch', 'control'])('换绑后停止旧批次 %s', async point => {
    const f = fixture(mode);
    const entered = gate();
    const fetched = gate();
    const blocked = gate();
    f.hooks.fetch.mockImplementation(async () => {
      fetched.release();
      if (point === 'fetch') await blocked.wait;
      return page(['X', 'Y', 'A']);
    });
    f.hooks.resolve.mockImplementation(async id => {
      if (id === (point === 'queue' ? 'H' : 'X')) {
        entered.release();
        await blocked.wait;
      }
    });
    try {
      const holder = point === 'queue' ? f.hold() : undefined;
      if (holder) await entered.wait;
      const pending = f.run();
      await fetched.wait;
      if (point !== 'fetch') await entered.wait;
      await setImmediate();
      if (point !== 'control') f.save('B', 'new');
      blocked.release();
      await holder;
      await pending;
      const expected = point === 'control' ? ['X', 'Y'] : [];
      expect(f.writes).toEqual(expected);
      expect(f.events()).toBe(expected.length);
      expect(f.tracks()).toBe(expected.length);
      expect(f.cursor()?.anchorTrackId).toBe(point === 'control' ? 'X' : 'B');
      expect(f.resolved).toEqual(point === 'queue' ? ['H'] : point === 'resolve' ? ['X'] : expected);
    } finally {
      blocked.release();
      f.close();
    }
  });

  it.each([1, 10])('长环有界停止，恢复后可续扫，每批 %i 页', async cap => {
    const f = fixture(mode, cap);
    let fixed = false;
    const last = cap === 1 ? 21 : 31;
    f.hooks.fetch.mockImplementation(key => {
      if (!key) return Promise.resolve(page(['Z'], '1'));
      const ids = cap === 1 ? [] : ['T' + key];
      if (Number(key) === last) return Promise.resolve(fixed ? page([...ids, 'X', 'A']) : page(ids, '1'));
      return Promise.resolve(page(ids, String(Number(key) + 1)));
    });
    try {
      for (let i = 0; i < 13; i++) if (await f.run()) break;
      expect(f.hooks.fetch.mock.calls.length).toBeLessThan(70);
      const before = f.events();
      expect(await f.run()).toBe(true);
      expect(f.events()).toBe(before);
      fixed = true;
      for (let i = 0; i < 6 && f.cursor()?.scan; i++) await f.run();
      expect(f.cursor()?.scan).toBeUndefined();
      expect(f.cursor()?.anchorTrackId).toBe('Z');
      expect(f.writes.at(-1)).toBe('X');
      expect(f.events()).toBe(cap === 1 ? 2 : 33);
    } finally {
      f.close();
    }
  });

  it.each([1, 10])('旧版第二圈断点能通过已修复页，每批 %i 页', async cap => {
    const f = fixture(mode, cap);
    const last = cap === 1 ? 21 : 31;
    const next = cap === 1 ? 9 : 29;
    const recentIds = cap === 1 ? ['Z'] : ['Z', ...Array.from({ length: last }, (_, i) => 'T' + String(i + 1))];
    const scan = {
      next: String(next), head: recentIds.slice(0, 20), recentIds,
      recentCursors: Array.from({ length: 20 }, (_, i) => String((next + last - 20 + i) % last + 1)),
      checkpoint: cap === 1 ? '10' : '31', distance: cap === 1 ? 20 : 29, interval: 32
    };
    f.save(JSON.stringify({ mode: 'baseline', anchorTrackId: 'A', establishedAt: 1, scan }));
    f.hooks.fetch.mockImplementation(key => {
      if (!key) return Promise.resolve(page(['Z'], '1'));
      const ids = cap === 1 ? [] : ['T' + key];
      return Promise.resolve(Number(key) === last
        ? page([...ids, 'X', 'A']) : page(ids, String(Number(key) + 1)));
    });
    try {
      for (let i = 0; i < 6 && f.cursor()?.scan; i++) await f.run();
      expect(f.cursor()?.scan).toBeUndefined();
      expect(f.cursor()?.anchorTrackId).toBe('Z');
      expect(f.writes).toEqual(['X']);
      expect(f.events()).toBe(1);
    } finally {
      f.close();
    }
  });

  it.each([1, 10])('跨空页无新增时保留锚点窗口，每批 %i 页', async cap => {
    const f = fixture(mode, cap);
    try {
      const ids = ['A', 'C', 'D'];
      f.save(serializeBaselineCursor('A', null, 1, ids));
      f.hooks.fetch.mockImplementation(key => Promise.resolve(Number(key) < cap
        ? page([], String(Number(key) + 1)) : page(ids)));
      await f.run();
      expect(f.cursor()?.anchorTrackIds).toEqual(ids);
      f.hooks.fetch.mockImplementation(() => Promise.resolve(page(['C', 'D'])));
      await f.run();
      expect(f.events()).toBe(0);
      expect(f.writes).toEqual([]);
    } finally {
      f.close();
    }
  });
});
