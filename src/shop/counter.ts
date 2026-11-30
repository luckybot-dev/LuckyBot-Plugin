import type { PluginCapabilities } from '../sdk';
import type { ShopStore, TrackedOrder } from './store';

export const SHOP_COUNTER_SCENE_ID = 'counter';
export const SHOP_COUNTER_SCENE_IDLE_TIMEOUT_MS = 10 * 60 * 1000;

export const SHOP_COUNTER_SCENE_HINT =
  'You are at the shop counter handling an active order in this chat. Share the payment code so the customer pays with `/付款 <code>` to the bank bot, deliver only after bank verification (a paid notice from the shop plugin or `shop_check_order` showing `paid`), and call `shop_mark_fulfilled` right after delivery so no order is fulfilled twice.';

export interface CounterOrderSummary {
  orderId: string;
  itemName?: string;
  productId?: string;
  amount: number;
  quantity: number;
  state: 'open' | 'paid';
}

export interface ShopCounterController {
  onOrderOpened(chatId: string): void;
  onPaidNoticePublished(chatId: string, paidOrder?: CounterOrderSummary): void;
  onOrderSettled(chatId: string): void;
  refreshNote(chatId: string): void;
}

const toSummary = (order: TrackedOrder): CounterOrderSummary => ({
  orderId: order.orderId,
  ...(order.itemName !== undefined ? { itemName: order.itemName } : {}),
  ...(order.productId !== undefined ? { productId: order.productId } : {}),
  amount: order.amount,
  quantity: order.quantity,
  state: order.state === 'paid' || order.paidNotifiedAtMs !== undefined ? 'paid' : 'open',
});

export const formatCounterNote = (orders: CounterOrderSummary[]): string | null => {
  if (orders.length === 0) return null;
  const lines = orders.map(order => {
    const item = order.itemName ?? order.productId ?? 'item';
    const qty = order.quantity > 1 ? ` x${order.quantity}` : '';
    const status = order.state === 'paid' ? 'paid (unfulfilled)' : 'open (unpaid)';
    return `- ${order.orderId}: ${item}${qty}, ${order.amount} Tangbi, ${status}`;
  });
  return `Active shop orders in this chat:\n${lines.join('\n')}`;
};

export const createShopCounterController = (deps: {
  store: ShopStore;
  scene: PluginCapabilities['scene'];
}): ShopCounterController => {
  const { store, scene } = deps;

  const activeSummaries = (chatId: string): CounterOrderSummary[] =>
    store.listActiveCounterOrders(chatId, Date.now()).map(toSummary);

  return {
    onOrderOpened(chatId: string) {
      scene.enter(chatId, SHOP_COUNTER_SCENE_ID);
      scene.note(chatId, SHOP_COUNTER_SCENE_ID, formatCounterNote(activeSummaries(chatId)));
    },
    onPaidNoticePublished(chatId: string, paidOrder?: CounterOrderSummary) {
      scene.enter(chatId, SHOP_COUNTER_SCENE_ID);
      const summaries = activeSummaries(chatId);
      if (paidOrder && !summaries.some(s => s.orderId === paidOrder.orderId)) {
        summaries.push(paidOrder);
      }
      scene.note(chatId, SHOP_COUNTER_SCENE_ID, formatCounterNote(summaries));
    },
    onOrderSettled(chatId: string) {
      const summaries = activeSummaries(chatId);
      if (summaries.length === 0) {
        scene.exit(chatId, SHOP_COUNTER_SCENE_ID);
        return;
      }
      scene.note(chatId, SHOP_COUNTER_SCENE_ID, formatCounterNote(summaries));
    },
    refreshNote(chatId: string) {
      scene.note(chatId, SHOP_COUNTER_SCENE_ID, formatCounterNote(activeSummaries(chatId)));
    },
  };
};
