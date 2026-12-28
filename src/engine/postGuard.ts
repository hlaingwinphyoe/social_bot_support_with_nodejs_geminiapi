export interface PostGuardInput {
  reply: string;
  should_escalate: boolean;
  is_sensitive_money_or_complaint: boolean;
}

export interface PostGuardResult {
  reply: string;
  policyRewritten: boolean;
}

const APP_DOWNLOAD_URL = 'https://bffsports.info/app';
const PLAY_STORE_WARNING_REPLACEMENT = 'တခြား store';
const OTP_SAFE_INSTRUCTION =
  'လုံခြုံရေးအတွက် OTP/PIN/Password တွေကို ဘယ်သူ့ကိုမှ မပေးပါနဲ့ — အကူအညီလိုရင် Admin ဆီ ဆက်သွယ်ပေးပါ';
export const BXB_SAFE_DEFLECTION = 'BXB အကူအညီကို app ထဲက support မှာ မေးပေးပါ သူငယ်ချင်း';
const MAX_LINES = 4;
const MAX_CHARS = 450;

const TIME_PROMISE_ASCII_RE =
  /(?<![\d:])\d+(?:\s*[-–~]\s*\d+)?\s*(?:မိနစ်|နာရီ|mins?|minutes?|hours?|hrs?)(?:\s*(?:အတွင်း|within\b))?/gi;
const TIME_PROMISE_MY_RE =
  /(?<![၀-၉:])[၀-၉]+(?:\s*[-–~]\s*[၀-၉]+)?\s*(?:မိနစ်|နာရီ)(?:\s*(?:အတွင်း|within\b))?/g;
const CLOCK_SCHEDULE_AFTER_RE = /^\s*(?:မှာ\s*(?:စတင်|စ|ကန်|ပိတ်|ပြီး)|(?:စတင်|ကန်|ပိတ်))/;
const MORNING_DEFERRAL_RE = /မနက်မှ/g;
const CONFIRMATION_PHRASE_RE =
  /(?:(?:ဝင်ပြီ|လွှဲပြီ|ရောက်ပြီ)(?!\u1038)|ထည့်ပြီးပြီ|အတည်ပြုပြီး(?!ရင်))/g;
const PLAY_STORE_RE = /(?:google\s*)?play\s*store|google\s*play/gi;
const PLAY_STORE_WARNING_CONTEXT_RE = /မဒေါင်း|ဖျက်|မသုံး|အဟောင်း|မဟုတ်|မရှိ/;
const BFF_URL_TYPO_RE = /https?:\/\/bff[a-z-]*ports?\.info\/app/gi;
const BARE_BFF_APP_URL_RE = /(?<!https?:\/\/)\bbffsports\.info\/app\b/gi;
const STRAY_HTTPS_RE = /https?:\/\/(?=\s)/gi;
const BFF_COM_TYPO_RE = /\bbff(?:sport)?\.com\b/gi;
const OTP_ASK_KEYWORD_FIRST_RE =
  /(?:(?<![A-Za-z])(?:otp|pin|password|passcode|pw)(?![A-Za-z])|ကုဒ်|လျှို့ဝှက်နံပါတ်)[^\n.!?။]{0,20}(?:(?<!မ)(?:ပို့ပေး|ပြောပြ)(?:ပါ)?|(?<!မ|ဖွင့်|စစ်|ထည့်|လုပ်|ပြင်|ဆက်သွယ်|ကြည့်)ပေးပါ|\b(?:send|share|tell|give)\b)/gi;
const OTP_ASK_VERB_FIRST_RE =
  /\b(?:send|share|tell|give)(?:\s+(?:me|us))?\s+(?:your\s+|the\s+)?(?<![A-Za-z])(?:otp|pin|password|passcode|pw)(?![A-Za-z])\b/gi;
const ENGLISH_NEGATION_PREFIX_RE = /(?:don['’]t|do\s+not|never|not|cannot|shouldn['’]t)\s+(?:ever\s+)?$/i;
const MYANMAR_PHONE_ASCII_RE = /(?<![0-9])(?:\+?95[-\s]*9|09)(?:[-\s]?\d){7,9}/g;
const MYANMAR_PHONE_MY_RE = /(?<![၀-၉])၀၉(?:[-\s]?[၀-၉]){7,9}/g;
const BXB_SAFE_DEFLECTION_RE = /app\s*ထဲက\s*support/i;
const BXB_PROMO_INSTRUCTION_RE =
  /(?:\bbxb\b[^\n.!?။]*(?:မြန်မာကြေး|select\s*voucher|ယခု\s*အသုံးပြုမည်|promotion\s*ကြည့်ရန်|promo\s*သုံးနည်း|လက်ကျန်|အနည်းဆုံး\s*(?:500|1,?000|၅၀၀|၁,?၀၀၀)|ကြော်ငြာ)|(?:မြန်မာကြေး|select\s*voucher|ယခု\s*အသုံးပြုမည်|promotion\s*ကြည့်ရန်|promo\s*သုံးနည်း)[^\n.!?။]*\bbxb\b)/i;
