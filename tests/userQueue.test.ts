import { describe, expect, it, vi } from 'vitest';
import { UserQueue } from '../src/queue/userQueue.js';
import type { InboundMessage } from '../src/channels/types.js';

const mkMsg = (overrides: Partial<InboundMessage> = {}): InboundMessage => ({
  channel: 'telegram',
  externalUserId: '1',
  firstName: 'U',
  contentType: 'text',
  text: 'hi',
  messageId: String(Date.now()),
  receivedAt: Date.now(),
  ...overrides,
});

describe('UserQueue', () => {
  it('coalesces rapid text bursts per user into one merged turn', async () => {
    const queue = new UserQueue(40);
    const handler = vi.fn(async (_msg: InboundMessage) => {});

    queue.enqueue(mkMsg({ text: 'ဟယ်လို', messageId: '1' }), handler);
    queue.enqueue(mkMsg({ text: 'ကွိုင်', messageId: '2' }), handler);
    queue.enqueue(mkMsg({ text: 'မဝင်သေး', messageId: '3' }), handler);

    await new Promise((r) => setTimeout(r, 90));
    expect(handler).toHaveBeenCalledTimes(1);
    expect(handler.mock.calls[0]![0].text).toBe('ဟယ်လို\nကွိုင်\nမဝင်သေး');
    expect(handler.mock.calls[0]![0].messageId).toBe('3');
  });

  it('flushes buffered text immediately before non-text or /start and preserves order', async () => {
    const queue = new UserQueue(200);
    const seen: string[] = [];
    const handler = vi.fn(async (msg: InboundMessage) => {
      seen.push(`${msg.contentType}:${msg.text ?? ''}`);
    });

    queue.enqueue(mkMsg({ text: 'ပထမ', messageId: '1' }), handler);
    queue.enqueue(mkMsg({ text: 'ဒုတိယ', messageId: '2' }), handler);
    queue.enqueue(
      mkMsg({ contentType: 'photo', text: '', caption: 'slip', mediaFileId: 'p1', messageId: '3' }),
      handler,
    );
    queue.enqueue(mkMsg({ text: 'တတိယ', messageId: '4' }), handler);
    queue.enqueue(mkMsg({ text: '/start', messageId: '5' }), handler);

    await queue.drain(500);
    expect(seen).toEqual(['text:ပထမ\nဒုတိယ', 'photo:', 'text:တတိယ', 'text:/start']);
  });

  it('serializes turns per user key while isolating channels and other users', async () => {
    const queue = new UserQueue(0);
    const order: string[] = [];
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    const handler = vi.fn(async (msg: InboundMessage) => {
      order.push(`start:${msg.channel}:${msg.externalUserId}:${msg.text}`);
      if (msg.channel === 'telegram' && msg.externalUserId === '1' && msg.text === 'a') {
        await firstGate;
      }
      order.push(`end:${msg.channel}:${msg.externalUserId}:${msg.text}`);
    });

    queue.enqueue(mkMsg({ channel: 'telegram', externalUserId: '1', text: 'a' }), handler);
    await new Promise((r) => setTimeout(r, 15));
    queue.enqueue(mkMsg({ channel: 'telegram', externalUserId: '1', text: 'b' }), handler);
    queue.enqueue(mkMsg({ channel: 'messenger', externalUserId: '1', text: 'fb' }), handler);

    await new Promise((r) => setTimeout(r, 25));
    // messenger:1 finishes while telegram:1 turn 'a' is still blocked; 'b' has not started yet
    expect(order).toContain('end:messenger:1:fb');
    expect(order).not.toContain('start:telegram:1:b');

    releaseFirst();
    await queue.drain(500);
    expect(order.indexOf('end:telegram:1:a')).toBeLessThan(order.indexOf('start:telegram:1:b'));
  });

  it('recovers after handler rejection without wedging the user queue and honors drain timeout', async () => {
    const errors: unknown[] = [];
    const queue = new UserQueue(10, (err) => errors.push(err));
    const seen: string[] = [];

    queue.enqueue(mkMsg({ text: '/start', messageId: '1' }), async () => {
      throw new Error('boom');
    });
    queue.enqueue(mkMsg({ text: '/start', messageId: '2' }), async (msg) => {
      seen.push(msg.messageId);
    });

    await queue.drain(500);
    expect(errors).toHaveLength(1);
    expect(seen).toEqual(['2']);

    let resolveSlow!: () => void;
    queue.enqueue(
      mkMsg({ text: '/start', messageId: '3' }),
      () =>
        new Promise<void>((resolve) => {
          resolveSlow = resolve;
        }),
    );

    const startedAt = Date.now();
    await queue.drain(40);
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(30);
    expect(Date.now() - startedAt).toBeLessThan(250);
    resolveSlow();
  });
});
