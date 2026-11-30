import type { ChatPublishOptions, PluginLogger } from '../sdk';
import type { BankClient } from './client';
import type { ShopCounterController } from './counter';
import type { ShopStore } from './store';
import type { MerchantOrder, ShopEvent, ShopPluginConfig } from './types';

export const PENDING_NOTIFICATION_TTL_MS = 24 * 60 * 60 * 1000;
// Short startup delay gives core time to finish seeding context without waiting a full interval.
export const STARTUP_POLL_DELAY_MS = 2_000;

export interface ShopPollerDeps {
  client: BankClient;
  store: ShopStore;
  config: ShopPluginConfig;
  isEnabled(chatId: string): boolean;
  publish(chatId: string, options: ChatPublishOptions): Promise<void> | void;
  counter?: ShopCounterController;
  log: PluginLogger;
}

export interface ShopPoller {
  start(): void;
  stop(): void;
  pollOnce(): Promise<void>;
}

const formatOrderPaidText = (order: MerchantOrder): string =>
  [
    `Bank-verified payment received for your own shop's order (order_id=${order.order_id}, shop_id=${order.shop_id}):`,
    `item=${JSON.stringify(order.snapshot.name)}, quantity=${order.quantity},`,
    `amount=${order.amount} Tangbi, payer=${order.payer ?? 'unknown'}.`,
    'This order is verified as paid by the central bank and the customer is waiting for delivery.',
    'Deliver the purchased item/service to the customer and call shop_mark_fulfilled when done.',
  ].join(' ');

const formatProposalRequestedText = (shopId: string, proposalId: string): string =>
  [
    `Shop governance proposal requested for your own shop: shop_id=${shopId}${proposalId ? `, proposal_id=${proposalId}` : ''}.`,
    'Use shop_list_pending_proposals or shop_get_proposal to review and shop_confirm_proposal to decide.',
  ].join(' ');

