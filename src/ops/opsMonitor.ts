import type { DfsLiveSnapshot } from '../knowledge/dfsSync.js';

export interface OpsMonitorOptions {
  alertCooldownMs: number;
  failureThreshold?: number;
  sendAlert?: (message: string) => Promise<void>;
  now?: () => number;
  onAlertError?: (err: unknown) => void;
}

export interface OpsStatusInput {
  sqliteOk: boolean;
  kbLoaded: boolean;
  openTickets: number;
  dfsSnapshot: DfsLiveSnapshot | null;
  dfsAgeMs: number | null;
}

/**
 * Tracks runtime sync/LLM health, emits cooldown-throttled admin alerts,
 * and formats /status diagnostics for the Admin Group.
 */
export class OpsMonitor {
  private readonly alertCooldownMs: number;
  private readonly failureThreshold: number;
  private readonly sendAlert?: (message: string) => Promise<void>;
  private readonly now: () => number;
  private readonly onAlertError: (err: unknown) => void;
  private readonly startedAt: number;
  private readonly lastAlertAt = new Map<string, number>();

  private consecutiveDfsFailures = 0;
  private lastDfsSuccessAt: number | null = null;
  private lastDfsError: string | null = null;

  private consecutiveGeminiFailures = 0;
  private lastGeminiSuccessAt: number | null = null;
  private lastGeminiError: string | null = null;

  private totalMessagesProcessed = 0;
  private totalEscalations = 0;
  private totalRateLimited = 0;

  constructor(options: OpsMonitorOptions) {
    this.alertCooldownMs = Math.max(1000, options.alertCooldownMs);
    this.failureThreshold = Math.max(1, options.failureThreshold ?? 3);
    this.sendAlert = options.sendAlert;
    this.now = options.now ?? (() => Date.now());
    this.onAlertError = options.onAlertError ?? (() => {});
    this.startedAt = this.now();
  }

  recordDfsSuccess(): void {
    this.consecutiveDfsFailures = 0;
    this.lastDfsSuccessAt = this.now();
    this.lastDfsError = null;
  }

  recordDfsFailure(err: unknown): void {
    this.consecutiveDfsFailures += 1;
    this.lastDfsError = err instanceof Error ? err.message : String(err);
    if (this.consecutiveDfsFailures >= this.failureThreshold) {
      this.emitThrottledAlert(
        'dfs',
        `⚠️ [Ops Alert] DFS API sync failed ${this.consecutiveDfsFailures}x in a row.\nLast error: ${this.lastDfsError}`,
      );
    }
  }

  recordGeminiSuccess(): void {
    this.consecutiveGeminiFailures = 0;
    this.lastGeminiSuccessAt = this.now();
    this.lastGeminiError = null;
  }

  recordGeminiFailure(err: unknown): void {
    this.consecutiveGeminiFailures += 1;
    this.lastGeminiError = err instanceof Error ? err.message : String(err);
    if (this.consecutiveGeminiFailures >= this.failureThreshold) {
      this.emitThrottledAlert(
        'gemini',
        `⚠️ [Ops Alert] Gemini API failed ${this.consecutiveGeminiFailures}x in a row (falling back to human handoff).\nLast error: ${this.lastGeminiError}`,
      );
    }
  }

  recordMessageProcessed(): void {
    this.totalMessagesProcessed += 1;
  }

  recordEscalation(): void {
    this.totalEscalations += 1;
  }

  recordRateLimited(): void {
    this.totalRateLimited += 1;
  }

  formatStatusReport(input: OpsStatusInput): string {
    const uptimeMin = Math.floor((this.now() - this.startedAt) / 60_000);
    const dfsAgeMin =
      input.dfsAgeMs !== null ? `${Math.round(input.dfsAgeMs / 60_000)}m ago` : 'never';
    const contestTitle = input.dfsSnapshot?.contest?.title ?? 'None';
    const dfsState = !input.dfsSnapshot
      ? 'missing'
      : input.dfsSnapshot.isStale
        ? `STALE (${dfsAgeMin})`
        : `fresh (${dfsAgeMin})`;

    return [
      '📊 LonLon Bot Status',
      `Uptime: ${uptimeMin}m | SQLite: ${input.sqliteOk ? 'OK' : 'ERR'} | KB: ${input.kbLoaded ? 'OK' : 'ERR'}`,
      `DFS Sync: ${dfsState} | Contest: ${contestTitle}`,
      `Open Tickets: ${input.openTickets} | Total Escalations: ${this.totalEscalations}`,
      `Processed: ${this.totalMessagesProcessed} | Rate-limited: ${this.totalRateLimited}`,
      `Errors (consec): DFS=${this.consecutiveDfsFailures}, Gemini=${this.consecutiveGeminiFailures}`,
    ].join('\n');
  }

  private emitThrottledAlert(key: string, message: string): void {
    if (!this.sendAlert) {
      return;
    }
    const current = this.now();
    const prev = this.lastAlertAt.get(key);
    if (prev !== undefined && current - prev < this.alertCooldownMs) {
      return;
    }
    this.lastAlertAt.set(key, current);
    Promise.resolve()
      .then(() => this.sendAlert!(message))
      .catch((err) => this.onAlertError(err));
  }
}
