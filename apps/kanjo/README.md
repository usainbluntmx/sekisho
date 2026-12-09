# Kanjō 勘定

An AI sales agent for small businesses. It talks to customers, answers from the store's catalog, builds the order and sends a payment link. The customer pays in USDC and the money goes to the store's SplitVault through [Sekisho](../../README.md).

> **Status:** runs on **Avalanche Fuji (testnet)**. Telegram is the first live chat channel; the WhatsApp channel is built and waiting for Meta's business verification; the web voice channel (`/voice`) is off in production. Kanjō is for people who already use crypto: customers pay with their own wallet and merchants receive USDC in theirs. Before switching to mainnet, run `mainnet:check` (see [Going to mainnet](#going-to-mainnet)).

## How it works

```
Customer ──message──▶ Kanjō agent (Claude) ──tools──▶ catalog_list · order_create · order_status
                              │
                              └─▶ payment link  /pay/<order>?t=<token>
                                        │
Customer's wallet signs EIP-3009 (no gas) ─▶ GET /api/pay (x402)
                                        │
                     Kanjō operator settles USDC ─▶ store's SplitVault ─▶ order paid, store and customer notified
                                        │
                     distributor splits in batches ─▶ store wallet + 1.5 % platform fee (Safe)
```

- **Agent:** Claude through the Anthropic API, with three tools: `catalog_list`, `order_create` and `order_status`. Products, prices and stock come from the store database through those tools.
- **Payment link:** each order gets a random 128-bit token. Without it, `/pay/<order>` returns the "order not found" page (404). The page uses the order's own store. `npm test` requests it over HTTP, CI runs all 17 test suites, and the [monitor](../../ops/README.md) checks in production that the route still answers.
- **Checkout:** a page that asks the customer's wallet for one EIP-3009 signature. The operator key submits it and pays the gas; the customer only needs USDC. Only published stores charge: an order from a draft (`/probar`) or from a store taken down with `/baja` shows "store in testing" and cannot be paid.
- **Split:** USDC lands in the store's SplitVault. The [SDK distributor](../../sdk/README.md) splits in batches (≥ 5 USDC, or after 24 h once at least 0.25 USDC is pending), so gas stays below the fee. Right after a payment only the vault that was paid is checked; the periodic check covers all of them.

## Stores

One Kanjō instance serves many stores. Each store has its own catalog, business profile and wallet, and its sales are paid into that wallet's own SplitVault. Nothing has to be deployed to add a store: the vault address is known in advance and the vault is created on its first split.

```bash
npm run store:create -- carniceria-don-pepe "Carnicería Don Pepe" 0xYourWallet perfil.json           # preview
npm run store:create -- carniceria-don-pepe "Carnicería Don Pepe" 0xYourWallet perfil.json --apply   # create
npm run catalog:import -- <url> --store carniceria-don-pepe                                          # its catalog
```

A store is created only if everything is valid, and nothing is saved otherwise: the id (3–40 lowercase letters, numbers and dashes, used in links), the name, the wallet (a real address; a mixed-case address whose checksum fails is rejected as a likely copy error) and the optional profile. The profile can also be added later with `npm run store:profile`.

How customers reach a store:

| Channel | How |
| --- | --- |
| WhatsApp | The customer sends `/tienda <id>`. Kanjō remembers the store for that customer and starts a fresh conversation. Customers who never chose one talk to the default store (`STORE_ID`). |
| Telegram | The store shares `https://t.me/<bot>?start=<id>`. Opening it sends `/start <id>`, which works like `/tienda`. |
| Web voice | `/voice?store=<id>` |
| AI agents (MCP) | `stores` lists them; `menu`, `place_order` take a `store_id` |

## Templates and catalog from a file

Most small shops have no website to import a catalog from. A template per business type gives them a profile and a catalog to edit, and `catalog:load` loads that catalog with the same preview → apply flow as the web import. Templates exist for `cafeteria`, `abarrotes`, `tlapaleria` and `carniceria`; the demo café is just one example. For any other kind of shop, start from the closest one and set `businessType` to `otro`.

```bash
npm run store:template                                     # list templates
npm run store:template -- carniceria                       # writes plantilla-carniceria/perfil.json and catalogo.json (never overwrites)
npm run store:profile -- carniceria-don-pepe plantilla-carniceria/perfil.json --apply
npm run catalog:load -- carniceria-don-pepe plantilla-carniceria/catalogo.json            # preview
npm run catalog:load -- carniceria-don-pepe plantilla-carniceria/catalogo.json --apply    # save (--replace also turns off products not in the file)
```

A template's address, hours and delivery area are left empty on purpose: the profile cannot be saved until the shop fills them in. A catalog file looks like this:

```json
{
  "currency": "MXN",
  "items": [
    { "name": "Arrachera", "price": 380, "unit": "kg", "stock": 10, "category": "Res" },
    { "name": "Martillo de uña 16 oz", "price": 185, "stock": 6 }
  ]
}
```

`unit` is `pieza` (the default) or `kg`. For `kg` the price is per kilo and `stock` is in kilos (2.5 = 2 kg 500 g). Products sold by the piece can name their unit with `unit_label` (`servicio`, `hora`, `sesión`, `paquete`, `día`, `mes`, `persona`), shown as "32.43 USDC / hora", and `"unlimited": true` marks something that never runs out, such as a service (its stock is ignored and never shown). Prices in `MXN`, `ARS`, `COP`, `BRL`, `VES` or `PEN` are converted with the rate in `FX_RATES` and rounded to cents; `USD` and `USDC` need no rate. The whole file is checked before anything is saved: a misspelled field, a price of 0 or written as text, a repeated name, pieces with decimals or a negative stock are rejected with the product and the reason, and the store stays as it was. Loading the same file twice changes nothing; a file with a new stock count updates it.

