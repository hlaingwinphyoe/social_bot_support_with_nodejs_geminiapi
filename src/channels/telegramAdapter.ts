import type { Api } from 'grammy';
import type { ChannelAdapter, ContentType, SendTextOptions } from './types.js';

export type TelegramApi = Pick<
  Api,
  'sendMessage' | 'forwardMessage' | 'copyMessage' | 'createForumTopic' | 'closeForumTopic'
>;

const TELEGRAM_CAPTION_MAX_LENGTH = 1024;

function truncateCaption(text: string): string {
  if (text.length <= TELEGRAM_CAPTION_MAX_LENGTH) {
    return text;
  }
  const end = TELEGRAM_CAPTION_MAX_LENGTH;
  const last = text.charCodeAt(end - 1);
  const next = text.charCodeAt(end);
  const splitsSurrogatePair =
    last >= 0xd800 && last <= 0xdbff && next >= 0xdc00 && next <= 0xdfff;
  return text.slice(0, splitsSurrogatePair ? end - 1 : end);
}

/**
 * Telegram Bot API implementation of ChannelAdapter.
 * Uses copyMessage with an explicit caption when relaying redacted media so raw
 * OTP/PIN captions are never forwarded to the admin group.
 */
export class TelegramAdapter implements ChannelAdapter {
  readonly channel = 'telegram' as const;

  constructor(
    private readonly api: TelegramApi,
    private readonly adminGroupId: number,
  ) {}

  async sendText(externalUserId: string, text: string, options?: SendTextOptions): Promise<void> {
    const buttons = options?.buttons;
    if (!buttons || buttons.length === 0) {
      await this.api.sendMessage(externalUserId, text);
      return;
    }
    await this.api.sendMessage(externalUserId, text, {
      reply_markup: {
        inline_keyboard: buttons.map((btn) => [{ text: btn.label, url: btn.url }]),
      },
    });
  }

  async forwardMessageToTopic(
    topicId: number,
    fromChatId: string,
    messageId: string,
    options?: { sanitizedCaption?: string; mediaFileId?: string; contentType?: ContentType },
  ): Promise<void> {
    const numericMessageId = Number(messageId);
    if (options?.sanitizedCaption !== undefined) {
      await this.api.copyMessage(this.adminGroupId, fromChatId, numericMessageId, {
        message_thread_id: topicId,
        caption: truncateCaption(options.sanitizedCaption),
      });
      return;
    }

    await this.api.forwardMessage(this.adminGroupId, fromChatId, numericMessageId, {
      message_thread_id: topicId,
    });
  }

  async sendTopicText(topicId: number, text: string): Promise<void> {
    await this.api.sendMessage(this.adminGroupId, text, {
      message_thread_id: topicId,
    });
  }

  async copyAdminMessageToUser(
    externalUserId: string,
    adminGroupId: number,
    messageId: string,
  ): Promise<void> {
    await this.api.copyMessage(externalUserId, adminGroupId, Number(messageId));
  }

  async createForumTopic(title: string): Promise<number> {
    const topic = await this.api.createForumTopic(this.adminGroupId, title);
    return topic.message_thread_id;
  }

  async closeForumTopic(topicId: number): Promise<void> {
    await this.api.closeForumTopic(this.adminGroupId, topicId);
  }
}
