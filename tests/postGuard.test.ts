import { describe, expect, it } from 'vitest';
import { EMOJI_CLUSTER_RE, hasOtpAsk, hasTimePromise, runPostGuard } from '../src/engine/postGuard.js';
import { SECRET_SAFETY_REMINDER } from '../src/engine/preGuard.js';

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

  it('does not corrupt ဝင်ပြီး/လွှဲပြီး/ရောက်ပြီး or အတည်ပြုပြီးရင်', () => {
    const res = runPostGuard({
      reply: 'App ထဲ ဝင်ပြီး DFS ရွေးပါ။ ကွိုင် လွှဲပြီး အတည်ပြုပြီးရင် ပွဲထဲ ရောက်ပြီး ကစားနိုင်ပါတယ်',
      should_escalate: false,
      is_sensitive_money_or_complaint: false,
    });
    expect(res.policyRewritten).toBe(false);
    expect(res.reply).toContain('ဝင်ပြီး');
    expect(res.reply).toContain('လွှဲပြီး');
    expect(res.reply).toContain('ရောက်ပြီး');
    expect(res.reply).toContain('အတည်ပြုပြီးရင်');
    expect(res.reply).not.toContain('တယ်း');
  });

  it('does not wipe multi-sentence DFS replies mentioning BXB and 500 or safe BXB deflections', () => {
    const multiSentence = runPostGuard({
      reply: 'BXB အကူအညီကို app ထဲက support မှာ မေးပေးပါ သူငယ်ချင်း။\nDFS မှာ 500 Coin ရရင် ဆုရပါတယ်။',
      should_escalate: false,
      is_sensitive_money_or_complaint: false,
    });
    expect(multiSentence.policyRewritten).toBe(false);
    expect(multiSentence.reply).toContain('DFS မှာ 500 Coin ရရင် ဆုရပါတယ်။');

    const crossLineWithoutSupport = runPostGuard({
      reply: 'BXB ကို app ထဲမှာ ကြည့်နိုင်ပါတယ်။\nDFS မှာ 500 Coin ဖြည့်စရာမလိုပါဘူး။',
      should_escalate: false,
      is_sensitive_money_or_complaint: false,
    });
    expect(crossLineWithoutSupport.policyRewritten).toBe(false);
    expect(crossLineWithoutSupport.reply).toContain('500 Coin');

    const safeBxb = runPostGuard({
      reply: 'BXB promo မေးခွန်းတွေကို app ထဲက support မှာ မေးပေးပါ သူငယ်ချင်း',
      should_escalate: false,
      is_sensitive_money_or_complaint: false,
    });
    expect(safeBxb.policyRewritten).toBe(false);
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

  it('rewrites OTP/PIN/password ask requests without flagging safety warnings or registration explanations', () => {
    const askMy = runPostGuard({
      reply: 'အကောင့်စစ်ဖို့ OTP ပို့ပေးပါ',
      should_escalate: false,
      is_sensitive_money_or_complaint: false,
    });
    expect(askMy.policyRewritten).toBe(true);
    expect(askMy.reply).toContain('ဘယ်သူ့ကိုမှ မပေးပါနဲ့');
    expect(askMy.reply).toContain('Admin');
    expect(askMy.reply).not.toContain('OTP ပို့ပေး');
    expect(hasOtpAsk(askMy.reply)).toBe(false);

    const askEn = runPostGuard({
      reply: 'Please send your password so we can check',
      should_escalate: false,
      is_sensitive_money_or_complaint: false,
    });
    expect(askEn.policyRewritten).toBe(true);
    expect(askEn.reply).not.toMatch(/send your password/i);
    expect(hasOtpAsk(askEn.reply)).toBe(false);

    const safeWarning = runPostGuard({
      reply: SECRET_SAFETY_REMINDER,
      should_escalate: false,
      is_sensitive_money_or_complaint: true,
    });
    expect(safeWarning.policyRewritten).toBe(false);

    const safeBurmeseDont = runPostGuard({
      reply: 'လုံခြုံရေးအတွက် OTP/PIN/Password တွေကို ဘယ်သူ့ကိုမှ မပေးပါနဲ့ — အကူအညီလိုရင် Admin ဆီ ဆက်သွယ်ပေးပါ',
      should_escalate: false,
      is_sensitive_money_or_complaint: true,
    });
    expect(safeBurmeseDont.policyRewritten).toBe(false);

    const safeRegistration = runPostGuard({
      reply: 'ဖုန်းနံပါတ်ထည့်ပြီး OTP ထည့် အကောင့်ဖွင့်ပေးပါ',
      should_escalate: false,
      is_sensitive_money_or_complaint: false,
    });
    expect(safeRegistration.policyRewritten).toBe(false);
    expect(hasOtpAsk('Do not share your password')).toBe(false);
  });

  it('replaces Play Store in uninstall/warning context with တခြား store while keeping affirmative recommendations pointing to the APK URL', () => {
    const uninstall = runPostGuard({
      reply: 'Google Play Store က app အဟောင်းကို ဖျက်ပြီး https://bffsports.info/app ကနေ APK အသစ် ဒေါင်းတင်ပေးပါနော်။',
      should_escalate: false,
      is_sensitive_money_or_complaint: false,
    });
    expect(uninstall.policyRewritten).toBe(true);
    expect(uninstall.reply).not.toMatch(/play\s*store|google\s*play/i);
    expect(uninstall.reply).toContain('တခြား store က app အဟောင်းကို ဖျက်ပြီး');
    expect(uninstall.reply).toContain('https://bffsports.info/app');

    const dontDownload = runPostGuard({
      reply: 'Play Store ကနေ မဒေါင်းပါနဲ့နော်',
      should_escalate: false,
      is_sensitive_money_or_complaint: false,
    });
    expect(dontDownload.policyRewritten).toBe(true);
    expect(dontDownload.reply).toContain('တခြား store');
    expect(dontDownload.reply).not.toContain('https://bffsports.info/app');
  });

  it('exempts ၂၄ နာရီ / 24 hours availability, catches hrs/hr promises, and masks +95-9 phone formats', () => {
    const availMy = runPostGuard({
      reply: 'အက်မင်အဖွဲ့က ၂၄ နာရီ ရှိနေပါတယ်။',
      should_escalate: false,
      is_sensitive_money_or_complaint: false,
    });
    expect(availMy.policyRewritten).toBe(false);
    expect(availMy.reply).toContain('၂၄ နာရီ');

    const availEn = runPostGuard({
      reply: 'Support is available 24 hours.',
      should_escalate: false,
      is_sensitive_money_or_complaint: false,
    });
    expect(availEn.policyRewritten).toBe(false);
    expect(hasTimePromise('Support is available 24 hours.')).toBe(false);

    const promised24 = runPostGuard({
      reply: '24 hours အတွင်း စစ်ပေးပါမယ်',
      should_escalate: false,
      is_sensitive_money_or_complaint: false,
    });
    expect(promised24.policyRewritten).toBe(true);
    expect(promised24.reply).not.toContain('24 hours');

    const promisedHrs = runPostGuard({
      reply: '2 hrs အတွင်း ရပါမယ်',
      should_escalate: false,
      is_sensitive_money_or_complaint: false,
    });
    expect(promisedHrs.policyRewritten).toBe(true);
    expect(promisedHrs.reply).not.toContain('2 hrs');
    expect(hasTimePromise('within 24 hours')).toBe(true);
    expect(hasTimePromise('1 hr')).toBe(true);

    const dashedPhone = runPostGuard({
      reply: 'Call +95-9-123-456-789 or +95-9123456789',
      should_escalate: false,
      is_sensitive_money_or_complaint: true,
    });
    expect(dashedPhone.policyRewritten).toBe(true);
    expect(dashedPhone.reply).not.toContain('123');
    expect(dashedPhone.reply).not.toContain('789');
  });

  it('strips skin-tone modifiers, regional indicator flags, and keycap emojis cleanly via shared EMOJI_CLUSTER_RE while preserving ★ currency units', () => {
    expect('🇲🇲 1️⃣ 👍🏽 ❤️‍🔥'.match(EMOJI_CLUSTER_RE)).toHaveLength(4);
    const sensitive = runPostGuard({
      reply: '200★ နဲ့ ကျေးဇူးပါ 🇲🇲 1️⃣ 👍🏽',
      should_escalate: false,
      is_sensitive_money_or_complaint: true,
    });
    expect(sensitive.policyRewritten).toBe(true);
    expect(sensitive.reply.trim()).toBe('200★ နဲ့ ကျေးဇူးပါ');

    const starOnly = runPostGuard({
      reply: '500★ / 300★ / 200★',
      should_escalate: false,
      is_sensitive_money_or_complaint: true,
    });
    expect(starOnly.policyRewritten).toBe(false);
    expect(starOnly.reply).toBe('500★ / 300★ / 200★');
  });

  it('enforces gender-neutral LonLon persona by rewriting bro/gendered pronouns', () => {
    const res = runPostGuard({
      reply: 'မင်္ဂလာပါ ဘရို။ ကျွန်တော်က လုံးလုံး ပါပဲခင်ဗျာ။ မပေးရပါဘူးရှင်။',
      should_escalate: false,
      is_sensitive_money_or_complaint: false,
    });
    expect(res.policyRewritten).toBe(true);
    expect(res.reply).not.toContain('ဘရို');
    expect(res.reply).not.toContain('ကျွန်တော်');
    expect(res.reply).not.toContain('ခင်ဗျာ');
    expect(res.reply).not.toContain('ရှင်');
    expect(res.reply).toContain('သူငယ်ချင်း');
    expect(res.reply).toContain('လုံးလုံး');
  });

  it('preserves Myanmar clock times and Stars catalog mentions of BXB promo', () => {
    const clock = runPostGuard({
      reply: 'Liverpool ပွဲက ည ၉:၃၀ နာရီ မှာ စတင်မှာပါ။',
      should_escalate: false,
      is_sensitive_money_or_complaint: false,
    });
    expect(clock.policyRewritten).toBe(false);
    expect(clock.reply).toContain('၉:၃၀ နာရီ');

    const starsList = runPostGuard({
      reply: 'Stars နဲ့ Premium 500★, ဖုန်းဘေလ် 200★, BXB မောင်း promo 200★ လဲလို့ရပါတယ်။',
      should_escalate: false,
      is_sensitive_money_or_complaint: false,
    });
    expect(starsList.policyRewritten).toBe(false);
    expect(starsList.reply).toContain('500★');

    const urlTypo = runPostGuard({
      reply: 'Android အတွက် https://bffs-ports.info/app ကနေ ဒေါင်းပါ။',
      should_escalate: false,
      is_sensitive_money_or_complaint: false,
    });
    expect(urlTypo.reply).toContain('https://bffsports.info/app');
    expect(urlTypo.reply).not.toContain('bffs-ports');

    const bareAndIosTypo = runPostGuard({
      reply: 'Android: bffsports.info/app နဲ့ iOS: bff.com မှာ သုံးပါ။',
      should_escalate: false,
      is_sensitive_money_or_complaint: false,
    });
    expect(bareAndIosTypo.reply).toContain('https://bffsports.info/app');
    expect(bareAndIosTypo.reply).toContain('bffsports.com');
  });
});
