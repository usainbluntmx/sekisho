# Security

Sekisho is live on **Avalanche C-Chain mainnet** (factory `0xeB43A8b678E0b4ee7f11bd2867bC8B5EaC9444A6`), with a Fuji testnet deployment for development. Contracts are verified, tested and statically analyzed but have not had a professional audit yet: start with small amounts.

## Reporting a vulnerability

Please open a private security advisory on GitHub (Security → Report a vulnerability) instead of a public issue.

## Contract guarantees

- Platform fee hard-capped at 10% (`MAX_FEE_BPS`), enforced in the contract. Every fee change applies 7 days after it is scheduled (`FEE_CHANGE_DELAY`), visible on-chain through `pendingFeeChange()` (SDK: `getFeeChange()`).
- Vaults have no withdraw function: funds only leave through `distribute()`, to the treasury and the merchant.
- Merchant rotation is two-step (propose by the current merchant, accept by the new address).
- On mainnet, owner and treasury are a Safe 2-of-3 multisig (`0xbABB7B7C35438B2Ab646da3C820859062ACEA3Dc`) set in the factory constructor; the deployer key holds no role. The server's operator key has no permissions on the contracts.

## Known limits

These are design decisions of the v3 contracts, documented so integrators can plan around them.

- **The fee is applied at split time.** A scheduled fee change opens a 7-day window, not a lock: funds still pending when it applies are split at the new rate. `distribute()` is permissionless, so anyone can split before the deadline; the SDK's distributor does it automatically when it sees a scheduled increase (`feeChangeHours`, 48 h by default). That window only protects sellers while splits can go through: see the treasury limit below.
- **Splits need a caller.** Payments wait in the vault until someone calls `distribute()` and pays its gas. The SDK includes a distributor (`createSekishoDistributor`) and a standalone keeper example; without one, funds stay safe in the vault but are not paid out.
- **`setTreasury` has no delay, and a split pays both sides in one transaction.** The owner (the Safe) can change the treasury immediately, and every split sends the fee to the treasury and the rest to the seller in the same transaction. USDC reverts any transfer to an address on its blacklist (the USDC contract itself is on it), so a treasury that USDC refuses makes every `distribute()` revert, in every vault, until it is fixed. The owner cannot take more than the 10% fee or send funds anywhere other than the treasury and the seller, but it can hold all pending funds for as long as the treasury stays invalid, including past a scheduled fee change, which then applies to what was pending. The same happens to one vault if its seller is blacklisted, and that seller cannot rotate either, because `acceptMerchant` first pays the previous address. Reproduced on a mainnet fork in an external review (Nov 2026). The monitor alerts on every `TreasuryUpdated` event. A future v4 would pay the fee so it cannot block the seller (accrued and claimed by the treasury) and put the same 7-day delay on `setTreasury`.
- **A proposed rotation can be blocked by anyone.** Two ways, both public: sending dust USDC to the not-yet-deployed vault address of the new payout address makes `acceptMerchant` revert with `CounterfactualFunds` (otherwise those funds would be stranded), and calling `createVault(newAddress)`, which needs no permission, makes it revert with `VaultExists`. Someone watching `MerchantProposed` can repeat it for every address proposed. No funds are lost and the seller keeps receiving at the current address; the way out is to propose an address nobody has seen yet and accept in the next block, or wait for v4, which would separate "who is paid from this vault" from "which vault an address uses".
- **Only USDC is settled before a rotation.** Any other token sent to a vault goes to whoever is the seller when it is split. AVAX sent to a vault address before the vault exists is stuck there (once deployed, the vault rejects AVAX).
- **`Ownable` is one-step.** A `transferOwnership` to a wrong address or a `renounceOwnership` would leave the factory without an owner for good. The owner is a 2-of-3 Safe, which makes that a deliberate multisig action; v4 would use `Ownable2Step` with renouncing disabled.

## Static analysis

