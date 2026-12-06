# Changelog

## 0.1.2 — 2026-12-06

- `--merchant` refuses the zero address (`0x000…000`): its vault can never be created, so anything charged there would have no way out.
- The generated project requires `hono` 4.13.16 and `@hono/node-server` 2.1.8 or later (the versions with the security fixes listed in the repo's `SECURITY.md`), instead of allowing older ones.

## 0.1.1 — 2026-10-30

- `@x402/*` 2.29.0 and SDK 0.5.2.

## 0.1.0 — 2026-10-30

- First release: `npm create @zero-two-labs/sekisho`.
