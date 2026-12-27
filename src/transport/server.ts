import { timingSafeEqual } from 'node:crypto';
import Fastify, { type FastifyBaseLogger, type FastifyInstance } from 'fastify';

export interface HealthStatus {
  ok: boolean;
  sqlite: boolean;
  kbLoaded: boolean;
  dfsStale: boolean;
  dfsAgeMs: number | null;
}

export interface CreateServerDeps {
  webhookSecret: string;
  onWebhookUpdate: (update: unknown) => Promise<void>;
  getHealth: () => HealthStatus;
  onError?: (err: unknown) => void;
  logger?: FastifyBaseLogger;
}

function isValidWebhookSecret(provided: string | string[] | undefined, expected: string): boolean {
  if (!expected || typeof provided !== 'string') {
    return false;
  }
  const providedBuf = Buffer.from(provided, 'utf8');
  const expectedBuf = Buffer.from(expected, 'utf8');
  if (providedBuf.length !== expectedBuf.length) {
    return false;
  }
  return timingSafeEqual(providedBuf, expectedBuf);
}

/**
 * Builds the Fastify HTTP server exposing Telegram webhook ingestion and health diagnostics.
 * Webhook updates are dispatched asynchronously so Telegram receives 200 OK immediately.
 */
export function createServer(deps: CreateServerDeps): FastifyInstance {
  const app = deps.logger
    ? Fastify({ loggerInstance: deps.logger })
    : Fastify({ logger: false });

  app.post('/telegram/webhook', async (request, reply) => {
    const providedSecret = request.headers['x-telegram-bot-api-secret-token'];
    if (!isValidWebhookSecret(providedSecret, deps.webhookSecret)) {
      return reply.code(401).send({ ok: false, error: 'Unauthorized' });
    }

    const update = request.body;
    void Promise.resolve()
      .then(() => deps.onWebhookUpdate(update))
      .catch((err: unknown) => {
        if (deps.onError) {
          deps.onError(err);
        } else {
          request.log.error({ err }, 'Webhook update processing failed');
        }
      });

    return reply.code(200).send({ ok: true });
  });

  app.get('/health', async (_request, reply) => {
    const status = deps.getHealth();
    return reply.code(status.ok ? 200 : 503).send(status);
  });

  return app;
}
