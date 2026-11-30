import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import * as v from 'valibot';

const MAX_ORDERS = 500;
const MAX_SEEN_EVENTS = 1000;
const MAX_PENDING_NOTIFICATIONS = 500;

const TrackedShopSchema = v.object({
  shopId: v.string(),
  name: v.optional(v.string()),
  eventCursor: v.pipe(v.number(), v.integer(), v.minValue(0)),
});

const TrackedOrderStateSchema = v.picklist(['pending', 'paid', 'cancelled', 'expired']);

const TrackedOrderSchema = v.object({
  orderId: v.string(),
  shopId: v.string(),
  chatId: v.string(),
  productId: v.optional(v.string()),
  itemName: v.optional(v.string()),
  paymentCode: v.string(),
  amount: v.number(),
  quantity: v.number(),
  createdAtMs: v.number(),
  expiresAtMs: v.optional(v.number()),
  state: v.optional(TrackedOrderStateSchema),
  paidNotifiedAtMs: v.optional(v.number()),
  fulfilledAtMs: v.optional(v.number()),
});

const PendingPaidNotificationSchema = v.object({
  orderId: v.string(),
  shopId: v.string(),
  itemName: v.optional(v.string()),
  amount: v.optional(v.number()),
  quantity: v.optional(v.number()),
  text: v.string(),
  createdAtMs: v.number(),
  notifiedChatIds: v.array(v.string()),
  warned: v.optional(v.boolean(), false),
});

const ShopStateFileSchema = v.object({
  version: v.literal(2),
  chatShops: v.record(v.string(), v.array(v.string())),
  shops: v.record(v.string(), TrackedShopSchema),
  orders: v.record(v.string(), TrackedOrderSchema),
  seenEventIds: v.array(v.string()),
  pendingNotifications: v.optional(v.record(v.string(), PendingPaidNotificationSchema), {}),
});

export type TrackedShop = v.InferOutput<typeof TrackedShopSchema>;
export type TrackedOrderState = v.InferOutput<typeof TrackedOrderStateSchema>;
export type TrackedOrder = v.InferOutput<typeof TrackedOrderSchema>;
export type PendingPaidNotification = v.InferOutput<typeof PendingPaidNotificationSchema>;
export type ShopStateFile = v.InferOutput<typeof ShopStateFileSchema>;

export interface TrackedOrderPatch {
  itemName?: string;
  amount?: number;
  quantity?: number;
  expiresAtMs?: number;
  state?: TrackedOrderState;
}

export interface ShopStore {
  load(): void;
  listShops(): TrackedShop[];
  listChatShops(chatId: string): TrackedShop[];
  addShopToChat(chatId: string, shopId: string, name?: string): TrackedShop;
  findShopOwnerChat(shopId: string): string | undefined;
  findOtherChatOwningShop(shopId: string, chatId: string): string | undefined;
  ensureShop(shopId: string, name?: string): TrackedShop;
  getEventCursor(shopId: string): number;
  setEventCursor(shopId: string, cursor: number): void;
  recordOrder(order: TrackedOrder): void;
  updateOrder(orderId: string, patch: TrackedOrderPatch): boolean;
  getOrder(orderId: string): TrackedOrder | undefined;
  listActiveCounterOrders(chatId: string, nowMs: number): TrackedOrder[];
  markOrderPaidNotified(orderId: string, nowMs: number): void;
  markOrderFulfilled(orderId: string, nowMs: number): boolean;
  hasSeenEvent(eventId: string): boolean;
  markEventSeen(eventId: string): void;
  listPendingNotifications(): PendingPaidNotification[];
  getPendingNotification(orderId: string): PendingPaidNotification | undefined;
  enqueuePendingNotification(item: Omit<PendingPaidNotification, 'notifiedChatIds' | 'warned'>): void;
  markPendingNotificationChatDelivered(orderId: string, chatId: string): void;
  markPendingNotificationWarned(orderId: string): void;
  removePendingNotification(orderId: string): void;
}

