import { describe, expect, it, vi } from 'vitest';
import { ForumBridge } from '../src/handoff/forumBridge.js';
import type { ChannelAdapter, ChannelType, InboundMessage } from '../src/channels/types.js';
import { createTestDb } from './helpers/testDb.js';

const mkAdapter = (channel: ChannelType = 'telegram'): ChannelAdapter => ({
  channel,
  sendText: vi.fn(async () => {}),
  forwardMessageToTopic: vi.fn(async () => {}),
  sendTopicText: vi.fn(async () => {}),
  copyAdminMessageToUser: vi.fn(async () => {}),
  createForumTopic: vi.fn(async () => 888),
  closeForumTopic: vi.fn(async () => {}),
});

const mkMsg = (overrides: Partial<InboundMessage> = {}): InboundMessage => ({
  channel: 'telegram',
  externalUserId: '11',
  username: 'mg',
  firstName: 'Mg',
  contentType: 'text',
  text: 'ကွိုင်ဖြည့်တာ မဝင်သေး',
  messageId: '1',
  receivedAt: Date.now(),
  ...overrides,
});

describe('ForumBridge', () => {
  it('collects missing 4 fields on account escalation, reuses active topic for screenshot, and enters HUMAN_HANDOFF after 2 prompts', async () => {
    const { pool, repo } = await createTestDb();
    const adapter = mkAdapter();
    const bridge = new ForumBridge(repo, -100123);

    const session = await repo.getOrCreateSession('telegram', '11', 'mg', 'Mg');
    const firstMsg = mkMsg();

    await bridge.escalate({
      session,
      msg: firstMsg,
      adapter,
      reason: 'deposit_missing',
      intakeKind: 'account',
      sanitizedText: firstMsg.text ?? '',
      hadSecret: false,
      extractedInfo: {
        bff_name: null,
        contact: null,
        action_summary: 'coin deposit',
        occurred_at: null,
      },
    });

    expect(adapter.createForumTopic).toHaveBeenCalledWith('[TG] Mg | #11');
    const afterEscalate = await repo.getOrCreateSession('telegram', '11', null, 'Mg');
    expect(afterEscalate.mode).toBe('COLLECTING_HANDOFF');
    expect(afterEscalate.active_topic_id).toBe(888);
    expect(afterEscalate.escalation_reason).toBe('deposit_missing');
    expect(afterEscalate.handoff_action).toBe('coin deposit');
    expect(afterEscalate.handoff_time).toBeNull();
    expect(adapter.sendText).toHaveBeenCalledWith('11', expect.stringContaining('OTP/PIN'));

    // Photo reply in COLLECTING_HANDOFF forwards immediately without creating second topic
    const photoMsg = mkMsg({
      contentType: 'photo',
      text: '',
      caption: 'pin 9999 slip',
      mediaFileId: 'p1',
      messageId: '2',
    });
    await bridge.handleCollectingReply(photoMsg, adapter, afterEscalate, 'pin [REDACTED] slip', true);

    expect(adapter.createForumTopic).toHaveBeenCalledTimes(1);
    expect(adapter.forwardMessageToTopic).toHaveBeenCalledWith(888, '11', '2', {
      sanitizedCaption: 'pin [REDACTED] slip',
      mediaFileId: 'p1',
      contentType: 'photo',
    });
    const afterPhoto = await repo.getOrCreateSession('telegram', '11', null, 'Mg');
    expect(afterPhoto.mode).toBe('COLLECTING_HANDOFF');
    expect(afterPhoto.active_topic_id).toBe(888);
    expect(afterPhoto.escalation_reason).toBe('deposit_missing');
    expect(afterPhoto.handoff_prompt_count).toBe(1);

    // Second follow-up parses fields and forces transition to HUMAN_HANDOFF
    const secondReply = mkMsg({
      text: 'name mg11, 09111222333',
      messageId: '3',
    });
    await bridge.handleCollectingReply(
      secondReply,
      adapter,
      afterPhoto,
      secondReply.text ?? '',
      false,
    );

    const afterSecond = await repo.getOrCreateSession('telegram', '11', null, 'Mg');
    expect(afterSecond.mode).toBe('HUMAN_HANDOFF');
    expect(afterSecond.active_topic_id).toBe(888);
    expect(afterSecond.escalation_reason).toBe('deposit_missing');
    expect(afterSecond.handoff_bff_name).toBe('mg11');
    expect(afterSecond.handoff_contact).toBe('09111222333');
    expect(afterSecond.handoff_prompt_count).toBe(2);

    const topicCalls = (adapter.sendTopicText as ReturnType<typeof vi.fn>).mock.calls
      .map((call) => String(call[1]))
      .join('\n');
    expect(topicCalls).not.toContain('9999');
    await pool.end();
  });

  it('transitions to HUMAN_HANDOFF early when all 4 handoff fields are populated', async () => {
    const { pool, repo } = await createTestDb();
    const adapter = mkAdapter();
    const bridge = new ForumBridge(repo, -100123);

    const session = await repo.getOrCreateSession('telegram', '15', 'aye', 'Aye');
    await bridge.escalate({
      session,
      msg: mkMsg({ externalUserId: '15', username: 'aye', firstName: 'Aye' }),
      adapter,
      reason: 'deposit_missing',
      intakeKind: 'account',
      sanitizedText: 'ကွိုင်ဖြည့်တာ မဝင်သေး',
      hadSecret: false,
      extractedInfo: {
        bff_name: 'aye15',
        contact: null,
        action_summary: 'coin deposit',
        occurred_at: null,
      },
    });

    const collecting = await repo.getOrCreateSession('telegram', '15', null, 'Aye');
    expect(collecting.mode).toBe('COLLECTING_HANDOFF');

    await bridge.handleCollectingReply(
      mkMsg({
        externalUserId: '15',
        username: 'aye',
        firstName: 'Aye',
        text: '09987654321 ည 8:30 pm',
        messageId: '2',
      }),
      adapter,
      collecting,
      '09987654321 ည 8:30 pm',
      false,
    );

    const updated = await repo.getOrCreateSession('telegram', '15', null, 'Aye');
    expect(updated.mode).toBe('HUMAN_HANDOFF');
    expect(updated.active_topic_id).toBe(888);
    expect(updated.escalation_reason).toBe('deposit_missing');
    expect(updated.handoff_contact).toBe('09987654321');
    expect(updated.handoff_time).toContain('8:30');
    expect(updated.handoff_prompt_count).toBe(1);
    await pool.end();
  });

  it('skips 4-field intake on safety_or_human and resolves ticket on /resolve', async () => {
    const { pool, repo } = await createTestDb();
    const adapter = mkAdapter();
    const bridge = new ForumBridge(repo, -100123);

    const session = await repo.getOrCreateSession('telegram', '22', null, 'Ko');
    const msg = mkMsg({
      externalUserId: '22',
      username: undefined,
      firstName: 'Ko',
      text: 'လူနဲ့ပြောချင်တယ်',
      messageId: '5',
    });

    await bridge.escalate({
      session,
      msg,
      adapter,
      reason: 'human_requested',
      intakeKind: 'safety_or_human',
      sanitizedText: msg.text ?? '',
      hadSecret: false,
    });
    expect((await repo.getOrCreateSession('telegram', '22', null, 'Ko')).mode).toBe('HUMAN_HANDOFF');
    expect((await repo.getOrCreateSession('telegram', '22', null, 'Ko')).active_topic_id).toBe(888);

    await bridge.handleAdminTopicMessage(888, 'admin1', '100', '/note internal check', adapter);
    expect(adapter.copyAdminMessageToUser).not.toHaveBeenCalled();

    await bridge.handleAdminTopicMessage(888, 'admin1', '101', 'စစ်ပေးနေပါတယ်', adapter);
    expect(adapter.copyAdminMessageToUser).toHaveBeenCalledWith('22', -100123, '101');
    const recorded = await repo.getRecentMessages('telegram', '22', 10);
    expect(recorded.some((m) => m.role === 'admin' && m.text_sanitized === 'စစ်ပေးနေပါတယ်')).toBe(
      true,
    );

    await bridge.handleAdminTopicMessage(888, 'admin1', '102', '/resolve', adapter);
    expect(adapter.closeForumTopic).toHaveBeenCalledWith(888);
    expect((await repo.getOrCreateSession('telegram', '22', null, 'Ko')).mode).toBe('BOT');
    expect(await repo.getOpenTicketByTopic(888)).toBeNull();
    await pool.end();
  });

  it('never sends duplicate OTP safety reminder and redacts secrets from Ticket Summary Card and relayed messages', async () => {
    const { pool, repo } = await createTestDb();
    const adapter = mkAdapter();
    const bridge = new ForumBridge(repo, -100123);

    const session = await repo.getOrCreateSession('telegram', '33', 'lin', 'Lin');
    await repo.appendMessage('telegram', '33', 'user', 'text', 'my otp 482910 help', null);

    await bridge.escalate({
      session,
      msg: mkMsg({
        externalUserId: '33',
        username: 'lin',
        firstName: 'Lin',
        text: 'otp 654321 admin please',
        messageId: '10',
      }),
      adapter,
      reason: 'human_requested',
      intakeKind: 'safety_or_human',
      sanitizedText: 'otp [REDACTED] admin please',
      hadSecret: true,
    });

    const sentToUser = (adapter.sendText as ReturnType<typeof vi.fn>).mock.calls.map((c) =>
      String(c[1]),
    );
    expect(sentToUser).toHaveLength(1);
    expect(sentToUser[0]).not.toContain('OTP/PIN/Password တွေကို ဘယ်သူ့ကိုမှ မပေးပါနဲ့');

    const activeSession = await repo.getOrCreateSession('telegram', '33', null, 'Lin');
    await bridge.forwardUserMessage(
      mkMsg({
        externalUserId: '33',
        username: 'lin',
        firstName: 'Lin',
        text: 'password: Secret99! still waiting',
        messageId: '11',
      }),
      adapter,
      activeSession,
      'password: [REDACTED] still waiting',
      true,
    );

    expect(adapter.forwardMessageToTopic).not.toHaveBeenCalled();
    expect(adapter.sendText).toHaveBeenCalledTimes(1);
    const sentToTopic = (adapter.sendTopicText as ReturnType<typeof vi.fn>).mock.calls
      .map((c) => String(c[1]))
      .join('\n');
    expect(sentToTopic).not.toContain('482910');
    expect(sentToTopic).not.toContain('654321');
    expect(sentToTopic).not.toContain('Secret99!');
    expect(sentToTopic).toContain('[REDACTED]');
    await pool.end();
  });

  it('uses [FB] topic prefix and resolves the channel adapter via resolver for multi-channel admin replies', async () => {
    const { pool, repo } = await createTestDb();
    const tgAdapter = mkAdapter('telegram');
    const fbAdapter = mkAdapter('messenger');
    (fbAdapter.createForumTopic as ReturnType<typeof vi.fn>).mockResolvedValueOnce(901);
    const bridge = new ForumBridge(repo, -100123);

    const session = await repo.getOrCreateSession('messenger', 'fb44', null, 'Hla');
    await bridge.escalate({
      session,
      msg: mkMsg({
        channel: 'messenger',
        externalUserId: 'fb44',
        username: undefined,
        firstName: 'Hla',
        text: 'admin please',
        messageId: 'm1',
      }),
      adapter: fbAdapter,
      reason: 'human_requested',
      intakeKind: 'safety_or_human',
      sanitizedText: 'admin please',
      hadSecret: false,
    });

    expect(fbAdapter.createForumTopic).toHaveBeenCalledWith('[FB] Hla | #fb44');

    const resolver = vi.fn((ch: ChannelType) => (ch === 'messenger' ? fbAdapter : tgAdapter));
    await bridge.handleAdminTopicMessage(901, 'admin2', '200', 'Hello from admin', resolver);

    expect(resolver).toHaveBeenCalledWith('messenger');
    expect(fbAdapter.copyAdminMessageToUser).toHaveBeenCalledWith('fb44', -100123, '200');
    expect(tgAdapter.copyAdminMessageToUser).not.toHaveBeenCalled();

    // Unknown topic is safely ignored
    await bridge.handleAdminTopicMessage(9999, 'admin2', '201', 'orphan reply', resolver);
    expect(resolver).toHaveBeenCalledTimes(1);
    await pool.end();
  });

  it('moves COLLECTING_HANDOFF session to HUMAN_HANDOFF when an admin replies early', async () => {
    const { pool, repo } = await createTestDb();
    const adapter = mkAdapter();
    const bridge = new ForumBridge(repo, -100123);

    const session = await repo.getOrCreateSession('telegram', '55', 'kyaw', 'Kyaw');
    await bridge.escalate({
      session,
      msg: mkMsg({ externalUserId: '55', username: 'kyaw', firstName: 'Kyaw' }),
      adapter,
      reason: 'deposit_missing',
      intakeKind: 'account',
      sanitizedText: 'ကွိုင်ဖြည့်တာ မဝင်သေး',
      hadSecret: false,
    });

    expect((await repo.getOrCreateSession('telegram', '55', null, 'Kyaw')).mode).toBe(
      'COLLECTING_HANDOFF',
    );
    await bridge.handleAdminTopicMessage(888, 'admin1', '300', 'ကျွန်တော် စစ်ပေးနေပါတယ်', adapter);

    const after = await repo.getOrCreateSession('telegram', '55', null, 'Kyaw');
    expect(after.mode).toBe('HUMAN_HANDOFF');
    expect(after.active_topic_id).toBe(888);
    expect(after.escalation_reason).toBe('deposit_missing');
    await pool.end();
  });

  it('does not overwrite early admin takeover or /resolve during handleCollectingReply relay', async () => {
    for (const [userId, adminText, expectedMode] of [
      ['66', 'ကျွန်တော် စစ်ပေးနေပါတယ်', 'HUMAN_HANDOFF'],
      ['67', '/resolve', 'BOT'],
    ] as const) {
      const { pool, repo } = await createTestDb();
      const adapter = mkAdapter();
      const bridge = new ForumBridge(repo, -100123);

      const session = await repo.getOrCreateSession('telegram', userId, 'u', 'User');
      await bridge.escalate({
        session,
        msg: mkMsg({ externalUserId: userId, username: 'u', firstName: 'User' }),
        adapter,
        reason: 'deposit_missing',
        intakeKind: 'account',
        sanitizedText: 'ကွိုင်ဖြည့်တာ မဝင်သေး',
        hadSecret: false,
      });

      const collecting = await repo.getOrCreateSession('telegram', userId, null, 'User');
      expect(collecting.mode).toBe('COLLECTING_HANDOFF');
      (adapter.sendText as ReturnType<typeof vi.fn>).mockClear();
      (adapter.sendTopicText as ReturnType<typeof vi.fn>).mockImplementationOnce(async () => {
        await bridge.handleAdminTopicMessage(888, 'admin1', '400', adminText, adapter);
      });

      await bridge.handleCollectingReply(
        mkMsg({
          externalUserId: userId,
          username: 'u',
          firstName: 'User',
          text: 'still waiting',
          messageId: '2',
        }),
        adapter,
        collecting,
        'still waiting',
        false,
      );

      const after = await repo.getOrCreateSession('telegram', userId, null, 'User');
      expect(after.mode).toBe(expectedMode);
      expect(after.handoff_prompt_count).toBe(0);
      const sentTexts = (adapter.sendText as ReturnType<typeof vi.fn>).mock.calls.map((c) =>
        String(c[1]),
      );
      expect(sentTexts.every((t) => !t.includes('အောက်ကအချက်လေးတွေ'))).toBe(true);
      expect(sentTexts.every((t) => !t.includes('အကြောင်းကြားပေးပြီးပါပြီ'))).toBe(true);
      await pool.end();
    }
  });

  it('does not poison handoff_bff_name with generic account status words, particles, or phones', async () => {
    const negatives = [
      'account locked',
      'account issue',
      'acc မဝင်လို့',
      'account 09111222333',
      'bff မှာ error',
      'account: locked',
      'bff: problem',
      'acc: check',
      'name: 09111222333',
    ];

    for (let i = 0; i < negatives.length; i += 1) {
      const phrase = negatives[i]!;
      const { pool, repo } = await createTestDb();
      const adapter = mkAdapter();
      const bridge = new ForumBridge(repo, -100123);
      const userId = `neg${i}`;
      const session = await repo.getOrCreateSession('telegram', userId, null, 'U');

      await bridge.escalate({
        session,
        msg: mkMsg({ externalUserId: userId, username: undefined, firstName: 'U', text: phrase }),
        adapter,
        reason: 'account_issue',
        intakeKind: 'account',
        sanitizedText: phrase,
        hadSecret: false,
      });

      const after = await repo.getOrCreateSession('telegram', userId, null, 'U');
      expect(after.handoff_bff_name, `phrase "${phrase}"`).toBeNull();
      await pool.end();
    }

    const positives: Array<[string, string]> = [
      ['bff: mg_pro', 'mg_pro'],
      ['account is ko_lin', 'ko_lin'],
      ['bff-aye15', 'aye15'],
      ['bff name hla99', 'hla99'],
      ['နာမည် မောင်မောင်', 'မောင်မောင်'],
    ];

    for (let i = 0; i < positives.length; i += 1) {
      const [phrase, expected] = positives[i]!;
      const { pool, repo } = await createTestDb();
      const adapter = mkAdapter();
      const bridge = new ForumBridge(repo, -100123);
      const userId = `pos${i}`;
      const session = await repo.getOrCreateSession('telegram', userId, null, 'U');

      await bridge.escalate({
        session,
        msg: mkMsg({ externalUserId: userId, username: undefined, firstName: 'U', text: phrase }),
        adapter,
        reason: 'account_issue',
        intakeKind: 'account',
        sanitizedText: phrase,
        hadSecret: false,
      });

      const after = await repo.getOrCreateSession('telegram', userId, null, 'U');
      expect(after.handoff_bff_name, `phrase "${phrase}"`).toBe(expected);
      await pool.end();
    }
  });

  it('suppresses raw media forward when hadSecret has no mediaFileId, passes sanitizedCaption with mediaFileId, and keeps 3-arg call when clean', async () => {
    const { pool, repo } = await createTestDb();
    const adapter = mkAdapter();
    const bridge = new ForumBridge(repo, -100123);

    const session = await repo.getOrCreateSession('telegram', '77', 's', 'Su');
    // Escalation with secret photo and mediaFileId uses sanitizedCaption options
    await bridge.escalate({
      session,
      msg: mkMsg({
        externalUserId: '77',
        username: 's',
        firstName: 'Su',
        contentType: 'photo',
        text: '',
        caption: 'otp 123456 slip',
        mediaFileId: 'p2',
        messageId: '20',
      }),
      adapter,
      reason: 'payment_or_prize_pending',
      intakeKind: 'account',
      sanitizedText: 'otp [REDACTED] slip',
      hadSecret: true,
      forwardMedia: true,
    });
    expect(adapter.forwardMessageToTopic).toHaveBeenCalledWith(888, '77', '20', {
      sanitizedCaption: 'otp [REDACTED] slip',
      mediaFileId: 'p2',
      contentType: 'photo',
    });

    // Secret media without mediaFileId skips forwardMessageToTopic and posts redacted notice
    const collecting = await repo.getOrCreateSession('telegram', '77', null, 'Su');
    (adapter.forwardMessageToTopic as ReturnType<typeof vi.fn>).mockClear();
    (adapter.sendTopicText as ReturnType<typeof vi.fn>).mockClear();
    await bridge.handleCollectingReply(
      mkMsg({
        externalUserId: '77',
        username: 's',
        firstName: 'Su',
        contentType: 'photo',
        text: '',
        caption: 'pin 9999 slip',
        mediaFileId: undefined,
        messageId: '21',
      }),
      adapter,
      collecting,
      'pin [REDACTED] slip',
      true,
    );
    expect(adapter.forwardMessageToTopic).not.toHaveBeenCalled();
    const topicNotices = (adapter.sendTopicText as ReturnType<typeof vi.fn>).mock.calls
      .map((c) => String(c[1]))
      .join('\n');
    expect(topicNotices).toContain('pin [REDACTED] slip');
    expect(topicNotices).not.toContain('9999');

    // Clean photo (hadSecret=false) preserves 3-arg forwardMessageToTopic call
    const active = await repo.getOrCreateSession('telegram', '77', null, 'Su');
    (adapter.forwardMessageToTopic as ReturnType<typeof vi.fn>).mockClear();
    await bridge.forwardUserMessage(
      mkMsg({
        externalUserId: '77',
        username: 's',
        firstName: 'Su',
        contentType: 'photo',
        text: '',
        caption: 'coin slip',
        mediaFileId: 'p3',
        messageId: '22',
      }),
      adapter,
      active,
      'coin slip',
      false,
    );
    expect(adapter.forwardMessageToTopic).toHaveBeenCalledWith(888, '77', '22');
    await pool.end();
  });

  it('sends TICKET_RESOLVED_REPLY and records bot messages even when closeForumTopic throws', async () => {
    const { pool, repo } = await createTestDb();
    const adapter = mkAdapter();
    (adapter.closeForumTopic as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
      new Error('TOPIC_CLOSED'),
    );
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const bridge = new ForumBridge(repo, -100123);

    const session = await repo.getOrCreateSession('telegram', '88', 'n', 'N');
    await bridge.escalate({
      session,
      msg: mkMsg({ externalUserId: '88', username: 'n', firstName: 'N', text: 'admin' }),
      adapter,
      reason: 'human_requested',
      intakeKind: 'safety_or_human',
      sanitizedText: 'admin',
      hadSecret: false,
    });

    await bridge.handleAdminTopicMessage(888, 'admin1', '500', '/resolve', adapter);

    expect(warnSpy).toHaveBeenCalled();
    expect(adapter.sendText).toHaveBeenLastCalledWith('88', expect.stringContaining('ဖြေရှင်းပြီးပါပြီ'));
    const botMessages = (await repo.getRecentMessages('telegram', '88', 20))
      .filter((m) => m.role === 'bot')
      .map((m) => m.text_sanitized);
    expect(botMessages.some((t) => t.includes('အကြောင်းကြားပေးပြီးပါပြီ'))).toBe(true);
    expect(botMessages.some((t) => t.includes('ဖြေရှင်းပြီးပါပြီ'))).toBe(true);
    warnSpy.mockRestore();
    await pool.end();
  });

  it('truncates long topic relay messages safely without splitting surrogate pairs and clips topic title to 128 chars', async () => {
    const { pool, repo } = await createTestDb();
    const adapter = mkAdapter();
    const bridge = new ForumBridge(repo, -100123);

    const longName = '⚽'.repeat(100);
    const session = await repo.getOrCreateSession('telegram', '90', 'long', longName);
    const burstText = 'က'.repeat(3000) + '😀'.repeat(1000);
    await bridge.escalate({
      session,
      msg: mkMsg({ externalUserId: '90', username: 'long', firstName: longName, text: burstText }),
      adapter,
      reason: 'human_requested',
      intakeKind: 'safety_or_human',
      sanitizedText: burstText,
      hadSecret: false,
    });

    const createdTitle = (adapter.createForumTopic as ReturnType<typeof vi.fn>).mock.calls[0]?.[0] as string;
    expect(createdTitle.length).toBeLessThanOrEqual(128);
    expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(createdTitle)).toBe(false);

    const active = await repo.getOrCreateSession('telegram', '90', null, longName);
    await bridge.forwardUserMessage(
      mkMsg({ externalUserId: '90', username: 'long', firstName: longName, text: burstText, messageId: '2' }),
      adapter,
      active,
      burstText,
      false,
    );

    for (const call of (adapter.sendTopicText as ReturnType<typeof vi.fn>).mock.calls) {
      const text = String(call[1]);
      expect(text.length).toBeLessThanOrEqual(4000);
      expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(text)).toBe(false);
    }
    await pool.end();
  });

  it('does not resurrect a ticket resolved or taken over during async escalate() topic posting', async () => {
    for (const [userId, adminText, expectedMode] of [
      ['91', '/resolve', 'BOT'],
      ['92', 'ကျွန်တော် စစ်ပေးနေပါတယ်', 'HUMAN_HANDOFF'],
    ] as const) {
      const { pool, repo } = await createTestDb();
      const adapter = mkAdapter();
      const bridge = new ForumBridge(repo, -100123);

      const session = await repo.getOrCreateSession('telegram', userId, 'r', 'Race');
      (adapter.sendTopicText as ReturnType<typeof vi.fn>).mockImplementationOnce(async () => {
        await bridge.handleAdminTopicMessage(888, 'admin1', '600', adminText, adapter);
      });

      await bridge.escalate({
        session,
        msg: mkMsg({ externalUserId: userId, username: 'r', firstName: 'Race' }),
        adapter,
        reason: 'deposit_missing',
        intakeKind: 'account',
        sanitizedText: 'ကွိုင်ဖြည့်တာ မဝင်သေး',
        hadSecret: false,
      });

      const after = await repo.getOrCreateSession('telegram', userId, null, 'Race');
      expect(after.mode).toBe(expectedMode);
      const sentTexts = (adapter.sendText as ReturnType<typeof vi.fn>).mock.calls.map((c) =>
        String(c[1]),
      );
      expect(sentTexts.every((t) => !t.includes('အောက်ကအချက်လေးတွေ'))).toBe(true);
      expect(sentTexts.every((t) => !t.includes('အကြောင်းကြားပေးပြီးပါပြီ'))).toBe(true);
      await pool.end();
    }
  });

  it('extracts +95-9 dashed phone numbers and prefers open ticket topic id over stale session topic id', async () => {
    const { pool, repo } = await createTestDb();
    const adapter = mkAdapter();
    const bridge = new ForumBridge(repo, -100123);

    await repo.getOrCreateSession('telegram', '93', 'p', 'Phone');
    await repo.createTicket('telegram', '93', 777, 'deposit_missing');
    await repo.updateMode('telegram', '93', 'BOT', 555, null);
    const staleSession = await repo.getOrCreateSession('telegram', '93', null, 'Phone');

    await bridge.escalate({
      session: staleSession,
      msg: mkMsg({ externalUserId: '93', username: 'p', firstName: 'Phone', text: '+95-9-123-456-789' }),
      adapter,
      reason: 'deposit_missing',
      intakeKind: 'account',
      sanitizedText: '+95-9-123-456-789',
      hadSecret: false,
    });

    expect(adapter.sendTopicText).toHaveBeenCalledWith(777, expect.any(String));
    const after = await repo.getOrCreateSession('telegram', '93', null, 'Phone');
    expect(after.handoff_contact).toBe('+95-9-123-456-789');
    const botMsgs = (await repo.getRecentMessages('telegram', '93', 10)).filter(
      (m) => m.role === 'bot',
    );
    expect(botMsgs.some((m) => m.text_sanitized.includes('အောက်ကအချက်လေးတွေ'))).toBe(true);
    await pool.end();
  });

  it('does not resurrect session or send confirmation if admin sends /resolve while posting Handoff Ready', async () => {
    const { pool, repo } = await createTestDb();
    const adapter = mkAdapter();
    const bridge = new ForumBridge(repo, -100123);

    const session = await repo.getOrCreateSession('telegram', '94', 'r2', 'Race2');
    await bridge.escalate({
      session,
      msg: mkMsg({ externalUserId: '94', username: 'r2', firstName: 'Race2' }),
      adapter,
      reason: 'deposit_missing',
      intakeKind: 'account',
      sanitizedText: 'ကွိုင်ဖြည့်တာ မဝင်သေး',
      hadSecret: false,
      extractedInfo: {
        bff_name: 'race2',
        contact: null,
        action_summary: 'coin deposit',
        occurred_at: null,
      },
    });

    const collecting = await repo.getOrCreateSession('telegram', '94', null, 'Race2');
    expect(collecting.mode).toBe('COLLECTING_HANDOFF');
    (adapter.sendText as ReturnType<typeof vi.fn>).mockClear();
    (adapter.sendTopicText as ReturnType<typeof vi.fn>).mockImplementation(
      async (_topicId: number, text: string) => {
        if (text.startsWith('Handoff Ready:')) {
          await bridge.handleAdminTopicMessage(888, 'admin1', '700', '/resolve', adapter);
        }
      },
    );

    await bridge.handleCollectingReply(
      mkMsg({
        externalUserId: '94',
        username: 'r2',
        firstName: 'Race2',
        text: '09987654321 မနေ့က 8:30 pm',
        messageId: '2',
      }),
      adapter,
      collecting,
      '09987654321 မနေ့က 8:30 pm',
      false,
    );

    const after = await repo.getOrCreateSession('telegram', '94', null, 'Race2');
    expect(after.mode).toBe('BOT');
    expect(await repo.getOpenTicketByTopic(888)).toBeNull();
    const sentTexts = (adapter.sendText as ReturnType<typeof vi.fn>).mock.calls.map((c) =>
      String(c[1]),
    );
    expect(sentTexts.every((t) => !t.includes('အကြောင်းကြားပေးပြီးပါပြီ'))).toBe(true);
    await pool.end();
  });
});
