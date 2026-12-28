import { describe, expect, it, vi } from 'vitest';
import { MessagePipeline } from '../src/engine/pipeline.js';
import { SECRET_SAFETY_REMINDER } from '../src/engine/preGuard.js';
import type { ChannelAdapter, InboundMessage } from '../src/channels/types.js';
import type { DfsLiveSnapshot } from '../src/knowledge/dfsSync.js';
import { createTestDb } from './helpers/testDb.js';

const SECRET_REMINDER = SECRET_SAFETY_REMINDER;

async function createTestHarness(dfsSnapshot: DfsLiveSnapshot | null = null) {
  const { pool, repo } = await createTestDb();
  const adapter: ChannelAdapter = {
    channel: 'telegram',
    sendText: vi.fn(async () => {}),
    forwardMessageToTopic: vi.fn(async () => {}),
    sendTopicText: vi.fn(async () => {}),
    copyAdminMessageToUser: vi.fn(async () => {}),
    createForumTopic: vi.fn(async () => 77),
    closeForumTopic: vi.fn(async () => {}),
  };
  const bridge = {
    escalate: vi.fn(async () => {}),
    handleCollectingReply: vi.fn(async () => {}),
    forwardUserMessage: vi.fn(async () => {}),
  };
  const gemini = {
    generateReply: vi.fn(),
  };

  const pipeline = new MessagePipeline({
    repo,
    kbLoader: {
      getContext: () => ({
        authoritativeMarkdown: 'DFS',
        outOfScopeSections: ['7', '8', '10'],
        loadedAt: '2026-12-27T10:00:00.000Z',
        mtimeMs: 1,
      }),
    },
    dfsSync: { getSnapshot: () => dfsSnapshot },
    gemini,
    forumBridge: bridge,
    dfsWebBaseUrl: 'https://dailyfantasysoccer.com',
  });

  return { pool, repo, adapter, bridge, gemini, pipeline };
}

const makeMsg = (overrides: Partial<InboundMessage> = {}): InboundMessage => ({
  channel: 'telegram',
  externalUserId: '500',
  firstName: 'Su',
  contentType: 'text',
  text: 'DFS ဘယ်လိုဆော့ရလဲ',
  messageId: '1',
  receivedAt: Date.now(),
  ...overrides,
});

const paidSnapshot: DfsLiveSnapshot = {
  syncedAt: '2026-12-27T10:00:00.000Z',
  isStale: false,
  isPaidContest: true,
  useKbPrizeFallback: false,
  contest: {
    id: 10,
    title: 'Paid Contest',
    status: 'open',
    entryFee: 100,
    coinPrizePool: 5000,
    starPrizePool: 0,
    predictionDeadline: null,
    predictionDeadlineYangon: null,
    startedAt: null,
    startedAtYangon: null,
    finishedAt: null,
    finishedAtYangon: null,
    entriesCount: 5,
  },
  fixtures: [],
  scheduleInfo: null,
  prizeTiers: [],
  starPerPrediction: 0.5,
  starRewardTargetCount: 10,
};