export const createShopStore = (rootDir: string): ShopStore => {
  const filePath = join(rootDir, 'shop-state.json');
  let state: ShopStateFile = {
    version: 2,
    chatShops: {},
    shops: {},
    orders: {},
    seenEventIds: [],
    pendingNotifications: {},
  };
  let seenSet = new Set<string>();

  const persist = (): void => {
    mkdirSync(rootDir, { recursive: true });
    const tmp = `${filePath}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
    renameSync(tmp, filePath);
  };

  const prune = (): void => {
    const orderEntries = Object.values(state.orders);
    if (orderEntries.length > MAX_ORDERS) {
      orderEntries.sort((a, b) => a.createdAtMs - b.createdAtMs);
      const dropCount = orderEntries.length - MAX_ORDERS;
      for (let i = 0; i < dropCount; i += 1) {
        const victim = orderEntries[i];
        if (victim) delete state.orders[victim.orderId];
      }
    }
    if (state.seenEventIds.length > MAX_SEEN_EVENTS) {
      state.seenEventIds = state.seenEventIds.slice(state.seenEventIds.length - MAX_SEEN_EVENTS);
      seenSet = new Set(state.seenEventIds);
    }
    const pendingEntries = Object.values(state.pendingNotifications);
    if (pendingEntries.length > MAX_PENDING_NOTIFICATIONS) {
      pendingEntries.sort((a, b) => a.createdAtMs - b.createdAtMs);
      const dropCount = pendingEntries.length - MAX_PENDING_NOTIFICATIONS;
      for (let i = 0; i < dropCount; i += 1) {
        const victim = pendingEntries[i];
        if (victim) delete state.pendingNotifications[victim.orderId];
      }
    }
  };

  const load = (): void => {
    let raw: string;
    try {
      raw = readFileSync(filePath, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
    state = v.parse(ShopStateFileSchema, JSON.parse(raw));
    seenSet = new Set(state.seenEventIds);
  };

  const upsertShop = (shopId: string, name?: string): { shop: TrackedShop; changed: boolean } => {
    const existing = state.shops[shopId];
    if (existing) {
      if (name && existing.name !== name) {
        existing.name = name;
        return { shop: existing, changed: true };
      }
      return { shop: existing, changed: false };
    }
    const created: TrackedShop = { shopId, ...(name ? { name } : {}), eventCursor: 0 };
    state.shops[shopId] = created;
    return { shop: created, changed: true };
  };

  const ensureShop = (shopId: string, name?: string): TrackedShop => {
    const { shop, changed } = upsertShop(shopId, name);
    if (changed) persist();
    return { ...shop };
  };

  const addShopToChat = (chatId: string, shopId: string, name?: string): TrackedShop => {
    const { shop, changed: shopChanged } = upsertShop(shopId, name);
    const list = state.chatShops[chatId];
    let chatChanged = false;
    if (!list) {
      state.chatShops[chatId] = [shopId];
      chatChanged = true;
    } else if (!list.includes(shopId)) {
      list.push(shopId);
      chatChanged = true;
    }
    if (shopChanged || chatChanged) persist();
    return { ...shop };
  };

  const clonePending = (item: PendingPaidNotification): PendingPaidNotification => ({
    ...item,
    notifiedChatIds: [...item.notifiedChatIds],
  });

  const isActiveCounterOrder = (order: TrackedOrder, nowMs: number): boolean => {
    if (order.fulfilledAtMs !== undefined) return false;
    if (order.state === 'cancelled' || order.state === 'expired') return false;
    const isPaid = order.state === 'paid' || order.paidNotifiedAtMs !== undefined;
    if (isPaid) return true;
    return order.expiresAtMs === undefined || order.expiresAtMs > nowMs;
  };

  return {
    load,
    listShops: () => Object.values(state.shops).map(s => ({ ...s })),
    listChatShops: (chatId: string) =>
      (state.chatShops[chatId] ?? []).map(shopId => {
        const shop = state.shops[shopId];
        return shop ? { ...shop } : { shopId, eventCursor: 0 };
      }),
    addShopToChat,
    findShopOwnerChat: (shopId: string) => {
      for (const [ownerChatId, ids] of Object.entries(state.chatShops)) {
        if (ids.includes(shopId)) return ownerChatId;
      }
      return undefined;
    },
    findOtherChatOwningShop: (shopId: string, chatId: string) => {
      for (const [ownerChatId, ids] of Object.entries(state.chatShops)) {
        if (ownerChatId !== chatId && ids.includes(shopId)) return ownerChatId;
      }
      return undefined;
    },
    ensureShop,
    getEventCursor: (shopId: string) => state.shops[shopId]?.eventCursor ?? 0,
    setEventCursor: (shopId: string, cursor: number) => {
      const shop = state.shops[shopId] ?? { shopId, eventCursor: 0 };
      if (cursor > shop.eventCursor) {
        shop.eventCursor = cursor;
        state.shops[shopId] = shop;
        persist();
      }
    },
    recordOrder: (order: TrackedOrder) => {
      state.orders[order.orderId] = { ...order };
      prune();
      persist();
    },
    updateOrder: (orderId: string, patch: TrackedOrderPatch) => {
      const existing = state.orders[orderId];
      if (!existing) return false;
      let changed = false;
      if (patch.itemName !== undefined && existing.itemName !== patch.itemName) {
        existing.itemName = patch.itemName;
        changed = true;
      }
      if (patch.amount !== undefined && existing.amount !== patch.amount) {
        existing.amount = patch.amount;
        changed = true;
      }
      if (patch.quantity !== undefined && existing.quantity !== patch.quantity) {
        existing.quantity = patch.quantity;
        changed = true;
      }
      if (patch.expiresAtMs !== undefined && existing.expiresAtMs !== patch.expiresAtMs) {
        existing.expiresAtMs = patch.expiresAtMs;
        changed = true;
      }
      if (patch.state !== undefined && existing.state !== patch.state) {
        existing.state = patch.state;
        changed = true;
      }
      if (changed) persist();
      return changed;
    },
    getOrder: (orderId: string) => (state.orders[orderId] ? { ...state.orders[orderId]! } : undefined),
    listActiveCounterOrders: (chatId: string, nowMs: number) =>
      Object.values(state.orders)
        .filter(order => order.chatId === chatId && isActiveCounterOrder(order, nowMs))
        .sort((a, b) => a.createdAtMs - b.createdAtMs)
        .map(order => ({ ...order })),
    markOrderPaidNotified: (orderId: string, nowMs: number) => {
      const existing = state.orders[orderId];
      if (!existing) return;
      let changed = false;
      if (existing.paidNotifiedAtMs === undefined) {
        existing.paidNotifiedAtMs = nowMs;
        changed = true;
      }
      if (existing.state !== 'paid') {
        existing.state = 'paid';
        changed = true;
      }
      if (changed) persist();
    },
    markOrderFulfilled: (orderId: string, nowMs: number) => {
      const existing = state.orders[orderId];
      if (!existing) return false;
      if (existing.fulfilledAtMs !== undefined) return false;
      existing.fulfilledAtMs = nowMs;
      existing.state = 'paid';
      persist();
      return true;
    },
    hasSeenEvent: (eventId: string) => seenSet.has(eventId),
    markEventSeen: (eventId: string) => {
      if (seenSet.has(eventId)) return;
      seenSet.add(eventId);
      state.seenEventIds.push(eventId);
      prune();
      persist();
    },
    listPendingNotifications: () =>
      Object.values(state.pendingNotifications)
        .sort((a, b) => a.createdAtMs - b.createdAtMs)
        .map(clonePending),
    getPendingNotification: (orderId: string) => {
      const existing = state.pendingNotifications[orderId];
      return existing ? clonePending(existing) : undefined;
    },
    enqueuePendingNotification: item => {
      if (state.pendingNotifications[item.orderId]) return;
      state.pendingNotifications[item.orderId] = {
        ...item,
        notifiedChatIds: [],
        warned: false,
      };
      prune();
      persist();
    },
    markPendingNotificationChatDelivered: (orderId: string, chatId: string) => {
      const existing = state.pendingNotifications[orderId];
      if (!existing || existing.notifiedChatIds.includes(chatId)) return;
      existing.notifiedChatIds.push(chatId);
      persist();
    },
    markPendingNotificationWarned: (orderId: string) => {
      const existing = state.pendingNotifications[orderId];
      if (!existing || existing.warned) return;
      existing.warned = true;
      persist();
    },
    removePendingNotification: (orderId: string) => {
      if (!(orderId in state.pendingNotifications)) return;
      delete state.pendingNotifications[orderId];
      persist();
    },
  };
};
