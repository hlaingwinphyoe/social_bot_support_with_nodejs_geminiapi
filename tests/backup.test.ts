import { describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { initDatabase } from '../src/state/db.js';
import { SessionRepo } from '../src/state/sessionRepo.js';
import { backupDatabase } from '../src/state/backup.js';

describe('backupDatabase', () => {
  it('writes an online SQLite backup and prunes backups older than keepDays', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bot-backup-'));
    try {
      const dbPath = join(dir, 'bot.db');
      const backupDir = join(dir, 'backups');
      const db = initDatabase(dbPath);
      const repo = new SessionRepo(db);
      repo.getOrCreateSession('telegram', '999', 'testuser', 'Test');

      // Seed an expired backup and a recent backup
      const fs = await import('node:fs');
      fs.mkdirSync(backupDir, { recursive: true });
      writeFileSync(join(backupDir, 'bot-2026-12-10.db'), 'old');
      writeFileSync(join(backupDir, 'bot-2026-12-26.db'), 'recent');

      const dest = await backupDatabase(
        db,
        backupDir,
        7,
        new Date('2026-12-28T05:00:00.000Z'),
      );
      expect(dest).toBe(join(backupDir, 'bot-2026-12-28.db'));
      expect(existsSync(dest)).toBe(true);
      expect(existsSync(join(backupDir, 'bot-2026-12-10.db'))).toBe(false);
      expect(existsSync(join(backupDir, 'bot-2026-12-26.db'))).toBe(true);

      // Verify backup is a valid readable SQLite DB containing the session row
      const restoredDb = initDatabase(dest);
      const restoredRepo = new SessionRepo(restoredDb);
      expect(restoredRepo.getOrCreateSession('telegram', '999', null, null).username).toBe('testuser');
      restoredDb.close();
      db.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
