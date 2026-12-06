# Changelog

## 0.1.3 — 2026-12-06

Security fix: the 24-hour cap could be bypassed by a malicious server. Upgrade if you use `SEKISHO_MAX_PER_DAY`.

- **The 24-hour cap counts what is signed.** The proxy used to reserve the amount of the first option in the server's 402 for your network, without checking the asset. A server could list a decoy token for 1 unit first and USDC for the real price second: the x402 client signed the USDC option, the log recorded 1 unit, and the daily cap stopped working (the per-call cap still held). The reservation now happens in the x402 client's `onBeforePaymentCreation` hook, on the requirement it actually signs, and only for `exact` USDC on your network with a positive amount.
- **No negative amounts:** an amount that is not a positive integer is refused, so it can no longer write a negative spend that cancels earlier ones.
- **Unsigned payments give their reservation back** (`onPaymentCreationFailure`).
- **Spend log:** each entry has an id; the settlement hash is attached to that entry, not to the last entry of the same tool. Entries that cannot be read (negative or non-integer amounts, bad dates, wrong shape) make the log fail closed instead of counting as zero.

## 0.1.2 — 2026-11-13

- File lock on the spend log, shared across processes.

## 0.1.1 — 2026-11-05

- Listed in the MCP Registry.
