import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export interface DfsContestInfo {
  id: number;
  title: string;
  status: string | null;
  entryFee: number;
  coinPrizePool: number;
  starPrizePool: number;
  predictionDeadline: string | null;
  predictionDeadlineYangon: string | null;
  startedAt: string | null;
  startedAtYangon: string | null;
  finishedAt: string | null;
  finishedAtYangon: string | null;
  entriesCount: number | null;
}

export interface DfsFixtureInfo {
  id: number;
  homeTeam: string;
  awayTeam: string;
  league: string | null;
  fixtureDate: string | null;
  fixtureDateYangon: string | null;
  status: string | null;
}

export interface DfsLiveSnapshot {
  syncedAt: string;
  isStale: boolean;
  isPaidContest: boolean;
  useKbPrizeFallback: boolean;
  contest: DfsContestInfo | null;
  fixtures: DfsFixtureInfo[];
  scheduleInfo: Record<string, unknown> | null;
  prizeTiers: Record<string, unknown>[];
  starPerPrediction: number | null;
  starRewardTargetCount: number | null;
}

export interface DfsSyncOptions {
  baseUrl: string;
  snapshotPath: string;
  intervalMs: number;
  staleAfterMs: number;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  onSuccess?: () => void;
  onError?: (err: unknown) => void;
}

const DEFAULT_TIMEOUT_MS = 10_000;

const YANGON_FORMATTER = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Asia/Yangon',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});

