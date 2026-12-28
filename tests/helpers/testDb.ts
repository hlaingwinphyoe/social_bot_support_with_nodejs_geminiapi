import { newDb } from 'pg-mem';
import { initDatabase, type PgPoolLike } from '../../src/state/db.js';
import { SessionRepo } from '../../src/state/sessionRepo.js';

export async function createTestDb(): Promise<{ pool: PgPoolLike; repo: SessionRepo }> {
  const mem = newDb();
  const pgAdapter = mem.adapters.createPg();
  const pool = new pgAdapter.Pool() as unknown as PgPoolLike;
  await initDatabase({ pool });
  return { pool, repo: new SessionRepo(pool) };
}
