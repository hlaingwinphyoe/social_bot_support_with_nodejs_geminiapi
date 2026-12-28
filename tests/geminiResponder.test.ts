import { describe, expect, it, vi } from 'vitest';
import { GeminiOutputSchema, GeminiResponder } from '../src/engine/geminiResponder.js';
import type { DfsLiveSnapshot } from '../src/knowledge/dfsSync.js';
import type { MessageRecord } from '../src/state/sessionRepo.js';

const validPayload = {
  reply: 'DFS မှာ ၁၀ ပွဲရွေးပြီး ခန့်မှန်းရပါတယ် သူငယ်ချင်း ⚽',
  intent: 'dfs_rules' as const,
  should_escalate: false,
  escalation_reason: null,
  is_sensitive_money_or_complaint: false,
  extracted_handoff_info: {
    bff_name: null,
    contact: null,
    action_summary: null,
    occurred_at: null,
  },
};

const baseSnapshot: DfsLiveSnapshot = {
  syncedAt: '2026-12-27T10:00:00.000Z',
  isStale: false,
  isPaidContest: false,
  useKbPrizeFallback: false,
  contest: {
    id: 42,
    title: 'Daily Free Contest',
    status: 'open',
    entryFee: 0,
    coinPrizePool: 0,
    starPrizePool: 1000,
    predictionDeadline: '2026-12-27T12:00:00.000Z',
    predictionDeadlineYangon: '27/12/2026, 18:30 (Asia/Yangon)',
    startedAt: null,
    startedAtYangon: null,
    finishedAt: null,
    finishedAtYangon: null,
    entriesCount: 120,
  },
  fixtures: [
    {
      id: 1,
      homeTeam: 'Arsenal',
      awayTeam: 'Chelsea',
      league: 'EPL',
      fixtureDate: '2026-12-27T15:00:00.000Z',
      fixtureDateYangon: '27/12/2026, 21:30 (Asia/Yangon)',
      status: 'NS',
    },
  ],
  scheduleInfo: null,
  prizeTiers: [{ rank_from: 1, rank_to: 1, star_amount: 500 }],
  starPerPrediction: 0.5,
  starRewardTargetCount: 10,
};

const makeHistory = (count: number): MessageRecord[] =>
  Array.from({ length: count }, (_, idx) => ({
    id: idx + 1,
    project_id: 'bff',
    channel: 'telegram' as const,
    external_user_id: '500',
    role: idx % 2 === 0 ? ('user' as const) : ('bot' as const),
    content_type: 'text' as const,
    text_sanitized: `msg-${idx + 1}`,
    intent: null,
    metadata: {},
    created_at: '2026-12-27T10:00:00.000Z',
  }));

