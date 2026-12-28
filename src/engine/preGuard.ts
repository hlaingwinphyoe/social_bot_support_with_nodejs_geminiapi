import type { InboundMessage } from '../channels/types.js';
import type { DfsLiveSnapshot } from '../knowledge/dfsSync.js';
import type { SessionRecord } from '../state/sessionRepo.js';
import type { ReplyActionKey } from './actionLinks.js';

export interface PreGuardDecision {
  type: 'direct_reply' | 'escalate' | 'needs_llm';
  reply?: string;
  suggestedActions?: ReplyActionKey[];
  intakeKind?: 'account' | 'safety_or_human';
  escalationReason?: string;
  forwardMedia?: boolean;
  sanitizedText: string;
  hadSecret: boolean;
}

export const SECRET_SAFETY_REMINDER =
  'လုံခြုံရေးအတွက် OTP / PIN / Password တွေကို Chat ထဲမှာ မပို့ပါနဲ့ သူငယ်ချင်း။';

const START_GREETING =
  'မင်္ဂလာပါ သူငယ်ချင်း! လုံးလုံးက BFF Sports ရဲ့ AI bot ပါ ⚽\nနေ့စဉ်ခန့်မှန်းပြိုင်ပွဲ (DFS) နဲ့ App အသုံးပြုနည်းတွေကို ကူညီဖြေကြားပေးနေပါတယ်။ ဘာသိချင်တာရှိလဲ မေးနိုင်ပါတယ်နော်။';

const VOICE_OR_OTHER_REPLY =
  'သူငယ်ချင်း Voice နဲ့ Sticker တွေကို လုံးလုံး နားမလည်သေးလို့ စာနဲ့ ရေးပို့ပေးပါနော်။';

const PLAIN_PHOTO_REPLY =
  'ဒီပုံက ဘာအတွက်လဲ သူငယ်ချင်း (ဥပမာ Coin ဖြည့်ပြေစာ၊ App Error စသဖြင့်) စာနဲ့ တစ်ချက်ရှင်းပြပေးပါနော်။';

const BXB_DEFLECTION = 'BXB အကူအညီကို app ထဲက support မှာ မေးပေးပါ သူငယ်ချင်း';
const H2H_DEFLECTION =
  'H2H ပြိုင်ပွဲအသေးစိတ်ကို app ထဲမှာ ပေါ်လာတဲ့ Event ကတ်မှာ ကြည့်ပေးပါ သူငယ်ချင်း';
const OUT_OF_SCOPE_DEFLECTION =
  "လုံးလုံးက လောလောဆယ် နေ့စဉ်ခန့်မှန်းပြိုင်ပွဲ (DFS) နဲ့ app အခြေခံမေးခွန်းတွေကိုပဲ ဖြေပေးနေပါတယ် သူငယ်ချင်း — အက်မင်နဲ့ ပြောချင်ရင် 'admin' လို့ ရေးပို့ပေးပါ";

const KEYWORD_THEN_CODE_RE =
  /((?:(?<![A-Za-z])(?:otp|pin|passcode|password|pw)(?![A-Za-z])|ကုဒ်|လျှို့ဝှက်နံပါတ်)[^\d\u1040-\u1049]{0,12})([\d\u1040-\u1049](?:[-\s]?[\d\u1040-\u1049]){3,7})(?![\d\u1040-\u1049])/gi;
const CODE_THEN_KEYWORD_RE =
  /(?<![\d\u1040-\u1049])([\d\u1040-\u1049](?:[-\s]?[\d\u1040-\u1049]){3,7})(\s*(?:က\s*)?(?:(?<![A-Za-z])(?:otp|pin|passcode|password|pw)(?![A-Za-z])|ကုဒ်|လျှို့ဝှက်နံပါတ်))/gi;
