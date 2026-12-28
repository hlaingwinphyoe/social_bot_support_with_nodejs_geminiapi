import type { ChannelAdapter, InboundMessage } from '../channels/types.js';
import type { DfsSync } from '../knowledge/dfsSync.js';
import type { KbLoader } from '../knowledge/kbLoader.js';
import type { SessionRecord, SessionRepo } from '../state/sessionRepo.js';
import type { GeminiResponder, KnownHandoffInfo } from './geminiResponder.js';
import { enforceLengthAndLines, runPostGuard } from './postGuard.js';
import {
  redactSensitiveTokens,
  runPreGuard,
  SECRET_SAFETY_REMINDER,
} from './preGuard.js';

export interface EscalationRequest {
  msg: InboundMessage;
  adapter: ChannelAdapter;
  session: SessionRecord;
  reason: string;
  intakeKind: 'account' | 'safety_or_human';
  sanitizedText: string;
  hadSecret: boolean;
  extractedInfo?: KnownHandoffInfo;
  forwardMedia?: boolean;
}

export interface ForumBridgePort {
  escalate(params: EscalationRequest): Promise<void>;
  handleCollectingReply(
    msg: InboundMessage,
    adapter: ChannelAdapter,
    session: SessionRecord,
    sanitizedText: string,
    hadSecret: boolean,
  ): Promise<void>;
  forwardUserMessage(
    msg: InboundMessage,
    adapter: ChannelAdapter,
    session: SessionRecord,
    sanitizedText: string,
    hadSecret: boolean,
  ): Promise<void>;
}

export interface MessagePipelineOptions {
  repo: SessionRepo;
  kbLoader: KbLoader;
  dfsSync: DfsSync;
  gemini: GeminiResponder;
  forumBridge: ForumBridgePort;
  onError?: (err: unknown) => void;
  onLlmSuccess?: () => void;
  onEscalation?: () => void;
}

const START_COMMAND_RE = /^\/start(?:\s|$)/i;
const SAFETY_OR_HUMAN_REASON_RE =
  /(?:underage|under[_\s-]?18|minor|gambling|addict|self[_-]?harm|suicide|distress|scam|fraud|human|admin|staff|agent|complaint|angry|safety|paid_dfs|gemini_error|gemini_empty|llm_escalate)/i;
const ACCOUNT_ISSUE_REASON_RE =
  /(?:^|[^a-z])(?:deposit|withdraw(?:al)?|coin|star|bill|prize|transfer|wrong|double|otp|login|phone|email|premium|rank|point|score|fixture|app|apk|install|error|account|payment|missing|pending)s?(?:$|[^a-z])/i;

function sanitizeInboundText(msg: InboundMessage): { sanitizedText: string; hadSecret: boolean } {
  const textRedaction = redactSensitiveTokens(msg.text ?? '');
  const captionRedaction = redactSensitiveTokens(msg.caption ?? '');
  const hadSecret = textRedaction.hadSecret || captionRedaction.hadSecret;
  const sanitizedText = [textRedaction.sanitized, captionRedaction.sanitized]
    .map((part) => part.trim())
    .filter((part) => part.length > 0)
    .join('\n');
  return { sanitizedText, hadSecret };
}

