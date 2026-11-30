import { mkdtempSync, rmSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import * as v from 'valibot';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { plugins } from '../index';
import type { ChatPublishOptions, PluginCapabilities, PluginContext, PluginLogger } from '../sdk';
import {
  BankClient,
  BankClientError,
  SHOP_PROMPT_HINT,
  ShopConfigSchema,
  computeMerchantChallenge,
  createShopPlugin,
  createShopPoller,
  createShopStore,
  formatFeishuEnrollCommand,
  redeemFeishuMerchant,
  shopPlugin,
  type ShopPluginConfig,
} from './index';

const VALID_TOKEN = `cb_${'a'.repeat(32)}_${'b'.repeat(64)}`;

const createNoopLogger = (): PluginLogger => {
  const log: PluginLogger = {
    log: () => {},
    warn: () => {},
    error: () => {},
    debug: () => {},
    withFields: () => log,
    withError: () => log,
  };
  return log;
};

const createCapabilities = (
  rootDir: string,
  published: { chatId: string; options: ChatPublishOptions }[],
): PluginCapabilities => ({
  callModel: async () => '',
  ask: async () => ({ choice: '' }),
  http: { route: () => {} },
  chat: {
    publish: (chatId, options) => {
      published.push({ chatId, options });
    },
  },
  scene: {
    enter: () => {},
    exit: () => {},
    note: () => {},
  },
  storage: { rootDir },
  log: createNoopLogger(),
  media: { send: async () => {} },
});

const startMockBankServer = (
  handler: (req: {
    method: string;
    path: string;
    headers: http.IncomingHttpHeaders;
    body: Record<string, unknown>;
  }) => { status?: number; headers?: Record<string, string>; body: unknown },
) =>
  new Promise<{ url: string; close: () => Promise<void> }>((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
        const out = handler({
          method: req.method ?? 'GET',
          path: req.url ?? '/',
          headers: req.headers,
          body,
        });
        const status = out.status ?? 200;
        res.writeHead(status, { 'Content-Type': 'application/json', ...(out.headers ?? {}) });
        res.end(typeof out.body === 'string' ? out.body : JSON.stringify(out.body));
      });
    });
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        reject(new Error('Expected numeric port'));
        return;
      }
      resolve({
        url: `http://127.0.0.1:${address.port}`,
        close: () => new Promise<void>(r => server.close(() => r())),
      });
    });
    server.on('error', reject);
  });

describe('shop plugin config and registration', () => {
  it('registers in static plugins list and defaults to disabled', () => {
    expect(plugins).toContain(shopPlugin);
    expect(shopPlugin.id).toBe('shop');
    const parsed = v.parse(ShopConfigSchema, {});
    expect(parsed.enabled).toBe(false);
  });

  it('requires valid HTTPS origin and cb_ token when enabled', () => {
    expect(v.safeParse(ShopConfigSchema, { enabled: true }).success).toBe(false);
    expect(
      v.safeParse(ShopConfigSchema, {
        enabled: true,
        bankBaseUrl: 'http://bank.example.invalid',
        bankToken: VALID_TOKEN,
      }).success,
    ).toBe(false);
    expect(
      v.safeParse(ShopConfigSchema, {
        enabled: true,
        bankBaseUrl: 'https://bank.example.invalid',
        bankToken: 'invalid-secret',
      }).success,
    ).toBe(false);
    expect(
      v.safeParse(ShopConfigSchema, {
        enabled: true,
        bankBaseUrl: 'https://bank.example.invalid',
        bankToken: VALID_TOKEN,
      }).success,
    ).toBe(true);
    expect(
      v.safeParse(ShopConfigSchema, {
        enabled: true,
        bankBaseUrl: 'http://127.0.0.1:8100',
        bankToken: VALID_TOKEN,
        allowInsecureLocalSandbox: true,
      }).success,
    ).toBe(true);
  });
});