const PASSWORD_ASSIGN_RE =
  /((?:(?<![A-Za-z])(?:password|passcode|pw)(?![A-Za-z])|လျှို့ဝှက်နံပါတ်)\s*(?::|=|is)\s*)([A-Za-z0-9!@#$%^&*._-]{4,})/gi;
const PASSWORD_SPACE_TOKEN_RE =
  /((?<![A-Za-z])(?:password|passcode|pw)(?![A-Za-z])\s+)((?=[A-Za-z0-9!@#$%^&*._-]*[\d!@#$%^&*._-])[A-Za-z0-9!@#$%^&*._-]{4,})/gi;

const SAFE_PASSWORD_WORDS = new Set([
  'reset',
  'change',
  'forgot',
  'issue',
  'error',
  'problem',
  'wrong',
  'failed',
  'help',
  'please',
  'check',
  'link',
]);

const MEDIA_ESCALATION_RE =
  /(?:ပြေစာ|slip|screenshot|ကွိုင်|coin|ဖြည့်|လွှဲ|ငွေ|ထုတ်|ဘေ|bill|ဆု|prize|error|အမှား|install|apk|otp|login|မဝင်|မရ|မပေါ်|kpay|kbz|wave|aya|pay|top[\s-]*up|deposit|withdraw)/i;

const SAFETY_OR_HUMAN_PATTERNS: Array<{ reason: string; pattern: RegExp }> = [
  {
    reason: 'underage_or_gambling_harm',
    pattern:
      /(?:၁၈\s*နှစ်\s*အောက်|under\s*18|underage|(?<![0-9\u1040-\u1049])(?:1[0-7]|၁[၀-၇])\s*နှစ်|လောင်းကစား.*(?:စွဲ|အခက်အခဲ|ရှုံး|အကြွေး|ပျက်)|gambling\s*addict|self[\s-]*harm|suicide|သတ်သေ)/i,
  },
  {
    reason: 'explicit_human_request',
    pattern:
      /(?:\badmin\b|အက်မင်|အဒမင်|လူနဲ့\s*ပြော|လူနှင့်\s*ပြော|လူဆီ\s*လွှဲ|\bhuman\b|\bagent\b|staff\s*နဲ့|တာဝန်ရှိသူ)/i,
  },
  {
    reason: 'angry_or_complaint',
    pattern: /(?:\bscam\b|လူလိမ်|လိမ်နေ|စိတ်ပျက်|တိုင်မယ်|စောက်|မိုက်ရိုင်း)/i,
  },
];

const ACCOUNT_ESCALATION_PATTERNS: Array<{ reason: string; pattern: RegExp }> = [
  {
    reason: 'payment_or_prize_pending',
    pattern:
      /(?:(?:(?<![A-Za-z])coins?(?![A-Za-z])|ကွိုင်|ငွေ|ဘေ|ဖုန်းဘေ|(?<![A-Za-z])bills?(?![A-Za-z])|ဆု|(?<![A-Za-z])prizes?(?![A-Za-z])|(?<![A-Za-z])diamonds?(?![A-Za-z])|ဂျာစီ|(?<![A-Za-z])withdraw(?![A-Za-z])|ထုတ်|ဖြည့်|(?<![A-Za-z])top[\s-]*up(?![A-Za-z])|(?<![A-Za-z])deposit(?![A-Za-z])).*(?:မဝင်|(?:ဝင်|ရောက်)(?:ပြီလား|သေးလား)|(?<![A-Za-z])pending(?![A-Za-z])|ကြာနေ|ကြာပြီ|ကြာသွား|မရောက်|မရ|စစ်ပေး|ပြေစာ|(?<![A-Za-z])slips?(?![A-Za-z]))|(?:မဝင်|(?:ဝင်|ရောက်)(?:ပြီလား|သေးလား)|(?<![A-Za-z])pending(?![A-Za-z])|မရောက်|ပြေစာ|(?<![A-Za-z])slips?(?![A-Za-z])).*(?:(?<![A-Za-z])coins?(?![A-Za-z])|ကွိုင်|ငွေ|ဘေ|ဖုန်းဘေ|(?<![A-Za-z])bills?(?![A-Za-z])|ဆု|(?<![A-Za-z])prizes?(?![A-Za-z])|(?<![A-Za-z])withdraw(?![A-Za-z])|ထုတ်|ဖြည့်))/i,
  },
  {
    reason: 'wrong_or_double_transfer',
    pattern:
      /(?:မှားလွှဲ|လွှဲမှား|၂\s*ခါ\s*လွှဲ|နှစ်ခါ\s*လွှဲ|double\s*transfer|wrong\s*(?:transfer|account)|အကောင့်\s*မှား|နံပါတ်\s*မှား)/i,
  },
  {
    reason: 'missing_premium_rank_or_app_error',
    pattern:
      /(?:(?:(?<![A-Za-z])premium(?![A-Za-z])|(?<!\d\s*|\d:\d{2}\s*)(?<![A-Za-z])pm(?![A-Za-z])).*(?:ပျောက်|မရ|မပေါ်|မဝင်|ပြုတ်|error)|(?:အမှတ်|အဆင့်|points?|rank).*(?:မှား|မတက်|ပျောက်|လျော့|wrong)|(?:ပွဲ\s*မပေါ်|app\s*error|error\s*တက်|crash|ဝင်မရ))/i,
  },
  {
    reason: 'otp_or_contact_change',
    pattern:
      /(?:otp.*(?:မရ|မလာ|မဝင်|ကြာ|fail|error)|(?:မရ|မလာ|မဝင်).*otp|(?:ဖုန်း|phone|နံပါတ်|email|gmail|အီးမေး).*(?:ပြောင်း|change|update)|(?:အကောင့်|account).*(?:ပိတ်|လော့|lock|ban|block|hack))/i,
  },
];

const PAID_DFS_QUERY_RE =
  /(?:dfs|နေ့စဉ်|ဒီနေ့|today|contest|ပြိုင်ပွဲ|ဝင်ကြေး|entry|ဆု|prize|ပွဲစဉ်|fixture|ဘယ်နှစ်ပွဲ|အခမဲ့)/i;

const BXB_RE = /(?:\bbxb\b|မြန်မာကြေး|မောင်း\s*promo)/i;
const H2H_RE = /(?:\bh2h\b|ခေါင်းချင်းဆိုင်)/i;
const WEEKLY_OR_FANTAXI_RE =
  /(?:fantaxi|ဖန်တစီ|အပတ်စဉ်|ရာသီကုန်|weekly|\bepl\b|\bucl\b|\bfpl\b|ပရီးမီးယားလိဂ်|ချန်ပီယံလိဂ်|game\s*week|\bgw\s*\d*\b|2x\s*booster|underdog|ကြယ်တာရာပြိုင်ပွဲ)/i;
const DFS_ONLY_MENTION_RE = /(?:dfs|နေ့စဉ်)/i;
const STRICT_WEEKLY_RE =
  /(?:fantaxi|ဖန်တစီ|အပတ်စဉ်|ရာသီကုန်|weekly|\bfpl\b|game\s*week|\bgw\s*\d*\b)/i;

function applySecretRedaction(text: string): {
  sanitized: string;
  hadSecret: boolean;
  secrets: string[];
} {
  if (!text) {
    return { sanitized: '', hadSecret: false, secrets: [] };
  }

  let hadSecret = false;
  const secrets: string[] = [];
  let sanitized = text.replace(PASSWORD_ASSIGN_RE, (full, prefix: string, token: string) => {
    if (SAFE_PASSWORD_WORDS.has(token.toLowerCase())) {
      return full;
    }
    hadSecret = true;
    secrets.push(token);
    return `${prefix}[REDACTED]`;
  });

  sanitized = sanitized.replace(
    PASSWORD_SPACE_TOKEN_RE,
    (full, prefix: string, token: string, offset: number, source: string) => {
      if (
        /^[\d\u1040-\u1049]+$/.test(token) &&
        /^[\s-][\d\u1040-\u1049]/.test(source.slice(offset + full.length))
      ) {
        return full;
      }
      hadSecret = true;
      secrets.push(token);
      return `${prefix}[REDACTED]`;
    },
  );

  sanitized = sanitized.replace(KEYWORD_THEN_CODE_RE, (_m, prefix: string, token: string) => {
    hadSecret = true;
    secrets.push(token);
    return `${prefix}[REDACTED]`;
  });

  sanitized = sanitized.replace(CODE_THEN_KEYWORD_RE, (_m, token: string, suffix: string) => {
    hadSecret = true;
    secrets.push(token);
    return `[REDACTED]${suffix}`;
  });

  return { sanitized, hadSecret, secrets };
}

/**
 * Masks unsolicited OTP, PIN, and password tokens before logging or forwarding to an LLM.
 */
export function redactSensitiveTokens(text: string): { sanitized: string; hadSecret: boolean } {
  const { sanitized, hadSecret } = applySecretRedaction(text);
  return { sanitized, hadSecret };
}

/**
 * Extracts raw OTP, PIN, and password tokens detected by the same redaction rules.
 */
export function extractSecretTokens(text: string): string[] {
  return applySecretRedaction(text).secrets;
}

function matchPatternReason(
  text: string,
  rules: Array<{ reason: string; pattern: RegExp }>,
): string | null {
  for (const rule of rules) {
    if (rule.pattern.test(text)) {
      return rule.reason;
    }
  }
  return null;
}

function attachSecretWarning(decision: PreGuardDecision): PreGuardDecision {
  if (!decision.hadSecret || decision.type === 'direct_reply') {
    return decision;
  }
  return {
    ...decision,
    reply: decision.reply ? `${SECRET_SAFETY_REMINDER}\n${decision.reply}` : SECRET_SAFETY_REMINDER,
  };
}

/**
 * Applies deterministic KB safety, media, escalation, and v1 out-of-scope rules
 * before invoking the Gemini LLM.
 */
export function runPreGuard(
  msg: InboundMessage,
  session: SessionRecord,
  dfs: DfsLiveSnapshot | null,
): PreGuardDecision {
  const textRedaction = redactSensitiveTokens(msg.text ?? '');
  const captionRedaction = redactSensitiveTokens(msg.caption ?? '');
  const hadSecret = textRedaction.hadSecret || captionRedaction.hadSecret;
  const sanitizedText = [textRedaction.sanitized, captionRedaction.sanitized]
    .map((part) => part.trim())
    .filter((part) => part.length > 0)
    .join('\n');

  if (msg.contentType === 'text' && /^\/start(?:\s|$)/i.test((msg.text ?? '').trim())) {
    return {
      type: 'direct_reply',
      reply: START_GREETING,
      suggestedActions: hadSecret ? undefined : ['download_android', 'open_dfs_web'],
      sanitizedText,
      hadSecret,
    };
  }

  if (msg.contentType === 'voice' || msg.contentType === 'other') {
    return {
      type: 'direct_reply',
      reply: VOICE_OR_OTHER_REPLY,
      sanitizedText,
      hadSecret,
    };
  }

  if (msg.contentType === 'photo' || msg.contentType === 'document') {
    const safetyReason = matchPatternReason(sanitizedText, SAFETY_OR_HUMAN_PATTERNS);
    if (safetyReason) {
      return attachSecretWarning({
        type: 'escalate',
        intakeKind: 'safety_or_human',
        escalationReason: safetyReason,
        forwardMedia: true,
        sanitizedText,
        hadSecret,
      });
    }

    const accountReason = matchPatternReason(sanitizedText, ACCOUNT_ESCALATION_PATTERNS);
    if (accountReason) {
      return attachSecretWarning({
        type: 'escalate',
        intakeKind: 'account',
        escalationReason: accountReason,
        forwardMedia: true,
        sanitizedText,
        hadSecret,
      });
    }

    if (MEDIA_ESCALATION_RE.test(sanitizedText) || session.mode !== 'BOT') {
      return attachSecretWarning({
        type: 'escalate',
        intakeKind: 'account',
        escalationReason: 'media_receipt_or_error',
        forwardMedia: true,
        sanitizedText,
        hadSecret,
      });
    }

    return {
      type: 'direct_reply',
      reply: PLAIN_PHOTO_REPLY,
      sanitizedText,
      hadSecret,
    };
  }

  const safetyReason = matchPatternReason(sanitizedText, SAFETY_OR_HUMAN_PATTERNS);
  if (safetyReason) {
    return attachSecretWarning({
      type: 'escalate',
      intakeKind: 'safety_or_human',
      escalationReason: safetyReason,
      sanitizedText,
      hadSecret,
    });
  }

  const accountReason = matchPatternReason(sanitizedText, ACCOUNT_ESCALATION_PATTERNS);
  if (accountReason) {
    return attachSecretWarning({
      type: 'escalate',
      intakeKind: 'account',
      escalationReason: accountReason,
      sanitizedText,
      hadSecret,
    });
  }

  if (BXB_RE.test(sanitizedText)) {
    return {
      type: 'direct_reply',
      reply: BXB_DEFLECTION,
      sanitizedText,
      hadSecret,
    };
  }

  if (H2H_RE.test(sanitizedText)) {
    return {
      type: 'direct_reply',
      reply: H2H_DEFLECTION,
      sanitizedText,
      hadSecret,
    };
  }

  if (
    WEEKLY_OR_FANTAXI_RE.test(sanitizedText) &&
    (!DFS_ONLY_MENTION_RE.test(sanitizedText) || STRICT_WEEKLY_RE.test(sanitizedText))
  ) {
    return {
      type: 'direct_reply',
      reply: OUT_OF_SCOPE_DEFLECTION,
      sanitizedText,
      hadSecret,
    };
  }

  if (dfs?.isPaidContest && PAID_DFS_QUERY_RE.test(sanitizedText)) {
    return attachSecretWarning({
      type: 'escalate',
      intakeKind: 'safety_or_human',
      escalationReason: 'paid_dfs_contest',
      sanitizedText,
      hadSecret,
    });
  }

  return attachSecretWarning({
    type: 'needs_llm',
    sanitizedText,
    hadSecret,
  });
}
