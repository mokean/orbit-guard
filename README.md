# OrbitGuard

**Policy-enforced Soroban smart wallet for AI agent HTTP 402 (MPP / x402) payments on Stellar Protocol 30.**

## What It Does

AI agents can now pay for APIs natively on Stellar over HTTP 402 (x402 and MPP), but giving an autonomous agent a raw private key creates an obvious security risk: a single prompt injection, retry loop, or rogue endpoint can drain the entire wallet.

**OrbitGuard** solves this with a Soroban smart-contract policy vault (contracts/orbit_guard) and a TypeScript HTTP 402 agent/merchant runtime (src/). A human owner deploys and funds the vault and delegates a separate agent key that can **only** execute payments that pass hard on-chain checks:

1. **Merchant allowlist**: only owner-approved merchant addresses can be paid (MerchantNotAllowed). The allowlist is capped at 64 merchants.
2. **Per-transaction cap**: any single payment above max_per_tx is rejected (ExceedsPerTxLimit).
3. **Rolling window budget**: spend is tracked per time window (default 24h) on-chain, and any payment that would exceed daily_limit is rejected (ExceedsDailyLimit). The budget resets on the next window.
4. **Emergency kill switch**: the owner can pause or resume all agent payments in one transaction (WalletPaused). The owner can still withdraw while paused.
5. **Replay-proof HTTP 402 receipts**: each payment writes a PaymentReceipt keyed by the 32-byte SHA-256 challenge_id, so a challenge can never be paid twice (ChallengeAlreadyPaid). Paid API servers verify settlement on Soroban RPC instead of trusting client headers: the `X-Payment-Proof` transaction must have succeeded and, read from its envelope, must be a single call to `pay_402` on this OrbitGuard contract; its returned receipt must match the challenge id, resource, merchant, token and exact amount; the stored receipt is checked again with `get_receipt`; and the challenge is bound to the endpoint that issued it and consumed exactly once.

Setup is atomic: the policy (owner, agent, token, limits) is set in the contract **constructor**, in the same transaction that deploys the contract. There is no separate initialize call that someone else could front-run.

## Who It Is For

- **AI agent builders** shipping autonomous research, data, or commerce agents on Stellar using x402 or MPP who need hard, tamper-proof spending guardrails.
- **API and data providers** monetizing endpoints over HTTP 402 on Stellar who want on-chain receipt verification via Soroban RPC.
- **Treasury and ops teams** funding agent wallets with XLM or any SEP-41 token (such as USDC) while keeping custody, withdrawal rights, and instant freeze controls.

## Architecture

~~~text
+-------------------+       1. GET /api/v1/market-brief        +------------------------+
| Autonomous Agent  | ---------------------------------------> | HTTP 402 Merchant API  |
| (src/agent.ts)    | <--------------------------------------- | (src/server.ts)        |
+-------------------+   2. 402 Payment Required + challengeId  +------------------------+
         |                                                                 ^
         | 3. OrbitGuard.pay_402(challengeId, merchant, token, amount)     | 5. Retry with
         v                                                                 |    X-Payment-Proof
+-------------------------------------------------------------------+      |
| Stellar Testnet (Protocol 30 "Bell")                              |      |
| OrbitGuard Soroban Contract (contracts/orbit_guard/src/lib.rs)    | <----+ 6. Verify on-chain
| - Constructor sets owner, agent, token and limits at deployment   |        tx envelope + get_receipt
| - Checks: !paused, merchant allowlist, per-tx cap, window budget  |
| - Transfers SEP-41 token (XLM / USDC SAC) to merchant             |
| - Stores replay-proof PaymentReceipt & emits PaymentExecuted      |
+-------------------------------------------------------------------+
~~~

## How to Run

### Prerequisites

