import { randomUUID } from 'node:crypto';

import * as v from 'valibot';

import type { PluginTool, PluginToolBackground, PluginToolResult } from '../sdk';
import { BankClientError, type BankClient } from './client';
import type { ShopCounterController } from './counter';
import { loadShopGuide } from './guide';
import type { ShopStore } from './store';
import type { MerchantOrder, ShopPluginConfig } from './types';

export const DEFAULT_SHOP_TOOL_BACKGROUND: PluginToolBackground = {
  afterMs: 4000,
  timeoutMs: 60_000,
};

export interface ShopToolDeps {
  chatId: string;
  client: BankClient;
  store: ShopStore;
  config: ShopPluginConfig;
  chatDefaultShopId?: string;
  storageRootDir?: string;
  counter?: ShopCounterController;
  productNames?: Map<string, string>;
}

const ok = (payload: Record<string, unknown>): PluginToolResult => ({
  content: JSON.stringify(payload),
  requiresFollowUp: true,
});

const fail = (error: string, extra: Record<string, unknown> = {}): PluginToolResult =>
  ok({ error, ...extra });

const formatError = (error: unknown): PluginToolResult => {
  if (error instanceof BankClientError) {
    return fail(error.code, error.status !== undefined ? { status: error.status } : {});
  }
  if (error instanceof Error) {
    return fail(error.message);
  }
  return fail('unknown_error');
};

const ShopIdOptionalSchema = v.object({
  shop_id: v.optional(v.pipe(v.string(), v.nonEmpty())),
});

const CreateShopSchema = v.object({
  name: v.pipe(v.string(), v.nonEmpty(), v.maxLength(80)),
  category: v.optional(v.picklist(['general', 'bar', 'services'])),
  idempotency_key: v.optional(v.pipe(v.string(), v.nonEmpty(), v.maxLength(128))),
});

const UpdateShopSchema = v.object({
  shop_id: v.optional(v.pipe(v.string(), v.nonEmpty())),
  name: v.optional(v.pipe(v.string(), v.nonEmpty(), v.maxLength(80))),
  category: v.optional(v.picklist(['general', 'bar', 'services'])),
  state: v.optional(v.picklist(['open', 'paused'])),
  idempotency_key: v.optional(v.pipe(v.string(), v.nonEmpty(), v.maxLength(128))),
});

const PutProductSchema = v.object({
  shop_id: v.optional(v.pipe(v.string(), v.nonEmpty())),
  product_id: v.optional(v.pipe(v.string(), v.nonEmpty())),
  name: v.pipe(v.string(), v.nonEmpty(), v.maxLength(100)),
  price: v.pipe(v.number(), v.integer(), v.minValue(1)),
  categories: v.optional(v.array(v.pipe(v.string(), v.nonEmpty(), v.maxLength(40)))),
  info: v.optional(v.record(v.string(), v.string())),
  image_id: v.optional(v.nullable(v.pipe(v.string(), v.nonEmpty()))),
  stock: v.optional(v.nullable(v.pipe(v.number(), v.integer(), v.minValue(0)))),
  active: v.optional(v.boolean()),
  idempotency_key: v.optional(v.pipe(v.string(), v.nonEmpty(), v.maxLength(128))),
});

const OpenOrderSchema = v.object({
  shop_id: v.optional(v.pipe(v.string(), v.nonEmpty())),
  product_id: v.pipe(v.string(), v.nonEmpty()),
  quantity: v.optional(v.pipe(v.number(), v.integer(), v.minValue(1))),
  requested_payer: v.optional(v.nullable(v.pipe(v.string(), v.nonEmpty()))),
  expires_minutes: v.optional(v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(30))),
  idempotency_key: v.optional(v.pipe(v.string(), v.nonEmpty(), v.maxLength(128))),
});

const OrderIdSchema = v.object({
  order_id: v.pipe(v.string(), v.nonEmpty()),
});

const OrderWriteIdSchema = v.object({
  order_id: v.pipe(v.string(), v.nonEmpty()),
  idempotency_key: v.optional(v.pipe(v.string(), v.nonEmpty(), v.maxLength(128))),
});

const RefundOrderSchema = v.object({
  order_id: v.pipe(v.string(), v.nonEmpty()),
  amount: v.pipe(v.number(), v.integer(), v.minValue(1)),
  idempotency_key: v.optional(v.pipe(v.string(), v.nonEmpty(), v.maxLength(128))),
});

