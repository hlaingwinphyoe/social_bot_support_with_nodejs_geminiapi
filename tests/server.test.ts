import { describe, expect, it, vi } from 'vitest';
import type { Update } from 'grammy/types';
import { createServer } from '../src/transport/server.js';
import { TelegramAdapter, type TelegramApi } from '../src/channels/telegramAdapter.js';
import { createBot } from '../src/transport/bot.js';
import { RATE_LIMIT_COOLDOWN_REPLY, RateLimiter } from '../src/queue/rateLimiter.js';
import { UserQueue } from '../src/queue/userQueue.js';
import type { ChannelAdapter } from '../src/channels/types.js';

const BOT_INFO = {
  id: 999999,
  is_bot: true as const,
  first_name: 'LonLonBot',
  username: 'lonlon_test_bot',
  can_join_groups: true,
  can_read_all_group_messages: true,
  supports_inline_queries: false,
  can_connect_to_business: false,
  has_main_web_app: false,
  has_topics_enabled: true,
  allows_users_to_create_topics: false,
  supports_guest_queries: false,
  needs_inline_query_location: false,
  has_topic_sidebar: false,
  can_manage_bots: false,
  supports_join_request_queries: false,
};

function createMockApi(): {
  [K in keyof TelegramApi]: ReturnType<typeof vi.fn<TelegramApi[K]>>;
} {
  return {
    sendMessage: vi.fn<TelegramApi['sendMessage']>(async () => ({}) as never),
    forwardMessage: vi.fn<TelegramApi['forwardMessage']>(async () => ({}) as never),
    copyMessage: vi.fn<TelegramApi['copyMessage']>(async () => ({ message_id: 1 }) as never),
    createForumTopic: vi.fn<TelegramApi['createForumTopic']>(
      async () => ({ message_thread_id: 777 }) as never,
    ),
    closeForumTopic: vi.fn<TelegramApi['closeForumTopic']>(async () => true as const),
  };
}

function createMockAdapter(): ChannelAdapter {
  return {
    channel: 'telegram',
    sendText: vi.fn(async () => {}),
    forwardMessageToTopic: vi.fn(async () => {}),
    sendTopicText: vi.fn(async () => {}),
    copyAdminMessageToUser: vi.fn(async () => {}),
    createForumTopic: vi.fn(async () => 777),
    closeForumTopic: vi.fn(async () => {}),
  };
}

