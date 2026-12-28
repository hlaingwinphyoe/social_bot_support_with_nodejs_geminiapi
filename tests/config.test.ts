import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import type { ChannelAdapter, InboundMessage } from '../src/channels/types.js';

describe('loadConfig', () => {
  it('parses required env vars and applies defaults', () => {
    const cfg = loadConfig({
      TELEGRAM_BOT_TOKEN: '123:abc',
      TELEGRAM_WEBHOOK_SECRET: 'secret-token',
      TELEGRAM_WEBHOOK_URL: 'https://bot.example.com/telegram/webhook',
      ADMIN_GROUP_ID: '-1001234567890',
      GEMINI_API_KEY: 'gemini-key',
      BFS_API_BASE_URL: 'http://127.0.0.1:8000/api',
    });

    expect(cfg.port).toBe(3001);
    expect(cfg.telegramBotToken).toBe('123:abc');
    expect(cfg.telegramWebhookSecret).toBe('secret-token');
    expect(cfg.telegramWebhookUrl).toBe('https://bot.example.com/telegram/webhook');
    expect(cfg.adminGroupId).toBe(-1001234567890);
    expect(cfg.geminiApiKey).toBe('gemini-key');
    expect(cfg.geminiModel).toBe('gemini-3.5-flash-lite');
    expect(cfg.bfsApiBaseUrl).toBe('http://127.0.0.1:8000/api');
    expect(cfg.kbFilePath).toBe('./kb/bff-bot-knowledge-base-v1.0.md');
    expect(cfg.dfsSyncIntervalMs).toBe(300000);
    expect(cfg.dfsStaleAfterMs).toBe(3600000);
    expect(cfg.debounceMs).toBe(1500);
    expect(cfg.sqlitePath).toBe('./data/bot.db');
    expect(cfg.rateLimitMaxPerMin).toBe(10);
    expect(cfg.rateLimitWindowMs).toBe(60000);
    expect(cfg.sqliteBackupKeepDays).toBe(7);
    expect(cfg.opsAlertCooldownMs).toBe(1800000);
    expect(cfg.autoSetWebhook).toBe(true);
  });

  it('coerces numeric env overrides and validates URLs', () => {
    const cfg = loadConfig({
      PORT: '4000',
      TELEGRAM_BOT_TOKEN: '123:abc',
      TELEGRAM_WEBHOOK_SECRET: 'secret-token',
      TELEGRAM_WEBHOOK_URL: 'https://bot.example.com/telegram/webhook',
      ADMIN_GROUP_ID: '-1001234567890',
      GEMINI_API_KEY: 'gemini-key',
      GEMINI_MODEL: 'gemini-2.5-pro',
      BFS_API_BASE_URL: 'http://127.0.0.1:8000/api',
      KB_FILE_PATH: './custom-kb.md',
      DFS_SYNC_INTERVAL_MS: '60000',
      DFS_STALE_AFTER_MS: '120000',
      DEBOUNCE_MS: '500',
      SQLITE_PATH: './data/custom.db',
    });

    expect(cfg.port).toBe(4000);
    expect(cfg.geminiModel).toBe('gemini-2.5-pro');
    expect(cfg.kbFilePath).toBe('./custom-kb.md');
    expect(cfg.dfsSyncIntervalMs).toBe(60000);
    expect(cfg.dfsStaleAfterMs).toBe(120000);
    expect(cfg.debounceMs).toBe(500);
    expect(cfg.sqlitePath).toBe('./data/custom.db');
  });

  it('throws when required env vars are missing or invalid', () => {
    expect(() => loadConfig({})).toThrow();
    expect(() =>
      loadConfig({
        TELEGRAM_BOT_TOKEN: '123:abc',
        TELEGRAM_WEBHOOK_SECRET: 'secret-token',
        TELEGRAM_WEBHOOK_URL: 'not-a-url',
        ADMIN_GROUP_ID: '-1001234567890',
        GEMINI_API_KEY: 'gemini-key',
        BFS_API_BASE_URL: 'http://127.0.0.1:8000/api',
      }),
    ).toThrow();
    expect(() =>
      loadConfig({
        TELEGRAM_BOT_TOKEN: '123:abc',
        TELEGRAM_WEBHOOK_SECRET: 'secret-token',
        TELEGRAM_WEBHOOK_URL: 'https://bot.example.com/telegram/webhook',
        ADMIN_GROUP_ID: 'not-a-number',
        GEMINI_API_KEY: 'gemini-key',
        BFS_API_BASE_URL: 'http://127.0.0.1:8000/api',
      }),
    ).toThrow();
  });

  it('exposes compatible channel types', () => {
    const sampleInbound: InboundMessage = {
      channel: 'telegram',
      externalUserId: '12345',
      username: 'alice',
      firstName: 'Alice',
      contentType: 'text',
      text: 'hello',
      messageId: '1',
      receivedAt: Date.now(),
    };
    const _typeCheck: ChannelAdapter['channel'] = sampleInbound.channel;
    expect(_typeCheck).toBe('telegram');
  });
});
