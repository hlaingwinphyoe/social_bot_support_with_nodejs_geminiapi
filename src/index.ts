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
import { UserQueue } from './queue/userQueue.js';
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

  const snapshotDir = config.sqlitePath === ':memory:' ? './data' : path.dirname(config.sqlitePath);
  const snapshotPath = path.join(snapshotDir, 'dfs-live.json');
  const dfsSync = new DfsSync({
    baseUrl: config.bfsApiBaseUrl,
    snapshotPath,
    intervalMs: config.dfsSyncIntervalMs,
    staleAfterMs: config.dfsStaleAfterMs,
    onError: (err) => logger.error({ err }, 'DFS sync failed'),
  });

  let pruneTimer: NodeJS.Timeout | null = null;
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
      onError: (err) => logger.error({ err }, 'Message pipeline error'),
    });
    const userQueue = new UserQueue(config.debounceMs, (err) =>
      logger.error({ err }, 'UserQueue handler error'),
    );

    const bot = createBot({
      token: config.telegramBotToken,
      adminGroupId: config.adminGroupId,
      userQueue,
      pipeline,
      forumBridge,
      onError: (err) => logger.error({ err }, 'Bot update error'),
    });
    await bot.init();

    const app = createServer({
      webhookSecret: config.telegramWebhookSecret,
      onWebhookUpdate: (update) => bot.handleUpdate(update as Update),
      onError: (err) => logger.error({ err }, 'Webhook update failed'),
      drainTimeoutMs: DRAIN_TIMEOUT_MS,
      logger,
      getHealth: () => {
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
      },
    });

    pruneTimer = setInterval(() => {
      try {
        repo.pruneOldMessages(30, 50);
      } catch (err) {
        logger.error({ err }, 'Daily message prune failed');
      }
    }, DAY_MS);
    pruneTimer.unref();

    let shuttingDown = false;
    const shutdown = async (signal: NodeJS.Signals) => {
      if (shuttingDown) return;
      shuttingDown = true;
      logger.info({ signal }, 'Shutting down');
      if (pruneTimer !== null) clearInterval(pruneTimer);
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
    if (pruneTimer !== null) clearInterval(pruneTimer);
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
