import type Database from 'better-sqlite3';
import type { ChannelType, ContentType } from '../channels/types.js';

export type SessionMode = 'BOT' | 'COLLECTING_HANDOFF' | 'HUMAN_HANDOFF';
export type MessageRole = 'user' | 'bot' | 'admin';

export interface SessionRecord {
  channel: ChannelType;
  external_user_id: string;
  username: string | null;
  first_name: string | null;
  mode: SessionMode;
  active_topic_id: number | null;
  escalation_reason: string | null;
  handoff_bff_name: string | null;
  handoff_contact: string | null;
  handoff_action: string | null;
  handoff_time: string | null;
  handoff_prompt_count: number;
  disclosed_bot: number;
  created_at: string;
  updated_at: string;
}

export interface MessageRecord {
  id: number;
  channel: ChannelType;
  external_user_id: string;
  role: MessageRole;
  content_type: ContentType;
  text_sanitized: string;
  intent: string | null;
  created_at: string;
}

export interface HandoffTicketRecord {
  id: number;
  channel: ChannelType;
  external_user_id: string;
  forum_topic_id: number;
  reason: string;
  status: 'open' | 'resolved';
  opened_at: string;
  resolved_at: string | null;
  resolved_by: string | null;
}

export interface HandoffIntakePatch {
  bff_name?: string | null;
  contact?: string | null;
  action?: string | null;
  time?: string | null;
}

/**
 * Repository for multi-channel user sessions, sanitized message history, and handoff tickets.
 */
export class SessionRepo {
  constructor(private readonly db: Database.Database) {}

  /**
   * Returns an existing session or inserts a new BOT-mode session.
   * Non-null username/firstName values refresh stored profile fields without clearing existing values.
   */
  getOrCreateSession(
    channel: ChannelType,
    externalUserId: string,
    username: string | null = null,
    firstName: string | null = null,
  ): SessionRecord {
    const existing = this.db
      .prepare<[ChannelType, string], SessionRecord>(
        'SELECT * FROM sessions WHERE channel = ? AND external_user_id = ?',
      )
      .get(channel, externalUserId);

    const now = new Date().toISOString();

    if (existing) {
      const nextUsername = username ?? existing.username;
      const nextFirstName = firstName ?? existing.first_name;
      if (nextUsername !== existing.username || nextFirstName !== existing.first_name) {
        this.db
          .prepare(
            'UPDATE sessions SET username = ?, first_name = ?, updated_at = ? WHERE channel = ? AND external_user_id = ?',
          )
          .run(nextUsername, nextFirstName, now, channel, externalUserId);
        return {
          ...existing,
          username: nextUsername,
          first_name: nextFirstName,
          updated_at: now,
        };
      }
      return existing;
    }

    this.db
      .prepare(
        `INSERT INTO sessions (
          channel, external_user_id, username, first_name, mode,
          handoff_prompt_count, disclosed_bot, created_at, updated_at
        ) VALUES (?, ?, ?, ?, 'BOT', 0, 0, ?, ?)`,
      )
      .run(channel, externalUserId, username, firstName, now, now);

    return this.db
      .prepare<[ChannelType, string], SessionRecord>(
        'SELECT * FROM sessions WHERE channel = ? AND external_user_id = ?',
      )
      .get(channel, externalUserId)!;
  }

  /**
   * Updates session routing mode and optional active forum topic / escalation reason.
   */
  updateMode(
    channel: ChannelType,
    externalUserId: string,
    mode: SessionMode,
    activeTopicId: number | null = null,
    escalationReason: string | null = null,
  ): void {
    this.db
      .prepare(
        `UPDATE sessions
         SET mode = ?, active_topic_id = ?, escalation_reason = ?, updated_at = ?
         WHERE channel = ? AND external_user_id = ?`,
      )
      .run(mode, activeTopicId, escalationReason, new Date().toISOString(), channel, externalUserId);
  }

