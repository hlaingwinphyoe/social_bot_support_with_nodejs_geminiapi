import { describe, expect, it, vi } from 'vitest';
import { OpsMonitor } from '../src/ops/opsMonitor.js';

describe('OpsMonitor', () => {
  it('throttles consecutive failure alerts and formats status report', async () => {
    let now = 1_000_000;
    const sendAlert = vi.fn(async () => {});
    const monitor = new OpsMonitor({
      alertCooldownMs: 1_800_000,
      failureThreshold: 3,
      sendAlert,
      now: () => now,
    });

    monitor.recordDfsFailure(new Error('timeout 1'));
    monitor.recordDfsFailure(new Error('timeout 2'));
    expect(sendAlert).not.toHaveBeenCalled();

    monitor.recordDfsFailure(new Error('timeout 3'));
    await Promise.resolve();
    expect(sendAlert).toHaveBeenCalledTimes(1);
    expect(sendAlert).toHaveBeenCalledWith(expect.stringContaining('DFS API sync failed 3x'));

    // 4th failure within cooldown is throttled
    monitor.recordDfsFailure(new Error('timeout 4'));
    await Promise.resolve();
    expect(sendAlert).toHaveBeenCalledTimes(1);

    // After cooldown expires, alert fires again
    now += 1_800_001;
    monitor.recordDfsFailure(new Error('timeout 5'));
    await Promise.resolve();
    expect(sendAlert).toHaveBeenCalledTimes(2);

    monitor.recordDfsSuccess();
    monitor.recordMessageProcessed();
    monitor.recordEscalation();
    monitor.recordRateLimited();

    const report = monitor.formatStatusReport({
      sqliteOk: true,
      kbLoaded: true,
      openTickets: 2,
      dfsSnapshot: null,
      dfsAgeMs: null,
    });
    expect(report).toContain('SQLite: OK | KB: OK');
    expect(report).toContain('Open Tickets: 2');
    expect(report).toContain('Processed: 1 | Rate-limited: 1');
    expect(report).toContain('DFS=0');
  });
});
