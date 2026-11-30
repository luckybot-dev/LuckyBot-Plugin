import { randomUUID } from 'node:crypto';

import * as v from 'valibot';

import type { PluginTool, PluginToolResult } from '../sdk';
import { BankClientError, type BankClient } from './client';
import type { ShopStore } from './store';
import type { ShopPluginConfig } from './types';

export interface ShopToolDeps {
  chatId: string;
  client: BankClient;
  store: ShopStore;
  config: ShopPluginConfig;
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

const UploadImageSchema = v.object({
  shop_id: v.optional(v.pipe(v.string(), v.nonEmpty())),
  image_base64: v.pipe(v.string(), v.nonEmpty()),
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

export const createShopTools = ({ chatId, client, store, config }: ShopToolDeps): PluginTool[] => {
  const resolveShopId = (explicit?: string): string | undefined =>
    explicit ?? store.getDefaultShopId() ?? config.defaultShopId;

  const missingShop = (): PluginToolResult =>
    fail('no_shop_configured', {
      message: 'No shop_id configured yet. Pass shop_id or create a shop first with shop_create.',
      known_shops: store.listShops(),
    });

  const baseTools: PluginTool[] = [
    {
      name: 'shop_get',
      description: 'Get details, state, balance, members, and income_rule of a central-bank shop. Uses the active default shop if shop_id is omitted.',
      parameters: {
        type: 'object',
        properties: {
          shop_id: { type: 'string', description: 'Optional shop ID; defaults to the active shop.' },
        },
      },
      execute: async input => {
        const parsed = v.safeParse(ShopIdOptionalSchema, input ?? {});
        if (!parsed.success) return fail('bad_request', { issues: parsed.issues.map(i => i.message) });
        const shopId = resolveShopId(parsed.output.shop_id);
        if (!shopId) return missingShop();
        try {
          const shop = await client.getShop(shopId);
          store.ensureShop(shop.shop_id, shop.name);
          return ok({ shop });
        } catch (error) {
          return formatError(error);
        }
      },
    },
    {
      name: 'shop_create',
      description: 'Create a new central-bank shop (free to open, no approval needed). You become the first owner and the new shop becomes the default shop.',
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'Globally unique shop name (1-80 chars).' },
          category: { type: 'string', enum: ['general', 'bar', 'services'], description: 'Shop category (default: general).' },
          idempotency_key: { type: 'string', description: 'Optional stable key for retrying the exact same request.' },
        },
        required: ['name'],
      },
      execute: async input => {
        const parsed = v.safeParse(CreateShopSchema, input);
        if (!parsed.success) return fail('bad_request', { issues: parsed.issues.map(i => i.message) });
        try {
          const created = await client.createShop(
            {
              name: parsed.output.name,
              ...(parsed.output.category ? { category: parsed.output.category } : {}),
            },
            parsed.output.idempotency_key ?? randomUUID(),
          );
          store.ensureShop(created.shop_id, created.name);
          store.setDefaultShopId(created.shop_id);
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
      execute: async input => {
        const parsed = v.safeParse(UpdateShopSchema, input ?? {});
        if (!parsed.success) return fail('bad_request', { issues: parsed.issues.map(i => i.message) });
        const shopId = resolveShopId(parsed.output.shop_id);
        if (!shopId) return missingShop();
        const { name, category, state } = parsed.output;
        if (name === undefined && category === undefined && state === undefined) {
          return fail('bad_request', { message: 'Provide at least one of name, category, or state.' });
        }
        try {
          const updated = await client.updateShop(
            {
              shop_id: shopId,
              ...(name !== undefined ? { name } : {}),
              ...(category !== undefined ? { category } : {}),
              ...(state !== undefined ? { state } : {}),
            },
            parsed.output.idempotency_key ?? randomUUID(),
          );
          if (name) store.ensureShop(shopId, name);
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
      execute: async input => {
        const parsed = v.safeParse(ShopIdOptionalSchema, input ?? {});
        if (!parsed.success) return fail('bad_request', { issues: parsed.issues.map(i => i.message) });
        const shopId = resolveShopId(parsed.output.shop_id);
        if (!shopId) return missingShop();
        try {
          const products = await client.listProducts(shopId);
          return ok({ shop_id: shopId, products });
        } catch (error) {
          return formatError(error);
        }
      },
    },
    {
      name: 'shop_upload_image',
      description: 'Upload a base64-encoded PNG, JPEG, or WEBP product image (<= 2 MiB) to the bank and obtain an image_id for shop_put_product.',
      parameters: {
        type: 'object',
        properties: {
          shop_id: { type: 'string' },
          image_base64: { type: 'string', description: 'Base64-encoded single-frame PNG/JPEG/WEBP bytes.' },
          idempotency_key: { type: 'string' },
        },
        required: ['image_base64'],
      },
      execute: async input => {
        const parsed = v.safeParse(UploadImageSchema, input);
        if (!parsed.success) return fail('bad_request', { issues: parsed.issues.map(i => i.message) });
        const shopId = resolveShopId(parsed.output.shop_id);
        if (!shopId) return missingShop();
        try {
          const asset = await client.uploadAsset(
            { shop_id: shopId, image_base64: parsed.output.image_base64 },
            parsed.output.idempotency_key ?? randomUUID(),
          );
          return ok({ asset });
        } catch (error) {
          return formatError(error);
        }
      },
    },
    {
      name: 'shop_put_product',
      description: 'Create or update a shop product. Active production shops require a validated image_id from shop_upload_image; if you have no image yet, set active=false as a draft.',
      parameters: {
        type: 'object',
        properties: {
          shop_id: { type: 'string' },
          product_id: { type: 'string', description: 'Omit to create a new product; provide to update an existing product.' },
          name: { type: 'string' },
          price: { type: 'integer', minimum: 1, description: 'Positive integer price in Tangbi.' },
          categories: { type: 'array', items: { type: 'string' } },
          info: { type: 'object', description: 'String key-value pairs describing the product.' },
          image_id: { type: 'string', nullable: true },
          stock: { type: 'integer', minimum: 0, nullable: true, description: 'Omit or null for unlimited stock.' },
          active: { type: 'boolean', description: 'Whether on sale (default true).' },
          idempotency_key: { type: 'string' },
        },
        required: ['name', 'price'],
      },
      execute: async input => {
        const parsed = v.safeParse(PutProductSchema, input);
        if (!parsed.success) return fail('bad_request', { issues: parsed.issues.map(i => i.message) });
        const shopId = resolveShopId(parsed.output.shop_id);
        if (!shopId) return missingShop();
        const { idempotency_key, shop_id: _ignored, ...rest } = parsed.output;
        try {
          const product = await client.putProduct(
            { shop_id: shopId, ...rest },
            idempotency_key ?? randomUUID(),
          );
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
      execute: async input => {
        const parsed = v.safeParse(OpenOrderSchema, input);
        if (!parsed.success) return fail('bad_request', { issues: parsed.issues.map(i => i.message) });
        const shopId = resolveShopId(parsed.output.shop_id);
        if (!shopId) return missingShop();
        const { idempotency_key, shop_id: _ignored, ...rest } = parsed.output;
        try {
          const order = await client.openOrder(
            { shop_id: shopId, ...rest },
            idempotency_key ?? randomUUID(),
          );
          store.ensureShop(shopId);
          store.recordOrder({
            orderId: order.order_id,
            shopId,
            chatId,
            paymentCode: order.payment_code,
            amount: order.amount,
            quantity: rest.quantity ?? 1,
            createdAtMs: Date.now(),
          });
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
      execute: async input => {
        const parsed = v.safeParse(OrderIdSchema, input);
        if (!parsed.success) return fail('bad_request', { issues: parsed.issues.map(i => i.message) });
        try {
          const order = await client.merchantOrder(parsed.output.order_id);
          const local = store.getOrder(order.order_id);
          return ok({
            order,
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
      execute: async input => {
        const parsed = v.safeParse(OrderIdSchema, input);
        if (!parsed.success) return fail('bad_request', { issues: parsed.issues.map(i => i.message) });
        try {
          const order = await client.merchantOrder(parsed.output.order_id);
          if (order.state !== 'paid') {
            return fail('order_not_paid', { state: order.state });
          }
          if (!store.getOrder(order.order_id)) {
            store.recordOrder({
              orderId: order.order_id,
              shopId: order.shop_id,
              chatId,
              paymentCode: '',
              amount: order.amount,
              quantity: order.quantity,
              createdAtMs: Math.round(order.created * 1000),
            });
          }
          const marked = store.markOrderFulfilled(order.order_id, Date.now());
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
      execute: async input => {
        const parsed = v.safeParse(OrderWriteIdSchema, input);
        if (!parsed.success) return fail('bad_request', { issues: parsed.issues.map(i => i.message) });
        try {
          const result = await client.cancelOrder(
            parsed.output.order_id,
            parsed.output.idempotency_key ?? randomUUID(),
          );
          return ok({ order: result });
        } catch (error) {
          return formatError(error);
        }
      },
    },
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
      execute: async input => {
        const parsed = v.safeParse(RefundOrderSchema, input);
        if (!parsed.success) return fail('bad_request', { issues: parsed.issues.map(i => i.message) });
        try {
          const refund = await client.refundOrder(
            { order_id: parsed.output.order_id, amount: parsed.output.amount },
            parsed.output.idempotency_key ?? randomUUID(),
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
      execute: async input => {
        const parsed = v.safeParse(FundShopSchema, input);
        if (!parsed.success) return fail('bad_request', { issues: parsed.issues.map(i => i.message) });
        const shopId = resolveShopId(parsed.output.shop_id);
        if (!shopId) return missingShop();
        try {
          const funded = await client.fundShop(
            { shop_id: shopId, amount: parsed.output.amount },
            parsed.output.idempotency_key ?? randomUUID(),
          );
          return ok({ funded });
        } catch (error) {
          return formatError(error);
        }
      },
    },
  ];

  if (!config.allowProposals) {
    return baseTools;
  }

  const proposalTools: PluginTool[] = [
    {
      name: 'shop_list_pending_proposals',
      description: 'List pending shop governance proposals (income split, operators, withdraw, close, transfer) awaiting your confirmation.',
      parameters: { type: 'object', properties: {} },
      execute: async () => {
        try {
          const proposals = await client.pendingProposals();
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
      execute: async input => {
        const parsed = v.safeParse(ProposalIdSchema, input);
        if (!parsed.success) return fail('bad_request', { issues: parsed.issues.map(i => i.message) });
        try {
          const proposal = await client.getProposal(parsed.output.proposal_id);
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
      execute: async input => {
        const parsed = v.safeParse(CreateProposalSchema, input);
        if (!parsed.success) return fail('bad_request', { issues: parsed.issues.map(i => i.message) });
        const shopId = resolveShopId(parsed.output.shop_id);
        if (!shopId) return missingShop();
        try {
          const proposal = await client.createProposal(
            { shop_id: shopId, action: parsed.output.action, payload: parsed.output.payload },
            parsed.output.idempotency_key ?? randomUUID(),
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
      execute: async input => {
        const parsed = v.safeParse(ConfirmProposalSchema, input);
        if (!parsed.success) return fail('bad_request', { issues: parsed.issues.map(i => i.message) });
        try {
          const proposal = await client.confirmProposal(
            { proposal_id: parsed.output.proposal_id, approved: parsed.output.approved },
            parsed.output.idempotency_key ?? randomUUID(),
          );
          return ok({ proposal });
        } catch (error) {
          return formatError(error);
        }
      },
    },
  ];

  return [...baseTools, ...proposalTools];
};