function formatYangonTime(iso: string | null | undefined): string | null {
  if (!iso) return null;
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return null;
  return `${YANGON_FORMATTER.format(parsed)} (Asia/Yangon)`;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function unwrapData(payload: unknown): unknown {
  if (isPlainObject(payload) && 'data' in payload) {
    return payload.data;
  }
  return payload;
}

function extractArray(payload: unknown): Record<string, unknown>[] {
  const unwrapped = unwrapData(payload);
  if (Array.isArray(unwrapped)) {
    return unwrapped.filter(isPlainObject);
  }
  if (isPlainObject(unwrapped) && Array.isArray(unwrapped.data)) {
    return unwrapped.data.filter(isPlainObject);
  }
  return [];
}

function toStringOrNull(value: unknown): string | null {
  if (typeof value === 'string' && value.trim().length > 0) return value;
  return null;
}

function toNumberOrNull(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim().length > 0) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function toNumberOrZero(value: unknown): number {
  return toNumberOrNull(value) ?? 0;
}

function extractNamedField(value: unknown, fallback: string): string;
function extractNamedField(value: unknown, fallback: null): string | null;
function extractNamedField(value: unknown, fallback: string | null): string | null {
  if (typeof value === 'string' && value.trim().length > 0) return value;
  if (isPlainObject(value)) {
    const name = toStringOrNull(value.name);
    if (name) return name;
  }
  return fallback;
}

function normalizeContest(raw: Record<string, unknown>): DfsContestInfo {
  const predictionDeadline = toStringOrNull(raw.prediction_deadline);
  const startedAt = toStringOrNull(raw.started_at);
  const finishedAt = toStringOrNull(raw.finished_at);

  return {
    id: toNumberOrZero(raw.id),
    title: toStringOrNull(raw.title) ?? 'DFS Contest',
    status: toStringOrNull(raw.status),
    entryFee: toNumberOrZero(raw.entry_fee),
    coinPrizePool: toNumberOrZero(raw.coin_prize_pool),
    starPrizePool: toNumberOrZero(raw.star_prize_pool),
    predictionDeadline,
    predictionDeadlineYangon: formatYangonTime(predictionDeadline),
    startedAt,
    startedAtYangon: formatYangonTime(startedAt),
    finishedAt,
    finishedAtYangon: formatYangonTime(finishedAt),
    entriesCount: toNumberOrNull(raw.entries_count),
  };
}

function normalizeFixtures(items: Record<string, unknown>[]): DfsFixtureInfo[] {
  return items.map((item) => {
    const f = isPlainObject(item.fixture) ? item.fixture : item;
    const fixtureDate = toStringOrNull(f.fixture_date ?? f.fixtureDate);
    return {
      id: toNumberOrZero(f.id ?? item.id),
      homeTeam: extractNamedField(f.home_team ?? f.homeTeam, 'Unknown'),
      awayTeam: extractNamedField(f.away_team ?? f.awayTeam, 'Unknown'),
      league: extractNamedField(f.league, null),
      fixtureDate,
      fixtureDateYangon: formatYangonTime(fixtureDate),
      status: toStringOrNull(f.status),
    };
  });
}

/**
 * Periodically polls public bfs-api DFS endpoints and persists an atomic JSON
 * snapshot with pre-formatted Asia/Yangon timestamps and staleness tracking.
 */
export class DfsSync {
  private snapshot: DfsLiveSnapshot | null = null;
  private timer: NodeJS.Timeout | null = null;
  private inFlightSync: Promise<DfsLiveSnapshot | null> | null = null;
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;

  constructor(private readonly options: DfsSyncOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.hydrateFromDisk();
  }

  /**
   * Fetches all public DFS endpoints, writes the snapshot atomically, and returns it.
   * Deduplicates concurrent calls and preserves the previous snapshot on failure.
   */
  async syncOnce(): Promise<DfsLiveSnapshot | null> {
    if (this.inFlightSync) {
      return this.inFlightSync;
    }
    this.inFlightSync = this.performSync().finally(() => {
      this.inFlightSync = null;
    });
    return this.inFlightSync;
  }

  private async performSync(): Promise<DfsLiveSnapshot | null> {
    try {
      const latestPayload = await this.fetchJson(`${this.baseUrl}/get-latest-contest`);
      const rawContest = unwrapData(latestPayload);
      const contest =
        isPlainObject(rawContest) && toNumberOrNull(rawContest.id) !== null
          ? normalizeContest(rawContest)
          : null;

      const [fixturesPayload, prizeTiersPayload, schedulePayload, onboardingPayload] =
        await Promise.all([
          contest
            ? this.fetchJson(
                `${this.baseUrl}/contest-fixtures?contest_id=${encodeURIComponent(String(contest.id))}&per_page=50`,
              )
            : Promise.resolve(null),
          contest
            ? this.fetchJson(
                `${this.baseUrl}/contests/${encodeURIComponent(String(contest.id))}/prize-tiers`,
              )
            : Promise.resolve(null),
          this.fetchJson(`${this.baseUrl}/contest-schedule-info`),
          this.fetchJson(`${this.baseUrl}/onboarding-config`),
        ]);

      const fixtures = fixturesPayload ? normalizeFixtures(extractArray(fixturesPayload)) : [];
      const prizeTiers = prizeTiersPayload ? extractArray(prizeTiersPayload) : [];
      const rawSchedule = unwrapData(schedulePayload);
      const rawOnboarding = unwrapData(onboardingPayload);

      const nextSnapshot: DfsLiveSnapshot = {
        syncedAt: new Date().toISOString(),
        isStale: false,
        isPaidContest: contest ? contest.entryFee > 0 || contest.coinPrizePool > 0 : false,
        useKbPrizeFallback: prizeTiers.length === 0,
        contest,
        fixtures,
        scheduleInfo: isPlainObject(rawSchedule) ? rawSchedule : null,
        prizeTiers,
        starPerPrediction: isPlainObject(rawOnboarding)
          ? toNumberOrNull(rawOnboarding.star_per_prediction)
          : null,
        starRewardTargetCount: isPlainObject(rawOnboarding)
          ? toNumberOrNull(rawOnboarding.star_reward_target_count)
          : null,
      };

      this.writeSnapshotAtomically(nextSnapshot);
      this.snapshot = nextSnapshot;
      this.options.onSuccess?.();
      return nextSnapshot;
    } catch (err) {
      if (this.options.onError) {
        this.options.onError(err);
      } else {
        const msg = err instanceof Error ? err.message : String(err);
        console.error(`[DfsSync] syncOnce failed: ${msg}`);
      }
      return null;
    }
  }

  /**
   * Starts the background polling interval (idempotent).
   */
  start(): void {
    if (this.timer !== null) return;
    this.timer = setInterval(() => {
      void this.syncOnce();
    }, this.options.intervalMs);
    this.timer.unref?.();
  }

  /**
   * Stops the background polling interval if active.
   */
  stop(): void {
    if (this.timer === null) return;
    clearInterval(this.timer);
    this.timer = null;
  }

  /**
   * Returns the latest snapshot with isStale computed against staleAfterMs, or null.
   */
  getSnapshot(): DfsLiveSnapshot | null {
    if (!this.snapshot) return null;
    const ageMs = this.getSnapshotAgeMs();
    const isStale = ageMs === null ? true : ageMs > this.options.staleAfterMs;
    return { ...this.snapshot, isStale };
  }

  /**
   * Returns snapshot age in milliseconds, or null if no snapshot is loaded.
   */
  getSnapshotAgeMs(): number | null {
    if (!this.snapshot) return null;
    const syncedMs = Date.parse(this.snapshot.syncedAt);
    if (Number.isNaN(syncedMs)) return null;
    return Math.max(0, Date.now() - syncedMs);
  }

  private async fetchJson(url: string): Promise<unknown> {
    const res = await this.fetchImpl(url, {
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} from ${url}`);
    }
    return res.json();
  }

  private writeSnapshotAtomically(snapshot: DfsLiveSnapshot): void {
    mkdirSync(dirname(this.options.snapshotPath), { recursive: true });
    const tmpPath = `${this.options.snapshotPath}.tmp`;
    writeFileSync(tmpPath, JSON.stringify(snapshot, null, 2), 'utf8');
    renameSync(tmpPath, this.options.snapshotPath);
  }

  private hydrateFromDisk(): void {
    if (!existsSync(this.options.snapshotPath)) return;
    try {
      const parsed = JSON.parse(readFileSync(this.options.snapshotPath, 'utf8')) as DfsLiveSnapshot;
      if (
        parsed &&
        typeof parsed.syncedAt === 'string' &&
        Array.isArray(parsed.fixtures) &&
        Array.isArray(parsed.prizeTiers)
      ) {
        this.snapshot = parsed;
      }
    } catch {
      // Ignore corrupt cached snapshot on startup; next syncOnce() will overwrite it.
    }
  }
}