describe('merchant challenge and redemption', () => {
  const cleanups: (() => Promise<void>)[] = [];
  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  it('matches central_bank.merchant_keys.merchant_challenge byte-for-byte', () => {
    expect(computeMerchantChallenge('b:bot_a', '00'.repeat(32))).toBe(
      '490c2362cd9aead952b1e1a2d6ce6094c318616642095f4ba89ed21e42b549c2',
    );
    expect(formatFeishuEnrollCommand('a'.repeat(64))).toBe(`!领商户钥 ${'a'.repeat(64)}`);
    expect(formatFeishuEnrollCommand('a'.repeat(64), { approveProposals: true })).toBe(
      `!领商户钥 ${'a'.repeat(64)} 店主确认`,
    );
  });

  it('redeems a verified Feishu merchant request via /v2/registration/feishu-merchant', async () => {
    const server = await startMockBankServer(req => {
      expect(req.path).toBe('/v2/registration/feishu-merchant');
      expect(req.headers.authorization).toBeUndefined();
      expect(req.body).toEqual({ account: 'b:bot_a', claim_secret: '00'.repeat(32) });
      return {
        body: {
          ok: true,
          data: {
            issued: true,
            account: 'b:bot_a',
            credential_id: 'cred_1',
            scopes: ['shop:approve', 'shop:operate'],
            token: VALID_TOKEN,
          },
        },
      };
    });
    cleanups.push(server.close);

    const res = await redeemFeishuMerchant(
      server.url,
      { account: 'b:bot_a', claimSecret: '00'.repeat(32) },
      { allowInsecureLocalSandbox: true },
    );
    expect(res.issued).toBe(true);
    expect(res.token).toBe(VALID_TOKEN);
    expect(res.scopes).toEqual(['shop:approve', 'shop:operate']);
  });
});

describe('BankClient transport safety', () => {
  const cleanups: (() => Promise<void>)[] = [];
  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  it('rejects redirects and retries 503 with the exact Idempotency-Key', async () => {
    const keys: string[] = [];
    let calls = 0;
    const server = await startMockBankServer(req => {
      calls += 1;
      keys.push(String(req.headers['idempotency-key'] ?? ''));
      if (calls === 1) {
        return { status: 503, body: { ok: false, error: 'temporarily_unavailable' } };
      }
      if (req.path === '/v2/shops/create') {
        return { body: { ok: true, data: { shop_id: 'shop_1', account: 's:shop_1', name: 'Demo', version: 1 } } };
      }
      return { status: 302, headers: { location: 'http://127.0.0.1:9999/' }, body: '' };
    });
    cleanups.push(server.close);

    const client = new BankClient(server.url, VALID_TOKEN, { allowInsecureLocalSandbox: true });
    const created = await client.createShop({ name: 'Demo' }, 'idem-key-123');
    expect(created.shop_id).toBe('shop_1');
    expect(keys).toEqual(['idem-key-123', 'idem-key-123']);

    await expect(client.getShop('shop_1')).rejects.toMatchObject({
      name: 'BankClientError',
      code: 'unexpected_redirect',
      status: 302,
    });
  });

  it('surfaces BankClientError codes on rejected business calls', async () => {
    const server = await startMockBankServer(() => ({
      status: 409,
      body: { ok: false, error: 'insufficient' },
    }));
    cleanups.push(server.close);

    const client = new BankClient(server.url, VALID_TOKEN, { allowInsecureLocalSandbox: true });
    await expect(client.fundShop({ shop_id: 's1', amount: 999 }, 'fund-1')).rejects.toBeInstanceOf(BankClientError);
  });
});

