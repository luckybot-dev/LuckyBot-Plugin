import * as v from 'valibot';

import { CURRENT_SDK_VERSION, definePlugin, type PluginDefinition } from '../sdk';
import { BankClient } from './client';
import {
  SHOP_COUNTER_SCENE_HINT,
  SHOP_COUNTER_SCENE_ID,
  SHOP_COUNTER_SCENE_IDLE_TIMEOUT_MS,
  createShopCounterController,
  type ShopCounterController,
} from './counter';
import { createShopPoller, type ShopPoller } from './poller';
import { createShopStore, type ShopStore } from './store';
import { createShopTools } from './tools';
import {
  ShopChatConfigSchema,
  ShopConfigSchema,
  type ShopPluginConfig,
} from './types';

export { BankClient, BankClientError, requestBank, type BankTransportOptions } from './client';
export {
  SHOP_COUNTER_SCENE_HINT,
  SHOP_COUNTER_SCENE_ID,
  SHOP_COUNTER_SCENE_IDLE_TIMEOUT_MS,
  createShopCounterController,
  formatCounterNote,
  type CounterOrderSummary,
  type ShopCounterController,
} from './counter';
export {
  DEFAULT_SHOP_GUIDE,
  MAX_SHOP_GUIDE_CHARS,
  SHOP_GUIDE_FILENAME,
  loadShopGuide,
  truncateShopGuide,
} from './guide';
export {
  computeMerchantChallenge,
  formatFeishuEnrollCommand,
  generateClaimSecret,
  redeemFeishuMerchant,
  type RedeemFeishuMerchantResult,
} from './merchant';
export {
  PENDING_NOTIFICATION_TTL_MS,
  STARTUP_POLL_DELAY_MS,
  createShopPoller,
  type ShopPoller,
} from './poller';
export {
  createShopStore,
  type PendingPaidNotification,
  type ShopStore,
  type TrackedOrder,
  type TrackedOrderPatch,
  type TrackedOrderState,
  type TrackedShop,
} from './store';
export { DEFAULT_SHOP_TOOL_BACKGROUND, createShopTools } from './tools';
export {
  BANK_TOKEN_RE,
  BOT_ACCOUNT_RE,
  CLAIM_SECRET_RE,
  ShopChatConfigSchema,
  ShopConfigSchema,
  validateBankOrigin,
  type MerchantOrder,
  type ProposalInfo,
  type ShopChatConfig,
  type ShopEvent,
  type ShopInfo,
  type ShopPluginConfig,
  type ShopProduct,
} from './types';

// Kept short, neutral, and static so the primary system prompt stays cache-stable without claiming the bot owns a shop.
export const SHOP_PROMPT_HINT =
  '**Central-bank shop tools:** You have access to central-bank shop tools (`shop_*`); in this chat you may or may not have a shop, and opening one is your own choice. Before any shop work, call `shop_guide`; never claim a payment or deliver anything the bank has not verified.';

const parseChatDefaultShopId = (chatPluginConfig?: unknown): string | undefined => {
  if (!chatPluginConfig || typeof chatPluginConfig !== 'object') return undefined;
  const parsed = v.safeParse(ShopChatConfigSchema, chatPluginConfig);
  if (!parsed.success) return undefined;
  return parsed.output.defaultShopId || undefined;
};

interface ShopRuntimeState {
  client: BankClient;
  store: ShopStore;
  poller: ShopPoller;
  counter: ShopCounterController;
  storageRootDir: string;
  productNames: Map<string, string>;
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
      scenes: [
        {
          id: SHOP_COUNTER_SCENE_ID,
          hint: SHOP_COUNTER_SCENE_HINT,
          idleTimeoutMs: SHOP_COUNTER_SCENE_IDLE_TIMEOUT_MS,
        },
      ],
      tools: (chatId, chatPluginConfig) => {
        if (!state) return [];
        const chatDefaultShopId = parseChatDefaultShopId(chatPluginConfig);
        if (chatDefaultShopId && !state.store.findOtherChatOwningShop(chatDefaultShopId, chatId)) {
          state.store.addShopToChat(chatId, chatDefaultShopId);
        }
        return createShopTools({ chatId, chatDefaultShopId, ...state });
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
      const storageRootDir = capabilities.storage.rootDir;
      const store = createShopStore(storageRootDir);
      store.load();

      const client = new BankClient(ctx.config.bankBaseUrl, ctx.config.bankToken, {
        ...(ctx.config.caCertPath ? { caCertPath: ctx.config.caCertPath } : {}),
        timeoutMs: ctx.config.requestTimeoutMs,
        allowInsecureLocalSandbox: ctx.config.allowInsecureLocalSandbox,
      });

      const counter = createShopCounterController({
        store,
        scene: capabilities.scene,
      });

      const poller = createShopPoller({
        client,
        store,
        config: ctx.config,
        isEnabled: chatId => ctx.isEnabledForChat?.(chatId) ?? capabilities.isEnabledForChat?.(chatId) ?? false,
        publish: (chatId, options) => capabilities.chat.publish(chatId, options),
        counter,
        log: capabilities.log,
      });

      state = {
        client,
        store,
        poller,
        counter,
        storageRootDir,
        productNames: new Map<string, string>(),
        config: ctx.config,
      };
      poller.start();
    },
    stop() {
      state?.poller.stop();
      state = undefined;
    },
  });
};

export const shopPlugin = createShopPlugin();
