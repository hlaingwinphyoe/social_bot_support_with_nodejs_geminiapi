import { Bot } from 'grammy';
import type { Message } from 'grammy/types';
import { TelegramAdapter } from '../channels/telegramAdapter.js';
import type { ChannelAdapter, InboundMessage } from '../channels/types.js';
import type { MessagePipeline } from '../engine/pipeline.js';
import type { ForumBridge } from '../handoff/forumBridge.js';
import type { UserQueue } from '../queue/userQueue.js';

export interface CreateBotDeps {
  token: string;
  adminGroupId: number;
  adapter?: ChannelAdapter;
  userQueue: UserQueue;
  pipeline: Pick<MessagePipeline, 'handleInbound'>;
  forumBridge: Pick<ForumBridge, 'handleAdminTopicMessage'>;
  onError?: (err: unknown) => void;
}

function normalizeTelegramMessage(msg: Message): InboundMessage {
  const base = {
    channel: 'telegram' as const,
    externalUserId: String(msg.from?.id ?? msg.chat.id),
    username: msg.from?.username,
    firstName: msg.from?.first_name,
    messageId: String(msg.message_id),
    receivedAt: msg.date * 1000,
  };

  if (msg.text !== undefined) {
    return { ...base, contentType: 'text', text: msg.text };
  }
  if (msg.photo && msg.photo.length > 0) {
    return {
      ...base,
      contentType: 'photo',
      caption: msg.caption,
      mediaFileId: msg.photo[msg.photo.length - 1]!.file_id,
    };
  }
  if (msg.document) {
    return {
      ...base,
      contentType: 'document',
      caption: msg.caption,
      mediaFileId: msg.document.file_id,
    };
  }
  if (msg.voice) {
    return {
      ...base,
      contentType: 'voice',
      caption: msg.caption,
      mediaFileId: msg.voice.file_id,
    };
  }
  return { ...base, contentType: 'other', caption: msg.caption };
}

function hasCopyableContent(msg: Message): boolean {
  return Boolean(
    msg.text !== undefined ||
      msg.caption !== undefined ||
      (msg.photo && msg.photo.length > 0) ||
      msg.document ||
      msg.voice ||
      msg.video ||
      msg.audio ||
      msg.animation ||
      msg.sticker ||
      msg.video_note,
  );
}

/**
 * Creates the grammY Bot instance wired for private DM queuing and Admin Group forum topic routing.
 */
export function createBot(deps: CreateBotDeps): Bot {
  const bot = new Bot(deps.token);
  const adapter = deps.adapter ?? new TelegramAdapter(bot.api, deps.adminGroupId);
  const reportError =
    deps.onError ??
    ((err: unknown) => {
      const detail = err instanceof Error ? err.message : String(err);
      console.error(`[Bot] Error: ${detail}`);
    });

  bot.catch((err) => {
    reportError(err.error);
  });

  bot.on('message', async (ctx) => {
    if (!ctx.from || ctx.from.is_bot) {
      return;
    }

    if (ctx.chat.type === 'private') {
      const inbound = normalizeTelegramMessage(ctx.message);
      deps.userQueue.enqueue(inbound, (merged) => deps.pipeline.handleInbound(merged, adapter));
      return;
    }

    const threadId = ctx.message.message_thread_id;
    if (
      ctx.chat.id === deps.adminGroupId &&
      threadId !== undefined &&
      threadId > 0 &&
      hasCopyableContent(ctx.message)
    ) {
      const adminName = ctx.from.username ? `@${ctx.from.username}` : ctx.from.first_name;
      const text = ctx.message.text ?? ctx.message.caption ?? '';
      await deps.forumBridge.handleAdminTopicMessage(
        threadId,
        adminName,
        String(ctx.message.message_id),
        text,
        adapter,
      );
    }
  });

  return bot;
}