describe('shop tools and event poller', () => {
  const cleanups: (() => Promise<void>)[] = [];
  afterEach(async () => {
    vi.useRealTimers();
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  it('runs create -> put_product -> open_order -> poll order.paid -> mark_fulfilled without double notifications', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'luckybot-shop-'));
    cleanups.push(async () => rmSync(dir, { recursive: true, force: true }));

    let paid = false;
    const server = await startMockBankServer(req => {
      if (req.path === '/v2/shops/create') {
        return { body: { ok: true, data: { shop_id: 'shop_abc', account: 's:shop_abc', name: req.body.name, version: 1 } } };
      }
      if (req.path === '/v2/shops/products/put') {
        return { body: { ok: true, data: { shop_id: 'shop_abc', product_id: 'prod_1' } } };
      }
      if (req.path === '/v2/orders/open') {
        return { body: { ok: true, data: { order_id: 'ord_1', payment_code: 'PAYCODE1', amount: 50, expires: 1_800_000_000 } } };
      }
      if (req.path === '/v2/shops/events') {
        const after = Number(req.body.after ?? 0);
        if (!paid || after >= 1) return { body: { ok: true, data: [] } };
        return {
          body: {
            ok: true,
            data: [
              {
                sequence: 1,
                id: 'evt_1',
                shop_id: 'shop_abc',
                order_id: 'ord_1',
                kind: 'order.paid',
                payload: { order_id: 'ord_1', state: 'paid', amount: 50 },
                created: 1_700_000_000,
              },
            ],
          },
        };
      }
      if (req.path === '/v2/orders/merchant') {
        return {
          body: {
            ok: true,
            data: {
              order_id: 'ord_1',
              shop_id: 'shop_abc',
              snapshot: { name: 'Lucky Fortune', price: 50, categories: ['services'], info: {} },
              amount: 50,
              quantity: 1,
              state: paid ? 'paid' : 'pending',
              requested_payer: null,
              payer: paid ? 'u:alice' : null,
              refunded: 0,
              version: paid ? 2 : 1,
              created: 1_700_000_000,
              expires: 1_800_000_000,
            },
          },
        };
      }
      return { status: 404, body: { ok: false, error: 'not_found' } };
    });
    cleanups.push(server.close);

    const published: { chatId: string; options: ChatPublishOptions }[] = [];
    const plugin = createShopPlugin();
    const config = v.parse(ShopConfigSchema, {
      enabled: true,
      bankBaseUrl: server.url,
      bankToken: VALID_TOKEN,
      allowInsecureLocalSandbox: true,
    });
    const ctx: PluginContext<ShopPluginConfig> = {
      config,
      capabilities: createCapabilities(dir, published),
      isEnabledForChat: () => true,
    };

    plugin.setup(ctx);
    cleanups.push(async () => plugin.stop?.());

    const hints = plugin.contributes?.promptHints?.('oc_chat_1') ?? [];
    expect(hints).toEqual([{ placement: 'system', text: SHOP_PROMPT_HINT }]);

    const toolsFn = plugin.contributes?.tools;
    if (typeof toolsFn !== 'function') throw new Error('Expected tools factory');
    const tools = toolsFn('oc_chat_1') ?? [];
    const tool = (name: string) => {
      const found = tools.find(t => t.name === name);
      if (!found) throw new Error(`Missing tool ${name}`);
      return found;
    };

    const createRes = JSON.parse((await tool('shop_create').execute({ name: 'Lucky Fortune Shop' })).content);
    expect(createRes.shop.shop_id).toBe('shop_abc');

    const putRes = JSON.parse(
      (await tool('shop_put_product').execute({ name: 'Lucky Fortune', price: 50, active: false })).content,
    );
    expect(putRes.product.product_id).toBe('prod_1');

    const openRes = JSON.parse((await tool('shop_open_order').execute({ product_id: 'prod_1' })).content);
    expect(openRes.order.payment_code).toBe('PAYCODE1');

    // Simulate bank payment + poller run using reloaded store.
    paid = true;
    const store = createShopStore(dir);
    store.load();
    const client = new BankClient(server.url, VALID_TOKEN, { allowInsecureLocalSandbox: true });
    const poller = createShopPoller({
      client,
      store,
      config,
      isEnabled: () => true,
      publish: (chatId, options) => {
        published.push({ chatId, options });
      },
      log: createNoopLogger(),
    });
    await poller.pollOnce();
    await poller.pollOnce(); // duplicate poll must not emit another event

    expect(published).toHaveLength(1);
    expect(published[0]!.chatId).toBe('oc_chat_1');
    expect(published[0]!.options.wake).toBe(true);
    expect(published[0]!.options.text).toContain('order_id=ord_1');
    expect(published[0]!.options.text).toContain('Lucky Fortune');

    const markRes = JSON.parse((await tool('shop_mark_fulfilled').execute({ order_id: 'ord_1' })).content);
    expect(markRes.marked_now).toBe(true);
    const secondMark = JSON.parse((await tool('shop_mark_fulfilled').execute({ order_id: 'ord_1' })).content);
    expect(secondMark.marked_now).toBe(false);
    expect(secondMark.already_fulfilled).toBe(true);
  });

  it('exposes proposal tools only when allowProposals is true', () => {
    const dir = mkdtempSync(join(tmpdir(), 'luckybot-shop-proposals-'));
    cleanups.push(async () => rmSync(dir, { recursive: true, force: true }));

    for (const allowProposals of [true, false]) {
      const plugin = createShopPlugin();
      const config = v.parse(ShopConfigSchema, {
        enabled: true,
        bankBaseUrl: 'https://bank.example.invalid',
        bankToken: VALID_TOKEN,
        allowProposals,
      });
      plugin.setup({ config, capabilities: createCapabilities(dir, []) });
      const toolsFn = plugin.contributes?.tools;
      const names = (typeof toolsFn === 'function' ? toolsFn('c1') : [])?.map(t => t.name) ?? [];
      expect(names.includes('shop_confirm_proposal')).toBe(allowProposals);
      plugin.stop?.();
    }
  });
});
