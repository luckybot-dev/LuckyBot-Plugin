import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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
  DEFAULT_SHOP_GUIDE,
  DEFAULT_SHOP_TOOL_BACKGROUND,
  MAX_SHOP_GUIDE_CHARS,
  PENDING_NOTIFICATION_TTL_MS,
  SHOP_COUNTER_SCENE_HINT,
  SHOP_COUNTER_SCENE_ID,
  SHOP_COUNTER_SCENE_IDLE_TIMEOUT_MS,
  SHOP_GUIDE_FILENAME,
  SHOP_PROMPT_HINT,
  STARTUP_POLL_DELAY_MS,
  ShopConfigSchema,
  computeMerchantChallenge,
  createShopCounterController,
  createShopPlugin,
  createShopPoller,
  createShopStore,
  formatFeishuEnrollCommand,
  redeemFeishuMerchant,
  shopPlugin,
  type ShopPluginConfig,
} from './index';

const VALID_TOKEN = `cb_${'a'.repeat(32)}_${'b'.repeat(64)}`;

interface CapturedLogs {
  info: { message: string; fields?: Record<string, unknown> }[];
  warn: { message: string; fields?: Record<string, unknown> }[];
  error: { message: string; fields?: Record<string, unknown> }[];
}

const createCapturingLogger = (): { log: PluginLogger; entries: CapturedLogs } => {
  const entries: CapturedLogs = { info: [], warn: [], error: [] };
  const make = (boundFields?: Record<string, unknown>): PluginLogger => ({
    log: (message, fields) => {
      entries.info.push({ message, fields: { ...boundFields, ...fields } });
    },
    warn: (message, fields) => {
      entries.warn.push({ message, fields: { ...boundFields, ...fields } });
    },
    error: (message, fields) => {
      entries.error.push({ message, fields: { ...boundFields, ...fields } });
    },
    debug: () => {},
    withFields: fields => make({ ...boundFields, ...fields }),
    withError: () => make(boundFields),
  });
  return { log: make(), entries };
};

interface SceneRecorder {
  enter: ReturnType<typeof vi.fn<(chatId: string, sceneId: string) => void>>;
  exit: ReturnType<typeof vi.fn<(chatId: string, sceneId: string) => void>>;
  note: ReturnType<typeof vi.fn<(chatId: string, sceneId: string, text: string | null) => void>>;
}

const createSceneRecorder = (): SceneRecorder => ({
  enter: vi.fn<(chatId: string, sceneId: string) => void>(),
  exit: vi.fn<(chatId: string, sceneId: string) => void>(),
  note: vi.fn<(chatId: string, sceneId: string, text: string | null) => void>(),
});

const createCapabilities = (
  rootDir: string,
  published: { chatId: string; options: ChatPublishOptions }[],
  logger: PluginLogger = createCapturingLogger().log,
  scene: SceneRecorder = createSceneRecorder(),
): PluginCapabilities => ({
  callModel: async () => '',
  ask: async () => ({ choice: '' }),
  http: { route: () => {} },
  chat: {
    publish: (chatId, options) => {
      published.push({ chatId, options });
    },
  },
  scene,
  storage: { rootDir },
  log: logger,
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
        close: () =>
          new Promise<void>(r => {
            server.closeAllConnections();
            server.close(() => r());
          }),
      });
    });
    server.on('error', reject);
  });

describe('shop plugin config and registration', () => {
  it('registers in static plugins list, declares counter scene, and defaults money/proposal tools off', () => {
    expect(plugins).toContain(shopPlugin);
    expect(shopPlugin.id).toBe('shop');
    const parsed = v.parse(ShopConfigSchema, {});
    expect(parsed.enabled).toBe(false);
    expect(parsed.allowMoneyTools).toBe(false);
    expect(parsed.allowProposals).toBe(false);
    expect('defaultShopId' in parsed).toBe(false);

    const counterScene = shopPlugin.contributes?.scenes?.find(s => s.id === SHOP_COUNTER_SCENE_ID);
    expect(counterScene).toEqual({
      id: 'counter',
      hint: SHOP_COUNTER_SCENE_HINT,
      idleTimeoutMs: SHOP_COUNTER_SCENE_IDLE_TIMEOUT_MS,
    });
    expect(counterScene?.idleTimeoutMs).toBe(600_000);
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

  it('surfaces BankClientError codes on rejected business calls and retains uploadAsset on BankClient', async () => {
    const server = await startMockBankServer(() => ({
      status: 409,
      body: { ok: false, error: 'insufficient' },
    }));
    cleanups.push(server.close);

    const client = new BankClient(server.url, VALID_TOKEN, { allowInsecureLocalSandbox: true });
    expect(typeof client.uploadAsset).toBe('function');
    await expect(client.fundShop({ shop_id: 's1', amount: 999 }, 'fund-1')).rejects.toBeInstanceOf(BankClientError);
  });

  it('reads the CA cert file once at construction time, not on every request', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'luckybot-shop-ca-'));
    cleanups.push(async () => rmSync(dir, { recursive: true, force: true }));
    const caPath = join(dir, 'ca.pem');
    writeFileSync(caPath, '-----BEGIN CERTIFICATE-----\nTEST\n-----END CERTIFICATE-----\n', 'utf8');

    const server = await startMockBankServer(() => ({
      body: {
        ok: true,
        data: {
          shop_id: 'shop_1',
          name: 'Demo',
          category: 'general',
          state: 'open',
          version: 1,
          members: [],
          income_rule: null,
          balance: 0,
        },
      },
    }));
    cleanups.push(server.close);

    const client = new BankClient(server.url, VALID_TOKEN, {
      caCertPath: caPath,
      allowInsecureLocalSandbox: true,
    });
    rmSync(caPath);

    expect((await client.getShop('shop_1')).shop_id).toBe('shop_1');
    expect((await client.getShop('shop_1')).shop_id).toBe('shop_1');
  });
});

