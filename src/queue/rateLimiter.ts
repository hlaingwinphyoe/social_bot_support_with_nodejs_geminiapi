export const RATE_LIMIT_COOLDOWN_REPLY =
  'ခဏစောင့်ပေးပါ သူငယ်ချင်း — စာတွေ ဆက်တိုက်ပို့ထားလို့ ၁ မိနစ်လောက်နေမှ ပြန်မေးပေးပါနော်';

export interface RateLimiterOptions {
  maxRequests: number;
  windowMs: number;
  now?: () => number;
}

export interface RateLimitResult {
  allowed: boolean;
  shouldNotifyCooldown: boolean;
}

interface Bucket {
  windowStart: number;
  count: number;
  cooldownSent: boolean;
}

/**
 * Per-user fixed-window rate limiter that emits at most one cooldown notice per window.
 */
export class RateLimiter {
  private readonly maxRequests: number;
  private readonly windowMs: number;
  private readonly now: () => number;
  private readonly buckets = new Map<string, Bucket>();

  constructor(options: RateLimiterOptions) {
    this.maxRequests = Math.max(1, options.maxRequests);
    this.windowMs = Math.max(1000, options.windowMs);
    this.now = options.now ?? (() => Date.now());
  }

  check(key: string): RateLimitResult {
    const current = this.now();
    if (this.buckets.size > 500) {
      this.pruneExpired(current);
    }

    const existing = this.buckets.get(key);
    if (!existing || current - existing.windowStart >= this.windowMs) {
      this.buckets.set(key, { windowStart: current, count: 1, cooldownSent: false });
      return { allowed: true, shouldNotifyCooldown: false };
    }

    if (existing.count < this.maxRequests) {
      existing.count += 1;
      return { allowed: true, shouldNotifyCooldown: false };
    }

    if (!existing.cooldownSent) {
      existing.cooldownSent = true;
      return { allowed: false, shouldNotifyCooldown: true };
    }

    return { allowed: false, shouldNotifyCooldown: false };
  }

  private pruneExpired(current: number): void {
    for (const [key, bucket] of this.buckets) {
      if (current - bucket.windowStart >= this.windowMs) {
        this.buckets.delete(key);
      }
    }
  }
}
