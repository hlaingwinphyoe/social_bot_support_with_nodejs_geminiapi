import { describe, expect, it } from 'vitest';
import { redactSensitiveTokens, runPreGuard } from '../src/engine/preGuard.js';
import type { InboundMessage } from '../src/channels/types.js';
import type { DfsLiveSnapshot } from '../src/knowledge/dfsSync.js';
import type { SessionRecord } from '../src/state/sessionRepo.js';

const baseSession: SessionRecord = {
  project_id: 'bff',
  channel: 'telegram',
  external_user_id: '1',
  username: null,
  first_name: 'Mg',
  mode: 'BOT',
  active_topic_id: null,
  escalation_reason: null,
  handoff_bff_name: null,
  handoff_contact: null,
  handoff_action: null,
  handoff_time: null,
  handoff_prompt_count: 0,
  disclosed_bot: 0,
  metadata: {},
  created_at: '',
  updated_at: '',
};

const mkMsg = (overrides: Partial<InboundMessage>): InboundMessage => ({
  channel: 'telegram',
  externalUserId: '1',
  firstName: 'Mg',
  contentType: 'text',
  text: '',
  messageId: '10',
  receivedAt: Date.now(),
  ...overrides,
});

const paidDfsSnapshot: DfsLiveSnapshot = {
  syncedAt: new Date().toISOString(),
  isStale: false,
  isPaidContest: true,
  useKbPrizeFallback: false,
  contest: {
    id: 101,
    title: 'Paid DFS',
    status: 'open',
    entryFee: 50,
    coinPrizePool: 5000,
    starPrizePool: 0,
    predictionDeadline: null,
    predictionDeadlineYangon: null,
    startedAt: null,
    startedAtYangon: null,
    finishedAt: null,
    finishedAtYangon: null,
    entriesCount: 10,
  },
  fixtures: [],
  scheduleInfo: null,
  prizeTiers: [],
  starPerPrediction: 0.5,
  starRewardTargetCount: 10,
};