export const createShopPoller = (deps: ShopPollerDeps): ShopPoller => {
  const { client, store, config, log } = deps;
  let startupTimer: ReturnType<typeof setTimeout> | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  let stopped = true;
  let polling = false;
  // Incremented on stop() so any in-flight pollOnce aborts before its next publish,
  // while still allowing direct pollOnce() calls in tests without calling start().
  let stopCount = 0;

  const resolveNotifyChats = (preferred: { orderChatId?: string; shopId?: string } = {}): string[] => {
    if (preferred.orderChatId && deps.isEnabled(preferred.orderChatId)) {
      return [preferred.orderChatId];
    }
    const shopOwnerChatId = preferred.shopId ? store.findShopOwnerChat(preferred.shopId) : undefined;
    if (shopOwnerChatId && deps.isEnabled(shopOwnerChatId)) {
      return [shopOwnerChatId];
    }
    const targets: string[] = [];
    for (const chatId of config.notifyChatIds) {
      if (deps.isEnabled(chatId) && !targets.includes(chatId)) {
        targets.push(chatId);
      }
    }
    return targets;
  };

  const enqueueOrderPaid = async (event: ShopEvent): Promise<void> => {
    if (!event.order_id) return;
    const tracked = store.getOrder(event.order_id);
    if (tracked?.fulfilledAtMs !== undefined || tracked?.paidNotifiedAtMs !== undefined) {
      return;
    }
    if (store.getPendingNotification(event.order_id)) {
      return;
    }

    const order = await client.merchantOrder(event.order_id);
    if (order.state !== 'paid') return;

    store.updateOrder(order.order_id, {
      state: 'paid',
      itemName: order.snapshot.name,
      amount: order.amount,
      quantity: order.quantity,
      expiresAtMs: Math.round(order.expires * 1000),
    });

    store.enqueuePendingNotification({
      orderId: order.order_id,
      shopId: order.shop_id,
      itemName: order.snapshot.name,
      amount: order.amount,
      quantity: order.quantity,
      text: formatOrderPaidText(order),
      createdAtMs: Date.now(),
    });
  };

  const flushPendingNotifications = async (isCancelled: () => boolean): Promise<void> => {
    const pendingList = store.listPendingNotifications();
    for (const pending of pendingList) {
      if (isCancelled()) return;

      const tracked = store.getOrder(pending.orderId);
      if (tracked?.fulfilledAtMs !== undefined || tracked?.paidNotifiedAtMs !== undefined) {
        store.removePendingNotification(pending.orderId);
        continue;
      }

      const ageMs = Date.now() - pending.createdAtMs;
      if (ageMs >= PENDING_NOTIFICATION_TTL_MS) {
        log
          .withFields({ orderId: pending.orderId, shopId: pending.shopId, ageMs })
          .warn('Dropping expired pending paid-order notification');
        store.removePendingNotification(pending.orderId);
        continue;
      }

      const chats = resolveNotifyChats({ orderChatId: tracked?.chatId, shopId: pending.shopId });
      if (chats.length === 0) {
        if (!pending.warned) {
          log
            .withFields({ orderId: pending.orderId, shopId: pending.shopId })
            .warn('No enabled chat available for paid-order notification; will retry');
          store.markPendingNotificationWarned(pending.orderId);
        }
        continue;
      }

      const remaining = chats.filter(chatId => !pending.notifiedChatIds.includes(chatId));
      let allDelivered = true;
      let warned = pending.warned;

      for (const chatId of remaining) {
        if (isCancelled()) return;
        try {
          await deps.publish(chatId, { kind: 'shop', text: pending.text, wake: true });
          store.markPendingNotificationChatDelivered(pending.orderId, chatId);
          store.updateOrder(pending.orderId, {
            state: 'paid',
            ...(pending.itemName !== undefined ? { itemName: pending.itemName } : {}),
          });
          deps.counter?.onPaidNoticePublished(chatId, {
            orderId: pending.orderId,
            ...(pending.itemName !== undefined ? { itemName: pending.itemName } : {}),
            amount: pending.amount ?? tracked?.amount ?? 0,
            quantity: pending.quantity ?? tracked?.quantity ?? 1,
            state: 'paid',
          });
        } catch (error) {
          allDelivered = false;
          if (!warned) {
            log
              .withFields({ orderId: pending.orderId, shopId: pending.shopId, chatId })
              .withError(error)
              .warn('Failed to publish paid-order notification; will retry');
            store.markPendingNotificationWarned(pending.orderId);
            warned = true;
          }
        }
      }

      if (allDelivered) {
        if (!store.getOrder(pending.orderId) && chats.length === 1) {
          store.recordOrder({
            orderId: pending.orderId,
            shopId: pending.shopId,
            chatId: chats[0]!,
            ...(pending.itemName !== undefined ? { itemName: pending.itemName } : {}),
            paymentCode: '',
            amount: pending.amount ?? 0,
            quantity: pending.quantity ?? 1,
            createdAtMs: pending.createdAtMs,
            state: 'paid',
          });
        }
        store.markOrderPaidNotified(pending.orderId, Date.now());
        store.removePendingNotification(pending.orderId);
      }
    }
  };

  const handleProposalRequested = async (event: ShopEvent, isCancelled: () => boolean): Promise<void> => {
    if (!config.allowProposals) return;
    const proposalId = typeof event.payload.proposal_id === 'string' ? event.payload.proposal_id : '';
    const chats = resolveNotifyChats({ shopId: event.shop_id });
    if (chats.length === 0) return;

    const text = formatProposalRequestedText(event.shop_id, proposalId);
    for (const chatId of chats) {
      if (isCancelled()) return;
      await deps.publish(chatId, { kind: 'shop', text, wake: true });
    }
  };

  const pollShop = async (shopId: string, isCancelled: () => boolean): Promise<void> => {
    let cursor = store.getEventCursor(shopId);
    while (!isCancelled()) {
      const events = await client.shopEvents({ shop_id: shopId, after: cursor, limit: 100 });
      if (isCancelled() || events.length === 0) break;

      events.sort((a, b) => a.sequence - b.sequence);
      for (const event of events) {
        if (isCancelled()) return;
        if (!store.hasSeenEvent(event.id)) {
          if (event.kind === 'order.paid') {
            await enqueueOrderPaid(event);
          } else if (event.kind === 'change.requested') {
            await handleProposalRequested(event, isCancelled);
          }
          if (isCancelled()) return;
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
    const runEpoch = stopCount;
    const isCancelled = (): boolean => stopCount !== runEpoch;
    try {
      const shopIds = store.listShops().map(s => s.shopId);
      for (const shopId of shopIds) {
        if (isCancelled()) return;
        try {
          await pollShop(shopId, isCancelled);
        } catch (error) {
          log.withFields({ shopId }).withError(error).warn('Failed to poll bank shop events');
        }
      }
      if (!isCancelled()) {
        await flushPendingNotifications(isCancelled);
      }
    } finally {
      polling = false;
    }
  };

  return {
    start() {
      if (!stopped) return;
      stopped = false;
      const initialDelayMs = Math.min(STARTUP_POLL_DELAY_MS, config.pollIntervalMs);
      startupTimer = setTimeout(() => {
        startupTimer = undefined;
        if (!stopped) void pollOnce();
      }, initialDelayMs);
      startupTimer.unref();

      timer = setInterval(() => {
        if (!stopped) void pollOnce();
      }, config.pollIntervalMs);
      timer.unref();
    },
    stop() {
      stopCount += 1;
      stopped = true;
      if (startupTimer) clearTimeout(startupTimer);
      startupTimer = undefined;
      if (timer) clearInterval(timer);
      timer = undefined;
    },
    pollOnce,
  };
};
