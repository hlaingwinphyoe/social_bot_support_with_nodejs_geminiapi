import type { ChannelType, ContentType } from '../channels/types.js';
import type { PgPoolLike } from './db.js';

export type SessionMode = 'BOT' | 'COLLECTING_HANDOFF' | 'HUMAN_HANDOFF';
export type MessageRole = 'user' | 'bot' | 'admin';

export const DEFAULT_PROJECT_ID = 'bff';

export interface SessionRecord {
  project_id: string;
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
  metadata: Record<string, unknown>;
  created_at: string;
  updated_at: string;
}

export interface MessageRecord {
  id: number;
  project_id: string;
  channel: ChannelType;
  external_user_id: string;
  role: MessageRole;
  content_type: ContentType;
  text_sanitized: string;
  intent: string | null;
  metadata: Record<string, unknown>;
  created_at: string;
}

export interface HandoffTicketRecord {
  id: number;
  project_id: string;
  channel: ChannelType;
  external_user_id: string;
  forum_topic_id: number;
  reason: string;
  status: 'open' | 'resolved';
  metadata: Record<string, unknown>;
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
 * Shared session/history storage primitives reused across domain ports.
 */
export interface BaseSessionStore {
  getOrCreateSession(
    channel: ChannelType,
    externalUserId: string,
    username?: string | null,
    firstName?: string | null,
    projectId?: string,
  ): Promise<SessionRecord>;
  appendMessage(
    channel: ChannelType,
    externalUserId: string,
    role: MessageRole,
    contentType: ContentType,
    textSanitized: string,
    intent?: string | null,
    projectId?: string,
    metadata?: Record<string, unknown>,
  ): Promise<MessageRecord>;
  getRecentMessages(
    channel: ChannelType,
    externalUserId: string,
    limit?: number,
    projectId?: string,
  ): Promise<MessageRecord[]>;
  mergeHandoffInfo(
    channel: ChannelType,
    externalUserId: string,
    patch: HandoffIntakePatch,
    projectId?: string,
  ): Promise<void>;
}

/**
 * Narrow repository contract required by MessagePipeline (ISP / DIP).
 */
export interface PipelineSessionStore extends BaseSessionStore {
  markDisclosed(channel: ChannelType, externalUserId: string, projectId?: string): Promise<void>;
}

/**
 * Narrow repository contract required by ForumBridge (ISP / DIP).
 */
export interface HandoffSessionStore extends BaseSessionStore {
  updateMode(
    channel: ChannelType,
    externalUserId: string,
    mode: SessionMode,
    activeTopicId?: number | null,
    escalationReason?: string | null,
    projectId?: string,
  ): Promise<void>;
  incrementHandoffPromptCount(
    channel: ChannelType,
    externalUserId: string,
    projectId?: string,
  ): Promise<number>;
  createTicket(
    channel: ChannelType,
    externalUserId: string,
    forumTopicId: number,
    reason: string,
    projectId?: string,
    metadata?: Record<string, unknown>,
  ): Promise<HandoffTicketRecord>;
  getOpenTicketByUser(
    channel: ChannelType,
    externalUserId: string,
    projectId?: string,
  ): Promise<HandoffTicketRecord | null>;
  getOpenTicketByTopic(forumTopicId: number): Promise<HandoffTicketRecord | null>;
  resolveTicketByTopic(forumTopicId: number, resolvedBy: string): Promise<HandoffTicketRecord | null>;
}

const RESET_SESSION_HANDOFF_SQL = `UPDATE sessions
   SET mode = 'BOT',
       active_topic_id = NULL,
       escalation_reason = NULL,
       handoff_bff_name = NULL,
       handoff_contact = NULL,
       handoff_action = NULL,
       handoff_time = NULL,
       handoff_prompt_count = 0,
       updated_at = $1
   WHERE project_id = $2 AND channel = $3 AND external_user_id = $4`;

function toIso(value: unknown): string {
  if (value instanceof Date) {
    return value.toISOString();
  }
  return String(value);
}

function toNullableIso(value: unknown): string | null {
  if (value === null || value === undefined) {
    return null;
  }
  return toIso(value);
}

function toMetadata(value: unknown): Record<string, unknown> {
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return {};
}

function mapSessionRow(row: Record<string, unknown>): SessionRecord {
  return {
    project_id: String(row.project_id),
    channel: row.channel as ChannelType,
    external_user_id: String(row.external_user_id),
    username: (row.username as string | null) ?? null,
    first_name: (row.first_name as string | null) ?? null,
    mode: row.mode as SessionMode,
    active_topic_id: (row.active_topic_id as number | null) ?? null,
    escalation_reason: (row.escalation_reason as string | null) ?? null,
    handoff_bff_name: (row.handoff_bff_name as string | null) ?? null,
    handoff_contact: (row.handoff_contact as string | null) ?? null,
    handoff_action: (row.handoff_action as string | null) ?? null,
    handoff_time: (row.handoff_time as string | null) ?? null,
    handoff_prompt_count: Number(row.handoff_prompt_count ?? 0),
    disclosed_bot: Number(row.disclosed_bot ?? 0),
    metadata: toMetadata(row.metadata),
    created_at: toIso(row.created_at),
    updated_at: toIso(row.updated_at),
  };
}

function mapMessageRow(row: Record<string, unknown>): MessageRecord {
  return {
    id: Number(row.id),
    project_id: String(row.project_id),
    channel: row.channel as ChannelType,
    external_user_id: String(row.external_user_id),
    role: row.role as MessageRole,
    content_type: row.content_type as ContentType,
    text_sanitized: String(row.text_sanitized),
    intent: (row.intent as string | null) ?? null,
    metadata: toMetadata(row.metadata),
    created_at: toIso(row.created_at),
  };
}

function mapTicketRow(row: Record<string, unknown>): HandoffTicketRecord {
  return {
    id: Number(row.id),
    project_id: String(row.project_id),
    channel: row.channel as ChannelType,
    external_user_id: String(row.external_user_id),
    forum_topic_id: Number(row.forum_topic_id),
    reason: String(row.reason),
    status: row.status as 'open' | 'resolved',
    metadata: toMetadata(row.metadata),
    opened_at: toIso(row.opened_at),
    resolved_at: toNullableIso(row.resolved_at),
    resolved_by: (row.resolved_by as string | null) ?? null,
  };
}

/**
 * Async PostgreSQL repository for multi-project, multi-channel user sessions,
 * sanitized message history, and handoff tickets.
 */
export class SessionRepo implements PipelineSessionStore, HandoffSessionStore {
  constructor(private readonly db: PgPoolLike) {}

