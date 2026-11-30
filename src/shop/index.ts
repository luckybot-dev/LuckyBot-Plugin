import { CURRENT_SDK_VERSION, definePlugin, type PluginDefinition } from '../sdk';
import { BankClient } from './client';
import { createShopPoller, type ShopPoller } from './poller';
import { createShopStore, type ShopStore } from './store';
import { createShopTools } from './tools';
import { ShopConfigSchema, type ShopPluginConfig } from './types';

export { BankClient, BankClientError, requestBank, type BankTransportOptions } from './client';
export {
  computeMerchantChallenge,
  formatFeishuEnrollCommand,
  generateClaimSecret,
  redeemFeishuMerchant,
  type RedeemFeishuMerchantResult,
} from './merchant';
export { createShopPoller, type ShopPoller } from './poller';
export { createShopStore, type ShopStore, type TrackedOrder, type TrackedShop } from './store';
export { createShopTools } from './tools';
export {
  BANK_TOKEN_RE,
  BOT_ACCOUNT_RE,
  CLAIM_SECRET_RE,
  ShopConfigSchema,
  validateBankOrigin,
  type MerchantOrder,
  type ProposalInfo,
  type ShopEvent,
  type ShopInfo,
  type ShopPluginConfig,
  type ShopProduct,
} from './types';

export const SHOP_PROMPT_HINT = [
  '**Central-bank shop:** You operate a Tangbi virtual shop via the `shop_*` tools.',
  'Customers always pay the bank themselves using the `payment_code` returned by `shop_open_order` (they send `/付款 <payment_code>` or click the bank card); you can never debit anyone directly.',
  'Never deliver or fulfill a paid item until verified by an `<plugin-event plugin="shop" kind="order.paid">` notification or `shop_check_order` showing `state === "paid"`, and call `shop_mark_fulfilled` after fulfilling so the same order is not delivered twice.',
  'In active bank mode, published products require an `image_id` from `shop_upload_image` (or set `active: false` while drafting). Never invent balances, reveal API tokens, or fabricate payment confirmations.',
].join(' ');

interface ShopRuntimeState {
  client: BankClient;
  store: ShopStore;
  poller: ShopPoller;
  config: ShopPluginConfig;
}

/** A factory so each instance (and each test) owns isolated state. */
export const createShopPlugin = (): PluginDefinition<ShopPluginConfig> => {
  let state: ShopRuntimeState | undefined;

  return definePlugin<ShopPluginConfig>({
    id: 'shop',
    sdkVersion: CURRENT_SDK_VERSION,
    configSchema: ShopConfigSchema,
    contributes: {
      tools: chatId => {
        if (!state) return [];
        return createShopTools({ chatId, ...state });
      },
      promptHints: () => {
        if (!state) return undefined;
        return [{ placement: 'system', text: SHOP_PROMPT_HINT }];
      },
    },
    setup(ctx) {
      if (!ctx.config.enabled) {
        state = undefined;
        return;
      }
      const { capabilities } = ctx;
      const store = createShopStore(capabilities.storage.rootDir);
      store.load();
      if (ctx.config.defaultShopId) {
        store.ensureShop(ctx.config.defaultShopId);
        if (!store.getDefaultShopId()) {
          store.setDefaultShopId(ctx.config.defaultShopId);
        }
      }

      const client = new BankClient(ctx.config.bankBaseUrl, ctx.config.bankToken, {
        ...(ctx.config.caCertPath ? { caCertPath: ctx.config.caCertPath } : {}),
        timeoutMs: ctx.config.requestTimeoutMs,
        allowInsecureLocalSandbox: ctx.config.allowInsecureLocalSandbox,
      });

      const poller = createShopPoller({
        client,
        store,
        config: ctx.config,
        isEnabled: chatId => ctx.isEnabledForChat?.(chatId) ?? capabilities.isEnabledForChat?.(chatId) ?? true,
        publish: (chatId, options) => capabilities.chat.publish(chatId, options),
        log: capabilities.log,
      });

      state = { client, store, poller, config: ctx.config };
      poller.start();
    },
    stop() {
      state?.poller.stop();
      state = undefined;
    },
  });
};

export const shopPlugin = createShopPlugin();