  /**
   * Records that the bot has disclosed its AI identity to the user in this session.
   */
  markDisclosed(channel: ChannelType, externalUserId: string): void {
    this.db
      .prepare(
        'UPDATE sessions SET disclosed_bot = 1, updated_at = ? WHERE channel = ? AND external_user_id = ?',
      )
      .run(new Date().toISOString(), channel, externalUserId);
  }

  /**
   * Merges non-null handoff intake fields into the session without overwriting existing fields with null.
   */
  mergeHandoffInfo(
    channel: ChannelType,
    externalUserId: string,
    patch: HandoffIntakePatch,
  ): void {
    this.db
      .prepare(
        `UPDATE sessions
         SET handoff_bff_name = COALESCE(?, handoff_bff_name),
             handoff_contact = COALESCE(?, handoff_contact),
             handoff_action = COALESCE(?, handoff_action),
             handoff_time = COALESCE(?, handoff_time),
             updated_at = ?
         WHERE channel = ? AND external_user_id = ?`,
      )
      .run(
        patch.bff_name ?? null,
        patch.contact ?? null,
        patch.action ?? null,
        patch.time ?? null,
        new Date().toISOString(),
        channel,
        externalUserId,
      );
  }

  /**
   * Increments the handoff follow-up prompt counter and returns the updated count.
   */
  incrementHandoffPromptCount(channel: ChannelType, externalUserId: string): number {
    const row = this.db
      .prepare<[string, ChannelType, string], { handoff_prompt_count: number }>(
        `UPDATE sessions
         SET handoff_prompt_count = handoff_prompt_count + 1, updated_at = ?
         WHERE channel = ? AND external_user_id = ?
         RETURNING handoff_prompt_count`,
      )
      .get(new Date().toISOString(), channel, externalUserId);
    return row?.handoff_prompt_count ?? 0;
  }

  /**
   * Resets handoff state and returns the session to BOT mode while preserving disclosed_bot.
   */
  resetHandoffState(channel: ChannelType, externalUserId: string): void {
    this.db
      .prepare(
        `UPDATE sessions
         SET mode = 'BOT',
             active_topic_id = NULL,
             escalation_reason = NULL,
             handoff_bff_name = NULL,
             handoff_contact = NULL,
             handoff_action = NULL,
             handoff_time = NULL,
             handoff_prompt_count = 0,
             updated_at = ?
         WHERE channel = ? AND external_user_id = ?`,
      )
      .run(new Date().toISOString(), channel, externalUserId);
  }

  /**
   * Appends a sanitized message record to conversation history.
   */
  appendMessage(
    channel: ChannelType,
    externalUserId: string,
    role: MessageRole,
    contentType: ContentType,
    textSanitized: string,
    intent: string | null = null,
  ): MessageRecord {
    const now = new Date().toISOString();
    return this.db
      .prepare<[ChannelType, string, MessageRole, ContentType, string, string | null, string], MessageRecord>(
        `INSERT INTO messages (channel, external_user_id, role, content_type, text_sanitized, intent, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         RETURNING *`,
      )
      .get(channel, externalUserId, role, contentType, textSanitized, intent, now)!;
  }

  /**
   * Returns up to `limit` most recent messages ordered oldest-to-newest for LLM context.
   */
  getRecentMessages(
    channel: ChannelType,
    externalUserId: string,
    limit = 12,
  ): MessageRecord[] {
    const rows = this.db
      .prepare<[ChannelType, string, number], MessageRecord>(
        `SELECT * FROM messages
         WHERE channel = ? AND external_user_id = ?
         ORDER BY id DESC
         LIMIT ?`,
      )
      .all(channel, externalUserId, limit);
    return rows.reverse();
  }

