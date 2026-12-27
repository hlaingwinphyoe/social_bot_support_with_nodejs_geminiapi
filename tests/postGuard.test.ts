import { describe, expect, it } from 'vitest';
import { runPostGuard } from '../src/engine/postGuard.js';

describe('postGuard', () => {
  it('rewrites forbidden minute promises and deposit confirmations', () => {
    const res = runPostGuard({
      reply: 'ကွိုင် ဝင်ပြီ ၁၀ မိနစ်အတွင်း ရပါမယ် 😊',
      should_escalate: false,
      is_sensitive_money_or_complaint: true,
    });
    expect(res.policyRewritten).toBe(true);
    expect(res.reply).not.toContain('ဝင်ပြီ');
    expect(res.reply).not.toContain('၁၀ မိနစ်');
    expect(res.reply).not.toContain('😊');
  });

  it('rewrites morning deferrals, bank phone numbers, and BXB promo instructions', () => {
    const morning = runPostGuard({
      reply: 'အခုညမို့ မနက်မှ စစ်ပေးပါမယ်',
      should_escalate: true,
      is_sensitive_money_or_complaint: false,
    });
    expect(morning.policyRewritten).toBe(true);
    expect(morning.reply).not.toContain('မနက်မှ');

    const bankNum = runPostGuard({
      reply: 'KBZ Pay 09123456789 သို့မဟုတ် 09-123-456-789 ကို လွှဲပေးပါ',
      should_escalate: false,
      is_sensitive_money_or_complaint: true,
    });
    expect(bankNum.policyRewritten).toBe(true);
    expect(bankNum.reply).not.toContain('09123456789');
    expect(bankNum.reply).not.toContain('09-123-456-789');
    expect(bankNum.reply).not.toContain('-789');

    const bxbPromo = runPostGuard({
      reply: 'BXB မြန်မာကြေး → Menu → Promotion ကြည့်ရန် → Active → 500 ကျပ် ထည့်ပါ',
      should_escalate: false,
      is_sensitive_money_or_complaint: false,
    });
    expect(bxbPromo.policyRewritten).toBe(true);
    expect(bxbPromo.reply).toContain('app ထဲက support');
  });

  it('strips Play Store recommendations and enforces emoji caps', () => {
    const play = runPostGuard({
      reply: 'Google Play Store ကနေ ဒေါင်းပါ 😊🎉',
      should_escalate: false,
      is_sensitive_money_or_complaint: false,
    });
    expect(play.policyRewritten).toBe(true);
    expect(play.reply).toContain('https://bffsports.info/app');
    expect(play.reply).not.toContain('Play Store');

    const emojiCap = runPostGuard({
      reply: 'DFS မှာ ၁၀ ပွဲ ရွေးရပါတယ် ⚽🎉🔥',
      should_escalate: false,
      is_sensitive_money_or_complaint: false,
    });
    expect(emojiCap.policyRewritten).toBe(true);
    expect(emojiCap.reply.match(/\p{Extended_Pictographic}/gu)?.length ?? 0).toBeLessThanOrEqual(1);
  });

  it('caps replies at 450 chars and 4 lines', () => {
    const longLines = runPostGuard({
      reply: ['Line 1', 'Line 2', 'Line 3', 'Line 4', 'Line 5'].join('\n'),
      should_escalate: false,
      is_sensitive_money_or_complaint: false,
    });
    expect(longLines.policyRewritten).toBe(true);
    expect(longLines.reply.split('\n').length).toBeLessThanOrEqual(4);

    const longText = runPostGuard({
      reply: 'က'.repeat(600),
      should_escalate: false,
      is_sensitive_money_or_complaint: false,
    });
    expect(longText.policyRewritten).toBe(true);
    expect(longText.reply.length).toBeLessThanOrEqual(450);
  });
});
