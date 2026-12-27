import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { evaluateDataset, type EvalCase } from '../eval/run-eval.js';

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
