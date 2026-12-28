import { describe, expect, it, vi } from 'vitest';
import { TelegramAdapter, type TelegramApi } from '../src/channels/telegramAdapter.js';

function createMockApi(): TelegramApi {
  return {
    sendMessage: vi.fn(async () => ({}) as never),
    forwardMessage: vi.fn(async () => ({}) as never),
    copyMessage: vi.fn(async () => ({}) as never),
    createForumTopic: vi.fn(async () => ({}) as never),
    closeForumTopic: vi.fn(async () => true as const),
  };
}

describe('TelegramAdapter.sendText', () => {
  it('sends plain message when buttons are omitted or empty', async () => {
    const api = createMockApi();
    const adapter = new TelegramAdapter(api, -1001);

    await adapter.sendText('500', 'hi');
    await adapter.sendText('500', 'hi2', { buttons: [] });

    expect(api.sendMessage).toHaveBeenNthCalledWith(1, '500', 'hi');
    expect(api.sendMessage).toHaveBeenNthCalledWith(2, '500', 'hi2');
  });

  it('attaches one-per-row inline_keyboard URL buttons when buttons are provided', async () => {
    const api = createMockApi();
    const adapter = new TelegramAdapter(api, -1001);

    await adapter.sendText('500', 'ဒီနေ့ ၁၀ ပွဲ ရှိပါတယ်', {
      buttons: [
        { label: '⚽ ပွဲစဉ်အားလုံးကြည့်ရန်', url: 'https://dailyfantasysoccer.com/predictions' },
        { label: '🏆 ဆုကြေးဇယား', url: 'https://dailyfantasysoccer.com/prize-pool' },
      ],
    });

    expect(api.sendMessage).toHaveBeenCalledWith('500', 'ဒီနေ့ ၁၀ ပွဲ ရှိပါတယ်', {
      reply_markup: {
        inline_keyboard: [
          [{ text: '⚽ ပွဲစဉ်အားလုံးကြည့်ရန်', url: 'https://dailyfantasysoccer.com/predictions' }],
          [{ text: '🏆 ဆုကြေးဇယား', url: 'https://dailyfantasysoccer.com/prize-pool' }],
        ],
      },
    });
  });
});
