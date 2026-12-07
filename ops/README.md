# Sekisho ops

Health check for the live deployment, with alerts to Telegram. It reads only public data: operator AVAX balances, pending USDC in the watched vaults, `/v1/metrics`, endpoint health, admin events on the factory and the Safe, and the last CI run. No private keys are involved.

```bash
npm install
npm run check                 # report in the terminal, sends nothing
npm run check -- --notify     # Telegram: only what changed (new, still open every 6 h, resolved)
npm run check -- --summary    # Telegram: the full report
```

What it watches is in [`watch.json`](watch.json) (public addresses, minimum balances, split thresholds).

**Kanjō is read from its own `GET /status`.** Each entry in `kanjo` names an instance (URL, network, minimum AVAX, split threshold). The monitor reads its status and adds its operator and every published store's wallet to the balance and split checks, so a new store is watched without editing `watch.json`. An entry with `"active": false` (the mainnet instance until launch) is listed in the report but not read and never alerts. If a `/status` cannot be read, the alerts that depend on it stay open instead of being reported as resolved.

| Alert | Condition |
| --- | --- |
| Low AVAX | An operator is below its `minAvax`: without gas, payments are not settled |
| Endpoint down | Non-2xx or no answer in 10 s. An endpoint with `expect` must return that exact status and content type instead: Kanjō's payment page is requested with a fake order and must answer `404` in HTML (the store's "order not found" page); a plain-text `404` means the route is gone |
| Overdue split | Pending ≥ the merchant's `splitAtUsdc`, or ≥ 0.25 USDC with the last payment more than 26 h ago |
| Metrics stalled | The indexer is more than 900 blocks behind the chain |
| Admin event | Fee, treasury or ownership change on the factory; any executed transaction or owner change on the Safe |
| Service broken | A fixed-price service in [`services.json`](../apps/web/public/services.json) (`http` or `mcp`) no longer answers a `402` with the listed price, network, USDC and vault, or an MCP store (`mcp-store`, such as Kanjō, where each order is paid to its own store's vault) is missing the tools to buy (`stores`, `menu`, `place_order`, `pay_order`), lists no store, or its first store's menu has no products priced in USDC. Everything is checked without paying, and a store is never sent an order. Among several payment options, the one compared is the `exact` USDC option a client would sign, not just the first one listed. HTTP probes do not follow redirects, and every listed URL (`url`, `provider.url`, `docs`) must be `https`, which CI checks |
| CI failed | The last `CI` run on `main` did not succeed |
| Kanjō: wrong network | An instance's `/status` answers with a network other than the one in `watch.json` (for example the demo and mainnet swapped domains) |
| Kanjō: notices failing | A notice to a customer or merchant failed in the last 24 h, or one has been waiting more than `kanjoOutboxMaxMinutes` (30) |
| Kanjō: splitter stopped | The splitter has not checked the vaults for more than `kanjoDistributorMaxMinutes` (60); it normally checks every 15 min |
| Kanjō: payment not applied | A payment settled and was recorded, but its order is still not marked paid (`payments.unreconciled` > 0). Kanjō retries every 5 min; the alert stays open until it is applied |
| Kanjō: database backup | The daily backup failed, or there is no backup newer than `kanjoBackupMaxHours` (26). An instance with `BACKUP=off` only shows it in the report |
| Kanjō: own RPC down | The instance's own RPC (`AVALANCHE_RPC_URL`) has not answered for more than `kanjoRpcMaxMinutes` (15). Payments keep working through the public RPCs; the alert is so you check the provider (key, quota or outage) |
| Kanjō: exchange rates | A currency used by a published store has a rate older than 7 days (2 for ARS and VES) or no rate at all in `FX_RATES`. Saved prices do not change; new prices and approximates would use the old rate |

## Telegram

1. Create a bot with [@BotFather](https://t.me/BotFather) and keep its token private.
2. Send any message to your bot, then get your chat id: `npm run telegram:chat-id` (with `TELEGRAM_BOT_TOKEN` in the environment).
3. Locally, put both values in `ops/.env` (git-ignored). On GitHub, add them as repository secrets `TELEGRAM_BOT_TOKEN` and `TELEGRAM_CHAT_ID`.

The [`Monitor`](../.github/workflows/monitor.yml) workflow is scheduled every 30 minutes (`--notify`, at minutes 13 and 43) and sends a daily summary at 08:07 Mexico City time (`--summary`). It runs on GitHub, outside our own server, so it still alerts if the server goes down. Alert state is kept between runs in the Actions cache. GitHub does not guarantee scheduled runs: they can start late or be skipped when Actions is busy (the start of every hour is the worst time, which is why it runs at :13 and :43). In practice the gap between checks can be hours (an external review measured a median of about 5 h over a week in Nov 2026), so treat it as a safety net, not real-time monitoring. If an alert's data source fails during a run (the RPC, `/v1/metrics`, GitHub), alerts that depend on it stay open instead of being reported as resolved.
