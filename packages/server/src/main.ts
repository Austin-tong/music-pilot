import { AppleMusicWebAdapter } from '../../adapters/apple-music/src/index.js';
import { SpotifyTargetAdapter } from '../../adapters/spotify/src/index.js';
import {
  AesGcmSecretCipher,
  DefaultTrackResolver,
  OpenSourceEntitlementGate,
  SqliteVaultStore,
  SyncPipeline,
  SyncScheduler
} from '../../core/src/index.js';
import { QishuiSourceAdapter } from '../../adapters/qishui/src/index.js';
import { createServer } from './server.js';

function start(): void {
  const host = process.env['HOST'] ?? '127.0.0.1';
  const port = Number(process.env['PORT'] ?? '8730');
  const dbPath = process.env['MUSICPILOT_DB_PATH'] ?? './state/vault.db';
  const masterKey = process.env['MUSICPILOT_MASTER_KEY'];

  if (!masterKey) {
    console.error('缺少必需环境变量 MUSICPILOT_MASTER_KEY');
    process.exit(1);
  }

  const cipher = AesGcmSecretCipher.fromBase64Key(masterKey);
  const vaultStore = new SqliteVaultStore({ dbPath, cipher });
  const trackResolver = new DefaultTrackResolver({ vaultStore });
  const entitlementGate = new OpenSourceEntitlementGate();
  const appleMusicAdapter = new AppleMusicWebAdapter();
  const spotifyAdapter = new SpotifyTargetAdapter({
    onCredentialsRefreshed: (account, updatedCredentials) => {
      const latest = vaultStore.getAccount(account.userId, 'spotify');
      if (
        !latest ||
        latest.id !== account.id ||
        latest.updatedAt !== account.updatedAt ||
        latest.credentials !== account.credentials
      ) {
        return false;
      }
      const now = Date.now();
      vaultStore.saveAccount({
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
  const targetAdapters = {
    apple_music: appleMusicAdapter,
    spotify: spotifyAdapter
  };
  const syncPipeline = new SyncPipeline({
    vaultStore,
    trackResolver,
    entitlementGate,
    targetAdapters
  });

  const qishuiSourceAdapter = new QishuiSourceAdapter();
  const sourceAdapters = { qishui: qishuiSourceAdapter };
  const syncScheduler = new SyncScheduler({
    vaultStore,
    syncPipeline,
    sourceAdapters,
    targetPlatform: 'apple_music'
  });

  const server = createServer({
    vaultStore,
    syncPipeline,
    sourceAdapters,
    targetAdapters,
    qishuiSourceAdapter,
    syncScheduler,
    logger: true
  });

  const shutdown = async () => {
    await syncScheduler.stop();
    await server.close();
    vaultStore.close();
    process.exit(0);
  };

  process.once('SIGINT', () => {
    void shutdown();
  });
  process.once('SIGTERM', () => {
    void shutdown();
  });

  server.listen({ host, port }).then(
    (address) => {
      syncScheduler.start();
      console.log(`music-pilot server listening on ${address}`);
    },
    (error: unknown) => {
      console.error('服务启动失败:', error);
      void syncScheduler.stop().finally(() => {
        vaultStore.close();
        process.exit(1);
      });
    }
  );
}

start();
