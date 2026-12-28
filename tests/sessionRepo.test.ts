import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import type { PgPoolLike } from '../src/state/db.js';
import { SessionRepo } from '../src/state/sessionRepo.js';
import { createTestDb } from './helpers/testDb.js';

describe('initDatabase', () => {
  it('initializes Postgres schema tables idempotently', async () => {
    const { pool } = await createTestDb();
    try {
      const { rows } = await pool.query<{ table_name: string }>(
        "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' ORDER BY table_name",
      );
      const tableNames = rows.map((r) => r.table_name);
      expect(tableNames).toContain('sessions');
      expect(tableNames).toContain('messages');
      expect(tableNames).toContain('handoff_tickets');
    } finally {
      await pool.end();
    }
  });
});

describe('SessionRepo', () => {
  let pool: PgPoolLike;
  let repo: SessionRepo;

  beforeEach(async () => {
    ({ pool, repo } = await createTestDb());
  });

  afterEach(async () => {
    await pool.end();
  });

  it('creates and isolates sessions by (project_id, channel, externalUserId)', async () => {
    const tg = await repo.getOrCreateSession('telegram', '101', 'mgmg', 'Mg Mg');
    const fb = await repo.getOrCreateSession('messenger', '101', null, 'FB User');
    const otherProj = await repo.getOrCreateSession('telegram', '101', 'other', 'Other', 'dfs_v2');

    expect(tg.mode).toBe('BOT');
    expect(tg.project_id).toBe('bff');
    expect(tg.metadata).toEqual({});
    expect(fb.channel).toBe('messenger');
    expect(otherProj.project_id).toBe('dfs_v2');
    expect(tg.disclosed_bot).toBe(0);

    // Re-fetching with null username preserves previously stored username
    const tgAgain = await repo.getOrCreateSession('telegram', '101', null, 'Mg Mg');
    expect(tgAgain.username).toBe('mgmg');
  });

  it('merges JSONB metadata without clobbering existing keys', async () => {
    await repo.getOrCreateSession('telegram', '120', 'u', 'U');
    await repo.mergeMetadata('telegram', '120', { lang: 'my', tier: 'free' });
    await repo.mergeMetadata('telegram', '120', { tier: 'vip', source: 'promo' });

    const session = await repo.getOrCreateSession('telegram', '120');
    expect(session.metadata).toEqual({ lang: 'my', tier: 'vip', source: 'promo' });
  });

  it('marks disclosed_bot and increments handoff prompt count', async () => {
    await repo.getOrCreateSession('telegram', '150', null, 'Hla');
    await repo.markDisclosed('telegram', '150');
    expect((await repo.getOrCreateSession('telegram', '150', null, 'Hla')).disclosed_bot).toBe(1);

    expect(await repo.incrementHandoffPromptCount('telegram', '150')).toBe(1);
    expect(await repo.incrementHandoffPromptCount('telegram', '150')).toBe(2);
    expect(
      (await repo.getOrCreateSession('telegram', '150', null, 'Hla')).handoff_prompt_count,
    ).toBe(2);

    await repo.resetHandoffState('telegram', '150');
    const reset = await repo.getOrCreateSession('telegram', '150', null, 'Hla');
    expect(reset.mode).toBe('BOT');
    expect(reset.handoff_prompt_count).toBe(0);
    expect(reset.disclosed_bot).toBe(1);
  });

  it('tracks handoff fields, tickets, and resolves back to BOT mode', async () => {
    await repo.getOrCreateSession('telegram', '202', null, 'Aung');
    const ticket = await repo.createTicket('telegram', '202', 999, 'deposit_missing');
    expect(await repo.countOpenTickets()).toBe(1);

    await repo.updateMode('telegram', '202', 'COLLECTING_HANDOFF', 999, 'deposit_missing');
    await repo.mergeHandoffInfo('telegram', '202', {
      bff_name: 'aung123',
      contact: '0912345678',
    });
    // Subsequent partial patch preserves existing bff_name and contact
    await repo.mergeHandoffInfo('telegram', '202', {
      action: 'deposit 5000',
      time: '14:30',
    });

    const foundByTopic = await repo.getOpenTicketByTopic(999);
    expect(foundByTopic?.id).toBe(ticket.id);
    const foundByUser = await repo.getOpenTicketByUser('telegram', '202');
    expect(foundByUser?.id).toBe(ticket.id);

    const session = await repo.getOrCreateSession('telegram', '202', null, 'Aung');
    expect(session.handoff_bff_name).toBe('aung123');
    expect(session.handoff_contact).toBe('0912345678');
    expect(session.handoff_action).toBe('deposit 5000');
    expect(session.handoff_time).toBe('14:30');

    await repo.resolveTicketByTopic(999, 'admin_nyunt');
    expect(await repo.countOpenTickets()).toBe(0);
    const resolvedSession = await repo.getOrCreateSession('telegram', '202', null, 'Aung');
    expect(resolvedSession.mode).toBe('BOT');
    expect(resolvedSession.active_topic_id).toBeNull();
    expect(resolvedSession.handoff_bff_name).toBeNull();
    expect(await repo.getOpenTicketByTopic(999)).toBeNull();
    expect(await repo.getOpenTicketByUser('telegram', '202')).toBeNull();
  });

  it('prunes messages older than retention window or beyond 50 per user', async () => {
    await repo.getOrCreateSession('telegram', '303', null, 'Su');
    await repo.getOrCreateSession('telegram', '404', null, 'Aye');
    for (let i = 1; i <= 55; i++) {
      await repo.appendMessage('telegram', '303', 'user', 'text', `msg ${i}`, null);
    }
    await repo.appendMessage('telegram', '404', 'user', 'text', 'other user msg', null);

    // Backdate one message for user 404 beyond 30 days
    const oldDate = new Date(Date.now() - 31 * 86_400_000).toISOString();
    await pool.query("UPDATE messages SET created_at = $1 WHERE external_user_id = '404'", [
      oldDate,
    ]);

    await repo.pruneOldMessages(30, 50);
    const recent = await repo.getRecentMessages('telegram', '303', 60);
    expect(recent).toHaveLength(50);
    expect(recent[0].text_sanitized).toBe('msg 6');
    expect(recent[49].text_sanitized).toBe('msg 55');

    expect(await repo.getRecentMessages('telegram', '404', 10)).toHaveLength(0);
  });
});
