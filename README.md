# LuckyBot Plugin

This repository provides optional modular plugins for [LuckyBot](https://github.com/luckybot-dev/LuckyBot).

Core acts as the **host** providing strictly scoped capabilities (model invocation, bounded choice asking, HTTP routing, chat publishing, scoped storage, and logging). Plugins are declared statically and mount inside the LuckyBot core as a Git submodule at `plugins/`. For the complete normative specification, see [LuckyBot Plugin Specification (docs/plugins.md)](https://github.com/luckybot-dev/LuckyBot/blob/main/docs/plugins.md).

## Architecture & Principles

- **No host internals exposed**: Plugins never receive the DI container, database connections, platform clients, or chat context.
- **Privacy invariant**: Private data (e.g. card hands, internal secrets) stays in the plugin memory/storage and never enters the chat context or prompt history. Only public events are pushed via `ctx.capabilities.chat.publish`.
- **Default-off**: Plugins and game tables are disabled by default until enabled in deployment configuration.

## Layout

```text
src/
├── sdk/              Plugin SDK contract and type definitions
├── tavern/           Tavern webhook protocol (HMAC verification, routing, dedupe, scenes)
├── web/              Web search & fetch plugin (tavily, exa, jina, microsoft grounding)
├── redact/           Secret redaction for model-bound text (rules ported from magpie, MIT)
├── shop/             Central-bank v2 merchant plugin (shop, products, orders, event poller, proposals)
├── games/
│   ├── types.ts      Game module interface (choices path + legacy actions)
│   ├── liars-bar/    Liar's Bar logic (classic/devil/chaos, fallback, events, notes)
│   └── bullet-poker/ Bullet Poker logic (options, swap/pick, fallback, events, notes)
└── index.ts          Static plugin registry export
```

## Included Plugins

### 1. Web Tools (`web`)
Contributes `web_search` and `web_fetch` primary tools via the `tools` extension point. Supports pluggable search backends (Tavily, Exa, Jina, Microsoft Grounding) and clean Markdown web page fetching (Jina Reader). Configured under `plugins.web` and enabled per-chat under `chats.<id>.plugins.web.enabled`.

### 2. Tavern & Games (`tavern`)
The repository includes the `tavern` plugin implementing the dealer webhook protocol (OpenAPI v1), the `liars_bar` and `bullet_poker` game modules, and the `table` scene override (`contributes.scenes`). See `src/games/README.md` for deployment and maintenance notes.

- **Invitations**: Configured via `plugins.tavern.invitation: { decide: 'ask' | 'always', timeoutMs: 8000, onTimeout: 'accept' | 'decline' }`. In `decide: 'ask'` mode, the bot uses the core `ask` capability to decide in-character whether to accept table invitations based on persona, waiting players, and recent chat context. Per-game `modes` allowlists can decline specific modes (e.g. `games.liars_bar.modes: [classic, devil]`).
- **Decisions**: The dealer's generic `ask` / `prompt` / `rules` / `choices` path is primary; the legacy per-game action shape is used only when `choices` is absent. Budget is `min(decisionTimeoutMs, deadline_ms - 3000)`, default 40000 ms.
- **Dealer Commands**: Prompt hints instruct the bot to never post dealer commands starting with `!` (e.g. `!加入`, `!开始`) into the group; seats are offered by the dealer, and the bot does not sign up itself. It also avoids 入座/上桌/加入 in table chat because the dealer seats bots that say those words during sign-up.

### 3. Redact (`redact`)
Contributes `redactText` (and the shadow companion `inspectText`) so core strips API keys, tokens, private keys, URL/connection-string passwords, secret assignments, seed phrases, bank cards and CN resident IDs from everything sent to a model. Configured under `plugins.redact.mode` (`off` | `shadow` | `enforce`, default `off`). Spans such as Feishu ids, message aliases, UUIDs, git SHAs and chatlog tag attributes are protected and never changed. The rules are derived from [magpie](https://github.com/yetone/magpie); see `NOTICE`.

### 4. Central-Bank Shop (`shop`)
Provides optional virtual shop tools against Central Bank `/v2` (`shop_guide`, `shop_get`, `shop_create`, `shop_update`, `shop_list_products`, `shop_put_product`, `shop_open_order`, `shop_check_order`, `shop_mark_fulfilled`, `shop_cancel_order`). Enabling the plugin does not open a shop; shops are tracked per chat (a chat may have none, one, or any number of shops), and `chats.<id>.plugins.shop.defaultShopId` can optionally select a default shop for that chat. Polls `/v2/shops/events` across all known shops and publishes plain-text payment notices (wrapped by core as `<plugin-event plugin="shop">`) to the chat that opened the order, else the chat that owns the shop, else `notifyChatIds`, after verifying `/v2/orders/merchant`. Active order handling enters the `shop.counter` scene with a per-chat note of open and paid-unfulfilled orders; the full operating guide loads on demand via `shop_guide` (reading `shop-guide.md` in the plugin storage dir if present, otherwise the built-in default).

- **Product images (`/图片` flow)**: Product image IDs come from the central bank bot's own DM flow—a shop owner or operator DMs the image to the bank bot with `/图片 <店铺ID>` to obtain an `image_id` for `shop_put_product` (or sets `active: false` while drafting). The bank's payment card already displays the product image when a customer sends `/付款 <payment_code>`.
- **Money and governance tools default off**: Plugins cannot see trusted maintainers, and any group member can try to talk the bot into calling exposed tools. Therefore:
  - `plugins.shop.allowMoneyTools` (default `false`): must be set to `true` to expose `shop_refund_order` and `shop_fund`.
  - `plugins.shop.allowProposals` (default `false`): must be set to `true` to expose governance proposal tools (`shop_list_pending_proposals`, `shop_get_proposal`, `shop_create_proposal`, `shop_confirm_proposal`) and proposal notifications.
- **Separate credential**: `plugins.shop.bankToken` (`cb_...`) is issued by the Central Bank and is **not** the same value as `plugins.tavern.secret`.
- **Feishu merchant key enrollment**: Run `pnpm shop:enroll prepare --account b:<bot>` to generate a local `claim_secret` and the `!领商户钥 ...` command to send via native `@` to the bank bot, then run `pnpm shop:enroll redeem --bank-url <url> --account b:<bot> --claim-secret <secret>` within 5 minutes.

### Reverse Proxy & Path Notice

The Tavern HMAC signature covers the exact request method, path, and raw body: `HMAC_SHA256(secret, "${timestamp}.${METHOD}.${path}.${rawBody}")`. When exposing the webhook via a reverse proxy or tunnel (such as Cloudflare Tunnel, Nginx, or frp), the proxy **must pass the request path through without rewriting or altering prefixes**, or the HMAC signature check will fail with HTTP 401.

## License

MIT
