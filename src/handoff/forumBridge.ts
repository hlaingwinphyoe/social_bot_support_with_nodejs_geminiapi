import type { ChannelAdapter, ChannelType, InboundMessage } from '../channels/types.js';
import type { EscalationRequest, ForumBridgePort } from '../engine/pipeline.js';
import { redactSensitiveTokens } from '../engine/preGuard.js';
import type {
  HandoffIntakePatch,
  HandoffSessionStore,
  SessionRecord,
} from '../state/sessionRepo.js';
import {
  buildIntakePrompt,
  buildTicketCard,
  extractHandoffPatch,
  formatHandoffSummary,
  formatTopicTitle,
  getMissingFields,
  hasPatchValues,
  normalizeIntakeField,
  safeRedact,
  truncateText,
} from './intakeParser.js';

export { buildIntakePrompt };

const MAX_HANDOFF_PROMPTS = 2;
const MAX_TOPIC_TEXT_LEN = 4000;

export const HANDOFF_CONFIRMED_REPLY =
  'အက်မင်အဖွဲ့ဆီ အကြောင်းကြားပေးပြီးပါပြီ သူငယ်ချင်း။ အက်မင်က ဒီ chat ထဲမှာပဲ အတတ်နိုင်ဆုံး မြန်မြန် ပြန်ဖြေပေးပါမယ်။';
const TICKET_RESOLVED_REPLY =
  'ဒီကိစ္စကို ဖြေရှင်းပြီးပါပြီ သူငယ်ချင်း။ နောက်ထပ် မေးစရာရှိရင် လုံးလုံးကို အချိန်မရွေး မေးနိုင်ပါတယ်။';

const NOTE_COMMAND_RE = /^\/note(?:\s|$)/i;
const RESOLVE_COMMAND_RE = /^\/resolve(?:\s|$)/i;

function isMedia(msg: InboundMessage): boolean {
  return msg.contentType === 'photo' || msg.contentType === 'document';
}

/**
 * Bridges escalated multi-channel user sessions with Telegram Admin Group forum topics.
 * Implements ForumBridgePort for MessagePipeline and routes admin replies/commands back to users.
 */
export class ForumBridge implements ForumBridgePort {
  constructor(
    private readonly repo: HandoffSessionStore,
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
      bff_name: normalizeIntakeField(extractedInfo?.bff_name),
      contact: normalizeIntakeField(extractedInfo?.contact),
      action: normalizeIntakeField(extractedInfo?.action_summary),
      time: normalizeIntakeField(extractedInfo?.occurred_at),
    };
    if (hasPatchValues(extractedPatch)) {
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
      await this.sendSafeTopicText(
        adapter,
        topicId,
        buildTicketCard(latest, msg, reason, intakeKind, redactedText, history),
      );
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
      await this.enterHumanHandoff(msg.channel, msg.externalUserId, topicId, reason, adapter);
      return;
    }

    const missing = getMissingFields(postRelaySession);
    if (missing.length === 0 || postRelaySession.handoff_prompt_count >= MAX_HANDOFF_PROMPTS) {
      await this.enterHumanHandoff(msg.channel, msg.externalUserId, topicId, reason, adapter);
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
      await this.enterHumanHandoff(
        msg.channel,
        msg.externalUserId,
        topicId,
        reason,
        adapter,
        `Handoff Ready:\n${formatHandoffSummary(updated)}`,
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
    await this.relayUserMessageToTopic(topicId, msg, adapter, safeRedact(sanitizedText), hadSecret);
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
      await this.closeResolvedTicket(topicId, adminName, ticket.channel, ticket.external_user_id, adapter);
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

  private async enterHumanHandoff(
    channel: ChannelType,
    externalUserId: string,
    topicId: number,
    reason: string,
    adapter: ChannelAdapter,
    topicNotice?: string,
  ): Promise<void> {
    await this.repo.updateMode(channel, externalUserId, 'HUMAN_HANDOFF', topicId, reason);
    if (topicNotice) {
      await this.sendSafeTopicText(adapter, topicId, topicNotice);
      const stillOpen = await this.repo.getOpenTicketByTopic(topicId);
      if (!stillOpen) {
        return;
      }
    }
    await this.sendAndRecordBotText(channel, externalUserId, adapter, HANDOFF_CONFIRMED_REPLY);
  }

  private async closeResolvedTicket(
    topicId: number,
    adminName: string,
    channel: ChannelType,
    externalUserId: string,
    adapter: ChannelAdapter,
  ): Promise<void> {
    await this.repo.resolveTicketByTopic(topicId, adminName);
    try {
      await adapter.closeForumTopic(topicId);
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      console.warn(`[ForumBridge] closeForumTopic(${topicId}) failed: ${detail}`);
    }
    await this.sendAndRecordBotText(channel, externalUserId, adapter, TICKET_RESOLVED_REPLY);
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