function normalizeHandoffField(value: string | null): string | null {
  if (value === null) return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function normalizeHandoffInfo(info: KnownHandoffInfo): KnownHandoffInfo {
  return {
    bff_name: normalizeHandoffField(info.bff_name),
    contact: normalizeHandoffField(info.contact),
    action_summary: normalizeHandoffField(info.action_summary),
    occurred_at: normalizeHandoffField(info.occurred_at),
  };
}

function hasAnyHandoffInfo(info: KnownHandoffInfo): boolean {
  return Boolean(info.bff_name || info.contact || info.action_summary || info.occurred_at);
}

/**
 * Classifies an escalation reason string into 'account' (4-field intake) or 'safety_or_human'.
 */
export function resolveIntakeKind(reason: string): 'account' | 'safety_or_human' {
  if (SAFETY_OR_HUMAN_REASON_RE.test(reason)) {
    return 'safety_or_human';
  }
  return ACCOUNT_ISSUE_REASON_RE.test(reason) ? 'account' : 'safety_or_human';
}

function toStoredUserText(msg: InboundMessage, sanitizedText: string): string {
  return sanitizedText || `[${msg.contentType}]`;
}

/**
 * Orchestrates inbound user messages across session modes:
 * BOT (preGuard -> Gemini -> postGuard), COLLECTING_HANDOFF, and HUMAN_HANDOFF.
 */
export class MessagePipeline {
  private readonly repo: SessionRepo;
  private readonly kbLoader: KbLoader;
  private readonly dfsSync: DfsSync;
  private readonly gemini: GeminiResponder;
  private readonly forumBridge: ForumBridgePort;
  private readonly onError?: (err: unknown) => void;
  private readonly onLlmSuccess?: () => void;
  private readonly onEscalation?: () => void;

  constructor(options: MessagePipelineOptions) {
    this.repo = options.repo;
    this.kbLoader = options.kbLoader;
    this.dfsSync = options.dfsSync;
    this.gemini = options.gemini;
    this.forumBridge = options.forumBridge;
    this.onError = options.onError;
    this.onLlmSuccess = options.onLlmSuccess;
    this.onEscalation = options.onEscalation;
  }

  /**
   * Processes one normalized inbound message using the session's current routing mode.
   */
  async handleInbound(msg: InboundMessage, adapter: ChannelAdapter): Promise<void> {
    const session = await this.repo.getOrCreateSession(
      msg.channel,
      msg.externalUserId,
      msg.username ?? null,
      msg.firstName ?? null,
    );

    if (session.mode === 'HUMAN_HANDOFF' || session.mode === 'COLLECTING_HANDOFF') {
      const { sanitizedText, hadSecret } = sanitizeInboundText(msg);
      await this.repo.appendMessage(
        msg.channel,
        msg.externalUserId,
        'user',
        msg.contentType,
        toStoredUserText(msg, sanitizedText),
        null,
      );

      if (hadSecret) {
        await this.sendAndRecordBotReply(msg, adapter, SECRET_SAFETY_REMINDER, null);
      }

      if (session.mode === 'HUMAN_HANDOFF') {
        await this.forumBridge.forwardUserMessage(msg, adapter, session, sanitizedText, hadSecret);
      } else {
        await this.forumBridge.handleCollectingReply(
          msg,
          adapter,
          session,
          sanitizedText,
          hadSecret,
        );
      }
      return;
    }

    const dfsSnapshot = this.dfsSync.getSnapshot();
    const decision = runPreGuard(msg, session, dfsSnapshot);
    const history = await this.repo.getRecentMessages(msg.channel, msg.externalUserId, 8);

    await this.repo.appendMessage(
      msg.channel,
      msg.externalUserId,
      'user',
      msg.contentType,
      toStoredUserText(msg, decision.sanitizedText),
      null,
    );

    if (decision.type === 'direct_reply') {
      const baseReply = decision.reply ?? '';
      const guardedBase = decision.hadSecret
        ? runPostGuard({
            reply: baseReply,
            should_escalate: false,
            is_sensitive_money_or_complaint: true,
          }).reply
        : baseReply;
      const finalReply =
        decision.hadSecret && !guardedBase.includes(SECRET_SAFETY_REMINDER)
          ? enforceLengthAndLines(
              guardedBase ? `${SECRET_SAFETY_REMINDER}\n${guardedBase}` : SECRET_SAFETY_REMINDER,
            ).text
          : guardedBase;

      await this.sendAndRecordBotReply(msg, adapter, finalReply, null);

      if (msg.contentType === 'text' && START_COMMAND_RE.test((msg.text ?? '').trim())) {
        await this.repo.markDisclosed(msg.channel, msg.externalUserId);
      }
      return;
    }

    if (decision.type === 'escalate') {
      if (decision.hadSecret) {
        await this.sendAndRecordBotReply(msg, adapter, SECRET_SAFETY_REMINDER, null);
      }

      this.onEscalation?.();
      await this.forumBridge.escalate({
        msg,
        adapter,
        session,
        reason: decision.escalationReason ?? 'preguard_escalate',
        intakeKind: decision.intakeKind ?? 'account',
        sanitizedText: decision.sanitizedText,
        hadSecret: decision.hadSecret,
        forwardMedia: decision.forwardMedia,
      });
      return;
    }

    let llmOutput;
    try {
      const kbContext = this.kbLoader.getContext();
      llmOutput = await this.gemini.generateReply({
        userMessage: decision.sanitizedText,
        kbMarkdown: kbContext.authoritativeMarkdown,
        outOfScopeSections: kbContext.outOfScopeSections,
        dfsSnapshot,
        history,
        needsBotDisclosure: session.disclosed_bot === 0,
        knownHandoffInfo: {
          bff_name: session.handoff_bff_name,
          contact: session.handoff_contact,
          action_summary: session.handoff_action,
          occurred_at: session.handoff_time,
        },
      });
      this.onLlmSuccess?.();
    } catch (err) {
      this.reportError(err);
      if (decision.hadSecret) {
        await this.sendAndRecordBotReply(msg, adapter, SECRET_SAFETY_REMINDER, null);
      }
      this.onEscalation?.();
      await this.forumBridge.escalate({
        msg,
        adapter,
        session,
        reason: 'gemini_error',
        intakeKind: 'safety_or_human',
        sanitizedText: decision.sanitizedText,
        hadSecret: decision.hadSecret,
      });
      return;
    }

    const paidContestEscalation = Boolean(
      dfsSnapshot?.isPaidContest &&
        (llmOutput.intent === 'dfs_live' || llmOutput.intent === 'dfs_rules'),
    );

    if (llmOutput.should_escalate || paidContestEscalation) {
      let latestSession = session;
      const normalizedInfo = normalizeHandoffInfo(llmOutput.extracted_handoff_info);
      if (hasAnyHandoffInfo(normalizedInfo)) {
        await this.repo.mergeHandoffInfo(msg.channel, msg.externalUserId, {
          bff_name: normalizedInfo.bff_name,
          contact: normalizedInfo.contact,
          action: normalizedInfo.action_summary,
          time: normalizedInfo.occurred_at,
        });
        latestSession = await this.repo.getOrCreateSession(
          msg.channel,
          msg.externalUserId,
          msg.username ?? null,
          msg.firstName ?? null,
        );
      }

      if (decision.hadSecret) {
        await this.sendAndRecordBotReply(msg, adapter, SECRET_SAFETY_REMINDER, null);
      }
      const normalizedReason = llmOutput.escalation_reason?.trim() || null;
      const reason = paidContestEscalation
        ? 'paid_dfs_contest'
        : (normalizedReason ?? 'llm_escalate');
      this.onEscalation?.();
      await this.forumBridge.escalate({
        msg,
        adapter,
        session: latestSession,
        reason,
        intakeKind: resolveIntakeKind(reason),
        sanitizedText: decision.sanitizedText,
        hadSecret: decision.hadSecret,
        extractedInfo: normalizedInfo,
      });
      return;
    }

    const guarded = runPostGuard({
      reply: llmOutput.reply,
      should_escalate: false,
      is_sensitive_money_or_complaint:
        llmOutput.is_sensitive_money_or_complaint || decision.hadSecret,
    });

    if (!guarded.reply.trim()) {
      if (decision.hadSecret) {
        await this.sendAndRecordBotReply(msg, adapter, SECRET_SAFETY_REMINDER, null);
      }
      this.onEscalation?.();
      await this.forumBridge.escalate({
        msg,
        adapter,
        session,
        reason: 'gemini_empty_reply',
        intakeKind: 'safety_or_human',
        sanitizedText: decision.sanitizedText,
        hadSecret: decision.hadSecret,
      });
      return;
    }

    const finalReply =
      decision.hadSecret && !guarded.reply.includes(SECRET_SAFETY_REMINDER)
        ? enforceLengthAndLines(`${SECRET_SAFETY_REMINDER}\n${guarded.reply}`).text
        : guarded.reply;

    await this.sendAndRecordBotReply(msg, adapter, finalReply, llmOutput.intent);

    if (session.disclosed_bot === 0) {
      await this.repo.markDisclosed(msg.channel, msg.externalUserId);
    }
  }

  private async sendAndRecordBotReply(
    msg: InboundMessage,
    adapter: ChannelAdapter,
    text: string,
    intent: string | null,
  ): Promise<void> {
    await adapter.sendText(msg.externalUserId, text);
    await this.repo.appendMessage(msg.channel, msg.externalUserId, 'bot', 'text', text, intent);
  }

  private reportError(err: unknown): void {
    if (this.onError) {
      this.onError(err);
    } else {
      const detail = err instanceof Error ? err.message : String(err);
      console.error(`[MessagePipeline] Gemini error: ${detail}`);
    }
  }
}
