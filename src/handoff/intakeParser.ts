import type { ChannelType, InboundMessage } from '../channels/types.js';
import { redactSensitiveTokens } from '../engine/preGuard.js';
import type { HandoffIntakePatch, SessionRecord } from '../state/sessionRepo.js';

export const MAX_TOPIC_TITLE_LEN = 128;
export const MAX_CARD_LEN = 3800;

const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/;
const MYANMAR_PHONE_ASCII_RE = /(?:\+?95[-\s]*9|09)[-\s]?(?:\d[-\s]?){7,9}/;
const MYANMAR_PHONE_MY_RE = /၀၉[-\s]?(?:[၀-၉][-\s]?){7,9}/;
const TIME_RELATIVE_RE =
  /(?:(?:^|(?<=[\s,;|]))(?:(?:ဒီ|မနေ့|ယနေ့)?(?:မနက်|နေ့လယ်|ညနေ|ည(?=\s|ပိုင်း|ဘက်|က|မှာ|တုန်းက|\d|[\u1040-\u1049]|$))|မနေ့က|ဒီနေ့|ယနေ့|အခု|ခုနက)|\b(?:yesterday|today|this\s+morning|tonight)\b)[^\n,;|]{0,20}/i;
const TIME_CLOCK_RE = /\b\d{1,2}:\d{2}\s*(?:am|pm)?\b|\b\d{1,2}\s*(?:am|pm)\b/i;
const TIME_MY_DURATION_RE = /[\d၀-၉]+\s*(?:နာရီ|မိနစ်)(?:\s*(?:လောက်|အကြာ|က))?/;
const LABELED_NAME_RE =
  /(?:(?:(?<![A-Za-z])(?:bff\s*(?:name|နာမည်)|acc(?:ount)?\s*name|username|name)|နာမည်|အမည်)(?:\s*[:=]\s*|\s+(?:is|က)\s+|\s*-\s*|\s+)|(?<![A-Za-z])(?:bff|acc(?:ount)?)(?:\s*[:=]\s*|\s+(?:is|က)\s+|\s*-\s*))([A-Za-z0-9_.\u1000-\u109F]{2,30})/i;
const NUMERIC_OR_PHONE_RE = /^[\d\u1040-\u1049_.-]+$/;
const STANDALONE_USERNAME_RE = /^[A-Za-z][A-Za-z0-9_.]{2,24}$/;
const ACTION_RE =
  /(?:ကွိုင်|coin|ငွေ|ဖြည့်|deposit|top[\s-]*up|ထုတ်|withdraw|ဘေ|ဖုန်းဘေ|bill|ဆု|prize|လွှဲ|transfer|otp|login|premium|rank|point|အမှတ်|အဆင့်|error|install|apk|ပြေစာ|slip)/i;

const NAME_STOPWORDS = new Set([
  'help',
  'error',
  'locked',
  'issue',
  'problem',
  'check',
  'မဝင်လို့',
  'မှာ',
  'ကို',
  'က',
  'deposit',
  'withdraw',
  'coin',
  'coins',
  'star',
  'stars',
  'bill',
  'prize',
  'pending',
  'slip',
  'screenshot',
  'admin',
  'hello',
  'hi',
  'ok',
  'yes',
  'no',
  'thanks',
  'kpay',
  'kbzpay',
  'wave',
  'wavepay',
  'today',
  'yesterday',
]);

export type MissingField = {
  key: 'bff_name' | 'contact' | 'action' | 'time';
  label: string;
};

/**
 * Redacts OTP/PIN/password patterns and trims whitespace.
 */
export function safeRedact(text: string | null | undefined): string {
  if (!text) return '';
  return redactSensitiveTokens(text).sanitized.trim();
}

/**
 * Redacts and strips replacement tokens from optional structured intake fields.
 */
export function normalizeIntakeField(value: string | null | undefined): string | null {
  if (!value) return null;
  const cleaned = safeRedact(value).replace(/\[REDACTED\]/g, '').trim();
  return cleaned.length > 0 ? cleaned : null;
}

/**
 * Truncates text at Unicode code-point boundaries so UTF-16 surrogate pairs are never split.
 */
export function truncateText(text: string, maxLen: number): string {
  if (text.length <= maxLen) return text;
  if (maxLen <= 1) return text.length === 0 ? '' : '…'.slice(0, maxLen);
  let result = '';
  for (const ch of text) {
    if (result.length + ch.length > maxLen - 1) {
      break;
    }
    result += ch;
  }
  return `${result}…`;
}

/**
 * Formats a channel-prefixed admin forum topic title bounded to Telegram's 128-char limit.
 */
export function formatTopicTitle(
  channel: ChannelType,
  firstName: string | null | undefined,
  externalUserId: string,
): string {
  const prefix = channel === 'telegram' ? 'TG' : 'FB';
  const cleanName = (firstName ?? 'User').replace(/\s+/g, ' ').trim() || 'User';
  const suffix = ` | #${externalUserId}`;
  const head = `[${prefix}] `;
  const maxNameLen = Math.max(1, MAX_TOPIC_TITLE_LEN - head.length - suffix.length);
  const clippedName = truncateText(cleanName, maxNameLen);
  return truncateText(`${head}${clippedName}${suffix}`, MAX_TOPIC_TITLE_LEN);
}

/**
 * Returns which of the 4 account handoff fields are still missing on the session.
 */