describe('Fastify Server', () => {
  it('returns 401 on invalid webhook secret and 200 OK on valid secret', async () => {
    const handleUpdate = vi.fn(async () => {});
    const app = createServer({
      webhookSecret: 'my-secret',
      onWebhookUpdate: handleUpdate,
      getHealth: () => ({ ok: true, database: true, kbLoaded: true, dfsStale: false, dfsAgeMs: 1000 }),
    });

    const bad = await app.inject({ method: 'POST', url: '/telegram/webhook', payload: { update_id: 1 } });
    expect(bad.statusCode).toBe(401);

    const wrongLength = await app.inject({
      method: 'POST',
      url: '/telegram/webhook',
      headers: { 'x-telegram-bot-api-secret-token': 'short' },
      payload: { update_id: 1 },
    });
    expect(wrongLength.statusCode).toBe(401);
    expect(handleUpdate).not.toHaveBeenCalled();

    const good = await app.inject({
      method: 'POST',
      url: '/telegram/webhook',
      headers: { 'x-telegram-bot-api-secret-token': 'my-secret' },
      payload: { update_id: 2 },
    });
    expect(good.statusCode).toBe(200);
    await new Promise((r) => setImmediate(r));
    expect(handleUpdate).toHaveBeenCalledWith({ update_id: 2 });

    const health = await app.inject({ method: 'GET', url: '/health' });
    expect(health.statusCode).toBe(200);
    expect(health.json().kbLoaded).toBe(true);
    await app.close();
  });

  it('responds 200 OK non-blockingly and reports async/sync webhook errors', async () => {
    let rejectDeferred!: (err: Error) => void;
    const deferred = new Promise<void>((_, reject) => {
      rejectDeferred = reject;
    });
    const onError = vi.fn();

    const app = createServer({
      webhookSecret: 'sec',
      onWebhookUpdate: () => deferred,
      getHealth: () => ({ ok: false, database: false, kbLoaded: true, dfsStale: true, dfsAgeMs: null }),
      onError,
    });

    const res = await app.inject({
      method: 'POST',
      url: '/telegram/webhook',
      headers: { 'x-telegram-bot-api-secret-token': 'sec' },
      payload: { update_id: 3 },
    });
    expect(res.statusCode).toBe(200);
    expect(onError).not.toHaveBeenCalled();

    const boom = new Error('update boom');
    rejectDeferred(boom);
    await new Promise((r) => setImmediate(r));
    expect(onError).toHaveBeenCalledWith(boom);

    const health = await app.inject({ method: 'GET', url: '/health' });
    expect(health.statusCode).toBe(503);
    expect(health.json()).toEqual({
      ok: false,
      database: false,
      kbLoaded: true,
      dfsStale: true,
      dfsAgeMs: null,
    });
    await app.close();
  });

  it('waits for in-flight webhook updates during app.close()', async () => {
    let resolveUpdate!: () => void;
    let updateFinished = false;
    const app = createServer({
      webhookSecret: 'sec',
      drainTimeoutMs: 2_000,
      onWebhookUpdate: () =>
        new Promise<void>((resolve) => {
          resolveUpdate = () => {
            updateFinished = true;
            resolve();
          };
        }),
      getHealth: () => ({ ok: true, database: true, kbLoaded: true, dfsStale: false, dfsAgeMs: 0 }),
    });

    const res = await app.inject({
      method: 'POST',
      url: '/telegram/webhook',
      headers: { 'x-telegram-bot-api-secret-token': 'sec' },
      payload: { update_id: 42 },
    });
    expect(res.statusCode).toBe(200);

    let closed = false;
    const closePromise = app.close().then(() => {
      closed = true;
    });

    await new Promise((r) => setTimeout(r, 20));
    expect(closed).toBe(false);
    expect(updateFinished).toBe(false);

    resolveUpdate();
    await closePromise;
    expect(closed).toBe(true);
    expect(updateFinished).toBe(true);
  });

  it('bounds in-flight webhook drain by drainTimeoutMs on app.close()', async () => {
    let resolveStuck!: () => void;
    const app = createServer({
      webhookSecret: 'sec',
      drainTimeoutMs: 30,
      onWebhookUpdate: () =>
        new Promise<void>((resolve) => {
          resolveStuck = resolve;
        }),
      getHealth: () => ({ ok: true, database: true, kbLoaded: true, dfsStale: false, dfsAgeMs: 0 }),
    });

    const res = await app.inject({
      method: 'POST',
      url: '/telegram/webhook',
      headers: { 'x-telegram-bot-api-secret-token': 'sec' },
      payload: { update_id: 43 },
    });
    expect(res.statusCode).toBe(200);

    const start = Date.now();
    await app.close();
    const elapsedMs = Date.now() - start;
    expect(elapsedMs).toBeGreaterThanOrEqual(20);
    expect(elapsedMs).toBeLessThan(1_000);

    resolveStuck();
  });

  it('deduplicates repeated Telegram update_id within TTL and allows new update_ids', async () => {
    const onWebhookUpdate = vi.fn(async () => {});
    let now = 1_000_000;
    const app = createServer({
      webhookSecret: 'sec',
      dedupeTtlMs: 60_000,
      now: () => now,
      onWebhookUpdate,
      getHealth: () => ({ ok: true, database: true, kbLoaded: true, dfsStale: false, dfsAgeMs: 0 }),
    });

    const first = await app.inject({
      method: 'POST',
      url: '/telegram/webhook',
      headers: { 'x-telegram-bot-api-secret-token': 'sec' },
      payload: { update_id: 9001 },
    });
    expect(first.statusCode).toBe(200);

    const dup = await app.inject({
      method: 'POST',
      url: '/telegram/webhook',
      headers: { 'x-telegram-bot-api-secret-token': 'sec' },
      payload: { update_id: 9001 },
    });
    expect(dup.statusCode).toBe(200);
    expect(dup.json()).toEqual({ ok: true, duplicate: true });
    expect(onWebhookUpdate).toHaveBeenCalledTimes(1);

    // After TTL expires, same update_id or new update_id is accepted
    now += 60_001;
    await app.inject({
      method: 'POST',
      url: '/telegram/webhook',
      headers: { 'x-telegram-bot-api-secret-token': 'sec' },
      payload: { update_id: 9001 },
    });
    expect(onWebhookUpdate).toHaveBeenCalledTimes(2);
    await app.close();
  });
});