const PERSONA_BRO_RE = /ဘရို/g;
const PERSONA_SELF_PRONOUN_RE = /ကျွန်တော်|ကျွန်မ/g;
const PERSONA_GENDERED_PARTICLE_RE = /(?:ခင်ဗျား|ခင်ဗျာ|(?:ရှင့်|ရှင်)(?=\s|[.!?,။၊]|$))/g;

export const EMOJI_CLUSTER_RE =
  /(?:\p{Regional_Indicator}{2}|[#*0-9]\uFE0F?\u20E3|(?!\u2605)\p{Extended_Pictographic}\p{Emoji_Modifier}?\uFE0F?(?:\u200D\p{Extended_Pictographic}\p{Emoji_Modifier}?\uFE0F?)*)/gu;

const GRAPHEME_SEGMENTER = new Intl.Segmenter('my', { granularity: 'grapheme' });

function isExempt24HourAvailability(match: string, offset: number, fullText: string): boolean {
  const is24Hour = /^(?:24|၂၄)\s*(?:နာရီ|hours?|hrs?)$/i.test(match.trim());
  if (!is24Hour) return false;
  const before = fullText.slice(Math.max(0, offset - 12), offset);
  const after = fullText.slice(offset + match.length, offset + match.length + 12);
  if (/\bwithin\s*$/i.test(before)) return false;
  if (/^\s*(?:အတွင်း|within\b)/i.test(after)) return false;
  return true;
}

function getSurroundingClause(text: string, start: number, end: number): string {
  const clauseBreaks = /[\n.!?။]/;
  let clauseStart = start;
  while (clauseStart > 0 && !clauseBreaks.test(text[clauseStart - 1]!)) {
    clauseStart -= 1;
  }
  let clauseEnd = end;
  while (clauseEnd < text.length && !clauseBreaks.test(text[clauseEnd]!)) {
    clauseEnd += 1;
  }
  return text.slice(clauseStart, clauseEnd);
}

function rewriteOtpAsks(text: string): { text: string; changed: boolean } {
  let changed = false;
  let next = text.replace(OTP_ASK_KEYWORD_FIRST_RE, (match) => {
    if (/(?:မရရင်\s*ပြောပြ|\b(?:don['’]t|do\s+not|never|not)\s+(?:send|share|tell|give)\b)/i.test(match)) {
      return match;
    }
    changed = true;
    return OTP_SAFE_INSTRUCTION;
  });
  next = next.replace(OTP_ASK_VERB_FIRST_RE, (match, offset: number, source: string) => {
    const before = source.slice(Math.max(0, offset - 24), offset);
    if (ENGLISH_NEGATION_PREFIX_RE.test(before)) {
      return match;
    }
    changed = true;
    return OTP_SAFE_INSTRUCTION;
  });
  return { text: next, changed };
}

function isExemptClockOr24Hour(match: string, offset: number, source: string): boolean {
  if (isExempt24HourAvailability(match, offset, source)) {
    return true;
  }
  const after = source.slice(offset + match.length);
  if (CLOCK_SCHEDULE_AFTER_RE.test(after) && !/အတွင်း|within\b/i.test(match)) {
    return true;
  }
  return false;
}

function rewriteTimePromises(
  text: string,
  pattern: RegExp,
): { text: string; changed: boolean } {
  let changed = false;
  const next = text.replace(pattern, (match, offset: number, source: string) => {
    if (isExemptClockOr24Hour(match, offset, source)) {
      return match;
    }
    changed = true;
    return 'အတတ်နိုင်ဆုံး မြန်မြန်';
  });
  return { text: next, changed };
}

function rewritePlayStoreMentions(text: string): { text: string; changed: boolean } {
  let changed = false;
  const next = text.replace(PLAY_STORE_RE, (match, offset: number, source: string) => {
    changed = true;
    const clause = getSurroundingClause(source, offset, offset + match.length);
    return PLAY_STORE_WARNING_CONTEXT_RE.test(clause)
      ? PLAY_STORE_WARNING_REPLACEMENT
      : APP_DOWNLOAD_URL;
  });
  return { text: next, changed };
}

/**
 * Returns true if the text asks the user to send, share, or tell an OTP/PIN/password.
 */
export function hasOtpAsk(text: string): boolean {
  return rewriteOtpAsks(text).changed;
}

/**
 * Returns true if the text promises a specific minute/hour turnaround (exempting 24-hour availability).
 */
export function hasTimePromise(text: string): boolean {
  return (
    rewriteTimePromises(text, TIME_PROMISE_ASCII_RE).changed ||
    rewriteTimePromises(text, TIME_PROMISE_MY_RE).changed
  );
}

function applyReplacement(
  text: string,
  pattern: RegExp,
  replacement: string,
): { text: string; changed: boolean } {
  let changed = false;
  const next = text.replace(pattern, () => {
    changed = true;
    return replacement;
  });
  return { text: next, changed };
}

function enforceEmojiPolicy(
  text: string,
  stripAll: boolean,
): { text: string; changed: boolean } {
  let count = 0;
  let changed = false;
  const next = text.replace(EMOJI_CLUSTER_RE, (match) => {
    count += 1;
    if (stripAll || count > 1) {
      changed = true;
      return '';
    }
    return match;
  });
  return { text: next, changed };
}

function truncateGraphemes(text: string, maxChars: number): string {
  const graphemes = Array.from(GRAPHEME_SEGMENTER.segment(text), (s) => s.segment);
  let result = '';
  for (const g of graphemes) {
    if (result.length + g.length > maxChars - 1) {
      break;
    }
    result += g;
  }
  return `${result.trimEnd()}…`;
}

/**
 * Trims empty lines and enforces the 4-line / 450-character reply cap using grapheme segmentation.
 */
export function enforceLengthAndLines(text: string): { text: string; changed: boolean } {
  let changed = false;
  const rawLines = text
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => line.replace(/[ \t]{2,}/g, ' ').trim())
    .filter((line) => line.length > 0);

  let joined: string;
  if (rawLines.length > MAX_LINES) {
    joined = rawLines.slice(0, MAX_LINES).join('\n');
    changed = true;
  } else {
    joined = rawLines.join('\n');
  }

  if (joined.length > MAX_CHARS) {
    joined = truncateGraphemes(joined, MAX_CHARS);
    changed = true;
  }

  return { text: joined, changed };
}

/**
 * Enforces deterministic KB safety, link, emoji, and length rules on LLM replies
 * before sending them to the user.
 */
export function runPostGuard(raw: PostGuardInput): PostGuardResult {
  let text = raw.reply ?? '';
  let policyRewritten = false;

  if (!BXB_SAFE_DEFLECTION_RE.test(text) && BXB_PROMO_INSTRUCTION_RE.test(text)) {
    text = BXB_SAFE_DEFLECTION;
    policyRewritten = true;
  } else {
    const apply = (fn: (input: string) => { text: string; changed: boolean }) => {
      const res = fn(text);
      text = res.text;
      if (res.changed) {
        policyRewritten = true;
      }
    };

    apply((t) => rewriteOtpAsks(t));
    apply((t) => applyReplacement(t, CONFIRMATION_PHRASE_RE, 'စစ်ဆေးပေးနေပါတယ်'));
    apply((t) => rewriteTimePromises(t, TIME_PROMISE_ASCII_RE));
    apply((t) => rewriteTimePromises(t, TIME_PROMISE_MY_RE));
    apply((t) => applyReplacement(t, MORNING_DEFERRAL_RE, 'ချက်ချင်း'));
    apply((t) => rewritePlayStoreMentions(t));
    apply((t) => applyReplacement(t, BFF_URL_TYPO_RE, APP_DOWNLOAD_URL));
    apply((t) => applyReplacement(t, BARE_BFF_APP_URL_RE, APP_DOWNLOAD_URL));
    apply((t) => applyReplacement(t, STRAY_HTTPS_RE, ''));
    apply((t) => applyReplacement(t, BFF_COM_TYPO_RE, 'bffsports.com'));
    apply((t) => applyReplacement(t, MYANMAR_PHONE_ASCII_RE, '[App ထဲရှိ နံပါတ်]'));
    apply((t) => applyReplacement(t, MYANMAR_PHONE_MY_RE, '[App ထဲရှိ နံပါတ်]'));
    apply((t) => applyReplacement(t, PERSONA_BRO_RE, 'သူငယ်ချင်း'));
    apply((t) => applyReplacement(t, PERSONA_SELF_PRONOUN_RE, 'လုံးလုံး'));
    apply((t) => {
      const next = t.replace(PERSONA_GENDERED_PARTICLE_RE, '').replace(/ {2,}/g, ' ').trim();
      return { text: next, changed: next !== t };
    });
  }

  const stripAllEmojis = raw.should_escalate || raw.is_sensitive_money_or_complaint;
  const emojiRes = enforceEmojiPolicy(text, stripAllEmojis);
  text = emojiRes.text;
  if (emojiRes.changed) {
    policyRewritten = true;
  }

  const lengthRes = enforceLengthAndLines(text);
  text = lengthRes.text;
  if (lengthRes.changed) {
    policyRewritten = true;
  }

  return {
    reply: text,
    policyRewritten,
  };
}
