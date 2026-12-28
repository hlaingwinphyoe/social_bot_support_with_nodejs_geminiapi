import 'dotenv/config';
import path from 'node:path';
import type { Update } from 'grammy/types';
import pino from 'pino';
import { loadConfig } from './config.js';
import { GeminiResponder } from './engine/geminiResponder.js';
import { MessagePipeline } from './engine/pipeline.js';
import { ForumBridge } from './handoff/forumBridge.js';
import { DfsSync } from './knowledge/dfsSync.js';
import { KbLoader } from './knowledge/kbLoader.js';
import { OpsMonitor } from './ops/opsMonitor.js';
import { RateLimiter } from './queue/rateLimiter.js';
import { UserQueue } from './queue/userQueue.js';
import { backupDatabase } from './state/backup.js';
import { initDatabase } from './state/db.js';
import { SessionRepo } from './state/sessionRepo.js';
import { createBot } from './transport/bot.js';
import { createServer } from './transport/server.js';

const DAY_MS = 86_400_000;
const DRAIN_TIMEOUT_MS = 10_000;

async function main(): Promise<void> {
  const logger = pino();
  const config = loadConfig();

  const db = initDatabase(config.sqlitePath);
  const repo = new SessionRepo(db);

  const kbLoader = new KbLoader(config.kbFilePath);
  kbLoader.load();

  const dataDir = config.sqlitePath === ':memory:' ? './data' : path.dirname(config.sqlitePath);
  const snapshotPath = path.join(dataDir, 'dfs-live.json');
  const backupDir = path.join(dataDir, 'backups');

  let sendAdminAlert: ((message: string) => Promise<void>) | null = null;
  const opsMonitor = new OpsMonitor({
    alertCooldownMs: config.opsAlertCooldownMs,
    failureThreshold: 3,
    sendAlert: async (message) => {
      if (sendAdminAlert) {
        await sendAdminAlert(message);
      }
    },
    onAlertError: (err) => logger.error({ err }, 'Failed to send admin ops alert'),
  });

  const dfsSync = new DfsSync({
    baseUrl: config.bfsApiBaseUrl,
    snapshotPath,
    intervalMs: config.dfsSyncIntervalMs,
    staleAfterMs: config.dfsStaleAfterMs,
    onSuccess: () => opsMonitor.recordDfsSuccess(),
    onError: (err) => {
      logger.error({ err }, 'DFS sync failed');
      opsMonitor.recordDfsFailure(err);
    },
  });

  let maintenanceTimer: NodeJS.Timeout | null = null;
  try {
    await dfsSync.syncOnce();
    dfsSync.start();

    const gemini = new GeminiResponder({
      apiKey: config.geminiApiKey,
      model: config.geminiModel,
    });
    const forumBridge = new ForumBridge(repo, config.adminGroupId);
    const pipeline = new MessagePipeline({
      repo,
      kbLoader,
      dfsSync,
      gemini,
      forumBridge,
      onLlmSuccess: () => opsMonitor.recordGeminiSuccess(),
      onEscalation: () => opsMonitor.recordEscalation(),
      onError: (err) => {
        logger.error({ err }, 'Message pipeline error');
        opsMonitor.recordGeminiFailure(err);
      },
    });
    const userQueue = new UserQueue(config.debounceMs, (err) =>
      logger.error({ err }, 'UserQueue handler error'),
    );
    const rateLimiter = new RateLimiter({
      maxRequests: config.rateLimitMaxPerMin,
      windowMs: config.rateLimitWindowMs,
    });

    const getHealth = () => {
      let sqlite = false;
      try {
        db.prepare('SELECT 1').get();
        sqlite = true;
      } catch {
        sqlite = false;
      }
      const kbLoaded = kbLoader.isLoaded();
      const snapshot = dfsSync.getSnapshot();
      const dfsAgeMs = dfsSync.getSnapshotAgeMs();
      const dfsStale = snapshot ? snapshot.isStale : true;
      return {
        ok: sqlite && kbLoaded,
        sqlite,
        kbLoaded,
        dfsStale,
        dfsAgeMs,
      };
    };

    const bot = createBot({
      token: config.telegramBotToken,
      adminGroupId: config.adminGroupId,
      userQueue,
      pipeline,
      forumBridge,
      rateLimiter,
      opsMonitor,
      getStatusText: () => {
        const health = getHealth();
        return opsMonitor.formatStatusReport({
          sqliteOk: health.sqlite,
          kbLoaded: health.kbLoaded,
          openTickets: repo.countOpenTickets(),
          dfsSnapshot: dfsSync.getSnapshot(),
          dfsAgeMs: health.dfsAgeMs,
        });
      },
      onError: (err) => logger.error({ err }, 'Bot update error'),
    });
    sendAdminAlert = async (message: string) => {
      await bot.api.sendMessage(config.adminGroupId, message);
    };

    await bot.init();

    if (config.autoSetWebhook) {
      try {
        const info = await bot.api.getWebhookInfo();
        if (info.url !== config.telegramWebhookUrl) {
          await bot.api.setWebhook(config.telegramWebhookUrl, {
            secret_token: config.telegramWebhookSecret,
          });
          logger.info({ url: config.telegramWebhookUrl }, 'Auto-configured Telegram webhook');
        }
      } catch (err) {
        logger.error({ err }, 'Startup webhook verification/sync failed');
      }
    }

    const app = createServer({
      webhookSecret: config.telegramWebhookSecret,
      onWebhookUpdate: (update) => bot.handleUpdate(update as Update),
      onError: (err) => logger.error({ err }, 'Webhook update failed'),
      drainTimeoutMs: DRAIN_TIMEOUT_MS,
      logger,
      getHealth,
    });

    const runMaintenance = async () => {
      try {
        repo.pruneOldMessages(30, 50);
      } catch (err) {
        logger.error({ err }, 'Daily message prune failed');
      }
      if (config.sqlitePath !== ':memory:') {
        try {
          await backupDatabase(db, backupDir, config.sqliteBackupKeepDays);
        } catch (err) {
          logger.error({ err }, 'Daily SQLite backup failed');
        }
      }
    };

    await runMaintenance();
    maintenanceTimer = setInterval(() => void runMaintenance(), DAY_MS);
    maintenanceTimer.unref();

    let shuttingDown = false;
    const shutdown = async (signal: NodeJS.Signals) => {
      if (shuttingDown) return;
      shuttingDown = true;
      logger.info({ signal }, 'Shutting down');
      if (maintenanceTimer !== null) clearInterval(maintenanceTimer);
      dfsSync.stop();
      let exitCode = 0;
      try {
        await app.close();
        await userQueue.drain(DRAIN_TIMEOUT_MS);
      } catch (err) {
        exitCode = 1;
        logger.error({ err }, 'Graceful shutdown failed');
      } finally {
        try {
          db.close();
        } catch (err) {
          exitCode = 1;
          logger.error({ err }, 'Failed to close SQLite database');
        }
        process.exit(exitCode);
      }
    };

    process.once('SIGINT', () => void shutdown('SIGINT'));
    process.once('SIGTERM', () => void shutdown('SIGTERM'));

    await app.listen({ port: config.port, host: '0.0.0.0' });
    logger.info({ port: config.port }, 'LonLon Telegram support bot listening');
  } catch (err) {
    if (maintenanceTimer !== null) clearInterval(maintenanceTimer);
    dfsSync.stop();
    try {
      db.close();
    } catch {
      // Ignore secondary close error during failed startup.
    }
    throw err;
  }
}

main().catch((err: unknown) => {
  const detail = err instanceof Error ? err.stack ?? err.message : String(err);
  console.error(`[index] Fatal startup error: ${detail}`);
  process.exit(1);
});