[Slither](https://github.com/crytic/slither) 0.11.6 runs in CI on every push (`--fail-low`, all 102 detectors). Current result: **0 findings**. Eight results were triaged as false positives or intended design and are suppressed inline with `slither-disable-next-line` and a comment explaining why:

| Detector | Where | Why it is safe |
| --- | --- | --- |
| `reentrancy-no-eth`, `reentrancy-events` | `SplitVaultFactory.createVault` | `initialize()` runs on the freshly created clone (our own implementation, no external calls). |
| `reentrancy-events` | `SplitVault.acceptMerchant` | The external call goes to the factory that created the vault. |
| `incorrect-equality` | `SplitVault.distribute` | `total == 0` only prevents an empty split; any forced balance is split with the same fixed destinations. |
| `timestamp` (×4) | Fee delay in `SplitVaultFactory` | The delay is 7 days; validator timestamp drift of a few seconds is irrelevant. |

Static analysis is not a substitute for a professional audit, which is recommended before significant mainnet volume.

## Known dependency advisories

Production dependencies are audited in CI (`npm audit --omit=dev --audit-level=high`) for `sdk/`, `apps/kanjo/`, `apps/demo-api/`, `packages/sekisho-mcp/` and `ops/`, which report 0 vulnerabilities. `apps/web/` runs the same check through [`scripts/audit-gate.mjs`](scripts/audit-gate.mjs), which also accepts exceptions listed in `audit-allowlist.json`, each with its package, advisory, reason and expiry date: once it expires, CI fails again. An exception only covers its advisory in the package it names. Any other high or critical advisory still fails, and so does an audit that could not run (a registry error or an answer without its summary): the gate never reads a failed audit as "no advisories".

Resolved: Hono advisories in `hono` ≤ 4.13.15 and `@hono/node-server` 2.0.0–2.1.5 (Nov 2026), fixed by moving to 4.13.16 and 2.1.8; Astro's own advisories ([GHSA-mh32-jxcr-mh9f](https://github.com/advisories/GHSA-mh32-jxcr-mh9f), [GHSA-r3h5-4585-7x3w](https://github.com/advisories/GHSA-r3h5-4585-7x3w)), fixed in Astro 7.4.12.

Resolved: [GHSA-37g9-w4hg-h9qr](https://github.com/advisories/GHSA-37g9-w4hg-h9qr) (`ws` 8.0.0–8.22.2, high, memory exhaustion via automatic pong responses) and [GHSA-ghv9-86vm-4v8m](https://github.com/advisories/GHSA-ghv9-86vm-4v8m) (`cross-spawn` 7.0.0–7.0.6, critical, command injection on Windows batch files), Dec 2026. `ws` comes through viem, which pins 8.21.0 and has no release with a fixed version yet, so each package forces `ws` ^8.23.1 with npm `overrides` (a minor update within 8.x; Kanjō and the SDK only use HTTP transports). `cross-spawn` comes through the MCP SDK and moved to 7.1.2 with a plain `npm audit fix`. Remove the `ws` override once viem depends on a fixed `ws`. Packages installed from npm (`@zero-two-labs/sekisho`, `sekisho-mcp`) cannot carry the override to their users: they get the fix when viem updates.

No longer reported: [GHSA-fc5q-39xc-vjpf](https://github.com/advisories/GHSA-fc5q-39xc-vjpf) (`picomatch` ≤ 4.0.7 ReDoS, build time only in `apps/web/`). Since Dec 2026 GitHub lists it as unreviewed with no package, so `npm audit` no longer matches it; its exception was removed from `apps/web/audit-allowlist.json`. If it comes back, the gate fails and it is reviewed again.

Resolved: [GHSA-mrhx-c7xc-m3w5](https://github.com/advisories/GHSA-mrhx-c7xc-m3w5) (`zod` < 4.6.6, high) came through `@x402/*` 2.28.0. `@x402/*` 2.29.0 requires zod ≥ 4.6.6; the SDK moved to it in 0.5.2.

| Advisory | Where | Exposure | Mitigation / status |
| --- | --- | --- | --- |
| `elliptic` (critical, no patched version) and other advisories in the Hardhat 2 toolchain | `backend/` dev dependencies only (via `hardhat-deploy` / ethers v5 and `hardhat-network-helpers` v1) | Only the machine that compiles and deploys. Nothing is deployed from these packages. | The deployer key holds no role on the contracts (on mainnet, owner and treasury are the Safe). Migration to Hardhat 3 is planned after the mainnet launch; the deployed bytecode will be compared to prove the contracts don't change. |