  /**
   * Deletes messages older than `retentionDays` and caps retained messages per user to `maxPerUser`.
   */
  pruneOldMessages(retentionDays = 30, maxPerUser = 50): void {
    const cutoffIso = new Date(Date.now() - retentionDays * 86_400_000).toISOString();
    const safeMax = Math.max(0, maxPerUser);

    const runPrune = this.db.transaction(() => {
      this.db.prepare('DELETE FROM messages WHERE created_at < ?').run(cutoffIso);

      const overflowUsers = this.db
        .prepare<[number], { channel: ChannelType; external_user_id: string }>(
          `SELECT channel, external_user_id
           FROM messages
           GROUP BY channel, external_user_id
           HAVING COUNT(*) > ?`,
        )
        .all(safeMax);

      const deleteExcess = this.db.prepare<[ChannelType, string, ChannelType, string, number]>(
        `DELETE FROM messages
         WHERE channel = ? AND external_user_id = ?
           AND id NOT IN (
             SELECT id FROM messages
             WHERE channel = ? AND external_user_id = ?
             ORDER BY id DESC
             LIMIT ?
           )`,
      );

      for (const user of overflowUsers) {
        deleteExcess.run(
          user.channel,
          user.external_user_id,
          user.channel,
          user.external_user_id,
          safeMax,
        );
      }
    });

    runPrune();
  }

  /**
   * Creates an open handoff ticket mapped to a forum topic ID.
   */
  createTicket(
    channel: ChannelType,
    externalUserId: string,
    forumTopicId: number,
    reason: string,
  ): HandoffTicketRecord {
    const now = new Date().toISOString();
    return this.db
      .prepare<[ChannelType, string, number, string, string], HandoffTicketRecord>(
        `INSERT INTO handoff_tickets (channel, external_user_id, forum_topic_id, reason, status, opened_at)
         VALUES (?, ?, ?, ?, 'open', ?)
         RETURNING *`,
      )
      .get(channel, externalUserId, forumTopicId, reason, now)!;
  }

  /**
   * Finds the most recent open handoff ticket for a user on a channel, if any.
   */
  getOpenTicketByUser(
    channel: ChannelType,
    externalUserId: string,
  ): HandoffTicketRecord | null {
    return (
      this.db
        .prepare<[ChannelType, string], HandoffTicketRecord>(
          `SELECT * FROM handoff_tickets
           WHERE channel = ? AND external_user_id = ? AND status = 'open'
           ORDER BY id DESC
           LIMIT 1`,
        )
        .get(channel, externalUserId) ?? null
    );
  }

  /**
   * Counts currently open handoff tickets across all channels.
   */
  countOpenTickets(): number {
    const row = this.db
      .prepare<[], { count: number }>(
        `SELECT COUNT(*) AS count FROM handoff_tickets WHERE status = 'open'`,
      )
      .get();
    return row?.count ?? 0;
  }

  /**
   * Finds the open handoff ticket associated with a forum topic ID, if any.
   */
  getOpenTicketByTopic(forumTopicId: number): HandoffTicketRecord | null {
    return (
      this.db
        .prepare<[number], HandoffTicketRecord>(
          `SELECT * FROM handoff_tickets
           WHERE forum_topic_id = ? AND status = 'open'
           ORDER BY id DESC
           LIMIT 1`,
        )
        .get(forumTopicId) ?? null
    );
  }

  /**
   * Marks the open ticket for a forum topic as resolved and resets the user's session back to BOT mode.
   */
  resolveTicketByTopic(forumTopicId: number, resolvedBy: string): HandoffTicketRecord | null {
    const resolveTx = this.db.transaction((): HandoffTicketRecord | null => {
      const ticket = this.getOpenTicketByTopic(forumTopicId);
      if (!ticket) {
        return null;
      }

      const now = new Date().toISOString();
      const updated = this.db
        .prepare<[string, string, number], HandoffTicketRecord>(
          `UPDATE handoff_tickets
           SET status = 'resolved', resolved_at = ?, resolved_by = ?
           WHERE forum_topic_id = ? AND status = 'open'
           RETURNING *`,
        )
        .get(now, resolvedBy, forumTopicId)!;

      this.resetHandoffState(ticket.channel, ticket.external_user_id);
      return updated;
    });

    return resolveTx();
  }
}
