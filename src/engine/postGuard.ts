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
const BXB_SAFE_DEFLECTION = 'BXB အကူအညီကို app ထဲက support မှာ မေးပေးပါ သူငယ်ချင်း';
const MAX_LINES = 4;
const MAX_CHARS = 450;

const TIME_PROMISE_ASCII_RE =
  /\d+(?:\s*[-–~]\s*\d+)?\s*(?:မိနစ်|နာရီ|mins?|minutes?|hours?)(?:\s*အတွင်း)?/gi;
const TIME_PROMISE_MY_RE = /[၀-၉]+(?:\s*[-–~]\s*[၀-၉]+)?\s*(?:မိနစ်|နာရီ)(?:\s*အတွင်း)?/g;
const MORNING_DEFERRAL_RE = /မနက်မှ/g;
const CONFIRMATION_PHRASE_RE =
  /(?:(?:ဝင်ပြီ|လွှဲပြီ|ရောက်ပြီ)(?!\u1038)|ထည့်ပြီးပြီ|အတည်ပြုပြီး(?!ရင်))/g;
const PLAY_STORE_RE = /(?:google\s*)?play\s*store|google\s*play/gi;
const MYANMAR_PHONE_ASCII_RE = /(?<![0-9])(?:\+?95\s*9|09)(?:[-\s]?\d){7,9}/g;
const MYANMAR_PHONE_MY_RE = /(?<![၀-၉])၀၉(?:[-\s]?[၀-၉]){7,9}/g;
const BXB_SAFE_DEFLECTION_RE = /app\s*ထဲက\s*support/i;
const BXB_PROMO_INSTRUCTION_RE =
  /(?:\bbxb\b[^\n.!?။]*(?:promo|ပရိုမို|voucher|မောင်း|မြန်မာကြေး|active|ကြော်ငြာ)|(?:promo|ပရိုမို|voucher|မောင်း|မြန်မာကြေး|active|ကြော်ငြာ)[^\n.!?။]*\bbxb\b)/i;

const EMOJI_CLUSTER_RE = /\p{Extended_Pictographic}(?:\uFE0F|\u200D\p{Extended_Pictographic})*/gu;

const GRAPHEME_SEGMENTER = new Intl.Segmenter('my', { granularity: 'grapheme' });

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

function enforceLengthAndLines(text: string): { text: string; changed: boolean } {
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
    const replacements: Array<[RegExp, string]> = [
      [CONFIRMATION_PHRASE_RE, 'စစ်ဆေးပေးနေပါတယ်'],
      [TIME_PROMISE_ASCII_RE, 'အတတ်နိုင်ဆုံး မြန်မြန်'],
      [TIME_PROMISE_MY_RE, 'အတတ်နိုင်ဆုံး မြန်မြန်'],
      [MORNING_DEFERRAL_RE, 'ချက်ချင်း'],
      [PLAY_STORE_RE, APP_DOWNLOAD_URL],
      [MYANMAR_PHONE_ASCII_RE, '[App ထဲရှိ နံပါတ်]'],
      [MYANMAR_PHONE_MY_RE, '[App ထဲရှိ နံပါတ်]'],
    ];

    for (const [pattern, replacement] of replacements) {
      const res = applyReplacement(text, pattern, replacement);
      text = res.text;
      if (res.changed) {
        policyRewritten = true;
      }
    }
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
