import type { ChatPublishOptions, PluginLogger } from '../sdk';
import type { BankClient } from './client';
import type { ShopStore } from './store';
import type { ShopEvent, ShopPluginConfig } from './types';

export interface ShopPollerDeps {
  client: BankClient;
  store: ShopStore;
  config: ShopPluginConfig;
  isEnabled(chatId: string): boolean;
  publish(chatId: string, options: ChatPublishOptions): Promise<void> | void;
  log: PluginLogger;
}

export interface ShopPoller {
  start(): void;
  stop(): void;
  pollOnce(): Promise<void>;
}

export const createShopPoller = (deps: ShopPollerDeps): ShopPoller => {
  const { client, store, config, log } = deps;
  let timer: ReturnType<typeof setInterval> | undefined;
  let stopped = true;
  let polling = false;

  const resolveNotifyChats = (preferredChatId?: string): string[] => {
    if (preferredChatId && deps.isEnabled(preferredChatId)) {
      return [preferredChatId];
    }
    const targets: string[] = [];
    for (const chatId of config.notifyChatIds) {
      if (deps.isEnabled(chatId) && !targets.includes(chatId)) {
        targets.push(chatId);
      }
    }
    return targets;
  };

  const handleOrderPaid = async (event: ShopEvent): Promise<void> => {
    if (!event.order_id) return;
    const tracked = store.getOrder(event.order_id);
    if (tracked?.fulfilledAtMs !== undefined || tracked?.paidNotifiedAtMs !== undefined) {
      return;
    }

    const order = await client.merchantOrder(event.order_id);
    if (order.state !== 'paid') return;

    const chats = resolveNotifyChats(tracked?.chatId);
    const text = [
      '<plugin-event plugin="shop" kind="order.paid">',
      `Order paid and verified by the bank: order_id=${order.order_id}, shop_id=${order.shop_id},`,
      `item=${JSON.stringify(order.snapshot.name)}, quantity=${order.quantity},`,
      `amount=${order.amount}, payer=${order.payer ?? 'unknown'}.`,
      'Deliver the purchased item/service to the customer and call shop_mark_fulfilled when done.',
      '</plugin-event>',
    ].join(' ');

    for (const chatId of chats) {
      await deps.publish(chatId, { kind: 'shop', text, wake: true });
    }
    if (chats.length > 0 && tracked) {
      store.markOrderPaidNotified(order.order_id, Date.now());
    }
  };

  const handleProposalRequested = async (event: ShopEvent): Promise<void> => {
    if (!config.allowProposals) return;
    const proposalId = typeof event.payload.proposal_id === 'string' ? event.payload.proposal_id : '';
    const chats = resolveNotifyChats();
    if (chats.length === 0) return;

    const text = [
      '<plugin-event plugin="shop" kind="change.requested">',
      `Shop governance proposal created for shop_id=${event.shop_id}${proposalId ? `, proposal_id=${proposalId}` : ''}.`,
      'Use shop_list_pending_proposals or shop_get_proposal to review and shop_confirm_proposal to decide.',
      '</plugin-event>',
    ].join(' ');

    for (const chatId of chats) {
      await deps.publish(chatId, { kind: 'shop', text, wake: true });
    }
  };

  const pollShop = async (shopId: string): Promise<void> => {
    let cursor = store.getEventCursor(shopId);
    while (true) {
      const events = await client.shopEvents({ shop_id: shopId, after: cursor, limit: 100 });
      if (events.length === 0) break;

      events.sort((a, b) => a.sequence - b.sequence);
      for (const event of events) {
        if (!store.hasSeenEvent(event.id)) {
          if (event.kind === 'order.paid') {
            await handleOrderPaid(event);
          } else if (event.kind === 'change.requested') {
            await handleProposalRequested(event);
          }
          store.markEventSeen(event.id);
        }
        if (event.sequence > cursor) {
          cursor = event.sequence;
          store.setEventCursor(shopId, cursor);
        }
      }
      if (events.length < 100) break;
    }
  };

  const pollOnce = async (): Promise<void> => {
    if (polling) return;
    polling = true;
    try {
      const shopIds = new Set<string>(store.listShops().map(s => s.shopId));
      const defaultShopId = store.getDefaultShopId() ?? config.defaultShopId;
      if (defaultShopId) {
        store.ensureShop(defaultShopId);
        shopIds.add(defaultShopId);
      }
      for (const shopId of shopIds) {
        try {
          await pollShop(shopId);
        } catch (error) {
          log.withFields({ shopId }).withError(error).warn('Failed to poll bank shop events');
        }
      }
    } finally {
      polling = false;
    }
  };

  return {
    start() {
      if (!stopped) return;
      stopped = false;
      timer = setInterval(() => {
        if (!stopped) void pollOnce();
      }, config.pollIntervalMs);
      timer.unref();
    },
    stop() {
      stopped = true;
      if (timer) clearInterval(timer);
      timer = undefined;
    },
    pollOnce,
  };
};
