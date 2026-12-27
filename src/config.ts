import { z } from 'zod';

const nonEmptyEnvString = () => z.string().trim().min(1);

const emptyToUndefined = (val: unknown) => (val === '' || val === undefined ? undefined : val);

const optionalStringWithDefault = (defaultValue: string) =>
  z.preprocess(emptyToUndefined, nonEmptyEnvString().default(defaultValue));

const optionalIntWithDefault = (defaultValue: number, { min = 1 }: { min?: number } = {}) =>
  z.preprocess(emptyToUndefined, z.coerce.number().int().min(min).default(defaultValue));

const envSchema = z.object({
  PORT: optionalIntWithDefault(3001),
  TELEGRAM_BOT_TOKEN: nonEmptyEnvString(),
  TELEGRAM_WEBHOOK_SECRET: nonEmptyEnvString(),
  TELEGRAM_WEBHOOK_URL: z.string().trim().url(),
  ADMIN_GROUP_ID: z
    .string()
    .trim()
    .min(1)
    .transform(Number)
    .pipe(z.number().int().refine((n) => n !== 0, 'ADMIN_GROUP_ID cannot be 0')),
  GEMINI_API_KEY: nonEmptyEnvString(),
  GEMINI_MODEL: optionalStringWithDefault('gemini-3.5-flash-lite'),
  BFS_API_BASE_URL: z.string().trim().url(),
  KB_FILE_PATH: optionalStringWithDefault('../bff-bot-knowledge-base-v1.0.md'),
  DFS_SYNC_INTERVAL_MS: optionalIntWithDefault(300000),
  DFS_STALE_AFTER_MS: optionalIntWithDefault(3600000),
  DEBOUNCE_MS: optionalIntWithDefault(1500, { min: 0 }),
  SQLITE_PATH: optionalStringWithDefault('./data/bot.db'),
});

export interface AppConfig {
  port: number;
  telegramBotToken: string;
  telegramWebhookSecret: string;
  telegramWebhookUrl: string;
  adminGroupId: number;
  geminiApiKey: string;
  geminiModel: string;
  bfsApiBaseUrl: string;
  kbFilePath: string;
  dfsSyncIntervalMs: number;
  dfsStaleAfterMs: number;
  debounceMs: number;
  sqlitePath: string;
}

/**
 * Validates environment variables and returns typed application configuration with defaults.
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const parsed = envSchema.parse(env);
  return {
    port: parsed.PORT,
    telegramBotToken: parsed.TELEGRAM_BOT_TOKEN,
    telegramWebhookSecret: parsed.TELEGRAM_WEBHOOK_SECRET,
    telegramWebhookUrl: parsed.TELEGRAM_WEBHOOK_URL,
    adminGroupId: parsed.ADMIN_GROUP_ID,
    geminiApiKey: parsed.GEMINI_API_KEY,
    geminiModel: parsed.GEMINI_MODEL,
    bfsApiBaseUrl: parsed.BFS_API_BASE_URL,
    kbFilePath: parsed.KB_FILE_PATH,
    dfsSyncIntervalMs: parsed.DFS_SYNC_INTERVAL_MS,
    dfsStaleAfterMs: parsed.DFS_STALE_AFTER_MS,
    debounceMs: parsed.DEBOUNCE_MS,
    sqlitePath: parsed.SQLITE_PATH,
  };
}
