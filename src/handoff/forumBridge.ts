import type { ChannelAdapter, ChannelType, InboundMessage } from '../channels/types.js';
import type { EscalationRequest, ForumBridgePort } from '../engine/pipeline.js';
import { redactSensitiveTokens } from '../engine/preGuard.js';
import type { HandoffIntakePatch, SessionRecord, SessionRepo } from '../state/sessionRepo.js';

const MAX_HANDOFF_PROMPTS = 2;
const MAX_TOPIC_TITLE_LEN = 128;
const MAX_CARD_LEN = 3800;
const MAX_TOPIC_TEXT_LEN = 4000;

export const HANDOFF_CONFIRMED_REPLY =
  'အက်မင်အဖွဲ့ဆီ အကြောင်းကြားပေးပြီးပါပြီ သူငယ်ချင်း။ အက်မင်က ဒီ chat ထဲမှာပဲ အတတ်နိုင်ဆုံး မြန်မြန် ပြန်ဖြေပေးပါမယ်။';
const TICKET_RESOLVED_REPLY =
  'ဒီကိစ္စကို ဖြေရှင်းပြီးပါပြီ သူငယ်ချင်း။ နောက်ထပ် မေးစရာရှိရင် လုံးလုံးကို အချိန်မရွေး မေးနိုင်ပါတယ်။';

const NOTE_COMMAND_RE = /^\/note(?:\s|$)/i;
const RESOLVE_COMMAND_RE = /^\/resolve(?:\s|$)/i;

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

type MissingField = {
  key: 'bff_name' | 'contact' | 'action' | 'time';
  label: string;
};

function safeRedact(text: string | null | undefined): string {
  if (!text) return '';
  return redactSensitiveTokens(text).sanitized.trim();
}

function normalizeField(value: string | null | undefined): string | null {
  if (!value) return null;
  const cleaned = safeRedact(value).replace(/\[REDACTED\]/g, '').trim();
  return cleaned.length > 0 ? cleaned : null;
}