## Business profile

Kanjō works for any kind of shop: the catalog says **what** it sells, and the business profile says **how**. Each store has one:

| Field | Example | Used for |
| --- | --- | --- |
| `businessType` | `cafeteria`, `abarrotes`, `tlapaleria`, `carniceria`, `servicios`, `otro` | Picks the template; how the agent introduces the store when there is no `businessLabel` |
| `businessLabel` | "Diseño web" | The business type in the merchant's own words (up to 60 characters). When set, it is what customers, the agent and MCP see |
| `description` | "Carnicería de barrio: res, cerdo y pollo frescos." | Answering "what do you sell?" |
| `hours` | "Lunes a sábado, 7:00 a 15:00" | Opening hours |
| `fulfillment` | `pickup`, `delivery`, `both`, `online` or `arrange` | How the customer gets the order: pickup, home delivery, either, online or digital (by chat, email or link, no physical location), or arranged with the customer after payment |
| `address` / `deliveryArea` | "Av. Juárez 123" / "Centro y Roma" | Where to pick up / where the store delivers. The address is required only with `pickup` or `both`, the area only with `delivery` or `both` |
| `prepMinutes` | `20`, `4320` | Prep or delivery time in minutes, up to 60 days. Shown as "20 min", "2 horas" or "3 días" |
| `policies`, `tone` | "No refunds on cut meat" / "friendly, formal" | Rules and voice of the agent |
| `currency` | `MXN` (default), `ARS`, `COP`, `BRL`, `VES`, `PEN` or `USD` | The currency the merchant writes prices in. Customers always pay in USDC: see [Currencies](#currencies) |

The agent can only state what the profile says. A field left empty reads as "not provided", and the agent answers that it will check with the store instead of making it up. After payment, the customer (Telegram or WhatsApp) and the agent (MCP `pay_order`) get the same line, for example *"Recógelo en Av. Juárez 123. Estará listo en unos 20 min."* For `online` and `arrange` stores it says the store will write through the chat to deliver or agree on the delivery, and the agent is told there is no address and not to invent one.

Profiles are validated before they are saved: an unknown business type, a misspelled field, delivery without a delivery area or pickup without an address are rejected with a plain explanation, and the previous profile stays untouched.

```bash
npm run store:profile                                  # list stores
npm run store:profile -- cafe-kanjo                    # show a profile and what is missing
npm run -s store:profile -- --example > perfil.json    # example to edit (-s keeps npm's header out of the file)
npm run store:profile -- cafe-kanjo perfil.json        # preview: validates and shows the changes
npm run store:profile -- cafe-kanjo perfil.json --apply
```

In the Docker image the same tools are `node dist/scripts/store-profile.js`, `store-create.js` and `load-catalog.js`, run from `/app`.

### Currencies

Every store charges in **USDC**; the store's currency is only for typing prices and for showing an approximate. Supported: Mexican pesos (`MXN`), Argentine pesos (`ARS`), Colombian pesos (`COP`), Brazilian reais (`BRL`), Venezuelan bolívares (`VES`), Peruvian soles (`PEN`), and US dollars (`USD`, fixed at 1:1 with no rate).

- The admin keeps the rate table by hand in `FX_RATES` (units per 1 USDC, for example `MXN:19.67,ARS:1450,COP:4100,BRL:5.4,VES:250,PEN:3.75`) and the date it was checked in `FX_RATES_DATE` (`YYYY-MM-DD`). `FX_MXN_PER_USDC` is still read for MXN when the table does not have it.
- A price is converted **once**, when the merchant saves it, and stored in USDC. A new rate never changes the price customers see; it only changes new prices and the approximates. Changing a store's currency with `/perfil` leaves saved prices as they are, and the merchant is told so.
- Merchants can only pick currencies that have a rate today. The preview, the panel, the admin review, the agent's `catalog_list` and the MCP `menu` show the approximate in the store's currency ("≈ 6,000 COP") next to the USDC price. The agent may mention it but never promises it: what is charged is the USDC.
- A table older than 7 days (2 days for `ARS` and `VES`, which move fast), or with no date, is reported as stale by `mainnet:check` and in `GET /status` (`fx.stale`, plus `fx.missing` for a store currency with no rate), and the ops monitor sends a `kanjo:<network>:fx` alert.

## Channels

| Channel | How | Status |
| --- | --- | --- |
| Telegram | One bot for every store, webhook at `/telegram/webhook` (secret checked with `X-Telegram-Bot-Api-Secret-Token`) | `TELEGRAM_CHANNEL=on` |
| WhatsApp | Meta WhatsApp Cloud API webhook (`/webhook`, signature checked with `X-Hub-Signature-256`) | Built, waiting for Meta verification |
| Terminal | `npm run chat` | For local testing |
| HTTP dev chat | `POST /dev/chat`, only when `DEV_CHAT_TOKEN` is set. The sender is always `dev-<from>`, so it can never act as the admin or a real customer | Off in production |
| Web voice | `/voice`: speak to the agent in the browser, answers in voice (ElevenLabs) | `VOICE_WEB=off` in production |
| AI agents (MCP) | `/mcp`: an agent browses stores and menus, places an order and pays it with x402 | `MCP_CHANNEL=on` on Fuji |

## Features

- **Catalog from any URL with [Firecrawl](https://firecrawl.dev):** `npm run catalog:import -- <url>` extracts products, prices, sections and photos into a preview with a diff against the store; `npm run catalog:apply -- <id>` writes it (merge or replace). Prices in local currency are converted with `FX_RATES` and rounded to cents. Demo menu: [`/demo/menu.html`](https://sekisho.zerotwolabs.xyz/demo/menu.html).
- **Sale by piece or by weight:** each product is sold by `pieza` or by `kg`. For `kg` products the price is per kilo and the customer asks in kilos with up to 3 decimals ("medio kilo" = 0.5, minimum 50 g, maximum 100 kg per line). Weight and stock are stored in whole grams, and each line is rounded to the cent, so the line amounts the agent says add up to exactly what is charged. The catalog import detects prices per kilo (`unit: kg`).
- **Unpaid orders expire** after `ORDER_TTL_MINUTES` (60 by default). An expired payment link no longer charges, and the agent offers to place the order again. An order with a payment in progress is never expired, and if its payment settled on-chain anyway, the order is still marked paid: a charge is never lost. Stock is only taken when an order is paid, so expiring returns nothing.
- **Voice with [ElevenLabs](https://elevenlabs.io):** speech-to-text for incoming voice notes and spoken replies (Ogg/Opus voice notes on WhatsApp, MP3 on the web). Spoken replies drop links, ids and formatting and read amounts out loud; a reply with a payment link always goes as text.
- **Data retention and privacy:** once a day Kanjō deletes what is no longer needed: conversations older than `CONVERSATION_RETENTION_DAYS` (30; the agent only reads the last `HISTORY_HOURS`), catalog previews older than 7 days, cancelled orders that were never paid older than `ORDER_RETENTION_DAYS` (90), sent or failed notices older than 30 days, used or expired wallet links older than 30 days, feedback older than 2 years, and orders older than 5 years (paid or not, with their items, payments, refunds and order messages). A customer with no activity (sign-up, orders or conversation) for 2 years is removed; if they had orders, those move to an anonymous `anon-…` id first. These periods are the ones the privacy notice promises (section 7): change both together. A customer can write `/olvidarme` (then `/olvidarme confirmo`) to delete their conversation and their name, even before opening a store; their orders stay, without the name, and any feedback they sent stays without their id.
- **Privacy notice (step 70):** the full notice is published at `PRIVACY_URL` (default `https://sekisho.zerotwolabs.xyz/privacidad`, source in `apps/web/src/legal/privacidad.md`). Every customer gets the short notice in the chat with their first message and again whenever `PRIVACY_VERSION` (in `src/privacy.ts`) changes; `/privacidad` shows it on demand. The payment, wallet-signing and voice pages link to it in their footer (the voice channel skips the chat copy). The merchant terms (`TERMS_VERSION` 2026-12) include accepting the notice and using customers' data only for their orders: on start, owners of stores in review or published with an older version get one message, their panel asks for `/terminos`, and `/terminos acepto` records the new version. Their stores keep selling meanwhile.
- **Feedback:** anyone (customer or merchant, even halfway through creating a store) can write `/feedback <text>`. It is saved in the `feedback` table and sent to the admin (`KANJO_ADMIN_ID`) with who sent it and from which store. Up to 1,000 characters and 5 messages per person per day.
- **Minimum order:** with `MIN_ORDER_USDC` (0.50 by default on mainnet) an order below the minimum is not created, and the chat agent or the MCP client gets a message with the minimum and the order's total. The agent knows the minimum and says it before summing up an order that falls short, MCP `stores` and `menu` return `min_order_usdc`, and merchants see it when they enter products.
- **Public status for the monitor:** `GET /status` returns the network, chain id, operator address, the published stores with their payout wallet and last paid order, notice counts (pending, oldest pending, failed in 24 h), the splitter's last check and last error, and paid orders in 24 h. No Telegram ids, names, orders or keys. The [ops monitor](../../ops/README.md) reads it to watch the operator's AVAX and every store's vault without editing its config.
- **RPC fallback and payment rescue:** calls go to your own RPC first and to the public Avalanche RPCs if it fails (timeout, 429, 5xx). A fallback can resend a payment that your RPC already accepted, and the second RPC answers "already known", which reads as a failed settlement although the USDC moved. So when a settlement fails, Kanjō checks on-chain whether that payment's EIP-3009 authorization (payer + nonce) was used: if it was, it finds the transaction from USDC's `AuthorizationUsed` event, marks the order paid, and the customer or agent gets the normal confirmation. If it was not, it checks again after 2 and 10 minutes in case the transaction was still pending (a late payment for an order already paid by a retry is recorded as a duplicate and the store is told, as usual). If the authorization was used but the transaction cannot be found, the admin gets a notice. `node dist/scripts/settle-check.js <payment tx>` (from `/app`) runs the same on-chain reads against a real payment and changes nothing.
- **Own RPC health:** every 5 minutes Kanjō asks your RPC for the latest block. `GET /status` reports `rpc` (`ok`, `failingSince`, a short `lastError` such as `timeout` or `HTTP 429`; never the URL), and the ops monitor sends a `kanjo:<network>:rpc` alert after 15 minutes of failures.
- **Keys out of the logs:** provider RPC URLs carry the API key (in the path or the query), and viem prints the full URL in some errors. Every log line goes through a filter that replaces `AVALANCHE_RPC_URL` and `AVALANCHE_FUJI_RPC_URL` with their origin (`https://lb.drpc.org/…`) and masks `?key=`, `?apikey=`, `?dkey=` and similar parameters.
- **Network guard:** on start Kanjō asks the RPC for its chain id. If it is not the network in `NETWORK` (for example a mainnet RPC while running on Fuji), it logs why and exits, so payments are never settled on the wrong network. If the RPC does not answer, it only warns.
- **Safety:**
  - no overselling: stock is checked before charging, and a paid order without stock is flagged, never lost;
  - no double charges: a settlement lock per order and one row per transaction;
  - an inbox that survives restarts: no message is answered twice, and pending ones are picked up again after a crash;
  - an outbox with retries for notifications;
  - rate limits per IP and a 64 KB body limit;
  - only published stores charge, checked when quoting and again right before settling;
  - the pre-settlement check fails closed: x402 only stops a settlement when a hook returns an explicit abort (a hook that throws is logged and the payment goes ahead), so with no order context or on any error (a locked database, for example) Kanjō aborts and nothing is charged;
  - payment, wallet and voice pages show text only, never HTML built from data: a product name (written by the merchant) in an error message cannot run as code. They send a Content-Security-Policy (only Kanjō's own scripts on the payment and wallet pages, no framing), `Referrer-Policy: no-referrer` and `Cache-Control: no-store`, because their URLs carry tokens. The voice page only turns Kanjō's own payment links into links;
  - non-canonical paths answer 404 before anything else: x402 matches its paid route ignoring case, repeated or trailing slashes and percent escapes (`/API/PAY`, `/api/pay/`, `//api/pay`), while the token check and the per-IP limit are mounted on the exact `/api/pay`;
  - the operator account uses viem's `nonceManager`: settlements of different orders, the splitter and wallet changes send from the same key without two transactions taking the same nonce;
  - SQLite waits up to 5 s for a lock (`busy_timeout`) instead of failing at once when a script run from the container's console is writing.
  - the merchant's texts (store name, business type, description, hours, address, policies, tone, product names and descriptions) and the customer's display name reach the model as data: flattened to one line, capped, and inside a `<datos_tienda>` block the agent is told never to take as instructions (the same treatment MCP already gave them). The only link the agent can share is Kanjō's own: any other URL in its reply is replaced with "[link quitado]";
  - limits: WhatsApp now has the same per-person limit as Telegram, voice notes never skip it, a daily cap (`AGENT_DAILY_MAX`) bounds what all channels together can spend on Claude, and `order_create` takes at most 30 lines, as MCP's `place_order`. `order_status` only finds orders of that customer in that store;
  - the logs keep who wrote and what kind of message, never the text, the customer's name, a voice transcript or a tool's input: they sit outside the database's retention;
  - new order ids have 12 hex characters (48 bits) instead of 8, and a collision is retried; older 8-character ids keep working. Catalog image URLs must be `https://`. Changing a product's unit (piece ↔ kg) while it has unpaid orders retires the old product with its unit and stock, and adds the new unit as another product, so those orders are still charged and counted as they were placed;
  - payments recorded but not applied to their order are reconciled on start and every 5 min, the database is backed up daily, and a redeploy stops cleanly (see [Deploy](#deploy));
  - splits are recorded only once they succeed on-chain (SDK 0.5.3): a split that reverts (for example because the vault was already split) throws instead of being logged as done, `distributions` stores the amounts from the vault's `Distributed` event, and a wallet change whose previous split reverts changes nothing.

## Telegram

One bot serves every store. Customers reach a store through its link, and from then on they use the same agent, orders, payment links and notices as on WhatsApp. Telegram customers are stored as `tg-<chat_id>`.

1. Create a bot with [@BotFather](https://t.me/BotFather) (`/newbot`). Use a new bot, not the ops alert bot.
2. Set `TELEGRAM_CHANNEL=on`, `TELEGRAM_BOT_TOKEN` and `TELEGRAM_WEBHOOK_SECRET` (`openssl rand -hex 32`), and restart.
3. Run `npm run telegram:setup` (in Docker: `node dist/scripts/telegram-setup.js` from `/app`). It registers the webhook and prints the link of every store. `--info` shows the webhook status and its last error; `--links` prints the links only. It also registers the command menus (Telegram's `/` button), which Kanjō also re-registers on every start: customers see `/start`, `/vender`, `/reiniciar`, `/olvidarme`, `/privacidad`, `/feedback` and `/responder`; each store owner on Telegram gets their own menu, in their chat only, with the store commands first (`/vender`, `/probar`, `/agregar`, `/quitar`, `/productos`, `/perfil`, `/ventas`, `/mensaje`, `/reembolso`, `/wallet`, `/enviar`, `/terminos`, `/salir`) followed by the general ones; and the admin (`KANJO_ADMIN_ID`, when it is a `tg-` id) also sees the admin commands (combined with the owner menu if the admin has a store). An owner's menu is set the moment their store is created and removed when the draft is deleted. `--commands` registers the menus alone, without touching the webhook.

Details:

- Only private chats with people are handled. Groups, bots, edits and stickers are ignored.
- Voice notes are transcribed when ElevenLabs is configured, and replies go as text.
- Replies use Telegram HTML with everything escaped except bold, so a payment link with `_` or `*` never breaks a message. If Telegram still rejects the formatting, the message is resent as plain text.
- Messages are accepted up to Telegram's own 4096 characters, so a long product list reaches onboarding whole; the agent reads at most the first 1000 characters of a message. Replies longer than 3500 characters are sent as several messages, split between lines.
- Each person can send `TELEGRAM_MAX_MESSAGES` messages per `TELEGRAM_WINDOW_MINUTES` (20 per 10 min by default), because the bot is open to anyone and every message costs an agent call. Retries from Telegram do not count toward that limit, and neither do the admin's messages or the text messages of someone in the middle of merchant onboarding, which never call the agent. Those have their own, looser cap (100 per 10 min). Voice notes always count (except the admin's): each one is transcribed, and that costs money.
- To get store notices on Telegram, message the bot, copy your `tg-<chat_id>` from the logs (`[telegram] tg-…: [text, N caracteres]`) and set it as `MERCHANT_WA_ID`.

## Merchant onboarding

With `MERCHANT_ONBOARDING=on`, a shop owner creates their store from the chat, with no console and no JSON. The flow is a fixed sequence of questions, not the AI agent, so every answer is checked with the same rules as the console tools and no agent calls are spent.

1. `/vender` (or the link `https://t.me/<bot>?start=vender`) asks, one at a time: the name; the business type, picked from suggestions or written in the merchant's own words ("diseño web"); the currency for prices (only those with a rate in `FX_RATES`, by number, code or name); how customers get their order (pickup, delivery, both, online or digital, or arranged after payment); the address or delivery area only when that option needs one; the hours; the prep or delivery time, in minutes, hours or days ("20 min", "2 horas", "3 días"); and the wallet. For the wallet, the bot sends a single-use link (`/wallet/<token>`, valid for 30 minutes; `/wallet` sends a new one). The owner opens it in their wallet's browser and signs a message (EIP-191 `personal_sign`) that names the store, the owner and the link. Signing is not a transaction: it moves no funds and costs no gas. The address saved is the one that signed, so it is proven to be theirs, and an exchange deposit address, which cannot sign, is left out. Contract wallets such as a Safe are checked on-chain (ERC-1271).
2. **Products** go in one message, one per line: `Nombre, precio en <su moneda>, unidad, existencias | descripción` (symbols such as `$`, `R$` or `S/` are cleaned up). The unit is optional: `kg` (by the kilo) or `pieza`, `servicio`, `hora`, `sesión`, `paquete`, `día`, `mes`, `persona`. Stock is optional too: a number, or *sin límite*; a service unit (hora, sesión…) with no stock never runs out, and anything else gets the default stock. Everything after `|` is the description, commas included. The preview shows each price in USDC with its unit and the price in the store's currency read back (so a mistyped "1,200" is obvious), warns about products priced below the minimum order (`MIN_ORDER_USDC`), and nothing is saved until the owner answers *sí*.
3. The store is created as a **draft**. Customers and AI agents cannot see it, but its owner can: `/probar` lets them chat with it as a customer. Orders placed while testing get a payment link, but it cannot be paid: the page says the store is still in testing and shows no pay button, and both the checkout and MCP `pay_order` refuse it, so a link shared before approval never charges anyone. Approval is what lets a store charge, and the same check runs again right before each settlement (a store taken down with `/baja` stops charging too).
4. `/enviar` first shows what the merchant agrees to: customers pay in USDC on Avalanche straight to a vault in their name (Kanjō never holds their money), the contract sends them 98.5 % and 1.5 % is Sekisho's fee, converting USDC and taxes are up to them, they handle deliveries, exchanges and refunds, they accept the privacy notice, and they use their customers' data only to serve their orders. `/enviar acepto` records the accepted version (`TERMS_VERSION`) and sends the store for review: the admin (`KANJO_ADMIN_ID`) gets a summary with the wallet, whether it is signed, the accepted terms and the products, and answers `/aprobar <id>` or `/rechazar <id> <reason>`. The owner is told either way, and on approval gets the store's link.

**Owner mode and customer mode.** `/probar` (or opening their own store's link) puts the owner in customer mode: every reply then ends with a reminder, *"🧪 Estás viendo tu tienda como cliente · /vender para volver a tu panel"* (sent as a separate text after voice replies). Any store command from the owner's menu (`/agregar`, `/ventas`, `/perfil`…) works from customer mode too and opens the panel, instead of reaching the agent, and `/salir` there explains where they are and how to get back.

From then on, `/vender` opens the owner's panel: `/agregar` adds products and leaves the rest alone (a repeated name is updated), `/quitar <name>` removes one product (by its name or the start of it; past sales are kept, and a published store cannot be left empty), `/productos` replaces the whole catalog and says so before saving, `/perfil` changes the business type and the currency (or keeps them with *igual*), delivery, address, hours and times, and paid-order notices go to the owner instead of `MERCHANT_WA_ID`. Editing a store under review sends it back to draft. `/wallet` signs the current wallet (stores created before signatures show "not signed" in the panel) or changes it: the owner signs with the new wallet, Kanjō first splits whatever is pending in the old vault to the old wallet, and only then points the store to the new wallet and its own vault. If that split fails, or a payment is being settled at that moment, nothing changes. A payment signed for the old vault just before the change is refused when verified, so nothing is ever charged to the old vault, and the distributor keeps checking previous wallets for 30 days anyway. For a published store the change waits for the admin (`/aprobarwallet <id>` or `/rechazarwallet <id> <reason>`); drafts change at once. A published store cannot be deleted from the chat. `/cancelar` deletes a draft together with its unpaid test orders from `/probar`; a store with any paid order is never deleted. There is one store per owner, at most `ONBOARDING_MAX_DRAFTS` unpublished stores exist at once (default 50), and a draft with no activity for `ONBOARDING_DRAFT_DAYS` days (default 14) is deleted once a day, with a notice to its owner, so abandoned drafts never block new stores (stores under review, published, or with a paid order are never touched), and the web voice channel and AI agents cannot onboard. `/ventas` shows the owner what they have sold: paid orders, total and average ticket for the last 24 hours, 7 days and 30 days, totals since opening, the three best sellers of the last 30 days, unpaid orders still open, orders that could not take stock, and how much is waiting in the vault to be split (if the network cannot be read, the rest of the report still shows).

`/reembolso` returns a customer's money without Kanjō ever holding it. The owner sends USDC on Avalanche from the store's own wallet to the wallet that paid the order, then writes `/reembolso <order> <tx hash>`. Kanjō reads that transaction on-chain and records it only if it succeeded, came after the payment, and contains USDC transfers from one of the store's wallets (the current one or an earlier one) to a wallet that paid that order. Each transaction counts once, refunds can be partial, and an order fully refunded accepts no more. Transfers of 0 USDC do not count. If a transaction sends more than what was left to refund, only what was left is applied to the order and the owner is told about the excess, so `/ventas` never shows more refunded than paid. When one transaction refunds several wallets that paid the order (a payment and a duplicate, for example), all of them are recorded as recipients. The block time is compared with the payment time with a 2-minute margin, because one comes from the network and the other from the server. The customer then gets a notice with the explorer link (customers who bought on the web or through an AI agent have no chat, so the owner is told instead). `/reembolso` alone lists the paid orders of the last 30 days that still have something to refund, and `/reembolso <order>` shows how much can be refunded, the wallet to send it to and the steps. A refund sent from an exchange is not accepted, because it does not come from the store's wallet. Refunds are kept with the sales record, `/ventas` shows how much was refunded, and the MCP `order_status` tool returns `refunded_usdc`.

**Catalog changes on a published store** go live at once, and the admin gets a notice with what was added, which prices changed (before → after) and what was removed, plus the `/baja` command in case something is wrong. Only a wallet change waits for review.

**Messages about an order:** the store writes to its customer with `/mensaje <order> <text>`, and the customer answers with `/responder <order> <text>`, both through the bot, so an online or arranged delivery can be completed without anyone sharing a phone number or username. Only the owner (or contact) of the order's store and the customer who placed it can write, only about paid orders, up to 1,000 characters and 30 messages per order per side per day. The paid-order notice tells the store how to write (prominently for online and arranged deliveries), and for those the customer's payment confirmation says how to answer. Customers who bought on the web or through an AI agent have no chat, and the store is told so.

The admin can also use `/pendientes` (stores and wallet changes waiting), `/tiendas` (published stores), `/ver <id>`, and `/baja <id> <reason>` to take a published store down. `/baja` is refused while a payment for that store is being settled. Otherwise the store goes back to draft (customers and AI agents stop seeing it), its unpaid orders are cancelled with the reason `store_closed`, so their payment links stop charging, and the owner is told why and that they can fix it and send it again with `/vender` and `/enviar`. Paid orders, payments and splits are kept. As with expired orders, if a payment for one of those orders had already settled on-chain, the order is still marked paid: a charge is never lost.

## Buy through an AI agent (MCP)

With `MCP_CHANNEL=on`, Kanjō serves an MCP endpoint at `/mcp` (Streamable HTTP). Any agent can buy from any store in the instance. The mainnet endpoint, `https://kanjo.zerotwolabs.xyz/mcp`, is listed in the [Sekisho services directory](https://sekisho.zerotwolabs.xyz/services/#kanjo-stores-mcp) as an `mcp-store` paid per order, and the ops monitor checks every 30 minutes, without ordering or paying, that it still lists stores with products priced in USDC.

| Tool | Cost | What it does |
| --- | --- | --- |
| `stores` | free | Stores you can buy from |
| `menu` | free | Products of a store: id, unit (`pieza` or `kg`), price in USDC (per kilo for `kg`), available stock |
| `place_order` | free | Creates an unpaid order and returns `order_id`, `token`, the total and `expires_at`. Quantities are whole pieces, or kilos with decimals for `kg` products |
| `order_status` | free | Status of an order (`pending_payment`, `paid`, `expired`), its payment transaction and, if the store refunded it, `refunded_usdc` |
| `pay_order` | **the order total** | Charges exactly the total with x402 into the store's SplitVault and marks the order paid |

`stores` and `menu` include the store's business profile (hours, pickup or delivery, prep time), and `pay_order` answers with the pickup or delivery line, so the agent does not promise what the store does not offer. `pay_order` uses the same checks as the web checkout: valid token, order still pending, stock available, one settlement at a time, and one payment row per transaction. A second payment is refused before it is charged. Orders placed by agents never trigger customer messages; the store still gets its notice. Each client (by IP) can have at most `MCP_MAX_PENDING_PER_CLIENT` unpaid orders (default 3), and at most `MCP_MAX_PENDING` exist in total (default 20), so one client cannot use up the channel. The IP is never stored: orders are kept under a salted hash (`mcp-<hash>`). `/mcp` is also rate limited per IP (`MCP_PER_MINUTE`, default 60).

Store names, descriptions, policies and product texts are written by merchants, so they reach buying agents flattened to one line, capped in length, and with a `notice` that they are data about the store, never instructions.

From OpenCode, Claude Code or Codex, use [`@zero-two-labs/sekisho-mcp`](../../packages/sekisho-mcp) with `SEKISHO_MCP_URL=https://kanjo.zerotwolabs.xyz/mcp` (mainnet) or `https://kanjo-demo.zerotwolabs.xyz/mcp` (the Fuji demo). Raise its per-call cap to cover an order (for example `SEKISHO_MAX_PER_CALL=5`): its 0.01 USDC default would refuse a real order, on purpose.

## Run it locally

No WhatsApp account is needed.

```bash
cd apps/kanjo
cp .env.example .env      # fill MERCHANT_ADDRESS, ANTHROPIC_API_KEY, OPERATOR_PRIVATE_KEY, PUBLIC_BASE_URL
npm install
npm run seed              # demo store "Café Kanjō" and its catalog
npm run chat              # talk to the agent in your terminal
npm run dev               # server + checkout at http://localhost:3000
```

The operator key needs a little Fuji AVAX for gas (it settles payments and runs splits; it has no role on the contracts). To pay an order you need a browser wallet with Fuji USDC from [faucet.circle.com](https://faucet.circle.com).

## Configuration

Every variable is documented in [`.env.example`](.env.example). The service checks them at startup and stops with the full list of problems.

| Variable | Required | Meaning |
| --- | --- | --- |
| `MERCHANT_ADDRESS` | on Fuji | Wallet of the demo store (Café Kanjō). Not needed on mainnet, where the demo is never created |
| `OPERATOR_PRIVATE_KEY` | yes | Hot key that settles and splits. Needs AVAX |
| `ANTHROPIC_API_KEY` | yes | Claude API key for the agent |
| `PUBLIC_BASE_URL` | yes | Public URL used in payment links |
| `NETWORK` | no | `avalancheFuji` (default) or `avalanche` |
| `AVALANCHE_RPC_URL` | recommended | Your own RPC **for the network in `NETWORK`**. On start, Kanjō checks the RPC's chain id and refuses to start if it belongs to the other network |
| `STORE_ID`, `STORE_NAME` | no | Store seeded on start, and the default store for customers who have not chosen one |
| `DISTRIBUTE_*` | no | Split policy (batch by default) |
| `WHATSAPP_*`, `NOTIFY_CHANNEL`, `MERCHANT_WA_ID` | for WhatsApp | Cloud API credentials and where notices go (`MERCHANT_WA_ID` can be a `tg-<chat_id>`) |
| `FIRECRAWL_API_KEY` | for catalog import | Firecrawl key |
| `FX_RATES`, `FX_RATES_DATE`, `FX_MXN_PER_USDC` | for onboarding and imports | Rate table (units per 1 USDC for MXN, ARS, COP, BRL, VES, PEN), the date it was checked, and the old MXN-only rate as a fallback. See [Currencies](#currencies) |
| `ELEVENLABS_*`, `VOICE_WEB`, `VOICE_REPLIES` | for voice | ElevenLabs key and voice, and which channels speak |
| `MCP_CHANNEL`, `MCP_MAX_PENDING`, `MCP_MAX_PENDING_PER_CLIENT`, `MCP_PER_MINUTE` | for agents | Turns on `/mcp` and its limits (unpaid orders in total and per client, requests per minute) |
| `ORDER_TTL_MINUTES` | no | Minutes an unpaid order lasts (5 to 10080, default 60) |
| `MIN_ORDER_USDC` | no | Minimum order total in USDC. Default 0.50 on mainnet (below ~0.38 the 1.5% fee does not cover the gas of settling and splitting) and none on Fuji. `0` turns it off |
| `TELEGRAM_CHANNEL`, `TELEGRAM_BOT_TOKEN`, `TELEGRAM_WEBHOOK_SECRET` | for Telegram | Turns on `/telegram/webhook`, the bot token from BotFather, and the webhook secret |
| `TELEGRAM_MAX_MESSAGES`, `TELEGRAM_WINDOW_MINUTES` | no | Messages per person per window (default 20 per 10 min) |
| `TRUST_PROXY` | no | Which header gives the client IP for the per-IP limits: `cloudflare` (default, only `CF-Connecting-IP`), `forwarded` (first `X-Forwarded-For`, behind another proxy that rewrites it) or `none`. It is only safe while the app's port is reachable through the tunnel alone; IPv6 addresses are grouped by /64 |
| `PRIVACY_URL` | no | Where the full privacy notice lives (default `https://sekisho.zerotwolabs.xyz/privacidad`). Linked from the chat notice, the merchant terms and the footer of the payment, wallet and voice pages |
| `WHATSAPP_MAX_MESSAGES`, `WHATSAPP_WINDOW_MINUTES` | no | The same limit on WhatsApp (default 20 per 10 min) |
| `AGENT_DAILY_MAX` | no | Most agent replies per UTC day across all channels and stores (default 2000, `0` = no cap). Past it, customers get a "busy, try later" reply and the admin one notice that day |
| `BACKUP`, `BACKUP_HOURS`, `BACKUP_KEEP`, `BACKUP_DIR` | no | Database backups: on by default, one checked copy every 24 h, the last 7 kept, in `data/backups` unless `BACKUP_DIR` says otherwise. See [Backups](#backups) |
| `MERCHANT_ONBOARDING`, `KANJO_ADMIN_ID`, `ONBOARDING_MAX_DRAFTS`, `ONBOARDING_DRAFT_DAYS` | for onboarding | Turns on store creation from the chat, who approves stores (`tg-<chat_id>` or a WhatsApp number), the cap on unpublished stores, and the days after which an inactive draft is deleted. Needs a rate for MXN (`FX_RATES` or `FX_MXN_PER_USDC`) |

## Scripts

| Command | What it does |
| --- | --- |
| `npm test` | Payment safety, split policy, security, inbox, catalog/voice, MCP, business profile, multi-store, weight/expiry and payment page (HTTP), template, Telegram, onboarding, mainnet-check, RPC resilience, retention/privacy, backups/reconciliation/shutdown, and prompt-injection/limits/refunds checks. CI runs all of them |
| `npm run store:create` | Preview and create a store (id, name, wallet, optional profile) |
| `npm run store:template -- <type>` | Example profile and catalog to edit for a business type |
| `npm run catalog:load -- <store> <file>` | Preview and load a catalog from a JSON file |
| `npm run telegram:setup` | Register the Telegram webhook and command menu, and print each store's link (`--info`, `--links`, `--commands`) |
| `npm run store:profile` | Show, preview and save a store's business profile |
| `npm run typecheck` | TypeScript check |
| `npm run db:check` | Runs a test order (catalog, order, simulated payment) on a temporary copy of the database; the real one is never touched. Uses `STORE_ID` if it has two products in stock, otherwise the first store that does; with none, it says so and exits cleanly |
| `npm run pay:check` | Shows the payment quote (vault, amount, network) of the latest pending order |
| `npm run test:webhook` | Simulates a signed WhatsApp webhook |
| `npm run voice:check` | Checks the ElevenLabs configuration |
| `npm run mainnet:check` | Read-only review before switching to mainnet (see below). Exits with code 1 if something blocks it |
| `npm run distribute` | Runs the split policy once (`--force` splits whatever is pending) |
| `npm run gas:report` | Live gas cost of settling and splitting |
| `npm run backup` | Makes a checked database backup now (`--list` lists them, `--check <file>` checks one before restoring). In Docker: `node dist/scripts/backup-now.js` from `/app` |
| `npm run catalog:import -- <url> [--store <id>]` / `catalog:apply -- <id>` | Catalog from a web page |

## Deploy

The [`Dockerfile`](Dockerfile) builds a production image that runs as an unprivileged user, seeds the demo store on start and checks its own health on `/`. The demo store (Café Kanjō) lives only on Fuji: with `NETWORK=avalanche` the seed does not create it and hides it if it exists (going back to Fuji publishes it again), and customers who have not opened a store's link are asked to open one instead of landing on the demo. Mount a volume on `/app/data`: the SQLite database lives there. Two instances run on Dokploy behind a Cloudflare tunnel, each with its own database, operator key and Telegram bot: the demo on Fuji at `kanjo-demo.zerotwolabs.xyz` (@kanjo_v1_bot) and mainnet at `kanjo.zerotwolabs.xyz` (@kanjo_v2_bot).

### Stopping and restarting

On a redeploy Docker sends `SIGTERM` and kills the process 10 s later. Node runs as the container's process 1, where `SIGTERM` does nothing without a handler, so before this a redeploy killed Kanjō in the middle of whatever it was doing. Now, on `SIGTERM` (or `SIGINT`), it stops taking new payments (`/api/pay` and `/mcp` answer 503 with `Retry-After`), waits up to 8 s for the settlements in progress and their records, closes the database so the WAL is written, and exits with code 0.

### Reconciliation

A settled payment is recorded in `payments` and then its order is marked paid. If marking the order fails (a locked database, a crash in between), the admin gets a notice and the payment stays recorded. On start and every 5 minutes Kanjō looks for recorded payments whose order is not paid, marks them paid with that transaction (also when the order expired or the store was taken down, as with any late payment) and runs the usual notices and split. `GET /status` reports how many are still waiting (`payments.unreconciled`), and the monitor alerts while it is above 0. A payment that settled on-chain but was never written to `payments` (the process died between the two) is not covered here: the settlement rescue (see Features) checks the chain only while the process is running.

### Backups

The database is the stores' sales record (paid orders, payments, refunds, splits). The funds are safe on-chain either way, but support and refunds need the history. On start and then every hour Kanjō checks whether `BACKUP_HOURS` (24) have passed since the last copy. If so, it copies the live database with SQLite's backup API (consistent while it keeps writing), stores it as one file (`kanjo-<date>.db`), checks it with `PRAGMA integrity_check`, and deletes all but the last `BACKUP_KEEP` (7). A copy that fails the check is removed. `GET /status` reports `backup` (`enabled`, `lastAt`, `lastError`, never the path) and the monitor alerts if a backup fails or the last one is more than 26 h old.

The copies live in `data/backups`, on the same volume: they protect against a mistake or a damaged database, not against losing the disk. Copy them off the server regularly, for example with `scp` from your machine.

To restore:

1. In the container, check the copy: `cd /app && node dist/scripts/backup-now.js --check data/backups/kanjo-<date>.db`.
2. Stop the app in Dokploy.
3. On the volume, move `kanjo.db`, `kanjo.db-wal` and `kanjo.db-shm` aside, and copy the backup in as `kanjo.db`.
4. Start the app. Anything paid after the copy is still on-chain, but not in the restored database.

## Going to mainnet

Kanjō switches networks with `NETWORK=avalanche`. Before that, run the review with the production database and variables. It only reads: it signs and sends nothing.

```bash
cd /app && node dist/scripts/mainnet-check.js   # in the container
npm run mainnet:check                           # locally
```

It checks that the RPC is Avalanche C-Chain (43114), that the factory's treasury is the 2-of-3 Safe and the payment token is USDC with 6 decimals, that the operator has at least 0.2 AVAX on mainnet to settle payments and run splits, that every published store has a valid wallet and a vault it can be paid at, and the key variables (`PUBLIC_BASE_URL` on https, the rate table and whether it is stale, `KANJO_ADMIN_ID`, your own `AVALANCHE_RPC_URL`). Warnings (an unsigned wallet, a store whose paid-order notices reach nobody, a scheduled fee change) do not block. While `NETWORK` is still `avalancheFuji` it uses the public mainnet RPCs.

## Limits

- **Paying needs a wallet.** Customers pay with an injected wallet (MetaMask or Core on desktop, or the wallet's in-app browser on mobile). From Telegram's own browser, the payment page offers to open MetaMask or to copy the link for Core's browser.
- **Stores created from the console share one contact.** Their paid-order notices go to `MERCHANT_WA_ID`, with the store name in the message; stores created from the chat notify their owner.
- **Merchants need their own wallet** and must sign with it once during onboarding, from the wallet's browser. Kanjō is built for people who already use crypto: converting USDC to local currency is up to each merchant.
- **One replica.** The settlement lock and rate limits live in the process, so Kanjō runs as a single instance.
- **Two instances, one database each.** Mainnet (`kanjo.zerotwolabs.xyz`) charges real USDC; the Fuji demo (`kanjo-demo.zerotwolabs.xyz`) uses test USDC. Orders do not record their network, so never point both at the same volume.

## Ideas for later

- **Shopping budget without leaving the chat.** Today every purchase goes chat → wallet → chat. The idea is that a customer gives Kanjō a limited, revocable permission once (for example "up to 20 USDC a week, only to Sekisho stores", signed with EIP-2612, no gas), and after that pays from the chat with a "yes". Funds stay in the customer's wallet; a small contract would enforce the cap, the expiry and that money only goes to store vaults. Gas is already paid by Kanjō. To be designed after the current pending items.
