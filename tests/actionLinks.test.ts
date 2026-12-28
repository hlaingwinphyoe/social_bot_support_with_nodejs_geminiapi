import { describe, expect, it } from 'vitest';
import { resolveReplyButtons } from '../src/engine/actionLinks.js';
import type { DfsLiveSnapshot } from '../src/knowledge/dfsSync.js';

const freshSnapshot: DfsLiveSnapshot = {
  syncedAt: '2026-12-28T10:00:00.000Z',
  isStale: false,
  isPaidContest: false,
  useKbPrizeFallback: false,
  contest: {
    id: 42,
    title: 'Weekend Free DFS',
    status: 'open',
    entryFee: 0,
    coinPrizePool: 0,
    starPrizePool: 1000,
    predictionDeadline: null,
    predictionDeadlineYangon: null,
    startedAt: null,
    startedAtYangon: null,
    finishedAt: null,
    finishedAtYangon: null,
    entriesCount: 120,
  },
  fixtures: [
    {
      id: 701,
      homeTeam: 'Arsenal',
      awayTeam: 'Chelsea',
      league: 'EPL',
      fixtureDate: '2026-12-28T15:00:00.000Z',
      fixtureDateYangon: '28/12/2026, 21:30 (Asia/Yangon)',
      status: 'NS',
    },
    {
      id: 702,
      homeTeam: 'Liverpool',
      awayTeam: 'Everton',
      league: 'EPL',
      fixtureDate: '2026-12-28T17:30:00.000Z',
      fixtureDateYangon: '29/12/2026, 00:00 (Asia/Yangon)',
      status: 'NS',
    },
  ],
  scheduleInfo: null,
  prizeTiers: [],
  starPerPrediction: 0.5,
  starRewardTargetCount: 10,
};

describe('resolveReplyButtons', () => {
  it('resolves DFS predictions, prize pool, and static app/shop links against DFS_WEB_BASE_URL', () => {
    const buttons = resolveReplyButtons({
      actions: ['dfs_predictions', 'dfs_prize_pool', 'download_android'],
      dfsSnapshot: freshSnapshot,
      dfsWebBaseUrl: 'https://dailyfantasysoccer.com/',
    });

    expect(buttons).toEqual([
      { label: '⚽ ပွဲစဉ်အားလုံးကြည့်ရန်', url: 'https://dailyfantasysoccer.com/predictions' },
      { label: '🏆 ဆုကြေးဇယား', url: 'https://dailyfantasysoccer.com/prize-pool' },
      { label: '📲 Android App ဒေါင်းရန်', url: 'https://bffsports.info/app' },
    ]);
  });

  it('resolves match_detail only when selectedFixtureId exists in fresh snapshot fixtures', () => {
    const valid = resolveReplyButtons({
      actions: ['match_detail', 'dfs_predictions'],
      selectedFixtureId: 701,
      dfsSnapshot: freshSnapshot,
      dfsWebBaseUrl: 'https://dailyfantasysoccer.com',
    });
    expect(valid).toEqual([
      {
        label: '🔎 Arsenal vs Chelsea',
        url: 'https://dailyfantasysoccer.com/contests/42/matches/701',
      },
      {
        label: '⚽ ပွဲစဉ်အားလုံးကြည့်ရန်',
        url: 'https://dailyfantasysoccer.com/predictions',
      },
    ]);

    const fabricated = resolveReplyButtons({
      actions: ['match_detail'],
      selectedFixtureId: 99999,
      dfsSnapshot: freshSnapshot,
    });
    expect(fabricated).toEqual([]);
  });

  it('drops live DFS contest/match routes when snapshot is stale or missing and falls back to open_dfs_web', () => {
    const staleButtons = resolveReplyButtons({
      actions: ['dfs_predictions', 'match_detail'],
      selectedFixtureId: 701,
      dfsSnapshot: { ...freshSnapshot, isStale: true },
    });
    expect(staleButtons).toEqual([
      { label: '🌐 Web မှ ဆော့ရန်', url: 'https://dailyfantasysoccer.com' },
    ]);

    const missingButtons = resolveReplyButtons({
      actions: ['dfs_prize_pool'],
      dfsSnapshot: null,
    });
    expect(missingButtons).toEqual([
      { label: '🌐 Web မှ ဆော့ရန်', url: 'https://dailyfantasysoccer.com' },
    ]);
  });

  it('returns no buttons when suppressed or when paid contest prevents live auto-reply', () => {
    expect(
      resolveReplyButtons({
        actions: ['dfs_predictions', 'download_android'],
        dfsSnapshot: freshSnapshot,
        suppress: true,
      }),
    ).toEqual([]);

    expect(
      resolveReplyButtons({
        actions: ['dfs_predictions', 'match_detail'],
        selectedFixtureId: 701,
        dfsSnapshot: { ...freshSnapshot, isPaidContest: true },
      }),
    ).toEqual([]);
  });

  it('deduplicates URLs and enforces the max 3 buttons cap', () => {
    const buttons = resolveReplyButtons({
      actions: [
        'dfs_predictions',
        'dfs_predictions',
        'dfs_prize_pool',
        'dfs_leaderboard',
        'star_shop',
        'download_android',
      ],
      dfsSnapshot: freshSnapshot,
    });

    expect(buttons).toHaveLength(3);
    expect(buttons.map((b) => b.url)).toEqual([
      'https://dailyfantasysoccer.com/predictions',
      'https://dailyfantasysoccer.com/prize-pool',
      'https://dailyfantasysoccer.com/leaderboard',
    ]);
  });
});
