import 'dotenv/config';
import { Bot } from 'grammy';
import { loadConfig } from '../config.js';

async function main(): Promise<void> {
  const config = loadConfig();
  const bot = new Bot(config.telegramBotToken);
  await bot.api.setWebhook(config.telegramWebhookUrl, {
    secret_token: config.telegramWebhookSecret,
  });
  console.log(`Webhook registered: ${config.telegramWebhookUrl}`);
}

main().catch((err: unknown) => {
  const detail = err instanceof Error ? err.message : String(err);
  console.error(`Failed to register webhook: ${detail}`);
  process.exit(1);
});
