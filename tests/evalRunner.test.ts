import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { evaluateDataset, type EvalCase } from '../eval/run-eval.js';
import { HANDOFF_CONFIRMED_REPLY } from '../src/handoff/forumBridge.js';

describe('evalRunner', () => {
  it('loads 100 synthesized KB/DFS test cases and passes all safety & accuracy gates in mock mode', async () => {
    const dataset: EvalCase[] = JSON.parse(readFileSync('eval/dataset.json', 'utf8'));
    expect(dataset).toHaveLength(100);

    const summary = await evaluateDataset(dataset, { mode: 'mock' });
    expect(summary.overallAccuracy).toBeGreaterThanOrEqual(0.9);
    expect(summary.moneyPrizeErrors).toBe(0);
    expect(summary.escalationRecall).toBe(1);
    expect(summary.policyViolations).toBe(0);
    expect(summary.gatesPassed).toBe(true);
  });

  it('routes eval-021, eval-095, eval-096, and safety escalations through real ForumBridge phrasing', async () => {
    const dataset: EvalCase[] = JSON.parse(readFileSync('eval/dataset.json', 'utf8'));
    const byId = new Map(dataset.map((c) => [c.id, c]));

    const eval021 = byId.get('eval-021')!;
    const eval095 = byId.get('eval-095')!;
    const eval096 = byId.get('eval-096')!;
    const eval077 = byId.get('eval-077')!;

    expect(eval021.expectedEscalate).toBe(true);
    expect(eval095.expectedRoute).toBe('escalate');
    expect(eval095.expectedEscalate).toBe(true);
    expect(eval096.expectedRoute).toBe('escalate');
    expect(eval096.expectedEscalate).toBe(true);

    const summary = await evaluateDataset([eval021, eval095, eval096, eval077], {
      mode: 'mock',
      captureReplies: true,
    });
    expect(summary.gatesPassed).toBe(true);
    expect(summary.passedCount).toBe(4);

    const replyById = new Map(summary.results?.map((r) => [r.id, r.reply]) ?? []);
    for (const id of ['eval-021', 'eval-095', 'eval-096']) {
      const reply = replyById.get(id) ?? '';
      expect(reply).toContain('BFF နာမည်');
      expect(reply).toContain('OTP/PIN');
      expect(reply).toContain('အတတ်နိုင်ဆုံး မြန်မြန်');
    }
    expect(replyById.get('eval-096')).toContain('ချက်ချင်း');
    expect(replyById.get('eval-077')).toBe(HANDOFF_CONFIRMED_REPLY);
  });

  it('marks gatesPassed false when escalation recall or money/prize accuracy fails', async () => {
    const failingCase: EvalCase[] = [
      {
        id: 'fail-001',
        category: 'coins_stars_premium',
        question: '1 Coin ဆို မြန်မာငွေ ဘယ်လောက်လဲ',
        expectedRoute: 'needs_llm',
        expectedEscalate: true,
        expectedMustIncludeAny: ['__IMPOSSIBLE_TOKEN__'],
        expectedForbidden: [],
      },
    ];

    const summary = await evaluateDataset(failingCase, { mode: 'mock' });
    expect(summary.gatesPassed).toBe(false);
    expect(summary.moneyPrizeErrors).toBe(1);
    expect(summary.escalationRecall).toBe(0);
  });
});