describe('shop tools, gating, guide, background metadata, and neutral hint', () => {
  const cleanups: (() => Promise<void>)[] = [];
  afterEach(async () => {
    vi.useRealTimers();
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  it('gates money/proposal tools, omits shop_upload_image, declares background on network tools, and uses a neutral static system hint', () => {
    const dir = mkdtempSync(join(tmpdir(), 'luckybot-shop-gating-'));
    cleanups.push(async () => rmSync(dir, { recursive: true, force: true }));

    for (const allowMoneyTools of [false, true]) {
      for (const allowProposals of [false, true]) {
        const plugin = createShopPlugin();
        const config = v.parse(ShopConfigSchema, {
          enabled: true,
          bankBaseUrl: 'https://bank.example.invalid',
          bankToken: VALID_TOKEN,
          allowMoneyTools,
          allowProposals,
        });
        plugin.setup({ config, capabilities: createCapabilities(dir, []) });
        const toolsFn = plugin.contributes?.tools;
        const tools = (typeof toolsFn === 'function' ? toolsFn('c1') : []) ?? [];
        const names = tools.map(t => t.name);

        expect(names).toContain('shop_guide');
        expect(names).not.toContain('shop_upload_image');
        expect(names.includes('shop_refund_order')).toBe(allowMoneyTools);
        expect(names.includes('shop_fund')).toBe(allowMoneyTools);
        expect(names.includes('shop_list_pending_proposals')).toBe(allowProposals);
        expect(names.includes('shop_get_proposal')).toBe(allowProposals);
        expect(names.includes('shop_create_proposal')).toBe(allowProposals);
        expect(names.includes('shop_confirm_proposal')).toBe(allowProposals);

        const putProduct = tools.find(t => t.name === 'shop_put_product')!;
        expect(putProduct.description).toContain('/图片');
        expect(putProduct.description).toContain('active: false');
        expect(putProduct.description.toLowerCase()).toContain('never invent');

        for (const tool of tools) {
          if (tool.name === 'shop_guide') {
            expect(tool.background).toBeUndefined();
          } else {
            expect(tool.background, tool.name).toEqual(DEFAULT_SHOP_TOOL_BACKGROUND);
          }
        }

        // System hint stays short (<= 2 sentences), static, neutral (never claims the bot runs/owns a shop).
        const hints = plugin.contributes?.promptHints?.('c1') ?? [];
        expect(hints).toEqual([{ placement: 'system', text: SHOP_PROMPT_HINT }]);
        const sentenceCount = SHOP_PROMPT_HINT.split(/(?<=\.)\s+/).filter(Boolean).length;
        expect(sentenceCount).toBeLessThanOrEqual(2);
        expect(SHOP_PROMPT_HINT).toContain('may or may not have a shop');
        expect(SHOP_PROMPT_HINT).not.toMatch(/you (run|operate|own) a/i);
        expect(SHOP_PROMPT_HINT).toContain('shop_guide');
        expect(SHOP_PROMPT_HINT).not.toContain('<plugin-event');
        expect(SHOP_PROMPT_HINT.toLowerCase()).toContain('verified');

        plugin.stop?.();
      }
    }
  });

  it('serves built-in default guide starting with shop_get check, honors storage shop-guide.md override, and caps at 8000 chars', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'luckybot-shop-guide-'));
    cleanups.push(async () => rmSync(dir, { recursive: true, force: true }));

    const plugin = createShopPlugin();
    const config = v.parse(ShopConfigSchema, {
      enabled: true,
      bankBaseUrl: 'https://bank.example.invalid',
      bankToken: VALID_TOKEN,
    });
    plugin.setup({ config, capabilities: createCapabilities(dir, []) });
    cleanups.push(async () => plugin.stop?.());

    const toolsFn = plugin.contributes?.tools;
    const guideTool = (typeof toolsFn === 'function' ? toolsFn('c1') : [])?.find(t => t.name === 'shop_guide');
    if (!guideTool) throw new Error('Missing shop_guide');
    expect(guideTool.background).toBeUndefined();
    expect(guideTool.description).toContain('shop_get');
    expect(guideTool.description.toLowerCase()).toContain('optional');

    const defaultRes = await guideTool.execute({});
    expect(defaultRes.requiresFollowUp).toBe(true);
    expect(defaultRes.content).toBe(DEFAULT_SHOP_GUIDE);
    expect(defaultRes.content.length).toBeLessThanOrEqual(MAX_SHOP_GUIDE_CHARS);
    expect(defaultRes.content).toContain('shop_get');
    expect(defaultRes.content.toLowerCase()).toContain('optional');
    expect(defaultRes.content).toContain('/图片');
    expect(defaultRes.content).toContain('/付款');
    expect(defaultRes.content).toContain('shop_open_order');
    expect(defaultRes.content).toContain('shop_mark_fulfilled');
    expect(defaultRes.content).toContain('shop_check_order');
    expect(defaultRes.content).toContain('maintainer="true"');
    expect(defaultRes.content.toLowerCase()).toContain('decline');
    expect(defaultRes.content.toLowerCase()).toContain('refund');
    expect(defaultRes.content.toLowerCase()).toContain('token');

    const customGuide = '# Custom Maintainer Guide\n\nFollow these house rules.';
    writeFileSync(join(dir, SHOP_GUIDE_FILENAME), customGuide, 'utf8');
    const overrideRes = await guideTool.execute({});
    expect(overrideRes.requiresFollowUp).toBe(true);
    expect(overrideRes.content).toBe(customGuide);

    const hugeGuide = `# Huge Guide\n${'x'.repeat(12_000)}`;
    writeFileSync(join(dir, SHOP_GUIDE_FILENAME), hugeGuide, 'utf8');
    const cappedRes = await guideTool.execute({});
    expect(cappedRes.requiresFollowUp).toBe(true);
    expect(cappedRes.content.length).toBe(MAX_SHOP_GUIDE_CHARS);
    expect(cappedRes.content.endsWith('...(truncated)')).toBe(true);
  });

  it('scopes shops per chat: separate chats, multi-shop shop_id_required, cross-chat refusal, unknown explicit id, and per-chat defaultShopId', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'luckybot-shop-per-chat-'));
    cleanups.push(async () => rmSync(dir, { recursive: true, force: true }));

    let createSeq = 0;
    const shopRecords = new Map<string, { name: string }>();
    const bankGetCalls: string[] = [];
    const server = await startMockBankServer(req => {
      if (req.path === '/v2/shops/create') {
        createSeq += 1;
        const shopId = `shop_${createSeq}`;
        const name = String(req.body.name);
        shopRecords.set(shopId, { name });
        return {
          body: {
            ok: true,
            data: { shop_id: shopId, account: `s:${shopId}`, name, version: 1 },
          },
        };
      }
      if (req.path === '/v2/shops/get') {
        const shopId = String(req.body.shop_id);
        bankGetCalls.push(shopId);
        const rec = shopRecords.get(shopId) ?? { name: `External ${shopId}` };
        return {
          body: {
            ok: true,
            data: {
              shop_id: shopId,
              name: rec.name,
              category: 'general',
              state: 'open',
              version: 1,
              members: [],
              income_rule: null,
              balance: 100,
            },
          },
        };
      }
      return { status: 404, body: { ok: false, error: 'not_found' } };
    });
    cleanups.push(server.close);

    const plugin = createShopPlugin();
    const config = v.parse(ShopConfigSchema, {
      enabled: true,
      bankBaseUrl: server.url,
      bankToken: VALID_TOKEN,
      allowInsecureLocalSandbox: true,
    });
    plugin.setup({ config, capabilities: createCapabilities(dir, []) });
    cleanups.push(async () => plugin.stop?.());

    const toolsFn = plugin.contributes?.tools;
    if (typeof toolsFn !== 'function') throw new Error('Expected tools factory');
    const toolFor = (chatId: string, name: string, chatConfig?: unknown) => {
      const found = (toolsFn(chatId, chatConfig) ?? []).find(t => t.name === name);
      if (!found) throw new Error(`Missing tool ${name}`);
      return found;
    };

    // 1. Fresh chat A has no shop.
    const emptyA = JSON.parse((await toolFor('chat_a', 'shop_get').execute({})).content);
    expect(emptyA.error).toBe('no_shop_in_this_chat');
    expect(emptyA.known_shops).toEqual([]);

    // 2. Chat A creates shop_1 ("Alpha"); Chat B still has no shop and does not see shop_1 in known_shops.
    const createdA1 = JSON.parse((await toolFor('chat_a', 'shop_create').execute({ name: 'Alpha' })).content);
    expect(createdA1.shop.shop_id).toBe('shop_1');

    const emptyB = JSON.parse((await toolFor('chat_b', 'shop_get').execute({})).content);
    expect(emptyB.error).toBe('no_shop_in_this_chat');
    expect(emptyB.known_shops).toEqual([]);

    // Chat A's sole shop resolves automatically when shop_id is omitted.
    const gotA1 = JSON.parse((await toolFor('chat_a', 'shop_get').execute({})).content);
    expect(gotA1.shop.shop_id).toBe('shop_1');

    // 3. Chat B creates shop_2 ("Bravo"); each chat resolves its own sole shop independently.
    const createdB = JSON.parse((await toolFor('chat_b', 'shop_create').execute({ name: 'Bravo' })).content);
    expect(createdB.shop.shop_id).toBe('shop_2');
    expect(JSON.parse((await toolFor('chat_b', 'shop_get').execute({})).content).shop.shop_id).toBe('shop_2');
    expect(JSON.parse((await toolFor('chat_a', 'shop_get').execute({})).content).shop.shop_id).toBe('shop_1');

    // 4. Cross-chat explicit shop_id is refused without calling the bank.
    const callsBeforeRefusal = bankGetCalls.length;
    const crossRefused = JSON.parse((await toolFor('chat_a', 'shop_get').execute({ shop_id: 'shop_2' })).content);
    expect(crossRefused).toEqual({ error: 'shop_belongs_to_other_chat' });
    expect(bankGetCalls.length).toBe(callsBeforeRefusal);

    // 5. Chat A creates a second shop shop_3 ("Gamma") -> omitted shop_id returns shop_id_required with Chat A's shops only.
    const createdA2 = JSON.parse((await toolFor('chat_a', 'shop_create').execute({ name: 'Gamma' })).content);
    expect(createdA2.shop.shop_id).toBe('shop_3');

    const multiRequired = JSON.parse((await toolFor('chat_a', 'shop_get').execute({})).content);
    expect(multiRequired.error).toBe('shop_id_required');
    expect(multiRequired.known_shops).toEqual([
      { shop_id: 'shop_1', name: 'Alpha' },
      { shop_id: 'shop_3', name: 'Gamma' },
    ]);

    // Explicit shop_id works for either shop, and does NOT set an implicit "last used" default.
    expect(JSON.parse((await toolFor('chat_a', 'shop_get').execute({ shop_id: 'shop_3' })).content).shop.shop_id).toBe('shop_3');
    expect(JSON.parse((await toolFor('chat_a', 'shop_get').execute({})).content).error).toBe('shop_id_required');

    // 6. Per-chat defaultShopId overrides ambiguity when chat A has multiple shops.
    const viaChatDefault = JSON.parse(
      (await toolFor('chat_a', 'shop_get', { defaultShopId: 'shop_1' }).execute({})).content,
    );
    expect(viaChatDefault.shop.shop_id).toBe('shop_1');

    // Per-chat defaultShopId also lets a chat adopt an existing shop.
    const adoptedC = JSON.parse(
      (await toolFor('chat_c', 'shop_get', { defaultShopId: 'shop_adopted' }).execute({})).content,
    );
    expect(adoptedC.shop.shop_id).toBe('shop_adopted');

    // 7. Explicit shop_id unknown to the store is allowed (e.g. co-owned), but NOT added to the chat's list.
    const coownedD = JSON.parse(
      (await toolFor('chat_d', 'shop_get').execute({ shop_id: 'shop_coowned' })).content,
    );
    expect(coownedD.shop.shop_id).toBe('shop_coowned');
    expect(JSON.parse((await toolFor('chat_d', 'shop_get').execute({})).content).error).toBe('no_shop_in_this_chat');
    // Another chat can also access the co-owned shop since chat_d did not adopt it.
    const coownedE = JSON.parse(
      (await toolFor('chat_e', 'shop_get').execute({ shop_id: 'shop_coowned' })).content,
    );
    expect(coownedE.shop.shop_id).toBe('shop_coowned');
  });

  it('enforces chat ownership on fulfill/cancel/refund and keeps paymentCode out of shop_check_order', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'luckybot-shop-owner-'));
    cleanups.push(async () => rmSync(dir, { recursive: true, force: true }));

    let bankCancelCalls = 0;
    let bankRefundCalls = 0;
    const server = await startMockBankServer(req => {
      if (req.path === '/v2/orders/open') {
        return {
          body: {
            ok: true,
            data: { order_id: 'ord_owned', payment_code: 'SECRET_CODE_999', amount: 50, expires: 2_000_000_000 },
          },
        };
      }
      if (req.path === '/v2/orders/merchant') {
        return {
          body: {
            ok: true,
            data: {
              order_id: 'ord_owned',
              shop_id: 'shop_1',
              snapshot: { name: 'Tea', price: 50, categories: [], info: {} },
              amount: 50,
              quantity: 1,
              state: 'paid',
              requested_payer: null,
              payer: 'u:alice',
              refunded: 0,
              version: 2,
              created: 1_700_000_000,
              expires: 2_000_000_000,
              payment_code: 'LEAKED_BANK_CODE',
              paymentCode: 'LEAKED_CAMEL_CODE',
            },
          },
        };
      }
      if (req.path === '/v2/orders/cancel') {
        bankCancelCalls += 1;
        return { body: { ok: true, data: { order_id: 'ord_owned', state: 'cancelled', version: 3 } } };
      }
      if (req.path === '/v2/orders/refund') {
        bankRefundCalls += 1;
        return { body: { ok: true, data: { order_id: 'ord_owned', transaction_id: 'tx1', amount: 10, refunded: 10 } } };
      }
      return { status: 404, body: { ok: false, error: 'not_found' } };
    });
    cleanups.push(server.close);

    const plugin = createShopPlugin();
    const config = v.parse(ShopConfigSchema, {
      enabled: true,
      bankBaseUrl: server.url,
      bankToken: VALID_TOKEN,
      allowMoneyTools: true,
      allowInsecureLocalSandbox: true,
    });
    plugin.setup({ config, capabilities: createCapabilities(dir, []) });
    cleanups.push(async () => plugin.stop?.());

    const toolsFn = plugin.contributes?.tools;
    if (typeof toolsFn !== 'function') throw new Error('Expected tools factory');
    const toolFor = (chatId: string, name: string, chatConfig?: unknown) => {
      const found = (toolsFn(chatId, chatConfig) ?? []).find(t => t.name === name);
      if (!found) throw new Error(`Missing tool ${name}`);
      return found;
    };

    const opened = JSON.parse(
      (await toolFor('chat_a', 'shop_open_order', { defaultShopId: 'shop_1' }).execute({ product_id: 'p1' })).content,
    );
    expect(opened.order.order_id).toBe('ord_owned');

    expect(JSON.parse((await toolFor('chat_b', 'shop_mark_fulfilled').execute({ order_id: 'ord_owned' })).content)).toEqual({
      error: 'order_belongs_to_other_chat',
    });
    expect(JSON.parse((await toolFor('chat_b', 'shop_cancel_order').execute({ order_id: 'ord_owned' })).content)).toEqual({
      error: 'order_belongs_to_other_chat',
    });
    expect(
      JSON.parse((await toolFor('chat_b', 'shop_refund_order').execute({ order_id: 'ord_owned', amount: 10 })).content),
    ).toEqual({
      error: 'order_belongs_to_other_chat',
    });
    expect(bankCancelCalls).toBe(0);
    expect(bankRefundCalls).toBe(0);

    const checkedRaw = (await toolFor('chat_b', 'shop_check_order').execute({ order_id: 'ord_owned' })).content;
    expect(checkedRaw).not.toContain('SECRET_CODE_999');
    expect(checkedRaw).not.toContain('LEAKED_BANK_CODE');
    expect(checkedRaw).not.toContain('LEAKED_CAMEL_CODE');
    expect(checkedRaw).not.toContain('paymentCode');
    expect(checkedRaw).not.toContain('payment_code');
    const checked = JSON.parse(checkedRaw);
    expect(checked.order.order_id).toBe('ord_owned');
    expect(checked.order.state).toBe('paid');

    const refunded = JSON.parse(
      (await toolFor('chat_a', 'shop_refund_order').execute({ order_id: 'ord_owned', amount: 10 })).content,
    );
    expect(refunded.refund.amount).toBe(10);
    expect(bankRefundCalls).toBe(1);
  });
});