export function getMissingFields(session: SessionRecord): MissingField[] {
  const missing: MissingField[] = [];
  if (!session.handoff_bff_name) {
    missing.push({ key: 'bff_name', label: 'BFF နာမည်' });
  }
  if (!session.handoff_contact) {
    missing.push({ key: 'contact', label: 'ဖုန်းနံပါတ် သို့မဟုတ် Email' });
  }
  if (!session.handoff_action) {
    missing.push({ key: 'action', label: 'ဘာလုပ်ခဲ့လဲ (ဥပမာ Coin ဖြည့်/ထုတ်/Error)' });
  }
  if (!session.handoff_time) {
    missing.push({ key: 'time', label: 'ဘယ်အချိန်က ဖြစ်တာလဲ' });
  }
  return missing;
}

/**
 * Builds the Burmese follow-up prompt requesting only missing account handoff fields.
 */
export function buildIntakePrompt(missing: MissingField[]): string {
  const fields = missing.map((f) => f.label).join('၊ ');
  return [
    'အက်မင်အဖွဲ့ဆီ ချက်ချင်း လွှဲပေးထားပါတယ် — အတတ်နိုင်ဆုံး မြန်မြန် စစ်ပေးနိုင်အောင် အောက်ကအချက်လေးတွေ ပို့ပေးပါ သူငယ်ချင်း:',
    `- ${fields}`,
    'လုံခြုံရေးအတွက် OTP/PIN/Password မပို့ပါနဲ့နော်။',
  ].join('\n');
}

/**
 * Checks whether any field in a handoff intake patch is populated.
 */
export function hasPatchValues(patch: HandoffIntakePatch): boolean {
  return Boolean(patch.bff_name || patch.contact || patch.action || patch.time);
}

/**
 * Extracts missing BFF name, phone/email contact, action, and timestamp heuristically from user text.
 */
export function extractHandoffPatch(
  sanitizedText: string,
  existing: SessionRecord,
): HandoffIntakePatch {
  const clean = safeRedact(sanitizedText).replace(/\[REDACTED\]/g, ' ').trim();
  if (!clean) {
    return {};
  }

  const patch: HandoffIntakePatch = {};

  if (!existing.handoff_contact) {
    const emailMatch = clean.match(EMAIL_RE);
    const asciiPhoneMatch = clean.match(MYANMAR_PHONE_ASCII_RE);
    const myPhoneMatch = clean.match(MYANMAR_PHONE_MY_RE);
    const rawContact = emailMatch?.[0] ?? asciiPhoneMatch?.[0] ?? myPhoneMatch?.[0];
    if (rawContact) {
      patch.contact = rawContact.trim();
    }
  }

  if (!existing.handoff_time) {
    const timeMatch =
      clean.match(TIME_RELATIVE_RE) ??
      clean.match(TIME_CLOCK_RE) ??
      clean.match(TIME_MY_DURATION_RE);
    if (timeMatch?.[0]) {
      patch.time = timeMatch[0].trim();
    }
  }

  if (!existing.handoff_bff_name) {
    const labeled = clean.match(LABELED_NAME_RE);
    const labeledCandidate = labeled?.[1]?.trim();
    if (
      labeledCandidate &&
      !NUMERIC_OR_PHONE_RE.test(labeledCandidate) &&
      !NAME_STOPWORDS.has(labeledCandidate.toLowerCase()) &&
      !ACTION_RE.test(labeledCandidate)
    ) {
      patch.bff_name = labeledCandidate;
    } else if (
      STANDALONE_USERNAME_RE.test(clean) &&
      !NAME_STOPWORDS.has(clean.toLowerCase())
    ) {
      patch.bff_name = clean;
    }
  }

  if (!existing.handoff_action && ACTION_RE.test(clean)) {
    patch.action = clean.slice(0, 120);
  }

  return patch;
}

/**
 * Renders the 4-field handoff intake summary for Admin Group forum topics.
 */
export function formatHandoffSummary(session: SessionRecord): string {
  return [
    `BFF Name: ${safeRedact(session.handoff_bff_name) || '—'}`,
    `Contact: ${safeRedact(session.handoff_contact) || '—'}`,
    `Action: ${safeRedact(session.handoff_action) || '—'}`,
    `Time: ${safeRedact(session.handoff_time) || '—'}`,
  ].join('\n');
}

/**
 * Formats the pinned summary card posted when opening a new support ticket forum topic.
 */
export function buildTicketCard(
  session: SessionRecord,
  msg: InboundMessage,
  reason: string,
  intakeKind: 'account' | 'safety_or_human',
  redactedLatest: string,
  history: Array<{ role: string; text_sanitized: string }>,
): string {
  const displayName = msg.firstName ?? session.first_name ?? 'User';
  const username = msg.username ?? session.username;
  const userTag = username ? `@${username} | ` : '';
  const latestLine = redactedLatest || `[${msg.contentType}]`;
  const historyLines = history
    .slice(-6)
    .map((m) => `${m.role.toUpperCase()}: ${safeRedact(m.text_sanitized) || '[empty]'}`);

  const lines = [
    `🎫 Support Ticket (${reason})`,
    `User: ${displayName} (${userTag}${msg.channel.toUpperCase()} #${msg.externalUserId})`,
    `Intake: ${intakeKind}`,
    '',
    'Handoff Info:',
    formatHandoffSummary(session),
    '',
    `Latest: ${latestLine}`,
  ];

  if (historyLines.length > 0) {
    lines.push('', 'Recent History:', ...historyLines);
  }

  return truncateText(lines.join('\n'), MAX_CARD_LEN);
}