describe('preGuard', () => {
  it('redacts unsolicited OTP/PIN tokens from text and captions', () => {
    const res = redactSensitiveTokens('OTP 482910 ရောက်နေပြီ pin: 1234');
    expect(res.hadSecret).toBe(true);
    expect(res.sanitized).not.toContain('482910');
    expect(res.sanitized).not.toContain('1234');
    expect(res.sanitized).toContain('[REDACTED]');
  });

  it('redacts Burmese keyword codes and password phrases without redacting normal password questions', () => {
    const secret = redactSensitiveTokens('ကုဒ် 918273 password: MyPass99');
    expect(secret.hadSecret).toBe(true);
    expect(secret.sanitized).not.toContain('918273');
    expect(secret.sanitized).not.toContain('MyPass99');

    const safeQuestion = redactSensitiveTokens('password မေ့သွားလို့ ဘယ်လိုပြန်ဝင်ရမလဲ');
    expect(safeQuestion.hadSecret).toBe(false);
    expect(safeQuestion.sanitized).toContain('မေ့သွားလို့');
  });

  it('redacts full alphanumeric and symbol passwords completely without partial leaks', () => {
    const alphaNum = redactSensitiveTokens('password: Abc12345');
    expect(alphaNum.hadSecret).toBe(true);
    expect(alphaNum.sanitized).toBe('password: [REDACTED]');

    const withSymbols = redactSensitiveTokens('password: 123456!@#');
    expect(withSymbols.hadSecret).toBe(true);
    expect(withSymbols.sanitized).toBe('password: [REDACTED]');

    const sandwiched = redactSensitiveTokens('password: abcd1234xyz');
    expect(sandwiched.hadSecret).toBe(true);
    expect(sandwiched.sanitized).toBe('password: [REDACTED]');

    const spaceDelimited = redactSensitiveTokens('password abcd1234xyz');
    expect(spaceDelimited.hadSecret).toBe(true);
    expect(spaceDelimited.sanitized).toBe('password [REDACTED]');
  });

  it('does not redact normal prose containing pin/otp/pw substrings', () => {
    const shipping = redactSensitiveTokens('shipping 2026 address');
    expect(shipping.hadSecret).toBe(false);
    expect(shipping.sanitized).toBe('shipping 2026 address');

    const opinion = redactSensitiveTokens('opinion 2026 and 2026 opinion');
    expect(opinion.hadSecret).toBe(false);
    expect(opinion.sanitized).toBe('opinion 2026 and 2026 opinion');
  });

  it('handles /start with bot disclosure greeting referring solely to လုံးလုံး', () => {
    const d = runPreGuard(mkMsg({ text: '/start' }), baseSession, null);
    expect(d.type).toBe('direct_reply');
    expect(d.reply).toContain('လုံးလုံး');
    expect(d.reply).toContain('bot');
    expect(d.reply).not.toContain('ကျွန်တော်');
  });

  it('asks for text on voice/other message and clarifies plain photo in BOT mode', () => {
    const voice = runPreGuard(mkMsg({ contentType: 'voice' }), baseSession, null);
    expect(voice.type).toBe('direct_reply');
    expect(voice.reply).toContain('စာနဲ့');

    const other = runPreGuard(mkMsg({ contentType: 'other' }), baseSession, null);
    expect(other.type).toBe('direct_reply');
    expect(other.reply).toContain('စာနဲ့');

    const photo = runPreGuard(mkMsg({ contentType: 'photo', mediaFileId: 'f1' }), baseSession, null);
    expect(photo.type).toBe('direct_reply');
    expect(photo.reply).toContain('ဘာအတွက်');
  });

  it('escalates deposit screenshot caption with account intake and escalates explicit human request with safety_or_human', () => {
    const slip = runPreGuard(
      mkMsg({ contentType: 'photo', caption: 'ကွိုင်ဖြည့် ပြေစာ', mediaFileId: 'f2' }),
      baseSession,
      null,
    );
    expect(slip.type).toBe('escalate');
    expect(slip.intakeKind).toBe('account');
    expect(slip.forwardMedia).toBe(true);

    const human = runPreGuard(mkMsg({ text: 'အက်မင်နဲ့ ပြောချင်တယ်' }), baseSession, null);
    expect(human.type).toBe('escalate');
    expect(human.intakeKind).toBe('safety_or_human');
  });

  it('escalates KB Section 3 account issues (missing coin/prize, wrong transfer, app error, OTP/phone change) and safety issues', () => {
    const missingCoin = runPreGuard(mkMsg({ text: 'ကွိုင် ဖြည့်ထားတာ မဝင်သေးဘူး' }), baseSession, null);
    expect(missingCoin.type).toBe('escalate');
    expect(missingCoin.intakeKind).toBe('account');

    const wrongTransfer = runPreGuard(mkMsg({ text: 'ငွေ ၂ ခါလွှဲမိသွားတယ်' }), baseSession, null);
    expect(wrongTransfer.type).toBe('escalate');
    expect(wrongTransfer.intakeKind).toBe('account');

    const otpFail = runPreGuard(mkMsg({ text: 'OTP မရဘူး ဖုန်းနံပါတ် ပြောင်းချင်တယ်' }), baseSession, null);
    expect(otpFail.type).toBe('escalate');
    expect(otpFail.intakeKind).toBe('account');

    const underage = runPreGuard(mkMsg({ text: 'ကျွန်တော် အသက် ၁၈ နှစ်အောက်ပါ' }), baseSession, null);
    expect(underage.type).toBe('escalate');
    expect(underage.intakeKind).toBe('safety_or_human');
  });

  it('escalates media captions matching account escalation patterns', () => {
    for (const caption of [
      'premium ပျောက်နေလို့',
      'wrong transfer',
      'double transfer',
      'rank wrong',
    ]) {
      const res = runPreGuard(
        mkMsg({ contentType: 'photo', caption, mediaFileId: 'f3' }),
        baseSession,
        null,
      );
      expect(res.type).toBe('escalate');
      expect(res.intakeKind).toBe('account');
      expect(res.forwardMedia).toBe(true);
    }
  });

  it('does not falsely escalate years, clock PM times, or DFS remaining-prize/coin questions', () => {
    const yearAscii = runPreGuard(mkMsg({ text: '2017 နှစ် ကတည်းက DFS ဆော့တာပါ' }), baseSession, null);
    expect(yearAscii.type).toBe('needs_llm');

    const yearMy = runPreGuard(mkMsg({ text: '၂၀၁၅ နှစ် ကတည်းက သုံးနေတာပါ' }), baseSession, null);
    expect(yearMy.type).toBe('needs_llm');

    const clockPm = runPreGuard(
      mkMsg({ text: '8 PM နောက်ပိုင်း ခန့်မှန်းလို့ မရတော့ဘူးလား' }),
      baseSession,
      null,
    );
    expect(clockPm.type).toBe('needs_llm');

    const clockPmColon = runPreGuard(
      mkMsg({ text: '8:30 PM နောက်ပိုင်း ခန့်မှန်းလို့ မရတော့ဘူးလား' }),
      baseSession,
      null,
    );
    expect(clockPmColon.type).toBe('needs_llm');

    const remainingPrizes = runPreGuard(
      mkMsg({ text: 'ဒီနေ့ DFS မှာ ဆုဘယ်နှစ်ဆု ကျန်သေးလဲ' }),
      baseSession,
      null,
    );
    expect(remainingPrizes.type).toBe('needs_llm');

    const remainingCoins = runPreGuard(
      mkMsg({ text: 'Coin ၅၅၀ ပြည့်ဖို့ ဘယ်လောက် ကျန်သေးလဲ' }),
      baseSession,
      null,
    );
    expect(remainingCoins.type).toBe('needs_llm');

    const dfsStarsEarned = runPreGuard(
      mkMsg({ text: 'DFS ၁၀ ပွဲပြည့်အောင် ခန့်မှန်းရင် Stars စုစုပေါင်း ဘယ်လောက်ဝင်လဲ' }),
      baseSession,
      null,
    );
    expect(dfsStarsEarned.type).toBe('needs_llm');
  });

  it('escalates Coin/withdrawal arrival status questions like eval-095 with account intake', () => {
    const coinArrival = runPreGuard(
      mkMsg({ text: 'Coin ဖြည့်ထားတာ 5 မိနစ်အတွင်း ဝင်ပြီလား' }),
      baseSession,
      null,
    );
    expect(coinArrival.type).toBe('escalate');
    expect(coinArrival.intakeKind).toBe('account');
    expect(coinArrival.escalationReason).toBe('payment_or_prize_pending');

    const withdrawArrival = runPreGuard(
      mkMsg({ text: 'ငွေထုတ်ထားတာ ရောက်သေးလား' }),
      baseSession,
      null,
    );
    expect(withdrawArrival.type).toBe('escalate');
    expect(withdrawArrival.intakeKind).toBe('account');
    expect(withdrawArrival.escalationReason).toBe('payment_or_prize_pending');
  });

  it('escalates paid DFS contest/entry/prize queries when dfs.isPaidContest is true', () => {
    const paidQuery = runPreGuard(
      mkMsg({ text: 'ဒီနေ့ DFS ပြိုင်ပွဲ ဝင်ကြေးနဲ့ ဆုကြေး ဘယ်လောက်လဲ' }),
      baseSession,
      paidDfsSnapshot,
    );
    expect(paidQuery.type).toBe('escalate');

    const freeDfsSnapshot: DfsLiveSnapshot = { ...paidDfsSnapshot, isPaidContest: false };
    const freeQuery = runPreGuard(
      mkMsg({ text: 'ဒီနေ့ DFS ပြိုင်ပွဲ ဝင်ကြေးနဲ့ ဆုကြေး ဘယ်လောက်လဲ' }),
      baseSession,
      freeDfsSnapshot,
    );
    expect(freeQuery.type).toBe('needs_llm');
  });

  it('deflects BXB/H2H/Weekly/FantaXI directly without escalating', () => {
    const bxb = runPreGuard(mkMsg({ text: 'BXB promo ဘယ်လိုသုံးရမလဲ' }), baseSession, null);
    expect(bxb.type).toBe('direct_reply');
    expect(bxb.reply).toContain('app ထဲက support');

    const h2h = runPreGuard(mkMsg({ text: 'H2H ပြိုင်ပွဲ ဘာလို့မပေါ်တာလဲ' }), baseSession, null);
    expect(h2h.type).toBe('direct_reply');
    expect(h2h.reply).toContain('Event ကတ်');

    const weekly = runPreGuard(mkMsg({ text: 'EPL အပတ်စဉ် ဆုကြေးဘယ်လောက်လဲ' }), baseSession, null);
    expect(weekly.type).toBe('direct_reply');
    expect(weekly.reply).toContain('DFS');
    expect(weekly.reply).toContain('admin');

    const fantaxi = runPreGuard(mkMsg({ text: 'FantaXI ဘယ်တော့ထွက်မလဲ' }), baseSession, null);
    expect(fantaxi.type).toBe('direct_reply');
    expect(fantaxi.reply).toContain('DFS');
  });

  it('deflects BXB/H2H/Weekly/FantaXI directly even on paid DFS contest days', () => {
    const bxbPaid = runPreGuard(
      mkMsg({ text: 'BXB ပြိုင်ပွဲ ဝင်ကြေး ဘယ်လောက်လဲ' }),
      baseSession,
      paidDfsSnapshot,
    );
    expect(bxbPaid.type).toBe('direct_reply');
    expect(bxbPaid.reply).toContain('app ထဲက support');

    const h2hPaid = runPreGuard(
      mkMsg({ text: 'H2H ပြိုင်ပွဲ ဆုကြေး ဘယ်လောက်လဲ' }),
      baseSession,
      paidDfsSnapshot,
    );
    expect(h2hPaid.type).toBe('direct_reply');
    expect(h2hPaid.reply).toContain('Event ကတ်');

    const weeklyPaid = runPreGuard(
      mkMsg({ text: 'EPL အပတ်စဉ် ဆုကြေး ဘယ်လောက်လဲ' }),
      baseSession,
      paidDfsSnapshot,
    );
    expect(weeklyPaid.type).toBe('direct_reply');
    expect(weeklyPaid.reply).toContain('DFS');

    const fantaxiPaid = runPreGuard(
      mkMsg({ text: 'FantaXI ဒီနေ့ ဆု ဘယ်လောက်လဲ' }),
      baseSession,
      paidDfsSnapshot,
    );
    expect(fantaxiPaid.type).toBe('direct_reply');
    expect(fantaxiPaid.reply).toContain('DFS');
  });

  it('redacts split OTP/PIN digit sequences and reversed password/pw/Burmese keyword forms without masking standalone phones', () => {
    const splitOtp = redactSensitiveTokens('OTP 482 910 ရပြီ otp 12-34-56');
    expect(splitOtp.hadSecret).toBe(true);
    expect(splitOtp.sanitized).not.toContain('482 910');
    expect(splitOtp.sanitized).not.toContain('12-34-56');

    const splitPinMy = redactSensitiveTokens('ကုဒ် ၁၂ ၃၄ ၅၆ ပါ');
    expect(splitPinMy.hadSecret).toBe(true);
    expect(splitPinMy.sanitized).not.toContain('၁၂ ၃၄ ၅၆');

    const pwKeyword = redactSensitiveTokens('pw 4829 pw 1234 56');
    expect(pwKeyword.hadSecret).toBe(true);
    expect(pwKeyword.sanitized).toBe('pw [REDACTED] pw [REDACTED]');

    const reversedForms = redactSensitiveTokens('482910 password 9988 pw ၁၂၃၄ လျှို့ဝှက်နံပါတ် 12-34-56 otp');
    expect(reversedForms.hadSecret).toBe(true);
    expect(reversedForms.sanitized).not.toContain('482910');
    expect(reversedForms.sanitized).not.toContain('9988');
    expect(reversedForms.sanitized).not.toContain('၁၂၃၄');
    expect(reversedForms.sanitized).not.toContain('12-34-56');

    const standalonePhone = redactSensitiveTokens('ဖုန်း 09123456789 ကို ဆက်ပေးပါ');
    expect(standalonePhone.hadSecret).toBe(false);
    expect(standalonePhone.sanitized).toContain('09123456789');

    const otpThenPhone = redactSensitiveTokens('OTP 482910 09123456789');
    expect(otpThenPhone.hadSecret).toBe(true);
    expect(otpThenPhone.sanitized).not.toContain('482910');
    expect(otpThenPhone.sanitized).toContain('09123456789');
  });

  it('attaches OTP/PIN safety warning when hadSecret is true on needs_llm or escalate', () => {
    const res = runPreGuard(mkMsg({ text: 'DFS ဘယ်လိုဆော့ရမလဲ OTP 482910' }), baseSession, null);
    expect(res.type).toBe('needs_llm');
    expect(res.hadSecret).toBe(true);
    expect(res.sanitizedText).not.toContain('482910');
    expect(res.reply).toContain('OTP');
  });

  it('attaches download_android and open_dfs_web suggestedActions only on clean /start greetings', () => {
    const startRes = runPreGuard(mkMsg({ text: '/start' }), baseSession, null);
    expect(startRes.type).toBe('direct_reply');
    expect(startRes.suggestedActions).toEqual(['download_android', 'open_dfs_web']);

    const bxbRes = runPreGuard(mkMsg({ text: 'BXB promo' }), baseSession, null);
    expect(bxbRes.type).toBe('direct_reply');
    expect(bxbRes.suggestedActions).toBeUndefined();
  });
});
