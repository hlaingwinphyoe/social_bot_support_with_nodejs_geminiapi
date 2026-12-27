import type { InboundMessage } from '../channels/types.js';

export type MessageHandler = (msg: InboundMessage) => Promise<void>;

interface UserBucket {
  buffered: InboundMessage[];
  handler: MessageHandler | null;
  timer: NodeJS.Timeout | null;
  chain: Promise<void>;
  inFlight: number;
}

const START_COMMAND_RE = /^\/start(?:\s|$)/i;

function userKey(msg: InboundMessage): string {
  return `${msg.channel}:${msg.externalUserId}`;
}

function shouldFlushImmediately(msg: InboundMessage): boolean {
  return msg.contentType !== 'text' || START_COMMAND_RE.test((msg.text ?? '').trim());
}

function mergeTextMessages(messages: InboundMessage[]): InboundMessage {
  const latest = messages[messages.length - 1]!;
  return {
    ...latest,
    text: messages.map((m) => m.text ?? '').join('\n'),
  };
}

/**
 * Per-user debounce queue keyed by `<channel>:<externalUserId>`.
 * Coalesces rapid text bursts, flushes immediately on non-text or `/start`,
 * and serializes execution per user via a promise chain.
 */
export class UserQueue {
  private readonly buckets = new Map<string, UserBucket>();
  private readonly debounceMs: number;
  private readonly onError: (err: unknown) => void;

  constructor(debounceMs: number, onError?: (err: unknown) => void) {
    this.debounceMs = Math.max(0, debounceMs);
    this.onError =
      onError ??
      ((err) => {
        const detail = err instanceof Error ? err.message : String(err);
        console.error(`[UserQueue] Handler error: ${detail}`);
      });
  }

  /**
   * Enqueues an inbound message for debounced coalescing and serialized per-user processing.
   */
  enqueue(msg: InboundMessage, handler: MessageHandler): void {
    const key = userKey(msg);
    const bucket = this.getOrCreateBucket(key);
    bucket.handler = handler;

    if (shouldFlushImmediately(msg)) {
      this.flushBuffered(key, bucket);
      this.scheduleExecution(key, bucket, msg, handler);
      return;
    }

    bucket.buffered.push(msg);
    if (bucket.timer) {
      clearTimeout(bucket.timer);
    }
    bucket.timer = setTimeout(() => {
      bucket.timer = null;
      this.flushBuffered(key, bucket);
    }, this.debounceMs);
  }

  /**
   * Flushes all buffered bursts immediately and waits for active user chains up to `timeoutMs`.
   */
  async drain(timeoutMs: number): Promise<void> {
    const chains: Promise<void>[] = [];
    for (const [key, bucket] of Array.from(this.buckets.entries())) {
      this.flushBuffered(key, bucket);
      chains.push(bucket.chain);
    }

    if (chains.length === 0) {
      return;
    }

    let timeoutId: NodeJS.Timeout | undefined;
    const timeoutPromise = new Promise<void>((resolve) => {
      timeoutId = setTimeout(resolve, Math.max(0, timeoutMs));
    });

    try {
      await Promise.race([Promise.allSettled(chains).then(() => undefined), timeoutPromise]);
    } finally {
      if (timeoutId) {
        clearTimeout(timeoutId);
      }
    }
  }

  private getOrCreateBucket(key: string): UserBucket {
    let bucket = this.buckets.get(key);
    if (!bucket) {
      bucket = {
        buffered: [],
        handler: null,
        timer: null,
        chain: Promise.resolve(),
        inFlight: 0,
      };
      this.buckets.set(key, bucket);
    }
    return bucket;
  }

  private flushBuffered(key: string, bucket: UserBucket): void {
    if (bucket.timer) {
      clearTimeout(bucket.timer);
      bucket.timer = null;
    }
    if (bucket.buffered.length === 0 || !bucket.handler) {
      return;
    }

    const merged = mergeTextMessages(bucket.buffered);
    const handler = bucket.handler;
    bucket.buffered = [];
    this.scheduleExecution(key, bucket, merged, handler);
  }

  private scheduleExecution(
    key: string,
    bucket: UserBucket,
    msg: InboundMessage,
    handler: MessageHandler,
  ): void {
    bucket.inFlight += 1;
    bucket.chain = bucket.chain
      .then(async () => {
        await handler(msg);
      })
      .catch((err) => {
        this.onError(err);
      })
      .finally(() => {
        bucket.inFlight -= 1;
        if (
          this.buckets.get(key) === bucket &&
          bucket.inFlight === 0 &&
          bucket.buffered.length === 0 &&
          bucket.timer === null
        ) {
          this.buckets.delete(key);
        }
      });
  }
}
