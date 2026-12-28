import type { ReplyButton } from '../channels/types.js';
import type { DfsLiveSnapshot } from '../knowledge/dfsSync.js';

export const REPLY_ACTION_KEYS = [
  'dfs_predictions',
  'dfs_prize_pool',
  'dfs_leaderboard',
  'match_detail',
  'open_dfs_web',
  'download_android',
  'star_shop',
] as const;

export type ReplyActionKey = (typeof REPLY_ACTION_KEYS)[number];

export const DEFAULT_DFS_WEB_BASE_URL = 'https://dailyfantasysoccer.com';
const ANDROID_APP_URL = 'https://bffsports.info/app';
const STAR_SHOP_URL = 'https://bffsports.com/shop/star';
const DEFAULT_MAX_BUTTONS = 3;

const LIVE_DFS_ACTIONS = new Set<ReplyActionKey>([
  'dfs_predictions',
  'dfs_prize_pool',
  'dfs_leaderboard',
  'match_detail',
]);

export interface ResolveReplyButtonsInput {
  actions: readonly ReplyActionKey[];
  selectedFixtureId?: number | null;
  dfsSnapshot: DfsLiveSnapshot | null;
  dfsWebBaseUrl?: string;
  suppress?: boolean;
  maxButtons?: number;
}

function buildLiveMatchButton(
  baseUrl: string,
  snapshot: DfsLiveSnapshot,
  selectedFixtureId: number | null | undefined,
): ReplyButton | null {
  const contestId = snapshot.contest?.id;
  if (!contestId || !selectedFixtureId) {
    return null;
  }
  const fixture = snapshot.fixtures.find((f) => f.id === selectedFixtureId);
  if (!fixture) {
    return null;
  }
  return {
    label: `🔎 ${fixture.homeTeam} vs ${fixture.awayTeam}`,
    url: `${baseUrl}/contests/${encodeURIComponent(String(contestId))}/matches/${encodeURIComponent(String(fixture.id))}`,
  };
}

/**
 * Resolves validated action enum keys from Gemini/PreGuard into verified URL buttons.
 * Never trusts free-form URLs; drops live contest links when DFS data is missing, stale, or paid.
 */
export function resolveReplyButtons(input: ResolveReplyButtonsInput): ReplyButton[] {
  if (input.suppress || input.actions.length === 0) {
    return [];
  }

  const baseUrl = (input.dfsWebBaseUrl?.trim() || DEFAULT_DFS_WEB_BASE_URL).replace(/\/+$/, '');
  const maxButtons = Math.max(0, input.maxButtons ?? DEFAULT_MAX_BUTTONS);
  const snapshot = input.dfsSnapshot;
  const isPaid = Boolean(snapshot?.isPaidContest);
  const liveSnapshot = snapshot && !snapshot.isStale && !isPaid ? snapshot : null;

  const resolved: ReplyButton[] = [];
  const seenUrls = new Set<string>();
  let droppedLiveDueToStaleOrMissing = false;

  const pushUnique = (btn: ReplyButton | null) => {
    if (!btn || seenUrls.has(btn.url) || resolved.length >= maxButtons) {
      return;
    }
    seenUrls.add(btn.url);
    resolved.push(btn);
  };

  for (const action of input.actions) {
    if (LIVE_DFS_ACTIONS.has(action) && !liveSnapshot) {
      if (!isPaid) {
        droppedLiveDueToStaleOrMissing = true;
      }
      continue;
    }

    switch (action) {
      case 'dfs_predictions':
        pushUnique({ label: '⚽ ပွဲစဉ်အားလုံးကြည့်ရန်', url: `${baseUrl}/predictions` });
        break;
      case 'dfs_prize_pool':
        pushUnique({ label: '🏆 ဆုကြေးဇယား', url: `${baseUrl}/prize-pool` });
        break;
      case 'dfs_leaderboard':
        pushUnique({ label: '📊 Leaderboard', url: `${baseUrl}/leaderboard` });
        break;
      case 'match_detail':
        if (liveSnapshot) {
          pushUnique(buildLiveMatchButton(baseUrl, liveSnapshot, input.selectedFixtureId));
        }
        break;
      case 'open_dfs_web':
        pushUnique({ label: '🌐 Web မှ ဆော့ရန်', url: baseUrl });
        break;
      case 'download_android':
        pushUnique({ label: '📲 Android App ဒေါင်းရန်', url: ANDROID_APP_URL });
        break;
      case 'star_shop':
        pushUnique({ label: '★ Star / Coin ဝယ်ရန်', url: STAR_SHOP_URL });
        break;
    }
  }

  if (resolved.length === 0 && droppedLiveDueToStaleOrMissing) {
    pushUnique({ label: '🌐 Web မှ ဆော့ရန်', url: baseUrl });
  }

  return resolved;
}