const FundShopSchema = v.object({
  shop_id: v.optional(v.pipe(v.string(), v.nonEmpty())),
  amount: v.pipe(v.number(), v.integer(), v.minValue(1)),
  idempotency_key: v.optional(v.pipe(v.string(), v.nonEmpty(), v.maxLength(128))),
});

const CreateProposalSchema = v.object({
  shop_id: v.optional(v.pipe(v.string(), v.nonEmpty())),
  action: v.picklist(['income', 'operators', 'withdraw', 'close', 'transfer']),
  payload: v.record(v.string(), v.unknown()),
  idempotency_key: v.optional(v.pipe(v.string(), v.nonEmpty(), v.maxLength(128))),
});

const ProposalIdSchema = v.object({
  proposal_id: v.pipe(v.string(), v.nonEmpty()),
});

const ConfirmProposalSchema = v.object({
  proposal_id: v.pipe(v.string(), v.nonEmpty()),
  approved: v.boolean(),
  idempotency_key: v.optional(v.pipe(v.string(), v.nonEmpty(), v.maxLength(128))),
});

type ShopResolution =
  | { ok: true; shopId: string }
  | { ok: false; result: PluginToolResult };

export const createShopTools = ({
  chatId,
  client,
  store,
  config,
  chatDefaultShopId,
  storageRootDir,
  counter,
  productNames,
}: ShopToolDeps): PluginTool[] => {
  const resolveShop = (explicit?: string): ShopResolution => {
    if (explicit !== undefined) {
      if (store.findOtherChatOwningShop(explicit, chatId)) {
        return { ok: false, result: fail('shop_belongs_to_other_chat') };
      }
      return { ok: true, shopId: explicit };
    }

    if (chatDefaultShopId) {
      if (store.findOtherChatOwningShop(chatDefaultShopId, chatId)) {
        return { ok: false, result: fail('shop_belongs_to_other_chat') };
      }
      return { ok: true, shopId: chatDefaultShopId };
    }

    const chatShops = store.listChatShops(chatId);
    if (chatShops.length === 0) {
      return {
        ok: false,
        result: fail('no_shop_in_this_chat', {
          message: 'No shop in this chat. Pass a shop_id or call shop_create if you choose to open one here.',
          known_shops: [],
        }),
      };
    }
    if (chatShops.length === 1) {
      return { ok: true, shopId: chatShops[0]!.shopId };
    }
    return {
      ok: false,
      result: fail('shop_id_required', {
        message: 'This chat has multiple shops; pass shop_id explicitly.',
        known_shops: chatShops.map(shop => ({
          shop_id: shop.shopId,
          ...(shop.name !== undefined ? { name: shop.name } : {}),
        })),
      }),
    };
  };

  const checkOrderChatOwnership = (orderId: string): PluginToolResult | undefined => {
    const tracked = store.getOrder(orderId);
    if (tracked && tracked.chatId !== chatId) {
      return fail('order_belongs_to_other_chat');
    }
    return undefined;
  };

  const baseTools: PluginTool[] = [
    {
      name: 'shop_guide',
      description: 'Read the operating guide for central-bank shop tools (starting with checking whether this chat has a shop via shop_get; opening one is optional and your own decision). Call this first before any shop work.',
      parameters: {
        type: 'object',
        properties: {},
      },
      execute: () => ({
        content: loadShopGuide(storageRootDir),
        requiresFollowUp: true,
      }),
    },
    {
      name: 'shop_get',
      description: 'Get details, state, balance, members, and income_rule of a central-bank shop. Omit shop_id to check this chat\'s default or sole shop.',
      parameters: {
        type: 'object',
        properties: {
          shop_id: { type: 'string', description: 'Optional shop ID; required when this chat has multiple shops.' },
        },
      },
      background: DEFAULT_SHOP_TOOL_BACKGROUND,
      execute: async (input, signal) => {
        const parsed = v.safeParse(ShopIdOptionalSchema, input ?? {});
        if (!parsed.success) return fail('bad_request', { issues: parsed.issues.map(i => i.message) });
        const resolved = resolveShop(parsed.output.shop_id);
        if (!resolved.ok) return resolved.result;
        try {
          const shop = await client.getShop(resolved.shopId, signal);
          store.ensureShop(shop.shop_id, shop.name);
          return ok({ shop });
        } catch (error) {
          return formatError(error);
        }
      },
    },
    {
      name: 'shop_create',
      description: 'Create a new central-bank shop (free to open, no approval needed) and attach it to this chat.',
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'Globally unique shop name (1-80 chars).' },
          category: { type: 'string', enum: ['general', 'bar', 'services'], description: 'Shop category (default: general).' },
          idempotency_key: { type: 'string', description: 'Optional stable key for retrying the exact same request.' },
        },
        required: ['name'],
      },
      background: DEFAULT_SHOP_TOOL_BACKGROUND,
      execute: async (input, signal) => {
        const parsed = v.safeParse(CreateShopSchema, input);
        if (!parsed.success) return fail('bad_request', { issues: parsed.issues.map(i => i.message) });
        try {
          const created = await client.createShop(
            {
              name: parsed.output.name,
              ...(parsed.output.category ? { category: parsed.output.category } : {}),
            },
            parsed.output.idempotency_key ?? randomUUID(),
            signal,
          );
          store.addShopToChat(chatId, created.shop_id, created.name);
          return ok({ shop: created });
        } catch (error) {
          return formatError(error);
        }
      },
    },
    {
      name: 'shop_update',
      description: 'Update shop name, category, or operating state (open or paused).',
      parameters: {
        type: 'object',
        properties: {
          shop_id: { type: 'string' },
          name: { type: 'string' },
          category: { type: 'string', enum: ['general', 'bar', 'services'] },
          state: { type: 'string', enum: ['open', 'paused'] },
          idempotency_key: { type: 'string' },
        },
      },
      background: DEFAULT_SHOP_TOOL_BACKGROUND,
      execute: async (input, signal) => {
        const parsed = v.safeParse(UpdateShopSchema, input ?? {});
        if (!parsed.success) return fail('bad_request', { issues: parsed.issues.map(i => i.message) });
        const resolved = resolveShop(parsed.output.shop_id);
        if (!resolved.ok) return resolved.result;
        const { name, category, state } = parsed.output;
        if (name === undefined && category === undefined && state === undefined) {
          return fail('bad_request', { message: 'Provide at least one of name, category, or state.' });
        }
        try {
          const updated = await client.updateShop(
            {
              shop_id: resolved.shopId,
              ...(name !== undefined ? { name } : {}),
              ...(category !== undefined ? { category } : {}),
              ...(state !== undefined ? { state } : {}),
            },
            parsed.output.idempotency_key ?? randomUUID(),
            signal,
          );
          if (name) store.ensureShop(resolved.shopId, name);
          return ok({ updated });
        } catch (error) {
          return formatError(error);
        }
      },
    },
    {
      name: 'shop_list_products',
      description: 'List all products in the shop (id, name, price, stock, active, categories, info, image_id).',
      parameters: {
        type: 'object',
        properties: {
          shop_id: { type: 'string' },
        },
      },
      background: DEFAULT_SHOP_TOOL_BACKGROUND,
      execute: async (input, signal) => {
        const parsed = v.safeParse(ShopIdOptionalSchema, input ?? {});
        if (!parsed.success) return fail('bad_request', { issues: parsed.issues.map(i => i.message) });
        const resolved = resolveShop(parsed.output.shop_id);
        if (!resolved.ok) return resolved.result;
        try {
          const products = await client.listProducts(resolved.shopId, signal);
          for (const product of products) {
            productNames?.set(product.id, product.name);
          }
          return ok({ shop_id: resolved.shopId, products });
        } catch (error) {
          return formatError(error);
        }
      },
    },
    {
      name: 'shop_put_product',
      description: 'Create or update a shop product. Image IDs come from the bank\'s `/图片 <店铺ID>` flow (a shop owner/operator DMs the image to the bank bot, which returns an image_id); never invent one. Without an image_id, create the product with `active: false`.',
      parameters: {
        type: 'object',
        properties: {
          shop_id: { type: 'string' },
          product_id: { type: 'string', description: 'Omit to create a new product; provide to update an existing product.' },
          name: { type: 'string' },
          price: { type: 'integer', minimum: 1, description: 'Positive integer price in Tangbi.' },
          categories: { type: 'array', items: { type: 'string' } },
          info: { type: 'object', description: 'String key-value pairs describing the product.' },
          image_id: {
            type: 'string',
            nullable: true,
            description: 'Optional image ID returned by the bank bot\'s `/图片 <店铺ID>` DM flow; never invent one.',
          },
          stock: { type: 'integer', minimum: 0, nullable: true, description: 'Omit or null for unlimited stock.' },
          active: { type: 'boolean', description: 'Whether on sale (default true; set false when creating without an image_id).' },
          idempotency_key: { type: 'string' },
        },
        required: ['name', 'price'],
      },
      background: DEFAULT_SHOP_TOOL_BACKGROUND,
      execute: async (input, signal) => {
        const parsed = v.safeParse(PutProductSchema, input);
        if (!parsed.success) return fail('bad_request', { issues: parsed.issues.map(i => i.message) });
        const resolved = resolveShop(parsed.output.shop_id);
        if (!resolved.ok) return resolved.result;
        const { idempotency_key, shop_id: _ignored, ...rest } = parsed.output;
        try {
          const product = await client.putProduct(
            { shop_id: resolved.shopId, ...rest },
            idempotency_key ?? randomUUID(),
            signal,
          );
          productNames?.set(product.product_id, rest.name);
          return ok({ product });
        } catch (error) {
          return formatError(error);
        }
      },
    },
    {
      name: 'shop_open_order',
      description: 'Open an order for a customer and return payment_code. Share the payment_code with the customer so they pay the bank themselves (/付款 <payment_code>). Never debit customers directly.',
      parameters: {
        type: 'object',
        properties: {
          shop_id: { type: 'string' },
          product_id: { type: 'string' },
          quantity: { type: 'integer', minimum: 1, description: 'Default 1.' },
          requested_payer: { type: 'string', nullable: true, description: 'Optional account ID (u:... or b:...) allowed to pay.' },
          expires_minutes: { type: 'integer', minimum: 1, maximum: 30, description: '1-30 minutes (default 10).' },
          idempotency_key: { type: 'string' },
        },
        required: ['product_id'],
      },
      background: DEFAULT_SHOP_TOOL_BACKGROUND,
      execute: async (input, signal) => {
        const parsed = v.safeParse(OpenOrderSchema, input);
        if (!parsed.success) return fail('bad_request', { issues: parsed.issues.map(i => i.message) });
        const resolved = resolveShop(parsed.output.shop_id);
        if (!resolved.ok) return resolved.result;
        const { idempotency_key, shop_id: _ignored, ...rest } = parsed.output;
        try {
          const order = await client.openOrder(
            { shop_id: resolved.shopId, ...rest },
            idempotency_key ?? randomUUID(),
            signal,
          );
          store.ensureShop(resolved.shopId);
          const knownName = productNames?.get(rest.product_id);
          store.recordOrder({
            orderId: order.order_id,
            shopId: resolved.shopId,
            chatId,
            productId: rest.product_id,
            ...(knownName !== undefined ? { itemName: knownName } : {}),
            paymentCode: order.payment_code,
            amount: order.amount,
            quantity: rest.quantity ?? 1,
            createdAtMs: Date.now(),
            expiresAtMs: Math.round(order.expires * 1000),
            state: 'pending',
          });
          counter?.onOrderOpened(chatId);
          return ok({
            order,
            customer_hint: `Tell the customer the payment code "${order.payment_code}" (${order.amount} Tangbi) so they pay via the bank bot.`,
          });
        } catch (error) {
          return formatError(error);
        }
      },
    },
    {
      name: 'shop_check_order',
      description: 'Check the authoritative bank payment status of an order before fulfilling.',
      parameters: {
        type: 'object',
        properties: {
          order_id: { type: 'string' },
        },
        required: ['order_id'],
      },
      background: DEFAULT_SHOP_TOOL_BACKGROUND,
      execute: async (input, signal) => {
        const parsed = v.safeParse(OrderIdSchema, input);
        if (!parsed.success) return fail('bad_request', { issues: parsed.issues.map(i => i.message) });
        try {
          const order = await client.merchantOrder(parsed.output.order_id, signal);
          const local = store.getOrder(order.order_id);
          if (local && local.chatId === chatId) {
            const changed = store.updateOrder(order.order_id, {
              state: order.state,
              itemName: order.snapshot.name,
              amount: order.amount,
              quantity: order.quantity,
              expiresAtMs: Math.round(order.expires * 1000),
            });
            if (changed) counter?.refreshNote(chatId);
          }
          const {
            payment_code: _pcSnake,
            paymentCode: _pcCamel,
            ...sanitizedOrder
          } = order as MerchantOrder & { payment_code?: unknown; paymentCode?: unknown };
          return ok({
            order: sanitizedOrder,
            fulfilled_locally: local?.fulfilledAtMs !== undefined,
          });
        } catch (error) {
          return formatError(error);
        }
      },
    },
    {
      name: 'shop_mark_fulfilled',
      description: 'Record locally that a verified paid order has been fulfilled so it is never delivered twice.',
      parameters: {
        type: 'object',
        properties: {
          order_id: { type: 'string' },
        },
        required: ['order_id'],
      },
      background: DEFAULT_SHOP_TOOL_BACKGROUND,
      execute: async (input, signal) => {
        const parsed = v.safeParse(OrderIdSchema, input);
        if (!parsed.success) return fail('bad_request', { issues: parsed.issues.map(i => i.message) });
        const denied = checkOrderChatOwnership(parsed.output.order_id);
        if (denied) return denied;
        try {
          const order = await client.merchantOrder(parsed.output.order_id, signal);
          if (order.state !== 'paid') {
            return fail('order_not_paid', { state: order.state });
          }
          if (!store.getOrder(order.order_id)) {
            store.recordOrder({
              orderId: order.order_id,
              shopId: order.shop_id,
              chatId,
              itemName: order.snapshot.name,
              paymentCode: '',
              amount: order.amount,
              quantity: order.quantity,
              createdAtMs: Math.round(order.created * 1000),
              expiresAtMs: Math.round(order.expires * 1000),
              state: 'paid',
            });
          } else {
            store.updateOrder(order.order_id, {
              itemName: order.snapshot.name,
              state: 'paid',
            });
          }
          const marked = store.markOrderFulfilled(order.order_id, Date.now());
          store.removePendingNotification(order.order_id);
          counter?.onOrderSettled(chatId);
          return ok({ order_id: order.order_id, marked_now: marked, already_fulfilled: !marked });
        } catch (error) {
          return formatError(error);
        }
      },
    },
    {
      name: 'shop_cancel_order',
      description: 'Cancel an unpaid pending order.',
      parameters: {
        type: 'object',
        properties: {
          order_id: { type: 'string' },
          idempotency_key: { type: 'string' },
        },
        required: ['order_id'],
      },
      background: DEFAULT_SHOP_TOOL_BACKGROUND,
      execute: async (input, signal) => {
        const parsed = v.safeParse(OrderWriteIdSchema, input);
        if (!parsed.success) return fail('bad_request', { issues: parsed.issues.map(i => i.message) });
        const denied = checkOrderChatOwnership(parsed.output.order_id);
        if (denied) return denied;
        try {
          const result = await client.cancelOrder(
            parsed.output.order_id,
            parsed.output.idempotency_key ?? randomUUID(),
            signal,
          );
          store.updateOrder(parsed.output.order_id, { state: 'cancelled' });
          counter?.onOrderSettled(chatId);
          return ok({ order: result });
        } catch (error) {
          return formatError(error);
        }
      },
    },
  ];

  const moneyTools: PluginTool[] = [
    {
      name: 'shop_refund_order',
      description: 'Refund part or all of a paid order back to the original payer from the shop balance.',
      parameters: {
        type: 'object',
        properties: {
          order_id: { type: 'string' },
          amount: { type: 'integer', minimum: 1 },
          idempotency_key: { type: 'string' },
        },
        required: ['order_id', 'amount'],
      },
      background: DEFAULT_SHOP_TOOL_BACKGROUND,
      execute: async (input, signal) => {
        const parsed = v.safeParse(RefundOrderSchema, input);
        if (!parsed.success) return fail('bad_request', { issues: parsed.issues.map(i => i.message) });
        const denied = checkOrderChatOwnership(parsed.output.order_id);
        if (denied) return denied;
        try {
          const refund = await client.refundOrder(
            { order_id: parsed.output.order_id, amount: parsed.output.amount },
            parsed.output.idempotency_key ?? randomUUID(),
            signal,
          );
          return ok({ refund });
        } catch (error) {
          return formatError(error);
        }
      },
    },
    {
      name: 'shop_fund',
      description: 'Top up the shop balance from your own wallet (e.g. to cover refunds; does not trigger income split).',
      parameters: {
        type: 'object',
        properties: {
          shop_id: { type: 'string' },
          amount: { type: 'integer', minimum: 1 },
          idempotency_key: { type: 'string' },
        },
        required: ['amount'],
      },
      background: DEFAULT_SHOP_TOOL_BACKGROUND,
      execute: async (input, signal) => {
        const parsed = v.safeParse(FundShopSchema, input);
        if (!parsed.success) return fail('bad_request', { issues: parsed.issues.map(i => i.message) });
        const resolved = resolveShop(parsed.output.shop_id);
        if (!resolved.ok) return resolved.result;
        try {
          const funded = await client.fundShop(
            { shop_id: resolved.shopId, amount: parsed.output.amount },
            parsed.output.idempotency_key ?? randomUUID(),
            signal,
          );
          return ok({ funded });
        } catch (error) {
          return formatError(error);
        }
      },
    },
  ];

  const proposalTools: PluginTool[] = [
    {
      name: 'shop_list_pending_proposals',
      description: 'List pending shop governance proposals (income split, operators, withdraw, close, transfer) awaiting your confirmation.',
      parameters: { type: 'object', properties: {} },
      background: DEFAULT_SHOP_TOOL_BACKGROUND,
      execute: async (_input, signal) => {
        try {
          const proposals = await client.pendingProposals(signal);
          return ok({ proposals });
        } catch (error) {
          return formatError(error);
        }
      },
    },
    {
      name: 'shop_get_proposal',
      description: 'Get details and confirmation status of a shop governance proposal.',
      parameters: {
        type: 'object',
        properties: {
          proposal_id: { type: 'string' },
        },
        required: ['proposal_id'],
      },
      background: DEFAULT_SHOP_TOOL_BACKGROUND,
      execute: async (input, signal) => {
        const parsed = v.safeParse(ProposalIdSchema, input);
        if (!parsed.success) return fail('bad_request', { issues: parsed.issues.map(i => i.message) });
        try {
          const proposal = await client.getProposal(parsed.output.proposal_id, signal);
          return ok({ proposal });
        } catch (error) {
          return formatError(error);
        }
      },
    },
    {
      name: 'shop_create_proposal',
      description: 'Propose a sensitive shop change (income, operators, withdraw, close, or transfer). Requires unanimous confirmation by all relevant owners.',
      parameters: {
        type: 'object',
        properties: {
          shop_id: { type: 'string' },
          action: { type: 'string', enum: ['income', 'operators', 'withdraw', 'close', 'transfer'] },
          payload: { type: 'object', description: 'Action-specific payload (e.g. {rule:[[account,bp],...]} or {recipient,amount}).' },
          idempotency_key: { type: 'string' },
        },
        required: ['action', 'payload'],
      },
      background: DEFAULT_SHOP_TOOL_BACKGROUND,
      execute: async (input, signal) => {
        const parsed = v.safeParse(CreateProposalSchema, input);
        if (!parsed.success) return fail('bad_request', { issues: parsed.issues.map(i => i.message) });
        const resolved = resolveShop(parsed.output.shop_id);
        if (!resolved.ok) return resolved.result;
        try {
          const proposal = await client.createProposal(
            { shop_id: resolved.shopId, action: parsed.output.action, payload: parsed.output.payload },
            parsed.output.idempotency_key ?? randomUUID(),
            signal,
          );
          return ok({ proposal });
        } catch (error) {
          return formatError(error);
        }
      },
    },
    {
      name: 'shop_confirm_proposal',
      description: 'Approve or reject a shop governance proposal on your own behalf.',
      parameters: {
        type: 'object',
        properties: {
          proposal_id: { type: 'string' },
          approved: { type: 'boolean' },
          idempotency_key: { type: 'string' },
        },
        required: ['proposal_id', 'approved'],
      },
      background: DEFAULT_SHOP_TOOL_BACKGROUND,
      execute: async (input, signal) => {
        const parsed = v.safeParse(ConfirmProposalSchema, input);
        if (!parsed.success) return fail('bad_request', { issues: parsed.issues.map(i => i.message) });
        try {
          const proposal = await client.confirmProposal(
            { proposal_id: parsed.output.proposal_id, approved: parsed.output.approved },
            parsed.output.idempotency_key ?? randomUUID(),
            signal,
          );
          return ok({ proposal });
        } catch (error) {
          return formatError(error);
        }
      },
    },
  ];

  return [
    ...baseTools,
    ...(config.allowMoneyTools ? moneyTools : []),
    ...(config.allowProposals ? proposalTools : []),
  ];
};