describe('MessagePipeline', () => {
  it('routes BOT mode through Gemini + postGuard, marks disclosed_bot, and falls back to escalation on Gemini error', async () => {
    const { pool, repo, adapter, bridge, gemini, pipeline } = await createTestHarness();
    gemini.generateReply
      .mockResolvedValueOnce({
        reply: 'လုံးလုံး (bot) ပါ သူငယ်ချင်း — DFS မှာ ၁၀ ပွဲ ခန့်မှန်းရပါတယ် ⚽⚽',
        intent: 'dfs_rules',
        should_escalate: false,
        escalation_reason: null,
        is_sensitive_money_or_complaint: false,
        extracted_handoff_info: {
          bff_name: null,
          contact: null,
          action_summary: null,
          occurred_at: null,
        },
      })
      .mockRejectedValueOnce(new Error('Gemini 503'));

    const msg = makeMsg();
    await pipeline.handleInbound(msg, adapter);

    expect(adapter.sendText).toHaveBeenCalledWith(
      '500',
      'လုံးလုံး (bot) ပါ သူငယ်ချင်း — DFS မှာ ၁၀ ပွဲ ခန့်မှန်းရပါတယ် ⚽',
    );
    expect((await repo.getOrCreateSession('telegram', '500', null, 'Su')).disclosed_bot).toBe(1);
    const firstHistoryArg = gemini.generateReply.mock.calls[0]?.[0].history;
    expect(firstHistoryArg).toEqual([]);

    await pipeline.handleInbound(makeMsg({ text: 'တစ်ခုမေးမလို့', messageId: '2' }), adapter);
    expect(bridge.escalate).toHaveBeenCalledOnce();
    expect(bridge.escalate).toHaveBeenCalledWith(
      expect.objectContaining({
        reason: 'gemini_error',
        intakeKind: 'safety_or_human',
      }),
    );
    const secondHistoryArg = gemini.generateReply.mock.calls[1]?.[0].history;
    expect(secondHistoryArg).toHaveLength(2);
    await pool.end();
  });

  it('preserves safety reminder and stores only sanitizedText when hadSecret is true across direct_reply, needs_llm, and escalate', async () => {
    const { pool, repo, adapter, bridge, gemini, pipeline } = await createTestHarness();

    await pipeline.handleInbound(
      makeMsg({ text: 'BXB promo OTP 482910', messageId: '1' }),
      adapter,
    );
    expect(adapter.sendText).toHaveBeenLastCalledWith(
      '500',
      expect.stringContaining(SECRET_REMINDER),
    );
    expect(adapter.sendText).toHaveBeenLastCalledWith(
      '500',
      expect.stringContaining('app ထဲက support'),
    );

    gemini.generateReply.mockResolvedValueOnce({
      reply: 'DFS မှာ ၁၀ ပွဲ ခန့်မှန်းရပါတယ် ⚽',
      intent: 'dfs_rules',
      should_escalate: false,
      escalation_reason: null,
      is_sensitive_money_or_complaint: false,
      extracted_handoff_info: {
        bff_name: null,
        contact: null,
        action_summary: null,
        occurred_at: null,
      },
    });
    await pipeline.handleInbound(
      makeMsg({ text: 'DFS ဘယ်လိုဆော့ရလဲ OTP 654321', messageId: '2' }),
      adapter,
    );
    expect(adapter.sendText).toHaveBeenLastCalledWith(
      '500',
      expect.stringContaining(SECRET_REMINDER),
    );
    expect(adapter.sendText).toHaveBeenLastCalledWith('500', expect.not.stringContaining('⚽'));

    await pipeline.handleInbound(
      makeMsg({ text: 'အက်မင်နဲ့ ပြောချင်တယ် pin 9988', messageId: '3' }),
      adapter,
    );
    expect(adapter.sendText).toHaveBeenLastCalledWith('500', SECRET_REMINDER);
    expect(bridge.escalate).toHaveBeenCalledOnce();
    expect(bridge.escalate).toHaveBeenCalledWith(
      expect.objectContaining({
        hadSecret: true,
        sanitizedText: expect.not.stringContaining('9988'),
      }),
    );

    const saved = await repo.getRecentMessages('telegram', '500', 20);
    const allText = saved.map((m) => m.text_sanitized).join(' ');
    expect(allText).not.toContain('482910');
    expect(allText).not.toContain('654321');
    expect(allText).not.toContain('9988');
    await pool.end();
  });

  it('marks disclosed_bot on /start greeting and not on non-disclosing deflections', async () => {
    const { pool, repo, adapter, pipeline } = await createTestHarness();

    await pipeline.handleInbound(makeMsg({ text: 'BXB promo', messageId: '1' }), adapter);
    expect((await repo.getOrCreateSession('telegram', '500', null, 'Su')).disclosed_bot).toBe(0);

    await pipeline.handleInbound(makeMsg({ text: '/start', messageId: '2' }), adapter);
    expect((await repo.getOrCreateSession('telegram', '500', null, 'Su')).disclosed_bot).toBe(1);
    await pool.end();
  });

  it('escalates paid contest queries even if Gemini sets should_escalate false for dfs_live or dfs_rules', async () => {
    const { pool, adapter, bridge, gemini, pipeline } = await createTestHarness(paidSnapshot);
    gemini.generateReply.mockResolvedValueOnce({
      reply: 'ဒီနေ့ ၁၀ ပွဲပါ',
      intent: 'dfs_live',
      should_escalate: false,
      escalation_reason: null,
      is_sensitive_money_or_complaint: false,
      extracted_handoff_info: {
        bff_name: null,
        contact: null,
        action_summary: null,
        occurred_at: null,
      },
    });

    await pipeline.handleInbound(makeMsg({ text: 'ဘာပွဲတွေ ရှိလဲ', messageId: '1' }), adapter);
    expect(bridge.escalate).toHaveBeenCalledOnce();
    expect(bridge.escalate).toHaveBeenCalledWith(
      expect.objectContaining({
        reason: 'paid_dfs_contest',
        intakeKind: 'safety_or_human',
      }),
    );
    expect(adapter.sendText).not.toHaveBeenCalled();
    await pool.end();
  });

  it('merges extracted handoff info and escalates when Gemini requests escalation without marking disclosed', async () => {
    const { pool, repo, adapter, bridge, gemini, pipeline } = await createTestHarness();
    gemini.generateReply.mockResolvedValueOnce({
      reply: 'Admin အဖွဲ့ဆီ လွှဲပေးပါမယ်',
      intent: 'escalate',
      should_escalate: true,
      escalation_reason: 'payment_or_prize_pending',
      is_sensitive_money_or_complaint: true,
      extracted_handoff_info: {
        bff_name: 'Su Su',
        contact: '09123456789',
        action_summary: 'coin deposit',
        occurred_at: null,
      },
    });

    await pipeline.handleInbound(makeMsg({ text: 'ကိစ္စတစ်ခု အကူအညီလိုလို့', messageId: '1' }), adapter);
    const session = await repo.getOrCreateSession('telegram', '500', null, 'Su');
    expect(session.handoff_bff_name).toBe('Su Su');
    expect(session.handoff_contact).toBe('09123456789');
    expect(session.handoff_action).toBe('coin deposit');
    expect(session.disclosed_bot).toBe(0);
    expect(bridge.escalate).toHaveBeenCalledWith(
      expect.objectContaining({
        reason: 'payment_or_prize_pending',
        intakeKind: 'account',
      }),
    );
    await pool.end();
  });

  it('routes COLLECTING_HANDOFF and HUMAN_HANDOFF sessions directly to forumBridge with redacted text', async () => {
    const { pool, repo, adapter, bridge, gemini, pipeline } = await createTestHarness();
    await repo.getOrCreateSession('telegram', '500', null, 'Su');
    await repo.updateMode('telegram', '500', 'COLLECTING_HANDOFF', 77, 'payment_or_prize_pending');

    await pipeline.handleInbound(
      makeMsg({ text: 'Su Su otp 112233', messageId: '1' }),
      adapter,
    );
    expect(bridge.handleCollectingReply).toHaveBeenCalledOnce();
    expect(bridge.handleCollectingReply).toHaveBeenCalledWith(
      expect.anything(),
      adapter,
      expect.objectContaining({ mode: 'COLLECTING_HANDOFF' }),
      expect.not.stringContaining('112233'),
      true,
    );
    expect(adapter.sendText).toHaveBeenLastCalledWith('500', SECRET_REMINDER);

    await repo.updateMode('telegram', '500', 'HUMAN_HANDOFF', 77, 'payment_or_prize_pending');
    await pipeline.handleInbound(
      makeMsg({ text: 'ဒီမှာပါ password: Secret99!', messageId: '2' }),
      adapter,
    );
    expect(bridge.forwardUserMessage).toHaveBeenCalledOnce();
    expect(bridge.forwardUserMessage).toHaveBeenCalledWith(
      expect.anything(),
      adapter,
      expect.objectContaining({ mode: 'HUMAN_HANDOFF' }),
      expect.not.stringContaining('Secret99!'),
      true,
    );
    expect(gemini.generateReply).not.toHaveBeenCalled();

    const saved = await repo.getRecentMessages('telegram', '500', 10);
    const allText = saved.map((m) => m.text_sanitized).join(' ');
    expect(allText).not.toContain('112233');
    expect(allText).not.toContain('Secret99!');
    await pool.end();
  });

  it('escalates safely if postGuard strips the reply down to empty text', async () => {
    const { pool, adapter, bridge, gemini, pipeline } = await createTestHarness();
    gemini.generateReply.mockResolvedValueOnce({
      reply: '😊',
      intent: 'unknown',
      should_escalate: false,
      escalation_reason: null,
      is_sensitive_money_or_complaint: true,
      extracted_handoff_info: {
        bff_name: null,
        contact: null,
        action_summary: null,
        occurred_at: null,
      },
    });

    await pipeline.handleInbound(makeMsg({ text: 'စိတ်ညစ်တယ်', messageId: '1' }), adapter);
    expect(adapter.sendText).not.toHaveBeenCalled();
    expect(bridge.escalate).toHaveBeenCalledWith(
      expect.objectContaining({
        reason: 'gemini_empty_reply',
        intakeKind: 'safety_or_human',
      }),
    );
    await pool.end();
  });

  it('classifies self_harm escalation reason from Gemini as safety_or_human', async () => {
    const { pool, bridge, adapter, gemini, pipeline } = await createTestHarness();
    gemini.generateReply.mockResolvedValueOnce({
      reply: 'အက်မင်နဲ့ ချက်ချင်း ချိတ်ပေးပါမယ်',
      intent: 'escalate',
      should_escalate: true,
      escalation_reason: 'self_harm_risk',
      is_sensitive_money_or_complaint: true,
      extracted_handoff_info: {
        bff_name: null,
        contact: null,
        action_summary: null,
        occurred_at: null,
      },
    });

    await pipeline.handleInbound(makeMsg({ text: 'အကူအညီ လိုပါတယ်', messageId: '1' }), adapter);
    expect(bridge.escalate).toHaveBeenCalledWith(
      expect.objectContaining({
        reason: 'self_harm_risk',
        intakeKind: 'safety_or_human',
      }),
    );
    await pool.end();
  });

  it('strips emojis from /start greeting when message also contains a secret', async () => {
    const { pool, repo, adapter, pipeline } = await createTestHarness();

    await pipeline.handleInbound(
      makeMsg({ text: '/start OTP 123456', messageId: '1' }),
      adapter,
    );

    expect(adapter.sendText).toHaveBeenCalledOnce();
    const sentText = (adapter.sendText as ReturnType<typeof vi.fn>).mock.calls[0]?.[1] as string;
    expect(sentText).toContain(SECRET_REMINDER);
    expect(sentText).not.toContain('⚽');
    expect(sentText).not.toContain('123456');
    expect((await repo.getOrCreateSession('telegram', '500', null, 'Su')).disclosed_bot).toBe(1);
    const saved = await repo.getRecentMessages('telegram', '500', 5);
    expect(saved.map((m) => m.text_sanitized).join(' ')).not.toContain('123456');
    await pool.end();
  });

  it('does not merge extracted_handoff_info on non-escalating BOT turns and trims whitespace on escalating turns', async () => {
    const { pool, repo, adapter, bridge, gemini, pipeline } = await createTestHarness();
    const mergeSpy = vi.spyOn(repo, 'mergeHandoffInfo');

    gemini.generateReply
      .mockResolvedValueOnce({
        reply: 'DFS မှာ ၁၀ ပွဲ ခန့်မှန်းရပါတယ်',
        intent: 'dfs_rules',
        should_escalate: false,
        escalation_reason: null,
        is_sensitive_money_or_complaint: false,
        extracted_handoff_info: {
          bff_name: 'Unrelated Name',
          contact: '09999999999',
          action_summary: 'casual chat',
          occurred_at: 'yesterday',
        },
      })
      .mockResolvedValueOnce({
        reply: 'Admin အဖွဲ့ဆီ လွှဲပေးပါမယ်',
        intent: 'escalate',
        should_escalate: true,
        escalation_reason: 'payment_or_prize_pending',
        is_sensitive_money_or_complaint: true,
        extracted_handoff_info: {
          bff_name: '   ',
          contact: '\t\n',
          action_summary: '   ',
          occurred_at: ' ',
        },
      })
      .mockResolvedValueOnce({
        reply: 'Admin အဖွဲ့ဆီ လွှဲပေးပါမယ်',
        intent: 'escalate',
        should_escalate: true,
        escalation_reason: 'payment_or_prize_pending',
        is_sensitive_money_or_complaint: true,
        extracted_handoff_info: {
          bff_name: '  Su Su  ',
          contact: '   ',
          action_summary: '  coin deposit  ',
          occurred_at: null,
        },
      });

    await pipeline.handleInbound(makeMsg({ text: 'DFS အကြောင်း', messageId: '1' }), adapter);
    expect(mergeSpy).not.toHaveBeenCalled();
    const afterNonEscalate = await repo.getOrCreateSession('telegram', '500', null, 'Su');
    expect(afterNonEscalate.handoff_bff_name).toBeNull();
    expect(afterNonEscalate.handoff_contact).toBeNull();
    expect(afterNonEscalate.handoff_action).toBeNull();
    expect(afterNonEscalate.handoff_time).toBeNull();

    await pipeline.handleInbound(makeMsg({ text: 'ငွေကိစ္စ', messageId: '2' }), adapter);
    expect(mergeSpy).not.toHaveBeenCalled();
    expect(bridge.escalate).toHaveBeenLastCalledWith(
      expect.objectContaining({
        extractedInfo: {
          bff_name: null,
          contact: null,
          action_summary: null,
          occurred_at: null,
        },
      }),
    );

    await pipeline.handleInbound(makeMsg({ text: 'Su Su ကိစ္စ', messageId: '3' }), adapter);
    expect(mergeSpy).toHaveBeenCalledOnce();
    const afterEscalate = await repo.getOrCreateSession('telegram', '500', null, 'Su');
    expect(afterEscalate.handoff_bff_name).toBe('Su Su');
    expect(afterEscalate.handoff_contact).toBeNull();
    expect(afterEscalate.handoff_action).toBe('coin deposit');
    expect(afterEscalate.handoff_time).toBeNull();
    expect(bridge.escalate).toHaveBeenLastCalledWith(
      expect.objectContaining({
        extractedInfo: {
          bff_name: 'Su Su',
          contact: null,
          action_summary: 'coin deposit',
          occurred_at: null,
        },
      }),
    );
    await pool.end();
  });

  it('classifies safety-adjacent, human-adjacent, null, and blank escalation reasons as safety_or_human', async () => {
    const { pool, bridge, adapter, gemini, pipeline } = await createTestHarness();
    const reasons: Array<string | null> = [
      'under_18',
      'minor',
      'addiction',
      'scam',
      'fraud',
      'distress',
      'staff',
      'agent',
      null,
      '   ',
    ];

    for (let i = 0; i < reasons.length; i += 1) {
      gemini.generateReply.mockResolvedValueOnce({
        reply: 'အက်မင်နဲ့ ချိတ်ပေးပါမယ်',
        intent: 'escalate',
        should_escalate: true,
        escalation_reason: reasons[i],
        is_sensitive_money_or_complaint: true,
        extracted_handoff_info: {
          bff_name: null,
          contact: null,
          action_summary: null,
          occurred_at: null,
        },
      });

      await pipeline.handleInbound(
        makeMsg({ text: `ကိစ္စ ${i}`, messageId: String(i + 1) }),
        adapter,
      );
      expect(bridge.escalate).toHaveBeenLastCalledWith(
        expect.objectContaining({
          reason: reasons[i]?.trim() || 'llm_escalate',
          intakeKind: 'safety_or_human',
        }),
      );
    }
    await pool.end();
  });

  it('defaults unrecognized escalation reasons to safety_or_human and routes explicit account codes to account', async () => {
    const { pool, bridge, adapter, gemini, pipeline } = await createTestHarness();
    const cases: Array<{ reason: string; expected: 'safety_or_human' | 'account' }> = [
      { reason: 'under_age', expected: 'safety_or_human' },
      { reason: 'harassment', expected: 'safety_or_human' },
      { reason: 'talk_to_person', expected: 'safety_or_human' },
      { reason: 'frustrated_user', expected: 'safety_or_human' },
      { reason: 'unhappy_user', expected: 'safety_or_human' },
      { reason: 'inappropriate_behavior', expected: 'safety_or_human' },
      { reason: 'deposit_missing', expected: 'account' },
      { reason: 'withdrawal_pending', expected: 'account' },
      { reason: 'otp_or_login_issue', expected: 'account' },
      { reason: 'premium_or_rank_issue', expected: 'account' },
    ];

    for (let i = 0; i < cases.length; i += 1) {
      const { reason, expected } = cases[i]!;
      gemini.generateReply.mockResolvedValueOnce({
        reply: 'အက်မင်နဲ့ ချိတ်ပေးပါမယ်',
        intent: 'escalate',
        should_escalate: true,
        escalation_reason: reason,
        is_sensitive_money_or_complaint: true,
        extracted_handoff_info: {
          bff_name: null,
          contact: null,
          action_summary: null,
          occurred_at: null,
        },
      });

      await pipeline.handleInbound(
        makeMsg({ text: `အကြောင်းအရာ ${i}`, messageId: String(i + 1) }),
        adapter,
      );
      expect(bridge.escalate).toHaveBeenLastCalledWith(
        expect.objectContaining({
          reason,
          intakeKind: expected,
        }),
      );
    }
    await pool.end();
  });

  it('preserves SECRET_SAFETY_REMINDER when postGuard rewrites a BXB promo reply and enforces 4-line / 450-char caps', async () => {
    const { pool, adapter, gemini, pipeline } = await createTestHarness();
    gemini.generateReply
      .mockResolvedValueOnce({
        reply: 'BXB မြန်မာကြေး → Promotion Active → 500 ကျပ် ⚽',
        intent: 'unknown',
        should_escalate: false,
        escalation_reason: null,
        is_sensitive_money_or_complaint: false,
        extracted_handoff_info: {
          bff_name: null,
          contact: null,
          action_summary: null,
          occurred_at: null,
        },
      })
      .mockResolvedValueOnce({
        reply: ['Line 1', 'Line 2', 'Line 3', 'Line 4'].join('\n'),
        intent: 'dfs_rules',
        should_escalate: false,
        escalation_reason: null,
        is_sensitive_money_or_complaint: false,
        extracted_handoff_info: {
          bff_name: null,
          contact: null,
          action_summary: null,
          occurred_at: null,
        },
      });

    await pipeline.handleInbound(
      makeMsg({ text: 'DFS မေးချင်တယ် OTP 482910', messageId: '1' }),
      adapter,
    );
    const bxbReply = (adapter.sendText as ReturnType<typeof vi.fn>).mock.calls[0]?.[1] as string;
    expect(bxbReply).toContain(SECRET_REMINDER);
    expect(bxbReply).toContain('app ထဲက support');
    expect(bxbReply).not.toContain('⚽');

    await pipeline.handleInbound(
      makeMsg({ text: 'DFS နောက်တစ်ခု OTP 112233', messageId: '2' }),
      adapter,
    );
    const cappedReply = (adapter.sendText as ReturnType<typeof vi.fn>).mock.calls[1]?.[1] as string;
    expect(cappedReply.startsWith(SECRET_REMINDER)).toBe(true);
    expect(cappedReply.split('\n').length).toBeLessThanOrEqual(4);
    expect(cappedReply.length).toBeLessThanOrEqual(450);
    await pool.end();
  });

  it('resolves validated inline URL buttons for normal DFS replies and /start, and persists buttons metadata', async () => {
    const freeSnapshot: DfsLiveSnapshot = {
      ...paidSnapshot,
      isPaidContest: false,
      contest: { ...paidSnapshot.contest!, id: 42, entryFee: 0 },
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
      ],
    };
    const { pool, repo, adapter, gemini, pipeline } = await createTestHarness(freeSnapshot);

    await pipeline.handleInbound(makeMsg({ text: '/start', messageId: '1' }), adapter);
    expect(adapter.sendText).toHaveBeenLastCalledWith('500', expect.any(String), {
      buttons: [
        { label: '📲 Android App ဒေါင်းရန်', url: 'https://bffsports.info/app' },
        { label: '🌐 Web မှ ဆော့ရန်', url: 'https://dailyfantasysoccer.com' },
      ],
    });

    gemini.generateReply.mockResolvedValueOnce({
      reply: 'ဒီနေ့ Arsenal vs Chelsea ပွဲရှိပါတယ်',
      intent: 'dfs_live',
      should_escalate: false,
      escalation_reason: null,
      is_sensitive_money_or_complaint: false,
      suggested_actions: ['match_detail', 'dfs_predictions', 'dfs_prize_pool'],
      selected_fixture_id: 701,
      extracted_handoff_info: {
        bff_name: null,
        contact: null,
        action_summary: null,
        occurred_at: null,
      },
    });

    await pipeline.handleInbound(makeMsg({ text: 'Arsenal ပွဲအကြောင်း', messageId: '2' }), adapter);
    const expectedButtons = [
      {
        label: '🔎 Arsenal vs Chelsea',
        url: 'https://dailyfantasysoccer.com/contests/42/matches/701',
      },
      { label: '⚽ ပွဲစဉ်အားလုံးကြည့်ရန်', url: 'https://dailyfantasysoccer.com/predictions' },
      { label: '🏆 ဆုကြေးဇယား', url: 'https://dailyfantasysoccer.com/prize-pool' },
    ];
    expect(adapter.sendText).toHaveBeenLastCalledWith(
      '500',
      'ဒီနေ့ Arsenal vs Chelsea ပွဲရှိပါတယ်',
      { buttons: expectedButtons },
    );

    const saved = await repo.getRecentMessages('telegram', '500', 10);
    const lastBotMsg = saved.filter((m) => m.role === 'bot').at(-1);
    expect(lastBotMsg?.metadata).toEqual({ buttons: expectedButtons });
    await pool.end();
  });

  it('suppresses CTA buttons when hadSecret is true, message is sensitive, or BXB policy rewrites reply', async () => {
    const freeSnapshot: DfsLiveSnapshot = {
      ...paidSnapshot,
      isPaidContest: false,
      contest: { ...paidSnapshot.contest!, id: 42, entryFee: 0 },
      fixtures: [],
    };
    const { pool, adapter, gemini, pipeline } = await createTestHarness(freeSnapshot);

    await pipeline.handleInbound(makeMsg({ text: '/start OTP 123456', messageId: '1' }), adapter);
    expect((adapter.sendText as ReturnType<typeof vi.fn>).mock.calls[0]?.[2]).toBeUndefined();

    gemini.generateReply
      .mockResolvedValueOnce({
        reply: 'App ထဲက ငွေလွှဲအချက်အလက်မှာ ကြည့်နိုင်ပါတယ်',
        intent: 'coins_stars',
        should_escalate: false,
        escalation_reason: null,
        is_sensitive_money_or_complaint: true,
        suggested_actions: ['dfs_predictions', 'star_shop'],
        selected_fixture_id: null,
        extracted_handoff_info: {
          bff_name: null,
          contact: null,
          action_summary: null,
          occurred_at: null,
        },
      })
      .mockResolvedValueOnce({
        reply: 'BXB မြန်မာကြေး → Select Voucher 500 ကျပ်',
        intent: 'out_of_scope',
        should_escalate: false,
        escalation_reason: null,
        is_sensitive_money_or_complaint: false,
        suggested_actions: ['open_dfs_web'],
        selected_fixture_id: null,
        extracted_handoff_info: {
          bff_name: null,
          contact: null,
          action_summary: null,
          occurred_at: null,
        },
      });

    await pipeline.handleInbound(makeMsg({ text: 'ဘယ်မှာကြည့်ရမလဲ', messageId: '2' }), adapter);
    expect((adapter.sendText as ReturnType<typeof vi.fn>).mock.calls[1]?.[2]).toBeUndefined();

    await pipeline.handleInbound(makeMsg({ text: 'promo ပြောပြ', messageId: '3' }), adapter);
    expect((adapter.sendText as ReturnType<typeof vi.fn>).mock.calls[2]?.[2]).toBeUndefined();
    await pool.end();
  });
});
