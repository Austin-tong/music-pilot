import { AppleMusicWebAdapter } from '../../adapters/apple-music/src/index.js';
import {
  AesGcmSecretCipher,
  DefaultTrackResolver,
  OpenSourceEntitlementGate,
  SqliteVaultStore,
  SyncPipeline
} from '../../core/src/index.js';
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
  const targetAdapters = { apple_music: appleMusicAdapter };
  const syncPipeline = new SyncPipeline({
    vaultStore,
    trackResolver,
    entitlementGate,
    targetAdapters
  });

  const server = createServer({
    vaultStore,
    syncPipeline,
    targetAdapters,
    logger: true
  });

  const shutdown = async () => {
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
      console.log(`music-pilot server listening on ${address}`);
    },
    (error: unknown) => {
      console.error('服务启动失败:', error);
      vaultStore.close();
      process.exit(1);
    }
  );
}

start();
