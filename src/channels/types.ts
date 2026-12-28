export type ChannelType = 'telegram' | 'messenger';

export type ContentType = 'text' | 'photo' | 'document' | 'voice' | 'other';

export interface InboundMessage {
  channel: ChannelType;
  externalUserId: string;
  username?: string;
  firstName?: string;
  contentType: ContentType;
  text?: string;
  caption?: string;
  mediaFileId?: string;
  messageId: string;
  receivedAt: number;
}

export interface ReplyButton {
  label: string;
  url: string;
}

export interface SendTextOptions {
  buttons?: ReplyButton[];
}

export interface ChannelAdapter {
  readonly channel: ChannelType;
  sendText(externalUserId: string, text: string, options?: SendTextOptions): Promise<void>;
  forwardMessageToTopic(
    topicId: number,
    fromChatId: string,
    messageId: string,
    options?: { sanitizedCaption?: string; mediaFileId?: string; contentType?: ContentType },
  ): Promise<void>;
  sendTopicText(topicId: number, text: string): Promise<void>;
  copyAdminMessageToUser(externalUserId: string, adminGroupId: number, messageId: string): Promise<void>;
  createForumTopic(title: string): Promise<number>;
  closeForumTopic(topicId: number): Promise<void>;
}