- **Node.js 22.12+** (tested on Node 24) and **npm**. Nothing else.
- Internet access to Stellar Testnet RPC (https://soroban-testnet.stellar.org) and Friendbot (https://friendbot.stellar.org).
- Rust, the wasm32v1-none target and the Stellar CLI are **not** required to run the demo. They are only needed to rebuild the contract or run the Rust tests.

### One command demo (fully interactive, fresh clone)

~~~bash
npm install && npm run demo
~~~

Open **http://localhost:4020**.

On a fresh clone there are no local keys, so the server automatically:

1. creates four throwaway Testnet accounts (owner, agent, merchant, rogue merchant) and funds them with Friendbot,
2. deploys a new OrbitGuard vault from the WASM hash already uploaded to Testnet, passing the policy to the constructor (if that WASM hash is ever unavailable, it uploads the committed prebuilt wasm/orbit_guard.wasm instead),
3. deposits 50 XLM and allowlists the demo merchant.

This takes roughly 20-40 seconds. The page shows a "connecting" notice until the vault is ready, then every button works. The throwaway keys are stored only in .orbitguard/local-vault.json (gitignored). On later starts the same local vault is reused if it still exists on Testnet.

Your local demo vault uses judge-friendly limits: **2.5 XLM per transaction, 100 XLM per 24h window, 50 XLM deposited**, so all four endpoints can be exercised many times:

| Button | Price | Expected result |
| --- | --- | --- |
| Stellar RWA & Stablecoin Brief | 1.0 XLM | PAID on-chain, endpoint returns 200 |
| Counterparty & Asset Risk Score | 1.5 XLM | PAID on-chain, endpoint returns 200 |
| Institutional Whale Feed | 3.0 XLM | BLOCKED: ExceedsPerTxLimit |
| Unapproved Third-Party API | 0.5 XLM | BLOCKED: MerchantNotAllowed |
| Freeze / Resume Agent Wallet | n/a | Owner pauses; payments are BLOCKED: WalletPaused until resumed |
| Reset: Deploy Fresh Vault | n/a | Deploys a brand-new vault with a fresh balance and budget |

If automatic setup fails (for example, Testnet or Friendbot is down), the demo falls back to read-only mode against the documented proof deployment and shows the error; **Reset: Deploy Fresh Vault** retries.

### Terminal verifier

~~~bash
npm run demo:cli
~~~

Prints live on-chain state. If you have run the demo, it inspects your local vault; otherwise it inspects the documented proof deployment and verifies its payment receipts. If a local agent key is available it also runs two policy probes by simulation (rogue merchant, over per-tx cap), which submit nothing.

### Optional: deploy a new documented proof deployment

~~~bash
npm run deploy:testnet
~~~

Uses only the JS SDK. It creates a new vault and writes deployments/testnet.json (public data only) and throwaway keys to .orbitguard/proof-keys.json (gitignored). Judges do not need this.

### Tests

~~~bash
npm test               # TypeScript unit tests (node:test)
npm run typecheck      # TypeScript strict typecheck
npm run test:contract  # Soroban Rust unit tests (requires Rust/Cargo and the committed wasm/orbit_guard.wasm)
npm run test:all       # both suites
~~~

### Environment variables

See .env.example. None are required. Optional: PORT (default 4020), ORBITGUARD_READONLY=1 (skip automatic vault creation and view the proof deployment read-only), and OWNER_SECRET_KEY / AGENT_SECRET_KEY in .env.local to drive a specific existing vault.

## Live Stellar Testnet Proof Deployment (Protocol 30)

Built with soroban-sdk 30.1.0 and deployed with @stellar/stellar-sdk 17.5.0. Throwaway Friendbot-funded Testnet keys only.

- **Contract ID**: CBWSWTNO7PIBPH6Y7YSIKRRC4OBJPNAG74D7BFC3G3EZ7IOTW52YXRNS
  - Explorer: https://stellar.expert/explorer/testnet/contract/CBWSWTNO7PIBPH6Y7YSIKRRC4OBJPNAG74D7BFC3G3EZ7IOTW52YXRNS
  - Stellar Lab: https://lab.stellar.org/r/testnet/contract/CBWSWTNO7PIBPH6Y7YSIKRRC4OBJPNAG74D7BFC3G3EZ7IOTW52YXRNS
- **WASM Hash**: d127a273398cc0c26449f9db5bfcc3fb89fbb936c2fc2a2fad814857f80ed6dd (same bytes as the committed wasm/orbit_guard.wasm)
- **Token SAC (Testnet native XLM)**: CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC
- **Policy**: max_per_tx 2.5 XLM, daily_limit 5 XLM, 24h window, 10 XLM deposited.

| Step | Description | Transaction Hash |
| --- | --- | --- |
| Upload WASM | Upload orbit_guard.wasm | [85ef6954...d5b8d3](https://stellar.expert/explorer/testnet/tx/85ef695430adff57961c6a7c0059a87affba16eda2c6c306c95f9ecce6d5b8d3) |
| Deploy + constructor | Deploy and set policy atomically (owner, agent, token, limits) | [ac69260e...f7918b](https://stellar.expert/explorer/testnet/tx/ac69260e69a4091275d715bda1df5555b2721887757800b05f386add29f7918b) |
| Owner Deposit | Deposit 10 XLM into the vault | [b986fae4...5aa96d](https://stellar.expert/explorer/testnet/tx/b986fae435f9674d90835bdaad4e158701c5ffe10e629b7037ff88833d5aa96d) |
| Allowlist Merchant | Approve the demo merchant | [8a728c31...d6ecb5b](https://stellar.expert/explorer/testnet/tx/8a728c31f4ff805549848d0146284550f165cd6da11a469c4214965c9d6ecb5b) |
| Agent Payment #1 | HTTP 402 payment of 1.0 XLM for /api/v1/market-brief | [e0a06def...4d73a0](https://stellar.expert/explorer/testnet/tx/e0a06def7738c78080413d574176e7b43a1c6199a90bac25a7863f6b9e4d73a0) |
| Agent Payment #2 | HTTP 402 payment of 1.5 XLM for /api/v1/risk-score | [b3284c44...6980c0](https://stellar.expert/explorer/testnet/tx/b3284c4498d37f2f5e1b14fc97f5285110efc0adcaf6478a351d08ebc66980c0) |

Policy rejections (rogue merchant, over per-tx cap) were confirmed by simulation against this contract; simulations are not submitted, so they have no transaction hash.

An earlier deployment, CBOGXQGPPD7XFNTWZKOOFHZZYZMCBW4UCG6YZ6EA5R7CSEWCKLPQMETW, used a separate initialize call and is superseded by the constructor-based contract above.

Public deployment metadata (no secrets) is in deployments/testnet.json.

## Security Review Notes

Reviewed and covered by tests in contracts/orbit_guard/src/test.rs (21 tests):

- **Front-running setup**: fixed by moving setup into __constructor, which runs in the deployment transaction. The constructor requires the owner's authorization, so a deployer cannot name someone else as owner without their signature (tested on the real WASM deploy path).
- **Authorization**: every owner function (deposit, withdraw, update_limits, set_agent, set_merchant, set_paused) calls owner.require_auth(); pay_402 calls agent.require_auth(); fund requires the funder's authorization. Tests confirm the agent key cannot pause, withdraw, change merchants or change limits, and that pay_402 fails without the agent's signature. After set_agent, the old agent can no longer pay.
- **Amounts**: deposit, withdraw, fund and pay_402 reject zero and negative amounts (InvalidAmount).
- **Overflow**: window spend, lifetime spend and payment counters use checked arithmetic and return Overflow instead of wrapping. Release builds also enable overflow-checks.
- **Policy validation**: limits must be positive, max_per_tx cannot exceed daily_limit, and the window must be between 1 second and 30 days.
- **Storage bounds**: resource strings are limited to 256 bytes and the merchant allowlist to 64 entries.
- **TTL**: instance TTL is extended on every call that loads the policy, including read-only views. Receipts are persistent and extended to about 120 days on write. If a receipt is archived later, Soroban restores archived persistent entries automatically when they are accessed, and an archived entry still exists, so expiry cannot be used to replay a challenge. If the whole contract instance is archived after long inactivity, it must be restored before use; funds are not lost.
- **Fund safety**: funds leave the vault only to the owner (withdraw) or to allowlisted merchants (pay_402).

## Contract Error Codes

| Code | Name | Meaning |
| --- | --- | --- |
| #3 | InvalidAmount | Amount is zero or negative |
| #4 | InvalidPolicy | Invalid limits or window |
| #5 | WalletPaused | Owner activated the emergency kill switch |
| #6 | MerchantNotAllowed | Merchant is not on the owner-approved allowlist |
| #7 | ExceedsPerTxLimit | Payment exceeds max_per_tx |
| #8 | ExceedsDailyLimit | Payment exceeds the remaining budget in the current window |
| #9 | ChallengeAlreadyPaid | Duplicate challenge_id replay blocked |
| #10 | InsufficientVaultBalance | Vault balance is lower than the requested amount |
| #11 | WrongToken | Token does not match the vault's configured SEP-41 token |
| #12 | ResourceTooLong | Resource path longer than 256 bytes |
| #13 | TooManyMerchants | Allowlist already has 64 merchants |
| #14 | Overflow | Arithmetic overflow rejected |

## Honest Notes on What Is Unfinished / Scoped Out

- **Single token per vault**: each OrbitGuard instance enforces limits in one SEP-41 token (set in the constructor, e.g. XLM SAC or USDC SAC). Multi-token USD-normalized budgets using an oracle price guard are not implemented.
- **Single delegated agent key**: one active agent address, rotatable by the owner via set_agent. Per-agent sub-budgets and CAP-71 delegated signers / passkeys are future work. The agent is a classic account key, not a smart-account signer.
- **HTTP 402 transport**: the demo server implements an HTTP 402 challenge plus on-chain OrbitGuard payment verification flow inspired by x402/MPP. It does not use the official @x402 or @stellar/mpp SDKs, payment-channel sessions, or a facilitator.
- **Demo data**: the paid endpoint responses (market brief, risk score) are static sample payloads; the payment, policy checks and receipts are real Testnet transactions.
- **Challenge store**: pending challenges are kept in memory and are single-use at the HTTP layer; the challenge is re-checked and consumed synchronously right before the paid response, so concurrent requests with the same challengeId cannot both succeed. On-chain replay protection is permanent per challenge_id.
- **Local demo keys**: the demo server holds throwaway Testnet keys for your local vault in .orbitguard/ (gitignored) and signs on your behalf. A production owner would sign with their own wallet.
- **Testnet only / unaudited**: built and tested only on Stellar Testnet.

## License

MIT. See LICENSE.
