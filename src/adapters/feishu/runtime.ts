import type { Logger } from '@guiiai/logg';

import type { FeishuCredentials } from './credentials';
import { createFeishuDriverPlatform } from './driver-platform';
import { createFeishuBotIdentity } from './identity';
import { createFeishuIngress, type FeishuIngressSink } from './ingress';
import { openResource } from './resource';
import { createFeishuSdk } from './sdk';
import { createFeishuUserNames } from './user-names';
import type { AttachmentOptions } from '../../sdk';
import type { CanonicalAttachment, CanonicalIMEvent } from '../../sdk/canonical';

export interface FeishuHost extends FeishuIngressSink {
  logger: Logger;
  configuredChatIds: ReadonlySet<string>;
  fallbackName(chat: string, userId: string): string | undefined;
  hasDedupKey(chat: string, key: string): boolean;
  persist(event: CanonicalIMEvent, key: string): boolean;
  messageExists(chat: string, id: string): boolean;
  loadMessageAttachments(chat: string, id: string): CanonicalAttachment[] | undefined;
}

export const createFeishuAdapter = (credentials: FeishuCredentials, host: FeishuHost) => {
  const { logger } = host;
  const sdk = createFeishuSdk(credentials, logger);
  const identity = createFeishuBotIdentity(sdk.api);
  const userNames = createFeishuUserNames({
    fetchName: sdk.api.getUserName,
    fetchChatMemberNames: sdk.api.listChatMemberNames,
    fallbackName: host.fallbackName,
    logger,
  });
  const ingress = createFeishuIngress({
    configuredChatIds: host.configuredChatIds,
    userNames,
    store: { hasDedupKey: host.hasDedupKey, persist: host.persist },
    sink: { publish: host.publish },
    logger,
  });
  const driver = createFeishuDriverPlatform({
    api: sdk.api,
    botInfo: identity.info,
    acceptSelfSent: ingress.acceptSelfSent,
    messageExists: host.messageExists,
    isKnownParticipant: userNames.isKnown,
    loadMessageAttachments: host.loadMessageAttachments,
    getMessageResource: sdk.api.getMessageResource,
    logger,
  });
  return {
    identity: { prepare: identity.prepare, botUserId: identity.botUserId },
    driver: {
      ...driver,
      openAttachment: (id: string, attachment: CanonicalAttachment, options: AttachmentOptions) =>
        openResource(sdk.api, id, attachment, options),
    },
    runtime: {
      startIngress() {},
      start: () => sdk.start({
        onMessageReceive: ingress.handleMessageReceive,
        onMessageRecalled: ingress.handleMessageRecalled,
      }),
      stop: async () => sdk.stop(),
      runPostStartup: async () => {},
    },
  };
};