describe('TelegramAdapter', () => {
  it('uses copyMessage when sanitizedCaption is provided and forwardMessage otherwise', async () => {
    const api = createMockApi();
    const adapter = new TelegramAdapter(api, -100555);

    expect(adapter.channel).toBe('telegram');

    await adapter.sendText('123', 'hello');
    expect(api.sendMessage).toHaveBeenCalledWith('123', 'hello');

    await adapter.sendTopicText(777, 'card');
    expect(api.sendMessage).toHaveBeenCalledWith(-100555, 'card', { message_thread_id: 777 });

    await adapter.forwardMessageToTopic(777, '123', '42');
    expect(api.forwardMessage).toHaveBeenCalledWith(-100555, '123', 42, { message_thread_id: 777 });
    expect(api.copyMessage).not.toHaveBeenCalled();

    await adapter.forwardMessageToTopic(777, '123', '43', {
      sanitizedCaption: 'otp [REDACTED]',
      mediaFileId: 'file_1',
      contentType: 'photo',
    });
    expect(api.copyMessage).toHaveBeenCalledWith(-100555, '123', 43, {
      message_thread_id: 777,
      caption: 'otp [REDACTED]',
    });

    await adapter.forwardMessageToTopic(777, '123', '44', { sanitizedCaption: '' });
    expect(api.copyMessage).toHaveBeenCalledWith(-100555, '123', 44, {
      message_thread_id: 777,
      caption: '',
    });
    expect(api.forwardMessage).toHaveBeenCalledTimes(1);

    await adapter.copyAdminMessageToUser('123', -100555, '99');
    expect(api.copyMessage).toHaveBeenCalledWith('123', -100555, 99);

    const topicId = await adapter.createForumTopic('[TG] Mg | #123');
    expect(topicId).toBe(777);
    expect(api.createForumTopic).toHaveBeenCalledWith(-100555, '[TG] Mg | #123');

    await adapter.closeForumTopic(777);
    expect(api.closeForumTopic).toHaveBeenCalledWith(-100555, 777);
  });

  it('truncates sanitizedCaption to 1024 UTF-16 code units without splitting surrogate pairs', async () => {
    const api = createMockApi();
    const adapter = new TelegramAdapter(api, -100555);

    const overLimit = `${'a'.repeat(1020)} [REDACTED] tail`;
    await adapter.forwardMessageToTopic(777, '123', '50', { sanitizedCaption: overLimit });
    const firstCaption = api.copyMessage.mock.calls[0]?.[3]?.caption;
    expect(firstCaption).toBe(overLimit.slice(0, 1024));
    expect(firstCaption?.length).toBe(1024);

    // Emoji spanning UTF-16 indices 1023..1024 should not leave a dangling high surrogate.
    const splitEmoji = `${'a'.repeat(1023)}😀end`;
    await adapter.forwardMessageToTopic(777, '123', '51', { sanitizedCaption: splitEmoji });
    const secondCaption = api.copyMessage.mock.calls[1]?.[3]?.caption;
    expect(secondCaption).toBe('a'.repeat(1023));
    expect(secondCaption?.length).toBe(1023);

    // Emoji ending cleanly at UTF-16 index 1023 (total 1024) should be preserved intact.
    const wholeEmoji = `${'a'.repeat(1022)}😀end`;
    await adapter.forwardMessageToTopic(777, '123', '52', { sanitizedCaption: wholeEmoji });
    const thirdCaption = api.copyMessage.mock.calls[2]?.[3]?.caption;
    expect(thirdCaption).toBe(`${'a'.repeat(1022)}😀`);
    expect(thirdCaption?.length).toBe(1024);
  });
});

