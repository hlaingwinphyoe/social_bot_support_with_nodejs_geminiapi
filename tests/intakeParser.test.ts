import { describe, expect, it } from 'vitest';
import type { InboundMessage } from '../src/channels/types.js';
import {
  buildTicketCard,
  extractHandoffPatch,
  formatHandoffSummary,
  formatTopicTitle,
  MAX_CARD_LEN,
  normalizeIntakeField,
  truncateText,
} from '../src/handoff/intakeParser.js';
import type { SessionRecord } from '../src/state/sessionRepo.js';

const baseSession: SessionRecord = {
  project_id: 'bff',
  channel: 'telegram',
  external_user_id: '101',
  username: 'mgmg',
  first_name: 'Mg',
  mode: 'BOT',
  active_topic_id: null,
  escalation_reason: null,
  handoff_bff_name: null,
  handoff_contact: null,
  handoff_action: null,
  handoff_time: null,
  handoff_prompt_count: 0,
  disclosed_bot: 0,
  metadata: {},
  created_at: '2026-12-28T00:00:00.000Z',
  updated_at: '2026-12-28T00:00:00.000Z',
};

describe('intakeParser', () => {
  it('normalizes and truncates boundary inputs without splitting UTF-16 surrogate pairs', () => {
    expect(normalizeIntakeField(null)).toBeNull();
    expect(normalizeIntakeField('   ')).toBeNull();
    expect(normalizeIntakeField('otp 123456')).toBe('otp');

    expect(truncateText('', 1)).toBe('');
    expect(truncateText('abc', 1)).toBe('…');
    expect(truncateText('😀😀', 3)).toBe('😀…');
    expect(formatTopicTitle('telegram', '   ', '42')).toBe('[TG] User | #42');
  });

  it('extracts email, Burmese digits phone, relative time, standalone username, and action patches', () => {
    const emailTime = extractHandoffPatch('support@example.com မနေ့က 9:15 pm', baseSession);
    expect(emailTime.contact).toBe('support@example.com');
    expect(emailTime.time).toBe('မနေ့က 9:15 pm');

    const myPhone = extractHandoffPatch('ဖုန်း ၀၉၁၂၃၄၅၆၇၈၉ coin ဖြည့်', baseSession);
    expect(myPhone.contact).toBe('၀၉၁၂၃၄၅၆၇၈၉');
    expect(myPhone.action).toContain('coin');

    const standalone = extractHandoffPatch('ko_mg_99', baseSession);
    expect(standalone.bff_name).toBe('ko_mg_99');

    const stopwordOnly = extractHandoffPatch('help', baseSession);
    expect(stopwordOnly.bff_name).toBeUndefined();
  });

  it('formats null fallbacks and caps buildTicketCard to 6 history entries and MAX_CARD_LEN', () => {
    expect(formatHandoffSummary(baseSession)).toBe(
      ['BFF Name: —', 'Contact: —', 'Action: —', 'Time: —'].join('\n'),
    );

    const shortMsg: InboundMessage = {
      channel: 'telegram',
      externalUserId: '101',
      firstName: 'Mg',
      contentType: 'text',
      text: 'coin missing',
      messageId: '1',
      receivedAt: Date.now(),
    };
    const history = Array.from({ length: 8 }, (_, idx) => ({
      role: 'user',
      text_sanitized: `hist-${idx + 1}`,
    }));

    const slicedCard = buildTicketCard(
      baseSession,
      shortMsg,
      'deposit_missing',
      'account',
      'coin missing',
      history,
    );
    expect(slicedCard).toContain('USER: hist-3');
    expect(slicedCard).not.toContain('USER: hist-2');
    expect(slicedCard).toContain('BFF Name: —');

    const cappedCard = buildTicketCard(
      baseSession,
      shortMsg,
      'deposit_missing',
      'account',
      'က'.repeat(4500),
      history,
    );
    expect(cappedCard.length).toBeLessThanOrEqual(MAX_CARD_LEN);
  });
});