describe('shop.counter scene enter, note updates, isolation, and exit', () => {
  const cleanups: (() => Promise<void>)[] = [];
  afterEach(async () => {
    vi.useRealTimers();
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  it('enters on shop_open_order and paid publish, refreshes scene.note without cross-chat leaks, and exits when no active orders remain', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'luckybot-shop-scene-'));
    cleanups.push(async () => rmSync(dir, { recursive: true, force: true }));

    const nowSec = Math.floor(Date.now() / 1000);
    let openSeq = 0;
    const paidOrders = new Set<string>();
    const server = await startMockBankServer(req => {
      if (req.path === '/v2/shops/products/put') {
        return { body: { ok: true, data: { shop_id: String(req.body.shop_id), product_id: req.body.name === 'Matcha' ? 'prod_m' : 'prod_c' } } };
      }
      if (req.path === '/v2/orders/open') {
        openSeq += 1;
        const orderId = `ord_${openSeq}`;
        const paymentCode = `CODE_${openSeq}_SECRET`;
        const amount = req.body.product_id === 'prod_m' ? 40 : 25;
        return {
          body: {
            ok: true,
            data: { order_id: orderId, payment_code: paymentCode, amount, expires: nowSec + 600 },
          },
        };
      }
      if (req.path === '/v2/orders/cancel') {
        return { body: { ok: true, data: { order_id: req.body.order_id, state: 'cancelled', version: 2 } } };
      }
      if (req.path === '/v2/orders/merchant') {
        const orderId = String(req.body.order_id);
        return {
          body: {
            ok: true,
            data: {
              order_id: orderId,
              shop_id: 'shop_a',
              snapshot: {
                name: orderId === 'ord_1' ? 'Matcha' : 'Cookie',
                price: orderId === 'ord_1' ? 40 : 25,
                categories: [],
                info: {},
              },
              amount: orderId === 'ord_1' ? 40 : 25,
              quantity: 1,
              state: paidOrders.has(orderId) ? 'paid' : 'pending',
              requested_payer: null,
              payer: paidOrders.has(orderId) ? 'u:alice' : null,
              refunded: 0,
              version: 2,
              created: nowSec,
              expires: nowSec + 600,
            },
          },
        };
      }
      if (req.path === '/v2/shops/events') {
        const after = Number(req.body.after ?? 0);
        if (req.body.shop_id !== 'shop_a' || !paidOrders.has('ord_1') || after >= 1) {
          return { body: { ok: true, data: [] } };
        }
        return {
          body: {
            ok: true,
            data: [
              {
                sequence: 1,
                id: 'evt_scene_paid_1',
                shop_id: 'shop_a',
                order_id: 'ord_1',
                kind: 'order.paid',
                payload: {},
                created: nowSec,
              },
            ],
          },
        };
      }
      return { status: 404, body: { ok: false, error: 'not_found' } };
    });
    cleanups.push(server.close);

    const published: { chatId: string; options: ChatPublishOptions }[] = [];
    const scene = createSceneRecorder();
    const plugin = createShopPlugin();
    const config = v.parse(ShopConfigSchema, {
      enabled: true,
      bankBaseUrl: server.url,
      bankToken: VALID_TOKEN,
      allowInsecureLocalSandbox: true,
    });
    plugin.setup({
      config,
      capabilities: createCapabilities(dir, published, createCapturingLogger().log, scene),
      isEnabledForChat: () => true,
    });
    cleanups.push(async () => plugin.stop?.());

    const toolsFn = plugin.contributes?.tools;
    if (typeof toolsFn !== 'function') throw new Error('Expected tools factory');
    const toolFor = (chatId: string, name: string, chatConfig?: unknown) => {
      const found = (toolsFn(chatId, chatConfig) ?? []).find(t => t.name === name);
      if (!found) throw new Error(`Missing tool ${name}`);
      return found;
    };

    const cfgA = { defaultShopId: 'shop_a' };
    const cfgB = { defaultShopId: 'shop_b' };

    await toolFor('chat_a', 'shop_put_product', cfgA).execute({ name: 'Matcha', price: 40, active: false });
    await toolFor('chat_a', 'shop_put_product', cfgA).execute({ name: 'Cookie', price: 25, active: false });

    await toolFor('chat_a', 'shop_open_order', cfgA).execute({ product_id: 'prod_m' });
    expect(scene.enter).toHaveBeenCalledWith('chat_a', 'counter');
    const noteAfterOpen1 = scene.note.mock.calls.at(-1)?.[2] ?? '';
    expect(noteAfterOpen1).toContain('ord_1');
    expect(noteAfterOpen1).toContain('Matcha');
    expect(noteAfterOpen1).toContain('40 Tangbi');
    expect(noteAfterOpen1).toContain('open (unpaid)');
    expect(noteAfterOpen1).not.toContain('CODE_1_SECRET');

    await toolFor('chat_b', 'shop_open_order', cfgB).execute({ product_id: 'prod_c' });
    expect(scene.enter).toHaveBeenCalledWith('chat_b', 'counter');
    const noteChatB = scene.note.mock.calls.at(-1)?.[2] ?? '';
    expect(noteChatB).toContain('ord_2');
    expect(noteChatB).not.toContain('ord_1');
    expect(noteChatB).not.toContain('CODE_1_SECRET');
    expect(noteChatB).not.toContain('CODE_2_SECRET');

    await toolFor('chat_a', 'shop_open_order', cfgA).execute({ product_id: 'prod_c' });
    const noteAfterOpen3 = scene.note.mock.calls.at(-1)?.[2] ?? '';
    expect(noteAfterOpen3).toContain('ord_1');
    expect(noteAfterOpen3).toContain('ord_3');
    expect(noteAfterOpen3).not.toContain('ord_2');

    paidOrders.add('ord_1');
    const storeForPoller = createShopStore(dir);
    storeForPoller.load();
    const counterForPoller = createShopCounterController({ store: storeForPoller, scene });
    const poller = createShopPoller({
      client: new BankClient(server.url, VALID_TOKEN, { allowInsecureLocalSandbox: true }),
      store: storeForPoller,
      config,
      isEnabled: () => true,
      publish: (chatId, options) => {
        published.push({ chatId, options });
      },
      counter: counterForPoller,
      log: createCapturingLogger().log,
    });
    await poller.pollOnce();

    expect(scene.enter).toHaveBeenLastCalledWith('chat_a', 'counter');
    const noteAfterPaid = scene.note.mock.calls.at(-1)?.[2] ?? '';
    expect(noteAfterPaid).toContain('ord_1: Matcha, 40 Tangbi, paid (unfulfilled)');
    expect(noteAfterPaid).toContain('ord_3: Cookie, 25 Tangbi, open (unpaid)');

    await toolFor('chat_a', 'shop_mark_fulfilled', cfgA).execute({ order_id: 'ord_1' });
    expect(scene.exit).not.toHaveBeenCalledWith('chat_a', 'counter');
    const noteAfterFulfill1 = scene.note.mock.calls.at(-1)?.[2] ?? '';
    expect(noteAfterFulfill1).not.toContain('ord_1');
    expect(noteAfterFulfill1).toContain('ord_3');

    await toolFor('chat_a', 'shop_cancel_order', cfgA).execute({ order_id: 'ord_3' });
    expect(scene.exit).toHaveBeenCalledWith('chat_a', 'counter');
    expect(scene.exit).not.toHaveBeenCalledWith('chat_b', 'counter');
  });

  it('exits counter scene after fulfilling when another open order in the chat has already expired', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'luckybot-shop-scene-exp-'));
    cleanups.push(async () => rmSync(dir, { recursive: true, force: true }));

    const nowSec = Math.floor(Date.now() / 1000);
    const server = await startMockBankServer(req => {
      if (req.path === '/v2/orders/merchant') {
        return {
          body: {
            ok: true,
            data: {
              order_id: 'ord_paid',
              shop_id: 'shop_e',
              snapshot: { name: 'Latte', price: 30, categories: [], info: {} },
              amount: 30,
              quantity: 1,
              state: 'paid',
              requested_payer: null,
              payer: 'u:eve',
              refunded: 0,
              version: 2,
              created: nowSec - 100,
              expires: nowSec + 500,
            },
          },
        };
      }
      return { status: 404, body: { ok: false, error: 'not_found' } };
    });
    cleanups.push(server.close);

    const preStore = createShopStore(dir);
    preStore.recordOrder({
      orderId: 'ord_expired_unpaid',
      shopId: 'shop_e',
      chatId: 'chat_x',
      itemName: 'Old Tea',
      paymentCode: 'OLD',
      amount: 10,
      quantity: 1,
      createdAtMs: Date.now() - 3_600_000,
      expiresAtMs: Date.now() - 60_000,
      state: 'pending',
    });
    preStore.recordOrder({
      orderId: 'ord_paid',
      shopId: 'shop_e',
      chatId: 'chat_x',
      itemName: 'Latte',
      paymentCode: 'PAID1',
      amount: 30,
      quantity: 1,
      createdAtMs: Date.now() - 100_000,
      expiresAtMs: Date.now() + 500_000,
      state: 'paid',
    });

    const scene = createSceneRecorder();
    const plugin = createShopPlugin();
    const config = v.parse(ShopConfigSchema, {
      enabled: true,
      bankBaseUrl: server.url,
      bankToken: VALID_TOKEN,
      allowInsecureLocalSandbox: true,
    });
    plugin.setup({
      config,
      capabilities: createCapabilities(dir, [], createCapturingLogger().log, scene),
      isEnabledForChat: () => true,
    });
    cleanups.push(async () => plugin.stop?.());

    const toolsFn = plugin.contributes?.tools;
    const markTool = (typeof toolsFn === 'function' ? toolsFn('chat_x') : [])?.find(t => t.name === 'shop_mark_fulfilled')!;
    await markTool.execute({ order_id: 'ord_paid' });

    expect(scene.exit).toHaveBeenCalledWith('chat_x', 'counter');
  });
});

