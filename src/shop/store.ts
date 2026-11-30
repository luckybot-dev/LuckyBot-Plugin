import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import * as v from 'valibot';

const MAX_ORDERS = 500;
const MAX_SEEN_EVENTS = 1000;

const TrackedShopSchema = v.object({
  shopId: v.string(),
  name: v.optional(v.string()),
  eventCursor: v.pipe(v.number(), v.integer(), v.minValue(0)),
});

const TrackedOrderSchema = v.object({
  orderId: v.string(),
  shopId: v.string(),
  chatId: v.string(),
  paymentCode: v.string(),
  amount: v.number(),
  quantity: v.number(),
  createdAtMs: v.number(),
  paidNotifiedAtMs: v.optional(v.number()),
  fulfilledAtMs: v.optional(v.number()),
});

const ShopStateFileSchema = v.object({
  version: v.literal(1),
  defaultShopId: v.optional(v.string()),
  shops: v.record(v.string(), TrackedShopSchema),
  orders: v.record(v.string(), TrackedOrderSchema),
  seenEventIds: v.array(v.string()),
});

export type TrackedShop = v.InferOutput<typeof TrackedShopSchema>;
export type TrackedOrder = v.InferOutput<typeof TrackedOrderSchema>;
export type ShopStateFile = v.InferOutput<typeof ShopStateFileSchema>;

export interface ShopStore {
  load(): void;
  getDefaultShopId(): string | undefined;
  setDefaultShopId(shopId: string): void;
  listShops(): TrackedShop[];
  ensureShop(shopId: string, name?: string): TrackedShop;
  getEventCursor(shopId: string): number;
  setEventCursor(shopId: string, cursor: number): void;
  recordOrder(order: TrackedOrder): void;
  getOrder(orderId: string): TrackedOrder | undefined;
  markOrderPaidNotified(orderId: string, nowMs: number): void;
  markOrderFulfilled(orderId: string, nowMs: number): boolean;
  hasSeenEvent(eventId: string): boolean;
  markEventSeen(eventId: string): void;
}

export const createShopStore = (rootDir: string): ShopStore => {
  const filePath = join(rootDir, 'shop-state.json');
  let state: ShopStateFile = {
    version: 1,
    shops: {},
    orders: {},
    seenEventIds: [],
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

  const ensureShop = (shopId: string, name?: string): TrackedShop => {
    const existing = state.shops[shopId];
    if (existing) {
      if (name && existing.name !== name) {
        existing.name = name;
        persist();
      }
      return { ...existing };
    }
    const created: TrackedShop = { shopId, ...(name ? { name } : {}), eventCursor: 0 };
    state.shops[shopId] = created;
    if (!state.defaultShopId) state.defaultShopId = shopId;
    persist();
    return { ...created };
  };

  return {
    load,
    getDefaultShopId: () => state.defaultShopId,
    setDefaultShopId: (shopId: string) => {
      ensureShop(shopId);
      state.defaultShopId = shopId;
      persist();
    },
    listShops: () => Object.values(state.shops).map(s => ({ ...s })),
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
    getOrder: (orderId: string) => (state.orders[orderId] ? { ...state.orders[orderId]! } : undefined),
    markOrderPaidNotified: (orderId: string, nowMs: number) => {
      const existing = state.orders[orderId];
      if (!existing || existing.paidNotifiedAtMs !== undefined) return;
      existing.paidNotifiedAtMs = nowMs;
      persist();
    },
    markOrderFulfilled: (orderId: string, nowMs: number) => {
      const existing = state.orders[orderId];
      if (!existing) return false;
      if (existing.fulfilledAtMs !== undefined) return false;
      existing.fulfilledAtMs = nowMs;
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
  };
};
