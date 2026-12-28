import { mkdirSync, readdirSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import type Database from 'better-sqlite3';

const BACKUP_FILE_RE = /^bot-(\d{4}-\d{2}-\d{2})\.db$/;

/**
 * Runs an online WAL-safe SQLite backup to `<backupDir>/bot-YYYY-MM-DD.db`
 * and prunes backup files older than `keepDays`.
 */
export async function backupDatabase(
  db: Database.Database,
  backupDir: string,
  keepDays: number,
  now: Date = new Date(),
): Promise<string> {
  mkdirSync(backupDir, { recursive: true });
  const dateStamp = now.toISOString().slice(0, 10);
  const destPath = path.join(backupDir, `bot-${dateStamp}.db`);
  await db.backup(destPath);

  const safeKeepDays = Math.max(1, keepDays);
  const cutoffMs = now.getTime() - safeKeepDays * 86_400_000;
  for (const entry of readdirSync(backupDir)) {
    const match = BACKUP_FILE_RE.exec(entry);
    if (!match) {
      continue;
    }
    const fileTimeMs = Date.parse(`${match[1]}T00:00:00.000Z`);
    if (!Number.isNaN(fileTimeMs) && fileTimeMs < cutoffMs) {
      unlinkSync(path.join(backupDir, entry));
    }
  }

  return destPath;
}