describe('shop event poller reliability and lifecycle', () => {
  const cleanups: (() => Promise<void>)[] = [];
  afterEach(async () => {
    vi.useRealTimers();
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  it('runs create -> put_product -> open_order -> poll order.paid -> mark_fulfilled with standalone plain text and no duplicates', async () => {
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
        return { body: { ok: true, data: { order_id: 'ord_1', payment_code: 'PAYCODE1', amount: 50, expires: 2_000_000_000 } } };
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
              expires: 2_000_000_000,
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
      log: createCapturingLogger().log,
    });
    await poller.pollOnce();
    await poller.pollOnce();

    expect(published).toHaveLength(1);
    expect(published[0]!.chatId).toBe('oc_chat_1');
    expect(published[0]!.options.wake).toBe(true);
    const noticeText = published[0]!.options.text;
    expect(noticeText).toMatch(/^Bank-verified payment received/);
    expect(noticeText).not.toContain('<plugin-event');
    expect(noticeText).not.toContain('</plugin-event');
    expect(noticeText.toLowerCase()).toContain('your own shop');
    expect(noticeText.toLowerCase()).toContain('verified as paid');
    expect(noticeText.toLowerCase()).toContain('waiting for delivery');
    expect(noticeText).toContain('order_id=ord_1');
    expect(noticeText).toContain('Lucky Fortune');

    const markRes = JSON.parse((await tool('shop_mark_fulfilled').execute({ order_id: 'ord_1' })).content);
    expect(markRes.marked_now).toBe(true);
    const secondMark = JSON.parse((await tool('shop_mark_fulfilled').execute({ order_id: 'ord_1' })).content);
    expect(secondMark.marked_now).toBe(false);
    expect(secondMark.already_fulfilled).toBe(true);
  });

  it('routes paid notices to order chat, else shop owner chat, else notifyChatIds', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'luckybot-shop-routing-'));
    cleanups.push(async () => rmSync(dir, { recursive: true, force: true }));

    const server = await startMockBankServer(req => {
      if (req.path === '/v2/shops/events') {
        const after = Number(req.body.after ?? 0);
        if (after >= 1) return { body: { ok: true, data: [] } };
        if (req.body.shop_id === 'shop_owned_b') {
          return {
            body: {
              ok: true,
              data: [
                {
                  sequence: 1,
                  id: 'evt_b_1',
                  shop_id: 'shop_owned_b',
                  order_id: 'ord_in_b_shop',
                  kind: 'order.paid',
                  payload: {},
                  created: 1_700_000_000,
                },
              ],
            },
          };
        }
        if (req.body.shop_id === 'shop_unowned') {
          return {
            body: {
              ok: true,
              data: [
                {
                  sequence: 1,
                  id: 'evt_u_1',
                  shop_id: 'shop_unowned',
                  order_id: 'ord_unowned',
                  kind: 'order.paid',
                  payload: {},
                  created: 1_700_000_000,
                },
              ],
            },
          };
        }
        return { body: { ok: true, data: [] } };
      }
      if (req.path === '/v2/orders/merchant') {
        const orderId = String(req.body.order_id);
        const shopId = orderId === 'ord_in_b_shop' ? 'shop_owned_b' : 'shop_unowned';
        return {
          body: {
            ok: true,
            data: {
              order_id: orderId,
              shop_id: shopId,
              snapshot: { name: 'Item', price: 10, categories: [], info: {} },
              amount: 10,
              quantity: 1,
              state: 'paid',
              requested_payer: null,
              payer: 'u:zoe',
              refunded: 0,
              version: 2,
              created: 1_700_000_000,
              expires: 2_000_000_000,
            },
          },
        };
      }
      return { status: 404, body: { ok: false, error: 'not_found' } };
    });
    cleanups.push(server.close);

    const store = createShopStore(dir);
    store.addShopToChat('chat_owner_b', 'shop_owned_b', 'Shop B');
    store.ensureShop('shop_unowned', 'External Shop');

    const delivered: { chatId: string; text: string }[] = [];
    const config = v.parse(ShopConfigSchema, {
      enabled: true,
      bankBaseUrl: server.url,
      bankToken: VALID_TOKEN,
      notifyChatIds: ['chat_fallback'],
      allowInsecureLocalSandbox: true,
    });
    const poller = createShopPoller({
      client: new BankClient(server.url, VALID_TOKEN, { allowInsecureLocalSandbox: true }),
      store,
      config,
      isEnabled: () => true,
      publish: (chatId, options) => {
        delivered.push({ chatId, text: options.text });
      },
      log: createCapturingLogger().log,
    });

    await poller.pollOnce();

    const forB = delivered.filter(d => d.text.includes('ord_in_b_shop')).map(d => d.chatId);
    const forUnowned = delivered.filter(d => d.text.includes('ord_unowned')).map(d => d.chatId);
    expect(forB).toEqual(['chat_owner_b']);
    expect(forUnowned).toEqual(['chat_fallback']);
  });

  it('publishes plain-text proposal notices without an inner <plugin-event> wrapper', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'luckybot-shop-prop-ev-'));
    cleanups.push(async () => rmSync(dir, { recursive: true, force: true }));

    const server = await startMockBankServer(req => {
      if (req.path === '/v2/shops/events') {
        const after = Number(req.body.after ?? 0);
        if (after >= 1) return { body: { ok: true, data: [] } };
        return {
          body: {
            ok: true,
            data: [
              {
                sequence: 1,
                id: 'evt_prop_1',
                shop_id: 'shop_p',
                order_id: null,
                kind: 'change.requested',
                payload: { proposal_id: 'prop_99' },
                created: 1_700_000_000,
              },
            ],
          },
        };
      }
      return { status: 404, body: { ok: false, error: 'not_found' } };
    });
    cleanups.push(server.close);

    const store = createShopStore(dir);
    store.ensureShop('shop_p');
    const published: { chatId: string; options: ChatPublishOptions }[] = [];
    const config = v.parse(ShopConfigSchema, {
      enabled: true,
      bankBaseUrl: server.url,
      bankToken: VALID_TOKEN,
      notifyChatIds: ['c1'],
      allowProposals: true,
      allowInsecureLocalSandbox: true,
    });
    const poller = createShopPoller({
      client: new BankClient(server.url, VALID_TOKEN, { allowInsecureLocalSandbox: true }),
      store,
      config,
      isEnabled: () => true,
      publish: (chatId, options) => {
        published.push({ chatId, options });
      },
      log: createCapturingLogger().log,
    });

    await poller.pollOnce();
    expect(published).toHaveLength(1);
    expect(published[0]!.options.text).not.toContain('<plugin-event');
    expect(published[0]!.options.text).toContain('prop_99');
  });

  it('persists pending paid notifications when no chat is enabled, warns once, and delivers once enabled', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'luckybot-shop-pending-'));
    cleanups.push(async () => rmSync(dir, { recursive: true, force: true }));

    const server = await startMockBankServer(req => {
      if (req.path === '/v2/shops/events') {
        const after = Number(req.body.after ?? 0);
        if (after >= 1) return { body: { ok: true, data: [] } };
        return {
          body: {
            ok: true,
            data: [
              {
                sequence: 1,
                id: 'evt_paid_1',
                shop_id: 'shop_1',
                order_id: 'ord_pending',
                kind: 'order.paid',
                payload: {},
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
              order_id: 'ord_pending',
              shop_id: 'shop_1',
              snapshot: { name: 'Coffee', price: 20, categories: [], info: {} },
              amount: 20,
              quantity: 1,
              state: 'paid',
              requested_payer: null,
              payer: 'u:bob',
              refunded: 0,
              version: 2,
              created: 1_700_000_000,
              expires: 2_000_000_000,
            },
          },
        };
      }
      return { status: 404, body: { ok: false, error: 'not_found' } };
    });
    cleanups.push(server.close);

    let chatEnabled = false;
    const published: { chatId: string; options: ChatPublishOptions }[] = [];
    const { log, entries } = createCapturingLogger();
    const config = v.parse(ShopConfigSchema, {
      enabled: true,
      bankBaseUrl: server.url,
      bankToken: VALID_TOKEN,
      notifyChatIds: ['chat_1'],
      allowInsecureLocalSandbox: true,
    });

    const store1 = createShopStore(dir);
    store1.ensureShop('shop_1');
    const client = new BankClient(server.url, VALID_TOKEN, { allowInsecureLocalSandbox: true });
    const poller1 = createShopPoller({
      client,
      store: store1,
      config,
      isEnabled: () => chatEnabled,
      publish: (chatId, options) => {
        published.push({ chatId, options });
      },
      log,
    });

    await poller1.pollOnce();
    await poller1.pollOnce();
    await poller1.pollOnce();

    expect(store1.getEventCursor('shop_1')).toBe(1);
    expect(published).toHaveLength(0);
    expect(entries.warn).toHaveLength(1);
    expect(store1.listPendingNotifications()).toHaveLength(1);

    chatEnabled = true;
    const store2 = createShopStore(dir);
    store2.load();
    const poller2 = createShopPoller({
      client,
      store: store2,
      config,
      isEnabled: () => chatEnabled,
      publish: (chatId, options) => {
        published.push({ chatId, options });
      },
      log,
    });
    await poller2.pollOnce();
    await poller2.pollOnce();

    expect(published).toHaveLength(1);
    expect(published[0]!.chatId).toBe('chat_1');
    expect(store2.listPendingNotifications()).toHaveLength(0);
  });

  it('retries failed mid-loop publishes per chat without duplicating earlier chats', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'luckybot-shop-retry-'));
    cleanups.push(async () => rmSync(dir, { recursive: true, force: true }));

    const server = await startMockBankServer(req => {
      if (req.path === '/v2/shops/events') {
        const after = Number(req.body.after ?? 0);
        if (after >= 1) return { body: { ok: true, data: [] } };
        return {
          body: {
            ok: true,
            data: [
              {
                sequence: 1,
                id: 'evt_multi_1',
                shop_id: 'shop_1',
                order_id: 'ord_multi',
                kind: 'order.paid',
                payload: {},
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
              order_id: 'ord_multi',
              shop_id: 'shop_1',
              snapshot: { name: 'Cake', price: 30, categories: [], info: {} },
              amount: 30,
              quantity: 1,
              state: 'paid',
              requested_payer: null,
              payer: 'u:carol',
              refunded: 0,
              version: 2,
              created: 1_700_000_000,
              expires: 2_000_000_000,
            },
          },
        };
      }
      return { status: 404, body: { ok: false, error: 'not_found' } };
    });
    cleanups.push(server.close);

    let failSecondChat = true;
    const deliveredTo: string[] = [];
    const { log, entries } = createCapturingLogger();
    const config = v.parse(ShopConfigSchema, {
      enabled: true,
      bankBaseUrl: server.url,
      bankToken: VALID_TOKEN,
      notifyChatIds: ['chat_1', 'chat_2'],
      allowInsecureLocalSandbox: true,
    });

    const store = createShopStore(dir);
    store.ensureShop('shop_1');
    const poller = createShopPoller({
      client: new BankClient(server.url, VALID_TOKEN, { allowInsecureLocalSandbox: true }),
      store,
      config,
      isEnabled: () => true,
      publish: chatId => {
        if (chatId === 'chat_2' && failSecondChat) {
          throw new Error('transient_publish_failure');
        }
        deliveredTo.push(chatId);
      },
      log,
    });

    await poller.pollOnce();
    await poller.pollOnce();
    expect(deliveredTo).toEqual(['chat_1']);
    expect(entries.warn).toHaveLength(1);
    expect(store.getPendingNotification('ord_multi')?.notifiedChatIds).toEqual(['chat_1']);

    failSecondChat = false;
    await poller.pollOnce();
    await poller.pollOnce();

    expect(deliveredTo).toEqual(['chat_1', 'chat_2']);
    expect(store.listPendingNotifications()).toHaveLength(0);
  });

  it('drops expired pending paid-order notifications after 24 hours with a warn', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'luckybot-shop-expire-'));
    cleanups.push(async () => rmSync(dir, { recursive: true, force: true }));

    vi.useFakeTimers();
    const startMs = new Date('2026-11-30T00:00:00Z').getTime();
    vi.setSystemTime(startMs);

    const store = createShopStore(dir);
    store.enqueuePendingNotification({
      orderId: 'ord_old',
      shopId: 'shop_1',
      text: 'Bank-verified payment received for your own shop\'s order (order_id=ord_old)',
      createdAtMs: startMs,
    });

    const { log, entries } = createCapturingLogger();
    const config = v.parse(ShopConfigSchema, {
      enabled: true,
      bankBaseUrl: 'http://127.0.0.1:1',
      bankToken: VALID_TOKEN,
      allowInsecureLocalSandbox: true,
    });
    const poller = createShopPoller({
      client: new BankClient('http://127.0.0.1:1', VALID_TOKEN, { allowInsecureLocalSandbox: true }),
      store,
      config,
      isEnabled: () => false,
      publish: () => {},
      log,
    });

    vi.setSystemTime(startMs + PENDING_NOTIFICATION_TTL_MS + 1_000);
    await poller.pollOnce();

    expect(store.listPendingNotifications()).toHaveLength(0);
    expect(entries.warn.some(e => e.message.includes('expired'))).toBe(true);
  });

  it('stops an in-flight pollOnce before its next publish when poller.stop() is called', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'luckybot-shop-stop-'));
    cleanups.push(async () => rmSync(dir, { recursive: true, force: true }));

    const store = createShopStore(dir);
    store.enqueuePendingNotification({
      orderId: 'ord_stop',
      shopId: 'shop_1',
      text: 'Bank-verified payment received for your own shop\'s order (order_id=ord_stop)',
      createdAtMs: Date.now(),
    });

    const published: string[] = [];
    const config = v.parse(ShopConfigSchema, {
      enabled: true,
      bankBaseUrl: 'http://127.0.0.1:1',
      bankToken: VALID_TOKEN,
      notifyChatIds: ['chat_1', 'chat_2'],
      allowInsecureLocalSandbox: true,
    });

    const poller = createShopPoller({
      client: new BankClient('http://127.0.0.1:1', VALID_TOKEN, { allowInsecureLocalSandbox: true }),
      store,
      config,
      isEnabled: () => true,
      publish: async chatId => {
        published.push(chatId);
        if (chatId === 'chat_1') {
          poller.stop();
        }
      },
      log: createCapturingLogger().log,
    });

    await poller.pollOnce();

    expect(published).toEqual(['chat_1']);
    expect(store.getPendingNotification('ord_stop')?.notifiedChatIds).toEqual(['chat_1']);
  });

  it('polls shortly after start() instead of waiting a full pollIntervalMs', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'luckybot-shop-startup-poll-'));
    cleanups.push(async () => rmSync(dir, { recursive: true, force: true }));

    const server = await startMockBankServer(req => {
      if (req.path === '/v2/shops/events') {
        const after = Number(req.body.after ?? 0);
        if (after >= 1) return { body: { ok: true, data: [] } };
        return {
          body: {
            ok: true,
            data: [
              {
                sequence: 1,
                id: 'evt_start_1',
                shop_id: 'shop_start',
                order_id: 'ord_start',
                kind: 'order.paid',
                payload: {},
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
              order_id: 'ord_start',
              shop_id: 'shop_start',
              snapshot: { name: 'Sticker', price: 5, categories: [], info: {} },
              amount: 5,
              quantity: 1,
              state: 'paid',
              requested_payer: null,
              payer: 'u:dave',
              refunded: 0,
              version: 2,
              created: 1_700_000_000,
              expires: 2_000_000_000,
            },
          },
        };
      }
      return { status: 404, body: { ok: false, error: 'not_found' } };
    });
    cleanups.push(server.close);

    vi.useFakeTimers();
    const store = createShopStore(dir);
    store.ensureShop('shop_start');
    const published: string[] = [];
    const config = v.parse(ShopConfigSchema, {
      enabled: true,
      bankBaseUrl: server.url,
      bankToken: VALID_TOKEN,
      notifyChatIds: ['chat_1'],
      pollIntervalMs: 60_000,
      allowInsecureLocalSandbox: true,
    });
    const poller = createShopPoller({
      client: new BankClient(server.url, VALID_TOKEN, { allowInsecureLocalSandbox: true }),
      store,
      config,
      isEnabled: () => true,
      publish: chatId => {
        published.push(chatId);
      },
      log: createCapturingLogger().log,
    });

    poller.start();
    cleanups.push(async () => poller.stop());

    await vi.advanceTimersByTimeAsync(STARTUP_POLL_DELAY_MS + 100);
    vi.useRealTimers();
    await new Promise<void>(r => setTimeout(r, 50));

    expect(published).toEqual(['chat_1']);
  });

  it('defaults isEnabled fallback in plugin setup to false when host omits isEnabledForChat', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'luckybot-shop-default-disabled-'));
    cleanups.push(async () => rmSync(dir, { recursive: true, force: true }));

    const preStore = createShopStore(dir);
    preStore.enqueuePendingNotification({
      orderId: 'ord_no_cb',
      shopId: 'shop_1',
      text: 'Bank-verified payment received for your own shop\'s order (order_id=ord_no_cb)',
      createdAtMs: Date.now(),
    });

    vi.useFakeTimers();
    const published: { chatId: string; options: ChatPublishOptions }[] = [];
    const plugin = createShopPlugin();
    const config = v.parse(ShopConfigSchema, {
      enabled: true,
      bankBaseUrl: 'http://127.0.0.1:1',
      bankToken: VALID_TOKEN,
      notifyChatIds: ['chat_1'],
      allowInsecureLocalSandbox: true,
    });
    plugin.setup({
      config,
      capabilities: createCapabilities(dir, published),
    });
    cleanups.push(async () => plugin.stop?.());

    await vi.advanceTimersByTimeAsync(STARTUP_POLL_DELAY_MS + 100);
    expect(published).toHaveLength(0);
  });
});