  /**
   * Returns an existing session or inserts a new BOT-mode session.
   * Non-null username/firstName values refresh stored profile fields without clearing existing values.
   */
  async getOrCreateSession(
    channel: ChannelType,
    externalUserId: string,
    username: string | null = null,
    firstName: string | null = null,
    projectId: string = DEFAULT_PROJECT_ID,
  ): Promise<SessionRecord> {
    const now = new Date();
    const res = await this.db.query(
      `INSERT INTO sessions (
         project_id, channel, external_user_id, username, first_name, mode,
         handoff_prompt_count, disclosed_bot, metadata, created_at, updated_at
       ) VALUES ($1, $2, $3, $4, $5, 'BOT', 0, 0, '{}'::jsonb, $6, $6)
       ON CONFLICT (project_id, channel, external_user_id)
       DO UPDATE SET
         username = COALESCE(EXCLUDED.username, sessions.username),
         first_name = COALESCE(EXCLUDED.first_name, sessions.first_name),
         updated_at = CASE
           WHEN (EXCLUDED.username IS NOT NULL AND (sessions.username IS NULL OR EXCLUDED.username <> sessions.username))
             OR (EXCLUDED.first_name IS NOT NULL AND (sessions.first_name IS NULL OR EXCLUDED.first_name <> sessions.first_name))
           THEN EXCLUDED.updated_at
           ELSE sessions.updated_at
         END
       RETURNING *`,
      [projectId, channel, externalUserId, username, firstName, now],
    );
    return mapSessionRow(res.rows[0]!);
  }

  /**
   * Updates session routing mode and optional active forum topic / escalation reason.
   */
  async updateMode(
    channel: ChannelType,
    externalUserId: string,
    mode: SessionMode,
    activeTopicId: number | null = null,
    escalationReason: string | null = null,
    projectId: string = DEFAULT_PROJECT_ID,
  ): Promise<void> {
    await this.db.query(
      `UPDATE sessions
       SET mode = $1, active_topic_id = $2, escalation_reason = $3, updated_at = $4
       WHERE project_id = $5 AND channel = $6 AND external_user_id = $7`,
      [mode, activeTopicId, escalationReason, new Date(), projectId, channel, externalUserId],
    );
  }

  /**
   * Records that the bot has disclosed its AI identity to the user in this session.
   */
  async markDisclosed(
    channel: ChannelType,
    externalUserId: string,
    projectId: string = DEFAULT_PROJECT_ID,
  ): Promise<void> {
    await this.db.query(
      `UPDATE sessions
       SET disclosed_bot = 1, updated_at = $1
       WHERE project_id = $2 AND channel = $3 AND external_user_id = $4`,
      [new Date(), projectId, channel, externalUserId],
    );
  }

