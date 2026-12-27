import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS sessions (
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
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (channel, external_user_id)
);

CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  channel TEXT NOT NULL DEFAULT 'telegram',
  external_user_id TEXT NOT NULL,
  role TEXT NOT NULL,
  content_type TEXT NOT NULL DEFAULT 'text',
  text_sanitized TEXT NOT NULL,
  intent TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_messages_user_created ON messages(channel, external_user_id, id DESC);

CREATE TABLE IF NOT EXISTS handoff_tickets (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  channel TEXT NOT NULL DEFAULT 'telegram',
  external_user_id TEXT NOT NULL,
  forum_topic_id INTEGER NOT NULL,
  reason TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open',
  opened_at TEXT NOT NULL,
  resolved_at TEXT,
  resolved_by TEXT
);
CREATE INDEX IF NOT EXISTS idx_tickets_topic_status ON handoff_tickets(forum_topic_id, status);
`;

/**
 * Opens the SQLite database (creating parent directories if needed),
 * configures WAL mode and busy timeout, and ensures schema tables exist.
 */
export function initDatabase(dbPath: string): Database.Database {
  if (dbPath !== ':memory:') {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }

  const db = new Database(dbPath);
  db.pragma('journal_mode = WAL');
  db.pragma('busy_timeout = 5000');
  db.exec(SCHEMA_SQL);
  return db;
}
