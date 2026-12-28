import { describe, expect, it } from 'vitest';
import { RateLimiter } from '../src/queue/rateLimiter.js';

describe('RateLimiter', () => {
  it('allows up to maxRequests per window, sends cooldown once, then drops until window resets', () => {
    let now = 1_000_000;
    const limiter = new RateLimiter({ maxRequests: 3, windowMs: 60_000, now: () => now });

    expect(limiter.check('telegram:1')).toEqual({ allowed: true, shouldNotifyCooldown: false });
    expect(limiter.check('telegram:1')).toEqual({ allowed: true, shouldNotifyCooldown: false });
    expect(limiter.check('telegram:1')).toEqual({ allowed: true, shouldNotifyCooldown: false });

    // 4th request triggers single cooldown notice
    expect(limiter.check('telegram:1')).toEqual({ allowed: false, shouldNotifyCooldown: true });
    // 5th request is silently dropped
    expect(limiter.check('telegram:1')).toEqual({ allowed: false, shouldNotifyCooldown: false });

    // Different user is unaffected
    expect(limiter.check('telegram:2')).toEqual({ allowed: true, shouldNotifyCooldown: false });

    // Window resets after 60s
    now += 60_000;
    expect(limiter.check('telegram:1')).toEqual({ allowed: true, shouldNotifyCooldown: false });
  });
});
