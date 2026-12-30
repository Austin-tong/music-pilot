import { dirname, resolve } from 'node:path';
import { AppleMusicWebAdapter } from '../../adapters/apple-music/src/index.js';
import { SpotifyTargetAdapter, createSpotifyWebSessionRefresher } from '../../adapters/spotify/src/index.js';
import {
  AesGcmSecretCipher,
  DefaultTrackResolver,
  OpenSourceEntitlementGate,
  SqliteVaultStore,
  SyncPipeline,
  SyncScheduler
} from '../../core/src/index.js';
import { NeteaseSourceAdapter } from '../../adapters/netease/src/index.js';
import { QishuiQrLoginClient, QishuiSourceAdapter } from '../../adapters/qishui/src/index.js';
import { QqMusicSourceAdapter } from '../../adapters/qq/src/index.js';
import { validateAuthStartupConfig } from './auth.js';
import { createHotReloadLlmGateway } from './llm-config.js';
import { createServer } from './server.js';

function start(): void {
  const host = process.env['HOST'] ?? '127.0.0.1';
  const port = Number(process.env['PORT'] ?? '8730');
  const dbPath = process.env['MUSICPILOT_DB_PATH'] ?? './state/vault.db';
  const dataDir = process.env['MUSICPILOT_DATA_DIR']?.trim() || dirname(resolve(dbPath));
  const masterKey = process.env['MUSICPILOT_MASTER_KEY'];
  const adminPassword = process.env['MUSICPILOT_ADMIN_PASSWORD'];
  const allowInsecureRemote = process.env['MUSICPILOT_ALLOW_INSECURE_REMOTE'] === 'true';
  const cookieSecure = process.env['MUSICPILOT_COOKIE_SECURE'] === 'true';

  if (!masterKey) {
    console.error('缺少必需环境变量 MUSICPILOT_MASTER_KEY');
    process.exit(1);
  }

  try {
    validateAuthStartupConfig({
      host,
      adminPassword,
      allowInsecureRemote
    });
  } catch (error) {
    console.error(error instanceof Error ? error.message : '启动安全校验失败');
    process.exit(1);
  }

  const cipher = AesGcmSecretCipher.fromBase64Key(masterKey);
  const vaultStore = new SqliteVaultStore({ dbPath, cipher });
  const llmGatewayController = createHotReloadLlmGateway({
    vaultStore,
    defaultUserId: 'local-user',
    env: {
      MUSICPILOT_LLM_PROVIDER: process.env['MUSICPILOT_LLM_PROVIDER'],
      MUSICPILOT_LLM_MODEL: process.env['MUSICPILOT_LLM_MODEL'],
      MUSICPILOT_LLM_BASE_URL: process.env['MUSICPILOT_LLM_BASE_URL'],
      MUSICPILOT_LLM_API_KEY: process.env['MUSICPILOT_LLM_API_KEY']
    }
  });
  const trackResolver = new DefaultTrackResolver({
    vaultStore,
    llmGateway: llmGatewayController
  });
  const entitlementGate = new OpenSourceEntitlementGate();
  const appleMusicAdapter = new AppleMusicWebAdapter();
  const spotifyAdapter = new SpotifyTargetAdapter({
    // 网页登录会话（web_session）续期：无头持久化浏览器复用 dataDir 下的
    // browser-profile-spotify（与 Apple Music / QQ 完全隔离），天然免疫 TOTP 密钥轮换。
    webSessionRefresher: createSpotifyWebSessionRefresher({ dataDir }),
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
    targetAdapters,
    trackPacingMinMs: 1_500,
    trackPacingMaxMs: 3_200
  });

  const qishuiQrClient = new QishuiQrLoginClient({ dataDir });
  const qishuiSourceAdapter = new QishuiSourceAdapter();
  const qqSourceAdapter = new QqMusicSourceAdapter();
  const neteaseSourceAdapter = new NeteaseSourceAdapter();
  const sourceAdapters = {
    qishui: qishuiSourceAdapter,
    qq: qqSourceAdapter,
    netease: neteaseSourceAdapter
  };
  const syncScheduler = new SyncScheduler({
    vaultStore,
    syncPipeline,
    sourceAdapters,
    jitterRatio: 0.2,
    idleBackoffMaxMs: 12 * 60_000,
    startupStaggerMs: 15_000
  });

  const server = createServer({
    vaultStore,
    syncPipeline,
    sourceAdapters,
    targetAdapters,
    qishuiQrClient,
    qishuiSourceAdapter,
    dataDir,
    qqSourceAdapter,
    neteaseSourceAdapter,
    syncScheduler,
    llmGatewayController,
    logger: true,
    auth: {
      adminPassword,
      cookieSecure
    }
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
