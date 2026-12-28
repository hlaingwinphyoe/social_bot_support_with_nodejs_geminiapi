import 'dotenv/config';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import type { Bot } from 'grammy';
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
import { initDatabase, type PgPoolLike } from './state/db.js';
import { SessionRepo } from './state/sessionRepo.js';
import { createBot } from './transport/bot.js';
import { createServer, type HealthStatus } from './transport/server.js';

const DAY_MS = 86_400_000;
const DRAIN_TIMEOUT_MS = 10_000;

async function probeHealth(
  pool: PgPoolLike,
  kbLoader: KbLoader,
  dfsSync: DfsSync,
): Promise<HealthStatus> {
  let database = false;
  try {
    await pool.query('SELECT 1');
    database = true;
  } catch {
    database = false;
  }
  const kbLoaded = kbLoader.isLoaded();
  const snapshot = dfsSync.getSnapshot();
  const dfsAgeMs = dfsSync.getSnapshotAgeMs();
  const dfsStale = snapshot ? snapshot.isStale : true;
  return {
    ok: database && kbLoaded,
    database,
    kbLoaded,
    dfsStale,
    dfsAgeMs,
  };
}

async function syncTelegramWebhook(
  bot: Bot,
  webhookUrl: string,
  webhookSecret: string,
  logger: pino.Logger,
): Promise<void> {
  try {
    const info = await bot.api.getWebhookInfo();
    if (info.url !== webhookUrl) {
      await bot.api.setWebhook(webhookUrl, { secret_token: webhookSecret });
      logger.info({ url: webhookUrl }, 'Auto-configured Telegram webhook');
    }
  } catch (err) {
    logger.error({ err }, 'Startup webhook verification/sync failed');
  }
}

function registerGracefulShutdown(params: {
  app: FastifyInstance;
  userQueue: UserQueue;
  pool: PgPoolLike;
  dfsSync: DfsSync;
  getMaintenanceTimer: () => NodeJS.Timeout | null;
  logger: pino.Logger;
}): void {
  const { app, userQueue, pool, dfsSync, getMaintenanceTimer, logger } = params;
  let shuttingDown = false;

  const shutdown = async (signal: NodeJS.Signals) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ signal }, 'Shutting down');

    const timer = getMaintenanceTimer();
    if (timer !== null) clearInterval(timer);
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
        await pool.end();
      } catch (err) {
        exitCode = 1;
        logger.error({ err }, 'Failed to close Postgres pool');
      }
      process.exit(exitCode);
    }
  };

  process.once('SIGINT', () => void shutdown('SIGINT'));
  process.once('SIGTERM', () => void shutdown('SIGTERM'));
}

async function main(): Promise<void> {
  const logger = pino();
  const config = loadConfig();

  const pool = await initDatabase({
    connectionString: config.databaseUrl,
    ssl: config.databaseSsl,
  });
  const repo = new SessionRepo(pool);

  const kbLoader = new KbLoader(config.kbFilePath);
  kbLoader.load();

  const snapshotPath = path.join(config.dataDir, 'dfs-live.json');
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
      dfsWebBaseUrl: config.dfsWebBaseUrl,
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

    const getHealth = () => probeHealth(pool, kbLoader, dfsSync);

    const bot = createBot({
      token: config.telegramBotToken,
      adminGroupId: config.adminGroupId,
      userQueue,
      pipeline,
      forumBridge,
      rateLimiter,
      opsMonitor,
      getStatusText: async () => {
        const health = await getHealth();
        return opsMonitor.formatStatusReport({
          dbOk: health.database,
          kbLoaded: health.kbLoaded,
          openTickets: await repo.countOpenTickets(),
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
      await syncTelegramWebhook(bot, config.telegramWebhookUrl, config.telegramWebhookSecret, logger);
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
        await repo.pruneOldMessages(30, 50);
      } catch (err) {
        logger.error({ err }, 'Daily message prune failed');
      }
    };

    await runMaintenance();
    maintenanceTimer = setInterval(() => void runMaintenance(), DAY_MS);
    maintenanceTimer.unref();

    registerGracefulShutdown({
      app,
      userQueue,
      pool,
      dfsSync,
      getMaintenanceTimer: () => maintenanceTimer,
      logger,
    });

    await app.listen({ port: config.port, host: '0.0.0.0' });
    logger.info({ port: config.port }, 'LonLon Telegram support bot listening');
  } catch (err) {
    if (maintenanceTimer !== null) clearInterval(maintenanceTimer);
    dfsSync.stop();
    try {
      await pool.end();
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