function truncateText(text: string, maxLen: number): string {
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

function formatTopicTitle(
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

function isMedia(msg: InboundMessage): boolean {
  return msg.contentType === 'photo' || msg.contentType === 'document';
}

function getMissingFields(session: SessionRecord): MissingField[] {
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

export function buildIntakePrompt(missing: MissingField[]): string {
  const fields = missing.map((f) => f.label).join('၊ ');
  return [
    'အက်မင်အဖွဲ့ဆီ ချက်ချင်း လွှဲပေးထားပါတယ် — အတတ်နိုင်ဆုံး မြန်မြန် စစ်ပေးနိုင်အောင် အောက်ကအချက်လေးတွေ ပို့ပေးပါ သူငယ်ချင်း:',
    `- ${fields}`,
    'လုံခြုံရေးအတွက် OTP/PIN/Password မပို့ပါနဲ့နော်။',
  ].join('\n');
}

function extractHandoffPatch(sanitizedText: string, existing: SessionRecord): HandoffIntakePatch {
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

function formatHandoffSummary(session: SessionRecord): string {
  return [
    `BFF Name: ${safeRedact(session.handoff_bff_name) || '—'}`,
    `Contact: ${safeRedact(session.handoff_contact) || '—'}`,
    `Action: ${safeRedact(session.handoff_action) || '—'}`,
    `Time: ${safeRedact(session.handoff_time) || '—'}`,
  ].join('\n');
}

function buildTicketCard(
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

  const card = lines.join('\n');
  return truncateText(card, MAX_CARD_LEN);
}

/**
 * Bridges escalated multi-channel user sessions with the Telegram Admin Group forum topics.
 * Implements ForumBridgePort for MessagePipeline and routes admin replies/commands back to users.
 */
export class ForumBridge implements ForumBridgePort {
  constructor(
    private readonly repo: SessionRepo,
    private readonly adminGroupId: number,
  ) {}

  /**
   * Creates or reuses the user's forum topic, posts a redacted summary card, forwards media,
   * and either collects missing 4-field account intake or enters HUMAN_HANDOFF immediately.
   */
  async escalate(params: EscalationRequest): Promise<void> {
    const {
      msg,
      adapter,
      session,
      reason,
      intakeKind,
      sanitizedText,
      hadSecret,
      extractedInfo,
      forwardMedia,
    } = params;

    const redactedText = safeRedact(sanitizedText);
    const extractedPatch: HandoffIntakePatch = {
      bff_name: normalizeField(extractedInfo?.bff_name),
      contact: normalizeField(extractedInfo?.contact),
      action: normalizeField(extractedInfo?.action_summary),
      time: normalizeField(extractedInfo?.occurred_at),
    };
    if (
      extractedPatch.bff_name ||
      extractedPatch.contact ||
      extractedPatch.action ||
      extractedPatch.time
    ) {
      await this.repo.mergeHandoffInfo(msg.channel, msg.externalUserId, extractedPatch);
    }

    let latest = await this.refreshSession(msg, session);

    if (intakeKind === 'account') {
      const heuristicPatch = extractHandoffPatch(redactedText, latest);
      if (hasPatchValues(heuristicPatch)) {
        await this.repo.mergeHandoffInfo(msg.channel, msg.externalUserId, heuristicPatch);
        latest = await this.refreshSession(msg, latest);
      }
    }

    const { topicId, created } = await this.ensureTopic(latest, msg, adapter, reason);
    const history = await this.repo.getRecentMessages(msg.channel, msg.externalUserId, 6);

    if (created) {
      const card = buildTicketCard(latest, msg, reason, intakeKind, redactedText, history);
      await this.sendSafeTopicText(adapter, topicId, card);
    } else if (redactedText) {
      await this.sendSafeTopicText(adapter, topicId, `Update (${reason}): ${redactedText}`);
    }

    if (forwardMedia || isMedia(msg)) {
      await this.relayMediaToTopic(topicId, msg, adapter, redactedText, hadSecret, false);
    }

    const openTicket = await this.repo.getOpenTicketByTopic(topicId);
    const postRelaySession = await this.refreshSession(msg, latest);
    if (!openTicket || postRelaySession.mode === 'HUMAN_HANDOFF') {
      return;
    }

    if (intakeKind === 'safety_or_human') {
      await this.repo.updateMode(msg.channel, msg.externalUserId, 'HUMAN_HANDOFF', topicId, reason);
      await this.sendAndRecordBotText(
        msg.channel,
        msg.externalUserId,
        adapter,
        HANDOFF_CONFIRMED_REPLY,
      );
      return;
    }

    const missing = getMissingFields(postRelaySession);
    if (missing.length === 0 || postRelaySession.handoff_prompt_count >= MAX_HANDOFF_PROMPTS) {
      await this.repo.updateMode(msg.channel, msg.externalUserId, 'HUMAN_HANDOFF', topicId, reason);
      await this.sendAndRecordBotText(
        msg.channel,
        msg.externalUserId,
        adapter,
        HANDOFF_CONFIRMED_REPLY,
      );
      return;
    }

    await this.repo.updateMode(msg.channel, msg.externalUserId, 'COLLECTING_HANDOFF', topicId, reason);
    await this.sendAndRecordBotText(
      msg.channel,
      msg.externalUserId,
      adapter,
      buildIntakePrompt(missing),
    );
  }

  /**
   * Handles user follow-up replies while in COLLECTING_HANDOFF: forwards media immediately,
   * extracts any missing intake fields, and transitions to HUMAN_HANDOFF once complete or after 2 turns.
   */
  async handleCollectingReply(
    msg: InboundMessage,
    adapter: ChannelAdapter,
    session: SessionRecord,
    sanitizedText: string,
    hadSecret: boolean,
  ): Promise<void> {
    const reason = session.escalation_reason ?? 'handoff_intake';
    const { topicId } = await this.ensureTopic(session, msg, adapter, reason);
    const redactedText = safeRedact(sanitizedText);

    const patch = extractHandoffPatch(redactedText, session);
    if (hasPatchValues(patch)) {
      await this.repo.mergeHandoffInfo(msg.channel, msg.externalUserId, patch);
    }

    await this.relayUserMessageToTopic(topicId, msg, adapter, redactedText, hadSecret);

    const afterRelay = await this.refreshSession(msg, session);
    if (afterRelay.mode !== 'COLLECTING_HANDOFF') {
      return;
    }

    const promptCount = await this.repo.incrementHandoffPromptCount(msg.channel, msg.externalUserId);
    const updated = await this.refreshSession(msg, afterRelay);
    const missing = getMissingFields(updated);

    if (missing.length === 0 || promptCount >= MAX_HANDOFF_PROMPTS) {
      await this.repo.updateMode(msg.channel, msg.externalUserId, 'HUMAN_HANDOFF', topicId, reason);
      await this.sendSafeTopicText(
        adapter,
        topicId,
        `Handoff Ready:\n${formatHandoffSummary(updated)}`,
      );
      await this.sendAndRecordBotText(
        msg.channel,
        msg.externalUserId,
        adapter,
        HANDOFF_CONFIRMED_REPLY,
      );
      return;
    }

    if (updated.mode !== 'COLLECTING_HANDOFF' || updated.active_topic_id !== topicId) {
      await this.repo.updateMode(msg.channel, msg.externalUserId, 'COLLECTING_HANDOFF', topicId, reason);
    }
    await this.sendAndRecordBotText(
      msg.channel,
      msg.externalUserId,
      adapter,
      buildIntakePrompt(missing),
    );
  }

  /**
   * Relays subsequent user messages into the active admin forum topic while in HUMAN_HANDOFF.
   */
  async forwardUserMessage(
    msg: InboundMessage,
    adapter: ChannelAdapter,
    session: SessionRecord,
    sanitizedText: string,
    hadSecret: boolean,
  ): Promise<void> {
    const reason = session.escalation_reason ?? 'human_handoff';
    const { topicId } = await this.ensureTopic(session, msg, adapter, reason);
    const redactedText = safeRedact(sanitizedText);
    await this.relayUserMessageToTopic(topicId, msg, adapter, redactedText, hadSecret);
  }

  /**
   * Handles admin messages inside a forum topic: ignores /note, closes ticket on /resolve,
   * and copies normal replies back to the ticket's originating channel adapter.
   */
  async handleAdminTopicMessage(
    topicId: number,
    adminName: string,
    messageId: string,
    text: string,
    adapterOrResolver: ChannelAdapter | ((channel: ChannelType) => ChannelAdapter),
  ): Promise<void> {
    const ticket = await this.repo.getOpenTicketByTopic(topicId);
    if (!ticket) {
      return;
    }

    const adapter =
      typeof adapterOrResolver === 'function' ? adapterOrResolver(ticket.channel) : adapterOrResolver;
    const trimmed = text.trim();

    if (NOTE_COMMAND_RE.test(trimmed)) {
      return;
    }

    if (RESOLVE_COMMAND_RE.test(trimmed)) {
      await this.repo.resolveTicketByTopic(topicId, adminName);
      try {
        await adapter.closeForumTopic(topicId);
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        console.warn(`[ForumBridge] closeForumTopic(${topicId}) failed: ${detail}`);
      }
      await this.sendAndRecordBotText(
        ticket.channel,
        ticket.external_user_id,
        adapter,
        TICKET_RESOLVED_REPLY,
      );
      return;
    }

    const session = await this.repo.getOrCreateSession(ticket.channel, ticket.external_user_id);
    if (session.mode !== 'HUMAN_HANDOFF') {
      await this.repo.updateMode(
        ticket.channel,
        ticket.external_user_id,
        'HUMAN_HANDOFF',
        topicId,
        session.escalation_reason ?? ticket.reason,
      );
    }

    await adapter.copyAdminMessageToUser(ticket.external_user_id, this.adminGroupId, messageId);
    const redactedAdminText = safeRedact(trimmed);
    await this.repo.appendMessage(
      ticket.channel,
      ticket.external_user_id,
      'admin',
      'text',
      redactedAdminText || '[media]',
      null,
    );
  }

  private async ensureTopic(
    session: SessionRecord,
    msg: InboundMessage,
    adapter: ChannelAdapter,
    reason: string,
  ): Promise<{ topicId: number; created: boolean }> {
    const openTicket = await this.repo.getOpenTicketByUser(msg.channel, msg.externalUserId);
    const existingTopicId = openTicket?.forum_topic_id ?? session.active_topic_id ?? null;
    if (existingTopicId !== null) {
      return { topicId: existingTopicId, created: false };
    }

    const title = formatTopicTitle(
      msg.channel,
      msg.firstName ?? session.first_name,
      msg.externalUserId,
    );
    const topicId = await adapter.createForumTopic(title);
    await this.repo.createTicket(msg.channel, msg.externalUserId, topicId, reason);
    return { topicId, created: true };
  }

  private async relayUserMessageToTopic(
    topicId: number,
    msg: InboundMessage,
    adapter: ChannelAdapter,
    redactedText: string,
    hadSecret: boolean,
  ): Promise<void> {
    if (isMedia(msg)) {
      await this.relayMediaToTopic(topicId, msg, adapter, redactedText, hadSecret, true);
      return;
    }

    await this.sendSafeTopicText(adapter, topicId, `User: ${redactedText || `[${msg.contentType}]`}`);
  }

  private async relayMediaToTopic(
    topicId: number,
    msg: InboundMessage,
    adapter: ChannelAdapter,
    redactedText: string,
    hadSecret: boolean,
    emitCaptionWhenForwarded: boolean,
  ): Promise<void> {
    const captionRedaction = redactSensitiveTokens(msg.caption ?? '');
    const needsSafeForward = hadSecret || captionRedaction.hadSecret;
    const sanitizedCaption = captionRedaction.sanitized.trim() || redactedText;

    if (needsSafeForward) {
      if (msg.mediaFileId) {
        await adapter.forwardMessageToTopic(topicId, msg.externalUserId, msg.messageId, {
          sanitizedCaption,
          mediaFileId: msg.mediaFileId,
          contentType: msg.contentType,
        });
        if (emitCaptionWhenForwarded && redactedText && redactedText !== sanitizedCaption) {
          await this.sendSafeTopicText(adapter, topicId, `User (${msg.contentType}): ${redactedText}`);
        }
      } else {
        const notice = sanitizedCaption || `[${msg.contentType} withheld: secret detected]`;
        await this.sendSafeTopicText(adapter, topicId, `User (${msg.contentType}): ${notice}`);
      }
      return;
    }

    await adapter.forwardMessageToTopic(topicId, msg.externalUserId, msg.messageId);
    if (emitCaptionWhenForwarded && redactedText) {
      await this.sendSafeTopicText(adapter, topicId, `User (${msg.contentType}): ${redactedText}`);
    }
  }

  private async sendSafeTopicText(
    adapter: ChannelAdapter,
    topicId: number,
    text: string,
  ): Promise<void> {
    await adapter.sendTopicText(topicId, truncateText(text, MAX_TOPIC_TEXT_LEN));
  }

  private async sendAndRecordBotText(
    channel: ChannelType,
    externalUserId: string,
    adapter: ChannelAdapter,
    text: string,
  ): Promise<void> {
    await adapter.sendText(externalUserId, text);
    await this.repo.appendMessage(channel, externalUserId, 'bot', 'text', text, null);
  }

  private async refreshSession(
    msg: InboundMessage,
    fallback: SessionRecord,
  ): Promise<SessionRecord> {
    return this.repo.getOrCreateSession(
      msg.channel,
      msg.externalUserId,
      msg.username ?? fallback.username,
      msg.firstName ?? fallback.first_name,
    );
  }
}

function hasPatchValues(patch: HandoffIntakePatch): boolean {
  return Boolean(patch.bff_name || patch.contact || patch.action || patch.time);
}
