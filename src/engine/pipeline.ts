import type { ChannelAdapter, InboundMessage, ReplyButton } from '../channels/types.js';
import type { DfsLiveSnapshot } from '../knowledge/dfsSync.js';
import type { KbContext } from '../knowledge/kbLoader.js';
import type {
  MessageRecord,
  PipelineSessionStore,
  SessionRecord,
} from '../state/sessionRepo.js';
import { DEFAULT_DFS_WEB_BASE_URL, resolveReplyButtons } from './actionLinks.js';
import type {
  GeminiOutput,
  GenerateReplyParams,
  KnownHandoffInfo,
} from './geminiResponder.js';
import { BXB_SAFE_DEFLECTION, enforceLengthAndLines, runPostGuard } from './postGuard.js';
import {
  redactSensitiveTokens,
  runPreGuard,
  SECRET_SAFETY_REMINDER,
  type PreGuardDecision,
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

export interface KbContextProvider {
  getContext(): KbContext;
}

export interface DfsSnapshotProvider {
  getSnapshot(): DfsLiveSnapshot | null;
}

export interface ReplyGenerator {
  generateReply(params: GenerateReplyParams): Promise<GeminiOutput>;
}

export interface MessagePipelineOptions {
  repo: PipelineSessionStore;
  kbLoader: KbContextProvider;
  dfsSync: DfsSnapshotProvider;
  gemini: ReplyGenerator;
  forumBridge: ForumBridgePort;
  dfsWebBaseUrl?: string;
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

function prependSafetyReminderIfNeeded(reply: string, hadSecret: boolean): string {
  if (!hadSecret || reply.includes(SECRET_SAFETY_REMINDER)) {
    return reply;
  }
  const combined = reply ? `${SECRET_SAFETY_REMINDER}\n${reply}` : SECRET_SAFETY_REMINDER;
  return enforceLengthAndLines(combined).text;
}

/**
 * Orchestrates inbound user messages across session modes:
 * BOT (preGuard -> Gemini -> postGuard), COLLECTING_HANDOFF, and HUMAN_HANDOFF.
 */
export class MessagePipeline {
  private readonly repo: PipelineSessionStore;
  private readonly kbLoader: KbContextProvider;
  private readonly dfsSync: DfsSnapshotProvider;
  private readonly gemini: ReplyGenerator;
  private readonly forumBridge: ForumBridgePort;
  private readonly dfsWebBaseUrl: string;
  private readonly onError?: (err: unknown) => void;
  private readonly onLlmSuccess?: () => void;
  private readonly onEscalation?: () => void;

  constructor(options: MessagePipelineOptions) {
    this.repo = options.repo;
    this.kbLoader = options.kbLoader;
    this.dfsSync = options.dfsSync;
    this.gemini = options.gemini;
    this.forumBridge = options.forumBridge;
    this.dfsWebBaseUrl = options.dfsWebBaseUrl ?? DEFAULT_DFS_WEB_BASE_URL;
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
      await this.handleActiveHandoff(msg, adapter, session);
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
      await this.handleDirectReply(msg, adapter, decision, dfsSnapshot);
      return;
    }

    if (decision.type === 'escalate') {
      await this.triggerEscalation({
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

    const llmOutput = await this.tryGenerateReply(decision, session, history, dfsSnapshot);
    if (!llmOutput) {
      await this.triggerEscalation({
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
      await this.escalateFromLlm(msg, adapter, session, decision, llmOutput, paidContestEscalation);
      return;
    }

    const guarded = runPostGuard({
      reply: llmOutput.reply,
      should_escalate: false,
      is_sensitive_money_or_complaint:
        llmOutput.is_sensitive_money_or_complaint || decision.hadSecret,
    });

    if (!guarded.reply.trim()) {
      await this.triggerEscalation({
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

    const finalReply = prependSafetyReminderIfNeeded(guarded.reply, decision.hadSecret);
    const buttons = resolveReplyButtons({
      actions: llmOutput.suggested_actions ?? [],
      selectedFixtureId: llmOutput.selected_fixture_id ?? null,
      dfsSnapshot,
      dfsWebBaseUrl: this.dfsWebBaseUrl,
      suppress:
        decision.hadSecret ||
        llmOutput.is_sensitive_money_or_complaint ||
        guarded.reply === BXB_SAFE_DEFLECTION,
    });
    await this.sendAndRecordBotReply(msg, adapter, finalReply, llmOutput.intent, buttons);

    if (session.disclosed_bot === 0) {
      await this.repo.markDisclosed(msg.channel, msg.externalUserId);
    }
  }

  private async handleActiveHandoff(
    msg: InboundMessage,
    adapter: ChannelAdapter,
    session: SessionRecord,
  ): Promise<void> {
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
      await this.forumBridge.handleCollectingReply(msg, adapter, session, sanitizedText, hadSecret);
    }
  }

  private async handleDirectReply(
    msg: InboundMessage,
    adapter: ChannelAdapter,
    decision: PreGuardDecision,
    dfsSnapshot: DfsLiveSnapshot | null,
  ): Promise<void> {
    const baseReply = decision.reply ?? '';
    const guardedBase = decision.hadSecret
      ? runPostGuard({
          reply: baseReply,
          should_escalate: false,
          is_sensitive_money_or_complaint: true,
        }).reply
      : baseReply;

    const finalReply = prependSafetyReminderIfNeeded(guardedBase, decision.hadSecret);
    const buttons = resolveReplyButtons({
      actions: decision.suggestedActions ?? [],
      dfsSnapshot,
      dfsWebBaseUrl: this.dfsWebBaseUrl,
      suppress: decision.hadSecret,
    });
    await this.sendAndRecordBotReply(msg, adapter, finalReply, null, buttons);

    if (msg.contentType === 'text' && START_COMMAND_RE.test((msg.text ?? '').trim())) {
      await this.repo.markDisclosed(msg.channel, msg.externalUserId);
    }
  }

  private async tryGenerateReply(
    decision: PreGuardDecision,
    session: SessionRecord,
    history: MessageRecord[],
    dfsSnapshot: DfsLiveSnapshot | null,
  ): Promise<GeminiOutput | null> {
    try {
      const kbContext = this.kbLoader.getContext();
      const output = await this.gemini.generateReply({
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
      return output;
    } catch (err) {
      this.reportError(err);
      return null;
    }
  }

  private async escalateFromLlm(
    msg: InboundMessage,
    adapter: ChannelAdapter,
    session: SessionRecord,
    decision: PreGuardDecision,
    llmOutput: GeminiOutput,
    paidContestEscalation: boolean,
  ): Promise<void> {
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

    const normalizedReason = llmOutput.escalation_reason?.trim() || null;
    const reason = paidContestEscalation
      ? 'paid_dfs_contest'
      : (normalizedReason ?? 'llm_escalate');

    await this.triggerEscalation({
      msg,
      adapter,
      session: latestSession,
      reason,
      intakeKind: resolveIntakeKind(reason),
      sanitizedText: decision.sanitizedText,
      hadSecret: decision.hadSecret,
      extractedInfo: normalizedInfo,
    });
  }

  private async triggerEscalation(request: EscalationRequest): Promise<void> {
    if (request.hadSecret) {
      await this.sendAndRecordBotReply(request.msg, request.adapter, SECRET_SAFETY_REMINDER, null);
    }
    this.onEscalation?.();
    await this.forumBridge.escalate(request);
  }

  private async sendAndRecordBotReply(
    msg: InboundMessage,
    adapter: ChannelAdapter,
    text: string,
    intent: string | null,
    buttons: ReplyButton[] = [],
  ): Promise<void> {
    if (buttons.length > 0) {
      await adapter.sendText(msg.externalUserId, text, { buttons });
    } else {
      await adapter.sendText(msg.externalUserId, text);
    }
    const metadata = buttons.length > 0 ? { buttons } : {};
    await this.repo.appendMessage(
      msg.channel,
      msg.externalUserId,
      'bot',
      'text',
      text,
      intent,
      undefined,
      metadata,
    );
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