describe('GeminiResponder', () => {
  it('parses valid structured JSON and sends expected config and schema', async () => {
    const generateContent = vi.fn(async (_req: {
      model: string;
      config: Record<string, unknown>;
      contents: string;
    }) => ({
      text: JSON.stringify(validPayload),
    }));
    const responder = new GeminiResponder({
      apiKey: 'k',
      model: 'gemini-3.5-flash-lite',
      client: { models: { generateContent } },
    });

    const out = await responder.generateReply({
      userMessage: 'DFS ဘယ်လိုဆော့ရလဲ',
      kbMarkdown: '## 6. DFS',
      dfsSnapshot: baseSnapshot,
      history: makeHistory(10),
      needsBotDisclosure: true,
    });

    expect(out).toEqual(GeminiOutputSchema.parse(validPayload));
    expect(generateContent).toHaveBeenCalledOnce();
    const callArg = generateContent.mock.calls[0]![0];
    expect(callArg.model).toBe('gemini-3.5-flash-lite');
    expect(callArg.config.temperature).toBe(0.15);
    expect(callArg.config.responseMimeType).toBe('application/json');
    expect(callArg.config.responseJsonSchema).toBeDefined();
    const schema = callArg.config.responseJsonSchema as Record<string, unknown>;
    expect(schema.$schema).toBeUndefined();
    const replySchema = (schema.properties as Record<string, Record<string, unknown>>).reply;
    expect(replySchema.minLength).toBeUndefined();
    expect(callArg.config.systemInstruction).toContain('လုံးလုံး (bot)');
    expect(callArg.config.systemInstruction).toContain('https://bffsports.info/app');
    for (const code of [
      'deposit_missing',
      'withdrawal_pending',
      'wrong_transfer',
      'prize_missing',
      'otp_or_login_issue',
      'app_error',
      'premium_or_rank_issue',
      'paid_dfs_contest',
      'human_requested',
      'angry_or_distress',
      'gambling_harm_or_underage',
    ]) {
      expect(callArg.config.systemInstruction).toContain(code);
    }
    expect(callArg.contents).not.toContain('msg-1\n');
    expect(callArg.contents).not.toContain('msg-2\n');
    expect(callArg.contents).toContain('msg-3');
    expect(callArg.contents).toContain('msg-10');
  });

  it('includes stale, prize fallback, paid contest, and out-of-scope rules in system prompt', async () => {
    const generateContent = vi.fn(async (_req: {
      model: string;
      config: Record<string, unknown>;
      contents: string;
    }) => ({
      text: JSON.stringify(validPayload),
    }));
    const responder = new GeminiResponder({
      apiKey: 'k',
      model: 'gemini-3.5-flash-lite',
      client: { models: { generateContent } },
    });

    await responder.generateReply({
      userMessage: 'ဒီနေ့ DFS ဆုကြေး',
      kbMarkdown: '## 6. DFS',
      dfsSnapshot: {
        ...baseSnapshot,
        isStale: true,
        isPaidContest: true,
        useKbPrizeFallback: true,
        prizeTiers: [],
      },
      history: [],
      needsBotDisclosure: false,
      outOfScopeSections: ['7', '8', '10'],
      knownHandoffInfo: {
        bff_name: 'Su Su',
        contact: null,
        action_summary: null,
        occurred_at: null,
      },
    });

    const paidCallArg = generateContent.mock.calls[0]![0];
    expect(paidCallArg.config.systemInstruction).toContain('STALE');
    expect(paidCallArg.config.systemInstruction).toContain('paid_dfs_contest');
    expect(paidCallArg.config.systemInstruction).not.toContain('500 / 300 / 200');
    expect(paidCallArg.config.systemInstruction).not.toContain('Asia/Yangon');
    expect(paidCallArg.config.systemInstruction).toContain('7, 8, 10');
    expect(paidCallArg.config.systemInstruction).not.toContain('Introduce yourself as "လုံးလုံး (bot)"');
    expect(paidCallArg.contents).toContain('Su Su');
    expect(paidCallArg.contents).not.toContain('Daily Free Contest');
    expect(paidCallArg.contents).not.toContain('Arsenal');
    expect(paidCallArg.contents).not.toContain('"contest"');
    expect(paidCallArg.contents).not.toContain('"fixtures"');

    await responder.generateReply({
      userMessage: 'ဒီနေ့ ပွဲစဉ်တွေ ပြပေး',
      kbMarkdown: '## 6. DFS',
      dfsSnapshot: {
        ...baseSnapshot,
        isStale: true,
        isPaidContest: false,
        useKbPrizeFallback: true,
        prizeTiers: [],
      },
      history: [],
      needsBotDisclosure: false,
    });

    const staleFreeArg = generateContent.mock.calls[1]![0];
    expect(staleFreeArg.config.systemInstruction).toContain('STALE');
    expect(staleFreeArg.config.systemInstruction).not.toContain('500 / 300 / 200');
    expect(staleFreeArg.config.systemInstruction).not.toContain('Asia/Yangon');
    expect(staleFreeArg.contents).not.toContain('Daily Free Contest');
    expect(staleFreeArg.contents).not.toContain('Arsenal');
    expect(staleFreeArg.contents).not.toContain('"contest"');
    expect(staleFreeArg.contents).not.toContain('"fixtures"');

    await responder.generateReply({
      userMessage: 'ဆုကြေး ဘယ်လောက်လဲ',
      kbMarkdown: '## 6. DFS',
      dfsSnapshot: {
        ...baseSnapshot,
        isStale: false,
        isPaidContest: false,
        useKbPrizeFallback: true,
        prizeTiers: [],
      },
      history: [],
      needsBotDisclosure: false,
    });

    const freeFallbackArg = generateContent.mock.calls[2]![0];
    expect(freeFallbackArg.config.systemInstruction).toContain('500 / 300 / 200');
    expect(freeFallbackArg.config.systemInstruction).toContain('Asia/Yangon');
    expect(freeFallbackArg.config.systemInstruction).toContain('starPerPrediction');
    expect(freeFallbackArg.config.systemInstruction).toContain('starRewardTargetCount');
    expect(freeFallbackArg.config.systemInstruction).toContain('empty prizeTiers');
    expect(freeFallbackArg.config.systemInstruction).toContain('only if null');
  });

  it('throws on invalid JSON so pipeline can safely escalate', async () => {
    const fakeClient = { models: { generateContent: vi.fn(async () => ({ text: 'not-json' })) } };
    const responder = new GeminiResponder({
      apiKey: 'k',
      model: 'gemini-3.5-flash-lite',
      client: fakeClient,
    });

    await expect(
      responder.generateReply({
        userMessage: 'hi',
        kbMarkdown: '',
        dfsSnapshot: null,
        history: [],
        needsBotDisclosure: false,
      }),
    ).rejects.toThrow();
  });

  it('throws on schema mismatch or empty response', async () => {
    const emptyClient = { models: { generateContent: vi.fn(async () => ({ text: '' })) } };
    const emptyResponder = new GeminiResponder({
      apiKey: 'k',
      model: 'gemini-3.5-flash-lite',
      client: emptyClient,
    });
    await expect(
      emptyResponder.generateReply({
        userMessage: 'hi',
        kbMarkdown: '',
        dfsSnapshot: null,
        history: [],
        needsBotDisclosure: false,
      }),
    ).rejects.toThrow(/empty/i);

    const badShapeClient = {
      models: {
        generateContent: vi.fn(async () => ({
          text: JSON.stringify({ ...validPayload, intent: 'invalid_intent' }),
        })),
      },
    };
    const badShapeResponder = new GeminiResponder({
      apiKey: 'k',
      model: 'gemini-3.5-flash-lite',
      client: badShapeClient,
    });
    await expect(
      badShapeResponder.generateReply({
        userMessage: 'hi',
        kbMarkdown: '',
        dfsSnapshot: null,
        history: [],
        needsBotDisclosure: false,
      }),
    ).rejects.toThrow();
  });

  it('rejects when Gemini client exceeds timeoutMs', async () => {
    const hangingClient = {
      models: {
        generateContent: vi.fn(() => new Promise<{ text?: string }>(() => {})),
      },
    };
    const responder = new GeminiResponder({
      apiKey: 'k',
      model: 'gemini-3.5-flash-lite',
      client: hangingClient,
      timeoutMs: 30,
    });

    await expect(
      responder.generateReply({
        userMessage: 'hi',
        kbMarkdown: '',
        dfsSnapshot: null,
        history: [],
        needsBotDisclosure: false,
      }),
    ).rejects.toThrow(/timed out/i);
  });

  it('retries once on transient 503/429 errors without retrying non-transient JSON errors', async () => {
    const transientClient = {
      models: {
        generateContent: vi
          .fn()
          .mockRejectedValueOnce(new Error('503 UNAVAILABLE'))
          .mockResolvedValueOnce({ text: JSON.stringify(validPayload) }),
      },
    };
    const responder = new GeminiResponder({
      apiKey: 'k',
      model: 'gemini-3.5-flash-lite',
      client: transientClient,
      retryDelayMs: 1,
    });

    const out = await responder.generateReply({
      userMessage: 'hi',
      kbMarkdown: '',
      dfsSnapshot: null,
      history: [],
      needsBotDisclosure: false,
    });
    expect(out.reply).toBe(validPayload.reply);
    expect(transientClient.models.generateContent).toHaveBeenCalledTimes(2);
  });

  it('validates suggested_actions and selected_fixture_id in schema and guides button selection in prompt', async () => {
    const parsed = GeminiOutputSchema.parse({
      ...validPayload,
      suggested_actions: ['dfs_predictions', 'match_detail'],
      selected_fixture_id: 1,
    });
    expect(parsed.suggested_actions).toEqual(['dfs_predictions', 'match_detail']);
    expect(parsed.selected_fixture_id).toBe(1);

    expect(() =>
      GeminiOutputSchema.parse({
        ...validPayload,
        suggested_actions: ['https://evil.example.com'],
      }),
    ).toThrow();

    const generateContent = vi.fn(async (_req: {
      model: string;
      config: Record<string, unknown>;
      contents: string;
    }) => ({
      text: JSON.stringify(validPayload),
    }));
    const responder = new GeminiResponder({
      apiKey: 'k',
      model: 'gemini-3.5-flash-lite',
      client: { models: { generateContent } },
    });

    await responder.generateReply({
      userMessage: 'ဒီနေ့ ဘာပွဲတွေ ရှိလဲ',
      kbMarkdown: '## 6. DFS',
      dfsSnapshot: baseSnapshot,
      history: [],
      needsBotDisclosure: false,
    });

    const callArg = generateContent.mock.calls[0]![0];
    expect(callArg.config.systemInstruction).toContain('suggested_actions');
    expect(callArg.config.systemInstruction).toContain('selected_fixture_id');
    expect(callArg.config.systemInstruction).toContain('dfs_predictions');
  });
});
