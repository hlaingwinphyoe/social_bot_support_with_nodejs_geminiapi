import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import type Database from 'better-sqlite3';
import { initDatabase } from '../src/state/db.js';
import { SessionRepo } from '../src/state/sessionRepo.js';

describe('initDatabase', () => {
  it('creates parent directory, enables WAL mode, and initializes schema tables', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sba-db-test-'));
    const dbPath = path.join(tmpDir, 'nested', 'bot.db');

    const db = initDatabase(dbPath);
    try {
      expect(fs.existsSync(dbPath)).toBe(true);
      const journalMode = db.pragma('journal_mode', { simple: true });
      expect(journalMode).toBe('wal');

      const tables = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
        .all() as Array<{ name: string }>;
      const tableNames = tables.map((t) => t.name);
      expect(tableNames).toContain('sessions');
      expect(tableNames).toContain('messages');
      expect(tableNames).toContain('handoff_tickets');
    } finally {
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('SessionRepo', () => {
  let db: Database.Database;
  let repo: SessionRepo;

  beforeEach(() => {
    db = initDatabase(':memory:');
    repo = new SessionRepo(db);
  });

  afterEach(() => {
    db.close();
  });

  it('creates and isolates sessions by (channel, externalUserId)', () => {
    const tg = repo.getOrCreateSession('telegram', '101', 'mgmg', 'Mg Mg');
    const fb = repo.getOrCreateSession('messenger', '101', null, 'FB User');
    expect(tg.mode).toBe('BOT');
    expect(fb.channel).toBe('messenger');
    expect(tg.disclosed_bot).toBe(0);

    // Re-fetching with null username preserves previously stored username
    const tgAgain = repo.getOrCreateSession('telegram', '101', null, 'Mg Mg');
    expect(tgAgain.username).toBe('mgmg');
  });

  it('marks disclosed_bot and increments handoff prompt count', () => {
    repo.getOrCreateSession('telegram', '150', null, 'Hla');
    repo.markDisclosed('telegram', '150');
    expect(repo.getOrCreateSession('telegram', '150', null, 'Hla').disclosed_bot).toBe(1);

    expect(repo.incrementHandoffPromptCount('telegram', '150')).toBe(1);
    expect(repo.incrementHandoffPromptCount('telegram', '150')).toBe(2);
    expect(repo.getOrCreateSession('telegram', '150', null, 'Hla').handoff_prompt_count).toBe(2);

    repo.resetHandoffState('telegram', '150');
    const reset = repo.getOrCreateSession('telegram', '150', null, 'Hla');
    expect(reset.mode).toBe('BOT');
    expect(reset.handoff_prompt_count).toBe(0);
    expect(reset.disclosed_bot).toBe(1);
  });

  it('tracks handoff fields, tickets, and resolves back to BOT mode', () => {
    repo.getOrCreateSession('telegram', '202', null, 'Aung');
    const ticket = repo.createTicket('telegram', '202', 999, 'deposit_missing');
    repo.updateMode('telegram', '202', 'COLLECTING_HANDOFF', 999, 'deposit_missing');
    repo.mergeHandoffInfo('telegram', '202', {
      bff_name: 'aung123',
      contact: '0912345678',
    });
    // Subsequent partial patch preserves existing bff_name and contact
    repo.mergeHandoffInfo('telegram', '202', {
      action: 'deposit 5000',
      time: '14:30',
    });

    const foundByTopic = repo.getOpenTicketByTopic(999);
    expect(foundByTopic?.id).toBe(ticket.id);
    const foundByUser = repo.getOpenTicketByUser('telegram', '202');
    expect(foundByUser?.id).toBe(ticket.id);

    const session = repo.getOrCreateSession('telegram', '202', null, 'Aung');
    expect(session.handoff_bff_name).toBe('aung123');
    expect(session.handoff_contact).toBe('0912345678');
    expect(session.handoff_action).toBe('deposit 5000');
    expect(session.handoff_time).toBe('14:30');

    repo.resolveTicketByTopic(999, 'admin_nyunt');
    const resolvedSession = repo.getOrCreateSession('telegram', '202', null, 'Aung');
    expect(resolvedSession.mode).toBe('BOT');
    expect(resolvedSession.active_topic_id).toBeNull();
    expect(resolvedSession.handoff_bff_name).toBeNull();
    expect(repo.getOpenTicketByTopic(999)).toBeNull();
    expect(repo.getOpenTicketByUser('telegram', '202')).toBeNull();
  });

  it('prunes messages older than retention window or beyond 50 per user', () => {
    repo.getOrCreateSession('telegram', '303', null, 'Su');
    repo.getOrCreateSession('telegram', '404', null, 'Aye');
    for (let i = 1; i <= 55; i++) {
      repo.appendMessage('telegram', '303', 'user', 'text', `msg ${i}`, null);
    }
    repo.appendMessage('telegram', '404', 'user', 'text', 'other user msg', null);

    // Backdate one message for user 404 beyond 30 days
    const oldDate = new Date(Date.now() - 31 * 86_400_000).toISOString();
    db.prepare("UPDATE messages SET created_at = ? WHERE external_user_id = '404'").run(oldDate);

    repo.pruneOldMessages(30, 50);
    const recent = repo.getRecentMessages('telegram', '303', 60);
    expect(recent).toHaveLength(50);
    expect(recent[0].text_sanitized).toBe('msg 6');
    expect(recent[49].text_sanitized).toBe('msg 55');

    expect(repo.getRecentMessages('telegram', '404', 10)).toHaveLength(0);
  });
});