describe('createBot', () => {
  it('normalizes private DM messages across content types and enqueues to pipeline', async () => {
    const adapter = createMockAdapter();
    const userQueue = new UserQueue(0);
    const pipeline = { handleInbound: vi.fn(async () => {}) };
    const forumBridge = { handleAdminTopicMessage: vi.fn(async () => {}) };

    const bot = createBot({
      token: '123:test-token',
      adminGroupId: -100555,
      adapter,
      userQueue,
      pipeline,
      forumBridge,
    });
    bot.botInfo = BOT_INFO;

    const updates: Update[] = [
      {
        update_id: 1,
        message: {
          message_id: 10,
          date: 1700000001,
          chat: { id: 111, type: 'private', first_name: 'Mg' },
          from: { id: 111, is_bot: false, first_name: 'Mg', username: 'mgmg' },
          text: 'DFS ဆိုတာဘာလဲ',
        },
      },
      {
        update_id: 2,
        message: {
          message_id: 11,
          date: 1700000002,
          chat: { id: 111, type: 'private', first_name: 'Mg' },
          from: { id: 111, is_bot: false, first_name: 'Mg', username: 'mgmg' },
          caption: 'slip',
          photo: [
            { file_id: 'small', file_unique_id: 's', width: 90, height: 90 },
            { file_id: 'large', file_unique_id: 'l', width: 800, height: 600 },
          ],
        },
      },
      {
        update_id: 3,
        message: {
          message_id: 12,
          date: 1700000003,
          chat: { id: 111, type: 'private', first_name: 'Mg' },
          from: { id: 111, is_bot: false, first_name: 'Mg' },
          document: { file_id: 'doc_1', file_unique_id: 'd1' },
          caption: 'receipt pdf',
        },
      },
      {
        update_id: 4,
        message: {
          message_id: 13,
          date: 1700000004,
          chat: { id: 111, type: 'private', first_name: 'Mg' },
          from: { id: 111, is_bot: false, first_name: 'Mg' },
          voice: { file_id: 'voice_1', file_unique_id: 'v1', duration: 4 },
        },
      },
      {
        update_id: 5,
        message: {
          message_id: 14,
          date: 1700000005,
          chat: { id: 111, type: 'private', first_name: 'Mg' },
          from: { id: 111, is_bot: false, first_name: 'Mg' },
          sticker: {
            file_id: 'stk_1',
            file_unique_id: 'st1',
            type: 'regular',
            width: 512,
            height: 512,
            is_animated: false,
            is_video: false,
          },
        },
      },
    ];

    for (const update of updates) {
      await bot.handleUpdate(update);
    }
    await userQueue.drain(2000);

    expect(pipeline.handleInbound).toHaveBeenCalledTimes(5);
    expect(pipeline.handleInbound).toHaveBeenNthCalledWith(
      1,
      {
        channel: 'telegram',
        externalUserId: '111',
        username: 'mgmg',
        firstName: 'Mg',
        contentType: 'text',
        text: 'DFS ဆိုတာဘာလဲ',
        messageId: '10',
        receivedAt: 1700000001000,
      },
      adapter,
    );
    expect(pipeline.handleInbound).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        contentType: 'photo',
        caption: 'slip',
        mediaFileId: 'large',
        messageId: '11',
      }),
      adapter,
    );
    expect(pipeline.handleInbound).toHaveBeenNthCalledWith(
      3,
      expect.objectContaining({
        contentType: 'document',
        caption: 'receipt pdf',
        mediaFileId: 'doc_1',
        messageId: '12',
      }),
      adapter,
    );
    expect(pipeline.handleInbound).toHaveBeenNthCalledWith(
      4,
      expect.objectContaining({
        contentType: 'voice',
        mediaFileId: 'voice_1',
        messageId: '13',
      }),
      adapter,
    );
    expect(pipeline.handleInbound).toHaveBeenNthCalledWith(
      5,
      expect.objectContaining({
        contentType: 'other',
        messageId: '14',
      }),
      adapter,
    );
    expect(forumBridge.handleAdminTopicMessage).not.toHaveBeenCalled();
  });

  it('routes human admin forum topic messages and ignores bots, service events, and other chats', async () => {
    const adapter = createMockAdapter();
    const userQueue = new UserQueue(0);
    const pipeline = { handleInbound: vi.fn(async () => {}) };
    const forumBridge = { handleAdminTopicMessage: vi.fn(async () => {}) };

    const bot = createBot({
      token: '123:test-token',
      adminGroupId: -100555,
      adapter,
      userQueue,
      pipeline,
      forumBridge,
    });
    bot.botInfo = BOT_INFO;

    // Human admin text reply inside topic
    await bot.handleUpdate({
      update_id: 10,
      message: {
        message_id: 50,
        message_thread_id: 888,
        date: 1700000010,
        chat: { id: -100555, type: 'supergroup', title: 'Admins', is_forum: true },
        from: { id: 222, is_bot: false, first_name: 'Alice', username: 'alice_admin' },
        text: 'စစ်ပေးနေပါပြီ',
      },
    });

    // Human admin photo reply (no text, has caption)
    await bot.handleUpdate({
      update_id: 11,
      message: {
        message_id: 51,
        message_thread_id: 888,
        date: 1700000011,
        chat: { id: -100555, type: 'supergroup', title: 'Admins', is_forum: true },
        from: { id: 223, is_bot: false, first_name: 'Bob' },
        photo: [{ file_id: 'p1', file_unique_id: 'pu1', width: 100, height: 100 }],
        caption: 'done screenshot',
      },
    });

    // Bot message in topic -> ignored
    await bot.handleUpdate({
      update_id: 12,
      message: {
        message_id: 52,
        message_thread_id: 888,
        date: 1700000012,
        chat: { id: -100555, type: 'supergroup', title: 'Admins', is_forum: true },
        from: { id: 999999, is_bot: true, first_name: 'LonLonBot' },
        text: 'bot card',
      },
    });

    // Forum service message in topic -> ignored
    await bot.handleUpdate({
      update_id: 13,
      message: {
        message_id: 53,
        message_thread_id: 888,
        date: 1700000013,
        chat: { id: -100555, type: 'supergroup', title: 'Admins', is_forum: true },
        from: { id: 222, is_bot: false, first_name: 'Alice' },
        forum_topic_closed: {},
      },
    });

    // Admin group message without message_thread_id -> ignored
    await bot.handleUpdate({
      update_id: 14,
      message: {
        message_id: 54,
        date: 1700000014,
        chat: { id: -100555, type: 'supergroup', title: 'Admins', is_forum: true },
        from: { id: 222, is_bot: false, first_name: 'Alice' },
        text: 'general chat',
      },
    });

    // Different supergroup with thread_id -> ignored
    await bot.handleUpdate({
      update_id: 15,
      message: {
        message_id: 55,
        message_thread_id: 888,
        date: 1700000015,
        chat: { id: -100999, type: 'supergroup', title: 'Other', is_forum: true },
        from: { id: 222, is_bot: false, first_name: 'Alice' },
        text: 'wrong group',
      },
    });

    await userQueue.drain(2000);

    expect(forumBridge.handleAdminTopicMessage).toHaveBeenCalledTimes(2);
    expect(forumBridge.handleAdminTopicMessage).toHaveBeenNthCalledWith(
      1,
      888,
      '@alice_admin',
      '50',
      'စစ်ပေးနေပါပြီ',
      adapter,
    );
    expect(forumBridge.handleAdminTopicMessage).toHaveBeenNthCalledWith(
      2,
      888,
      'Bob',
      '51',
      'done screenshot',
      adapter,
    );
    expect(pipeline.handleInbound).not.toHaveBeenCalled();
  });

  it('enforces per-user DM rate limit and handles /status & /resolve hint in #General', async () => {
    const adapter = createMockAdapter();
    const userQueue = new UserQueue(0);
    const pipeline = { handleInbound: vi.fn(async () => {}) };
    const forumBridge = { handleAdminTopicMessage: vi.fn(async () => {}) };
    const rateLimiter = new RateLimiter({ maxRequests: 1, windowMs: 60_000 });
    const opsMonitor = {
      recordMessageProcessed: vi.fn(),
      recordRateLimited: vi.fn(),
    };

    const bot = createBot({
      token: '123:test-token',
      adminGroupId: -100555,
      adapter,
      userQueue,
      pipeline,
      forumBridge,
      rateLimiter,
      opsMonitor,
      getStatusText: () => '📊 LonLon Bot Status: OK',
    });
    bot.botInfo = BOT_INFO;

    const apiCalls: Array<{ method: string; payload: unknown }> = [];
    bot.api.config.use(async (_prev, method, payload) => {
      apiCalls.push({ method, payload });
      return { ok: true, result: true } as never;
    });

    const mkDm = (updateId: number, text: string): Update => ({
      update_id: updateId,
      message: {
        message_id: updateId,
        date: 1700000020 + updateId,
        chat: { id: 777, type: 'private', first_name: 'K' },
        from: { id: 777, is_bot: false, first_name: 'K' },
        text,
      },
    });

    await bot.handleUpdate(mkDm(20, 'hi 1'));
    await bot.handleUpdate(mkDm(21, 'hi 2'));
    await bot.handleUpdate(mkDm(22, 'hi 3'));
    await userQueue.drain(2000);

    expect(pipeline.handleInbound).toHaveBeenCalledTimes(1);
    expect(opsMonitor.recordMessageProcessed).toHaveBeenCalledTimes(1);
    expect(opsMonitor.recordRateLimited).toHaveBeenCalledTimes(2);
    expect(adapter.sendText).toHaveBeenCalledTimes(1);
    expect(adapter.sendText).toHaveBeenCalledWith('777', RATE_LIMIT_COOLDOWN_REPLY);

    // #General /status and /resolve hint
    await bot.handleUpdate({
      update_id: 23,
      message: {
        message_id: 23,
        date: 1700000030,
        chat: { id: -100555, type: 'supergroup', title: 'Admins', is_forum: true },
        from: { id: 222, is_bot: false, first_name: 'Alice' },
        text: '/status',
      },
    });
    await bot.handleUpdate({
      update_id: 24,
      message: {
        message_id: 24,
        date: 1700000031,
        chat: { id: -100555, type: 'supergroup', title: 'Admins', is_forum: true },
        from: { id: 222, is_bot: false, first_name: 'Alice' },
        text: '/resolve',
      },
    });

    expect(apiCalls).toHaveLength(2);
    expect((apiCalls[0]!.payload as { text: string }).text).toContain('LonLon Bot Status: OK');
    expect((apiCalls[1]!.payload as { text: string }).text).toContain('User Topic');
  });
});
