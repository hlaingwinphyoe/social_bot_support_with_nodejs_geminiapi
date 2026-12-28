import { Pool } from 'pg';

export interface PgQueryResult<R = Record<string, unknown>> {
  rows: R[];
}

export interface PgClientLike {
  query<R = Record<string, unknown>>(text: string, params?: unknown[]): Promise<PgQueryResult<R>>;
  release(): void;
}

export interface PgPoolLike {
  query<R = Record<string, unknown>>(text: string, params?: unknown[]): Promise<PgQueryResult<R>>;
  connect(): Promise<PgClientLike>;
  end(): Promise<void>;
}

export type InitDatabaseOptions =
  | { connectionString: string; ssl?: boolean }
  | { pool: PgPoolLike };

const SCHEMA_STATEMENTS = [
  `CREATE TABLE IF NOT EXISTS sessions (
    project_id TEXT NOT NULL DEFAULT 'bff',
    channel TEXT NOT NULL DEFAULT 'telegram',
    external_user_id TEXT NOT NULL,
    username TEXT,
    first_name TEXT,
    mode TEXT NOT NULL DEFAULT 'BOT',
    active_topic_id INTEGER,
    escalation_reason TEXT,
    handoff_bff_name TEXT,
    handoff_contact TEXT,
    handoff_action TEXT,
    handoff_time TEXT,
    handoff_prompt_count INTEGER NOT NULL DEFAULT 0,
    disclosed_bot INTEGER NOT NULL DEFAULT 0,
    metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (project_id, channel, external_user_id)
  )`,
  `CREATE TABLE IF NOT EXISTS messages (
    id SERIAL PRIMARY KEY,
    project_id TEXT NOT NULL DEFAULT 'bff',
    channel TEXT NOT NULL DEFAULT 'telegram',
    external_user_id TEXT NOT NULL,
    role TEXT NOT NULL,
    content_type TEXT NOT NULL DEFAULT 'text',
    text_sanitized TEXT NOT NULL,
    intent TEXT,
    metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `CREATE INDEX IF NOT EXISTS idx_messages_user_created
    ON messages(project_id, channel, external_user_id, id DESC)`,
  `CREATE TABLE IF NOT EXISTS handoff_tickets (
    id SERIAL PRIMARY KEY,
    project_id TEXT NOT NULL DEFAULT 'bff',
    channel TEXT NOT NULL DEFAULT 'telegram',
    external_user_id TEXT NOT NULL,
    forum_topic_id INTEGER NOT NULL,
    reason TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'open',
    metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
    opened_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    resolved_at TIMESTAMPTZ,
    resolved_by TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS idx_tickets_topic_status
    ON handoff_tickets(forum_topic_id, status)`,
];

/**
 * Connects to PostgreSQL (or wraps an injected test pool) and ensures schema tables and indexes exist.
 */
export async function initDatabase(options: InitDatabaseOptions): Promise<PgPoolLike> {
  const pool: PgPoolLike =
    'pool' in options
      ? options.pool
      : (new Pool({
          connectionString: options.connectionString,
          max: 10,
          idleTimeoutMillis: 30_000,
          ...(options.ssl ? { ssl: { rejectUnauthorized: false } } : {}),
        }) as unknown as PgPoolLike);

  for (const stmt of SCHEMA_STATEMENTS) {
    await pool.query(stmt);
  }

  return pool;
}
