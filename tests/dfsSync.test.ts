import { describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DfsSync } from '../src/knowledge/dfsSync.js';

describe('DfsSync', () => {
  it('syncs bfs-api endpoints atomically, formats Asia/Yangon times, and flags KB prize fallback when prize-tiers is empty', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dfs-'));
    try {
      const snapshotPath = join(dir, 'nested', 'dfs-live.json');
      const fetchMock = vi.fn(async (url: string) => {
        if (url.endsWith('/get-latest-contest')) {
          return new Response(
            JSON.stringify({
              data: {
                id: 42,
                title: 'နေ့စဉ်ခန့်မှန်းပြိုင်ပွဲ (27-12-2026)',
                status: 'open',
                entry_fee: 0,
                coin_prize_pool: 0,
                star_prize_pool: 1000,
                prediction_deadline: '2026-12-27T12:00:00Z',
                started_at: '2026-12-27T05:30:00Z',
                finished_at: '2026-12-28T02:45:00Z',
                entries_count: 15,
              },
            }),
          );
        }
        if (url.includes('/contest-fixtures')) {
          return new Response(
            JSON.stringify({
              data: {
                data: [
                  {
                    id: 1,
                    fixture: {
                      id: 9,
                      fixture_date: '2026-12-27T14:00:00Z',
                      home_team: { name: 'Arsenal' },
                      away_team: { name: 'Chelsea' },
                      league: { name: 'EPL' },
                    },
                  },
                ],
              },
            }),
          );
        }
        if (url.endsWith('/contest-schedule-info')) {
          return new Response(JSON.stringify({ data: { state: 'open' } }));
        }
        if (url.endsWith('/prize-tiers')) {
          return new Response(JSON.stringify({ data: [] }));
        }
        if (url.endsWith('/onboarding-config')) {
          return new Response(
            JSON.stringify({ data: { star_per_prediction: 0.5, star_reward_target_count: 10 } }),
          );
        }
        throw new Error(`Unexpected URL ${url}`);
      });

      const sync = new DfsSync({
        baseUrl: 'http://api.test/api/',
        snapshotPath,
        intervalMs: 300000,
        staleAfterMs: 3600000,
        fetchImpl: fetchMock as unknown as typeof fetch,
      });

      const snap = await sync.syncOnce();
      expect(snap?.contest?.id).toBe(42);
      expect(snap?.isPaidContest).toBe(false);
      expect(snap?.useKbPrizeFallback).toBe(true);
      expect(snap?.contest?.predictionDeadlineYangon).toContain('18:30');
      expect(snap?.fixtures).toHaveLength(1);
      expect(snap?.fixtures[0]?.homeTeam).toBe('Arsenal');
      expect(snap?.fixtures[0]?.fixtureDateYangon).toContain('20:30');
      expect(snap?.starPerPrediction).toBe(0.5);
      expect(snap?.starRewardTargetCount).toBe(10);

      const disk = JSON.parse(readFileSync(snapshotPath, 'utf8'));
      expect(disk.contest.id).toBe(42);
      expect(existsSync(`${snapshotPath}.tmp`)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('preserves previous snapshot when bfs-api fails and marks isStale past threshold', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dfs-stale-'));
    try {
      const snapshotPath = join(dir, 'dfs-live.json');
      let fail = false;
      const fetchMock = vi.fn(async (url: string) => {
        if (fail) throw new Error('ECONNREFUSED');
        if (url.endsWith('/get-latest-contest')) {
          return new Response(
            JSON.stringify({
              data: { id: 1, title: 'DFS', status: 'open', entry_fee: 100, coin_prize_pool: 2000 },
            }),
          );
        }
        return new Response(JSON.stringify({ data: [] }));
      });

      const sync = new DfsSync({
        baseUrl: 'http://api.test/api',
        snapshotPath,
        intervalMs: 300000,
        staleAfterMs: 10,
        fetchImpl: fetchMock as unknown as typeof fetch,
      });

      const ok = await sync.syncOnce();
      expect(ok?.isPaidContest).toBe(true);

      fail = true;
      await new Promise((r) => setTimeout(r, 25));
      const failedResult = await sync.syncOnce();
      expect(failedResult).toBeNull();

      const staleSnap = sync.getSnapshot();
      expect(staleSnap?.contest?.id).toBe(1);
      expect(staleSnap?.isStale).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('disables KB prize fallback when prize tiers are present and handles null active contest', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dfs-tiers-'));
    try {
      const snapshotPath = join(dir, 'dfs-live.json');
      let hasContest = true;
      const fetchMock = vi.fn(async (url: string) => {
        if (url.endsWith('/get-latest-contest')) {
          return new Response(
            JSON.stringify({
              data: hasContest ? { id: 7, title: 'DFS 7', status: 'open', entry_fee: 0, coin_prize_pool: 0 } : null,
            }),
          );
        }
        if (url.includes('/contest-fixtures')) {
          return new Response(
            JSON.stringify({
              data: [
                {
                  id: 10,
                  fixture_date: '2026-12-27T15:00:00Z',
                  home_team: { name: 'Liverpool' },
                  away_team: { name: 'Man City' },
                  league: { name: 'EPL' },
                  status: 'NS',
                },
              ],
            }),
          );
        }
        if (url.endsWith('/prize-tiers')) {
          return new Response(
            JSON.stringify({ data: [{ rank: 1, prize: 600, type: 'star' }] }),
          );
        }
        if (url.endsWith('/contest-schedule-info')) {
          return new Response(JSON.stringify({ data: { state: 'waiting', message: 'Next round soon' } }));
        }
        if (url.endsWith('/onboarding-config')) {
          return new Response(JSON.stringify({ data: { star_per_prediction: 1, star_reward_target_count: 10 } }));
        }
        throw new Error(`Unexpected URL ${url}`);
      });

      const sync = new DfsSync({
        baseUrl: 'http://api.test/api',
        snapshotPath,
        intervalMs: 300000,
        staleAfterMs: 3600000,
        fetchImpl: fetchMock as unknown as typeof fetch,
      });

      const snap1 = await sync.syncOnce();
      expect(snap1?.useKbPrizeFallback).toBe(false);
      expect(snap1?.prizeTiers).toHaveLength(1);
      expect(snap1?.fixtures[0]?.homeTeam).toBe('Liverpool');

      hasContest = false;
      fetchMock.mockClear();
      const snap2 = await sync.syncOnce();
      expect(snap2?.contest).toBeNull();
      expect(snap2?.fixtures).toEqual([]);
      expect(snap2?.useKbPrizeFallback).toBe(true);
      expect(fetchMock).not.toHaveBeenCalledWith(expect.stringContaining('/contest-fixtures'), expect.anything());
      expect(fetchMock).not.toHaveBeenCalledWith(expect.stringContaining('/prize-tiers'), expect.anything());
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('hydrates persisted snapshot from disk and supports start/stop interval', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dfs-disk-'));
    try {
      const snapshotPath = join(dir, 'dfs-live.json');
      writeFileSync(
        snapshotPath,
        JSON.stringify({
          syncedAt: new Date(Date.now() - 5000).toISOString(),
          isStale: false,
          isPaidContest: false,
          useKbPrizeFallback: true,
          contest: { id: 99, title: 'Cached', status: 'open' },
          fixtures: [],
          scheduleInfo: null,
          prizeTiers: [],
          starPerPrediction: 0.5,
          starRewardTargetCount: 10,
        }),
      );

      const sync = new DfsSync({
        baseUrl: 'http://api.test/api',
        snapshotPath,
        intervalMs: 60000,
        staleAfterMs: 1000,
        fetchImpl: vi.fn() as unknown as typeof fetch,
      });

      const loaded = sync.getSnapshot();
      expect(loaded?.contest?.id).toBe(99);
      expect(loaded?.isStale).toBe(true);

      sync.start();
      sync.start();
      sync.stop();
      sync.stop();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('treats empty {} or missing-id /get-latest-contest payloads as null contest', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dfs-empty-'));
    try {
      const snapshotPath = join(dir, 'dfs-live.json');
      const fetchMock = vi.fn(async (url: string) => {
        if (url.endsWith('/get-latest-contest')) {
          return new Response(JSON.stringify({ data: {} }));
        }
        return new Response(JSON.stringify({ data: [] }));
      });

      const sync = new DfsSync({
        baseUrl: 'http://api.test/api',
        snapshotPath,
        intervalMs: 300000,
        staleAfterMs: 3600000,
        fetchImpl: fetchMock as unknown as typeof fetch,
      });

      const snap = await sync.syncOnce();
      expect(snap?.contest).toBeNull();
      expect(snap?.fixtures).toEqual([]);
      expect(fetchMock).not.toHaveBeenCalledWith(expect.stringContaining('/contest-fixtures'), expect.anything());
      expect(fetchMock).not.toHaveBeenCalledWith(expect.stringContaining('/prize-tiers'), expect.anything());
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
