import type { Logger } from '@guiiai/logg';
import * as tdl from 'tdl';

import type { TelegramConfig } from './config';
import { createTelegramDriverHooks } from './driver-hooks';
import { createTelegramDriverPlatform } from './driver-platform';
import { createTelegramLiveHandlers } from './live-handlers';
import type { TelegramMessageStore } from './live-handlers';
import { createTelegramClients, createTelegramManager } from './manager';
import type { TelegramManagerOptions } from './manager';
import { createModerationService } from './moderation';
import { createModerationApi } from './moderation-api';
import { resolveTdjson } from './tdjson';
import { resolveBotDataDir, resolveUserbotDataDir } from './tdlib-paths';
import type { AdapterEventSink } from '../../sdk/adapter';
import type { Attachment } from '../../sdk/telegram';

interface TelegramHost extends TelegramManagerOptions {
  logger: Logger;
  eventSink: AdapterEventSink;
  messageStore: TelegramMessageStore;
  handleTyping(chatId: string): void;
  messageExists(chatId: string, messageId: number): boolean;
  loadMessageAttachments(chatId: string, messageId: number): Attachment[] | undefined;
  readWorkspaceFile(path: string): Promise<Buffer>;
  moderation: Pick<Parameters<typeof createModerationService>[0], 'findSender' | 'loadMessageIds' | 'enabledChatIds'>;
  runPostStartup(): Promise<void>;
}

// Only the selected transport creates clients. Core can prepare identity and
// resolve emoji before ingress starts, without receiving a TDLib handle.
export const createTelegramAdapter = (config: TelegramConfig, host: TelegramHost) => {
  const { logger, eventSink, messageStore } = host;
  tdl.configure({ tdjson: resolveTdjson() });
  const clients = createTelegramClients({
    ...config,
    botDataDir: resolveBotDataDir(config),
    userbotDataDir: resolveUserbotDataDir(config),
  }, logger);
  const { bot } = clients;
  const botUserId = bot.botUserId();
  const manager = createTelegramManager(host, clients, logger);
  const live = createTelegramLiveHandlers({ manager, eventSink, messageStore, handleTyping: host.handleTyping, logger });
  const moderation = createModerationService({
    ...host.moderation,
    api: createModerationApi(bot.raw(), botUserId),
    botUserId,
    publishDeletions: (chatId, messageIds) => {
      const receivedAtMs = Date.now();
      const utcOffsetMin = -new Date(receivedAtMs).getTimezoneOffset();
      messageStore.persistMessageDelete({ chatId, messageIds, receivedAtMs, utcOffsetMin });
      eventSink.accept({
        type: 'delete',
        chatId,
        messageIds: messageIds.map(String),
        receivedAtMs,
        timestampSec: Math.floor(receivedAtMs / 1000),
        utcOffsetMin,
      }, { notifyDriver: false });
    },
    logger,
  });
  return {
    identity: { prepare: async () => {}, botUserId: () => botUserId },
    getCustomEmojiInfo: bot.getCustomEmojiInfo,
    driver: createTelegramDriverPlatform({
      hooks: createTelegramDriverHooks({ manager, botUserId, eventSink, readWorkspaceFile: host.readWorkspaceFile }),
      messageExists: host.messageExists,
      loadMessageAttachments: host.loadMessageAttachments,
      banSpammer: moderation.banSpammer,
    }),
    runtime: {
      startIngress: live.start,
      start: manager.start,
      stop: manager.stop,
      runPostStartup: host.runPostStartup,
    },
  };
};
