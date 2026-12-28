import { z } from 'zod';

const nonEmptyEnvString = () => z.string().trim().min(1);

const emptyToUndefined = (val: unknown) => (val === '' || val === undefined ? undefined : val);

const optionalStringWithDefault = (defaultValue: string) =>
  z.preprocess(emptyToUndefined, nonEmptyEnvString().default(defaultValue));

const optionalIntWithDefault = (defaultValue: number, { min = 1 }: { min?: number } = {}) =>
  z.preprocess(emptyToUndefined, z.coerce.number().int().min(min).default(defaultValue));

const optionalBoolWithDefault = (defaultValue: boolean) =>
  z.preprocess(
    emptyToUndefined,
    z
      .union([z.boolean(), z.enum(['true', 'false', '1', '0'])])
      .transform((v) => (typeof v === 'boolean' ? v : v === 'true' || v === '1'))
      .default(defaultValue),
  );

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
  DFS_WEB_BASE_URL: z.preprocess(
    emptyToUndefined,
    z
      .string()
      .trim()
      .url()
      .default('https://dailyfantasysoccer.com')
      .transform((u) => u.replace(/\/+$/, '')),
  ),
  KB_FILE_PATH: optionalStringWithDefault('./kb/bff-bot-knowledge-base-v1.0.md'),
  DFS_SYNC_INTERVAL_MS: optionalIntWithDefault(300000),
  DFS_STALE_AFTER_MS: optionalIntWithDefault(3600000),
  DEBOUNCE_MS: optionalIntWithDefault(1500, { min: 0 }),
  DATABASE_URL: nonEmptyEnvString().refine(
    (u) => u.startsWith('postgres://') || u.startsWith('postgresql://'),
    'DATABASE_URL must start with postgres:// or postgresql://',
  ),
  DATABASE_SSL: optionalBoolWithDefault(false),
  DATA_DIR: optionalStringWithDefault('./data'),
  RATE_LIMIT_MAX_PER_MIN: optionalIntWithDefault(10),
  RATE_LIMIT_WINDOW_MS: optionalIntWithDefault(60000),
  OPS_ALERT_COOLDOWN_MS: optionalIntWithDefault(1800000),
  AUTO_SET_WEBHOOK: optionalBoolWithDefault(true),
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
  dfsWebBaseUrl: string;
  kbFilePath: string;
  dfsSyncIntervalMs: number;
  dfsStaleAfterMs: number;
  debounceMs: number;
  databaseUrl: string;
  databaseSsl: boolean;
  dataDir: string;
  rateLimitMaxPerMin: number;
  rateLimitWindowMs: number;
  opsAlertCooldownMs: number;
  autoSetWebhook: boolean;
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
    dfsWebBaseUrl: parsed.DFS_WEB_BASE_URL,
    kbFilePath: parsed.KB_FILE_PATH,
    dfsSyncIntervalMs: parsed.DFS_SYNC_INTERVAL_MS,
    dfsStaleAfterMs: parsed.DFS_STALE_AFTER_MS,
    debounceMs: parsed.DEBOUNCE_MS,
    databaseUrl: parsed.DATABASE_URL,
    databaseSsl: parsed.DATABASE_SSL,
    dataDir: parsed.DATA_DIR,
    rateLimitMaxPerMin: parsed.RATE_LIMIT_MAX_PER_MIN,
    rateLimitWindowMs: parsed.RATE_LIMIT_WINDOW_MS,
    opsAlertCooldownMs: parsed.OPS_ALERT_COOLDOWN_MS,
    autoSetWebhook: parsed.AUTO_SET_WEBHOOK,
  };
}
