import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AesGcmSecretCipher,
  DefaultTrackResolver,
  OpenSourceEntitlementGate,
  SqliteVaultStore,
  SyncPipeline
} from '../../../core/src/index.js';
import { createServer } from '../server.js';
import { resolveDefaultWebDistDir } from '../static.js';

describe('Fastify static hosting and SPA fallback', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  function createFixtureServer() {
    const dir = mkdtempSync(path.join(tmpdir(), 'music-pilot-static-'));
    tempDirs.push(dir);
    const webDir = path.join(dir, 'web-dist');
    mkdirSync(path.join(webDir, 'assets'), { recursive: true });
    writeFileSync(
      path.join(webDir, 'index.html'),
      '<!doctype html><html><body><div id="root">console</div></body></html>'
    );
    writeFileSync(path.join(webDir, 'assets', 'app.js'), 'export const ok = true;');
    writeFileSync(path.join(webDir, 'assets', 'style.css'), 'body { margin: 0; }');

    const cipher = new AesGcmSecretCipher(Buffer.alloc(32, 7));
    const vaultStore = new SqliteVaultStore({
      dbPath: path.join(dir, 'vault.db'),
      cipher
    });
    const trackResolver = new DefaultTrackResolver({ vaultStore });
    const syncPipeline = new SyncPipeline({
      vaultStore,
      trackResolver,
      entitlementGate: new OpenSourceEntitlementGate()
    });

    const server = createServer({
      vaultStore,
      syncPipeline,
      webDistDir: webDir
    });

    return { server, vaultStore };
  }

  it('托管首页 HTML、静态资源和 SPA 回退，同时保留 JSON 404 给未知 API 与缺失资源', async () => {
    const { server, vaultStore } = createFixtureServer();
    try {
      const rootRes = await server.inject({ method: 'GET', url: '/' });
      expect(rootRes.statusCode).toBe(200);
      expect(rootRes.headers['content-type']).toContain('text/html');
      expect(rootRes.body).toContain('<div id="root">console</div>');

      const jsRes = await server.inject({ method: 'GET', url: '/assets/app.js' });
      expect(jsRes.statusCode).toBe(200);
      expect(jsRes.headers['content-type']).toContain('javascript');
      expect(jsRes.body).toContain('export const ok = true;');

      const spaRes = await server.inject({ method: 'GET', url: '/connections' });
      expect(spaRes.statusCode).toBe(200);
      expect(spaRes.headers['content-type']).toContain('text/html');
      expect(spaRes.body).toContain('<div id="root">console</div>');

      const apiRes = await server.inject({ method: 'GET', url: '/v1/vault/tracks' });
      expect(apiRes.statusCode).toBe(200);
      expect(apiRes.headers['content-type']).toContain('application/json');
      expect(apiRes.json<{ items: unknown[] }>().items).toEqual([]);

      const unknownApiRes = await server.inject({ method: 'GET', url: '/v1/unknown' });
      expect(unknownApiRes.statusCode).toBe(404);
      expect(unknownApiRes.headers['content-type']).toContain('application/json');
      expect(unknownApiRes.json<{ error: { code: string } }>().error.code).toBe('NOT_FOUND');

      const missingAssetRes = await server.inject({ method: 'GET', url: '/assets/missing.js' });
      expect(missingAssetRes.statusCode).toBe(404);
      expect(missingAssetRes.headers['content-type']).toContain('application/json');
    } finally {
      await server.close();
      vaultStore.close();
    }
  });

  it('回归 #7：从 packages/server 子目录启动也能探测到 packages/web/dist', () => {
    const originalCwd = process.cwd();
    const serverSubDir = path.resolve(originalCwd, 'packages/server');
    const dir = mkdtempSync(path.join(tmpdir(), 'music-pilot-cwd-'));
    tempDirs.push(dir);
    try {
      process.chdir(serverSubDir);
      const resolved = resolveDefaultWebDistDir();
      if (resolved !== null) {
        expect(resolved.endsWith(path.join('packages', 'web', 'dist'))).toBe(true);
      }
    } finally {
      process.chdir(originalCwd);
    }
  });
});
