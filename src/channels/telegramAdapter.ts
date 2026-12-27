import type { Api } from 'grammy';
import type { ChannelAdapter, ContentType } from './types.js';

export type TelegramApi = Pick<
  Api,
  'sendMessage' | 'forwardMessage' | 'copyMessage' | 'createForumTopic' | 'closeForumTopic'
>;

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

  async sendText(externalUserId: string, text: string): Promise<void> {
    await this.api.sendMessage(externalUserId, text);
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
        caption: options.sanitizedCaption,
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