  /**
   * Merges non-null handoff intake fields into the session without overwriting existing fields with null.
   */
  async mergeHandoffInfo(
    channel: ChannelType,
    externalUserId: string,
    patch: HandoffIntakePatch,
    projectId: string = DEFAULT_PROJECT_ID,
  ): Promise<void> {
    await this.db.query(
      `UPDATE sessions
       SET handoff_bff_name = COALESCE($1, handoff_bff_name),
           handoff_contact = COALESCE($2, handoff_contact),
           handoff_action = COALESCE($3, handoff_action),
           handoff_time = COALESCE($4, handoff_time),
           updated_at = $5
       WHERE project_id = $6 AND channel = $7 AND external_user_id = $8`,
      [
        patch.bff_name ?? null,
        patch.contact ?? null,
        patch.action ?? null,
        patch.time ?? null,
        new Date(),
        projectId,
        channel,
        externalUserId,
      ],
    );
  }

  /**
   * Merges channel/project-specific metadata into session JSONB.
   */
  async mergeMetadata(
    channel: ChannelType,
    externalUserId: string,
    patch: Record<string, unknown>,
    projectId: string = DEFAULT_PROJECT_ID,
  ): Promise<void> {
    const client = await this.db.connect();
    try {
      await client.query('BEGIN');
      const existing = await client.query<{ metadata: unknown }>(
        `SELECT metadata FROM sessions
         WHERE project_id = $1 AND channel = $2 AND external_user_id = $3`,
        [projectId, channel, externalUserId],
      );
      if (existing.rows.length > 0) {
        const merged = {
          ...toMetadata(existing.rows[0]?.metadata),
          ...patch,
        };
        await client.query(
          `UPDATE sessions
           SET metadata = $1::jsonb, updated_at = $2
           WHERE project_id = $3 AND channel = $4 AND external_user_id = $5`,
          [JSON.stringify(merged), new Date(), projectId, channel, externalUserId],
        );
      }
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  /**
   * Increments the handoff follow-up prompt counter and returns the updated count.
   */
  async incrementHandoffPromptCount(
    channel: ChannelType,
    externalUserId: string,
    projectId: string = DEFAULT_PROJECT_ID,
  ): Promise<number> {
    const res = await this.db.query<{ handoff_prompt_count: number }>(
      `UPDATE sessions
       SET handoff_prompt_count = handoff_prompt_count + 1, updated_at = $1
       WHERE project_id = $2 AND channel = $3 AND external_user_id = $4
       RETURNING handoff_prompt_count`,
      [new Date(), projectId, channel, externalUserId],
    );
    return Number(res.rows[0]?.handoff_prompt_count ?? 0);
  }

  /**
   * Resets handoff state and returns the session to BOT mode while preserving disclosed_bot.
   */
  async resetHandoffState(
    channel: ChannelType,
    externalUserId: string,
    projectId: string = DEFAULT_PROJECT_ID,
  ): Promise<void> {
    await this.db.query(RESET_SESSION_HANDOFF_SQL, [
      new Date(),
      projectId,
      channel,
      externalUserId,
    ]);
  }

  /**
   * Appends a sanitized message record to conversation history.
   */
  async appendMessage(
    channel: ChannelType,
    externalUserId: string,
    role: MessageRole,
    contentType: ContentType,
    textSanitized: string,
    intent: string | null = null,
    projectId: string = DEFAULT_PROJECT_ID,
    metadata: Record<string, unknown> = {},
  ): Promise<MessageRecord> {
    const res = await this.db.query(
      `INSERT INTO messages (
         project_id, channel, external_user_id, role, content_type,
         text_sanitized, intent, metadata, created_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9)
       RETURNING *`,
      [
        projectId,
        channel,
        externalUserId,
        role,
        contentType,
        textSanitized,
        intent,
        JSON.stringify(metadata),
        new Date(),
      ],
    );
    return mapMessageRow(res.rows[0]!);
  }

  /**
   * Returns up to `limit` most recent messages ordered oldest-to-newest for LLM context.
   */
  async getRecentMessages(
    channel: ChannelType,
    externalUserId: string,
    limit = 12,
    projectId: string = DEFAULT_PROJECT_ID,
  ): Promise<MessageRecord[]> {
    const safeLimit = Math.max(0, limit);
    if (safeLimit === 0) {
      return [];
    }
    const res = await this.db.query(
      `SELECT * FROM messages
       WHERE project_id = $1 AND channel = $2 AND external_user_id = $3
       ORDER BY id DESC
       LIMIT $4`,
      [projectId, channel, externalUserId, safeLimit],
    );
    return res.rows.map(mapMessageRow).reverse();
  }

  /**
   * Deletes messages older than `retentionDays` and caps retained messages per user to `maxPerUser`.
   */
  async pruneOldMessages(retentionDays = 30, maxPerUser = 50): Promise<void> {
    const cutoff = new Date(Date.now() - retentionDays * 86_400_000);
    const safeMax = Math.max(0, maxPerUser);
    const client = await this.db.connect();

    try {
      await client.query('BEGIN');
      await client.query('DELETE FROM messages WHERE created_at < $1', [cutoff]);

      const groupRes = await client.query<{
        project_id: string;
        channel: ChannelType;
        external_user_id: string;
        cnt: number | string;
      }>(
        `SELECT project_id, channel, external_user_id, COUNT(*)::int AS cnt
         FROM messages
         GROUP BY project_id, channel, external_user_id`,
      );

      for (const user of groupRes.rows) {
        if (Number(user.cnt) <= safeMax) {
          continue;
        }
        await client.query(
          `DELETE FROM messages
           WHERE project_id = $1 AND channel = $2 AND external_user_id = $3
             AND id NOT IN (
               SELECT id FROM messages
               WHERE project_id = $1 AND channel = $2 AND external_user_id = $3
               ORDER BY id DESC
               LIMIT $4
             )`,
          [user.project_id, user.channel, user.external_user_id, safeMax],
        );
      }

      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  /**
   * Creates an open handoff ticket mapped to a forum topic ID.
   */
  async createTicket(
    channel: ChannelType,
    externalUserId: string,
    forumTopicId: number,
    reason: string,
    projectId: string = DEFAULT_PROJECT_ID,
    metadata: Record<string, unknown> = {},
  ): Promise<HandoffTicketRecord> {
    const res = await this.db.query(
      `INSERT INTO handoff_tickets (
         project_id, channel, external_user_id, forum_topic_id,
         reason, status, metadata, opened_at
       ) VALUES ($1, $2, $3, $4, $5, 'open', $6::jsonb, $7)
       RETURNING *`,
      [projectId, channel, externalUserId, forumTopicId, reason, JSON.stringify(metadata), new Date()],
    );
    return mapTicketRow(res.rows[0]!);
  }

  /**
   * Finds the most recent open handoff ticket for a user on a channel, if any.
   */
  async getOpenTicketByUser(
    channel: ChannelType,
    externalUserId: string,
    projectId: string = DEFAULT_PROJECT_ID,
  ): Promise<HandoffTicketRecord | null> {
    const res = await this.db.query(
      `SELECT * FROM handoff_tickets
       WHERE project_id = $1 AND channel = $2 AND external_user_id = $3 AND status = 'open'
       ORDER BY id DESC
       LIMIT 1`,
      [projectId, channel, externalUserId],
    );
    return res.rows[0] ? mapTicketRow(res.rows[0]) : null;
  }

  /**
   * Counts currently open handoff tickets across all channels.
   */
  async countOpenTickets(): Promise<number> {
    const res = await this.db.query<{ count: number }>(
      `SELECT COUNT(*)::int AS count FROM handoff_tickets WHERE status = 'open'`,
    );
    return Number(res.rows[0]?.count ?? 0);
  }

  /**
   * Finds the open handoff ticket associated with a forum topic ID, if any.
   */
  async getOpenTicketByTopic(forumTopicId: number): Promise<HandoffTicketRecord | null> {
    const res = await this.db.query(
      `SELECT * FROM handoff_tickets
       WHERE forum_topic_id = $1 AND status = 'open'
       ORDER BY id DESC
       LIMIT 1`,
      [forumTopicId],
    );
    return res.rows[0] ? mapTicketRow(res.rows[0]) : null;
  }

  /**
   * Marks the open ticket for a forum topic as resolved and resets the user's session back to BOT mode.
   */
  async resolveTicketByTopic(
    forumTopicId: number,
    resolvedBy: string,
  ): Promise<HandoffTicketRecord | null> {
    const client = await this.db.connect();
    try {
      await client.query('BEGIN');
      const foundRes = await client.query(
        `SELECT * FROM handoff_tickets
         WHERE forum_topic_id = $1 AND status = 'open'
         ORDER BY id DESC
         LIMIT 1`,
        [forumTopicId],
      );
      const found = foundRes.rows[0];
      if (!found) {
        await client.query('COMMIT');
        return null;
      }

      const now = new Date();
      const updatedRes = await client.query(
        `UPDATE handoff_tickets
         SET status = 'resolved', resolved_at = $1, resolved_by = $2
         WHERE id = $3
         RETURNING *`,
        [now, resolvedBy, found.id],
      );

      await client.query(RESET_SESSION_HANDOFF_SQL, [
        now,
        found.project_id,
        found.channel,
        found.external_user_id,
      ]);

      await client.query('COMMIT');
      return mapTicketRow(updatedRes.rows[0]!);
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }
}
