# AGENTS.md: Quick Verification Guide for Judges

OrbitGuard is a policy-enforced Soroban vault for AI agent HTTP 402 payments on Stellar Testnet (Protocol 30).

## One-command demo (Node.js 22.12+ only)

~~~bash
npm install && npm run demo
~~~

Open http://localhost:4020. On a fresh clone the server automatically creates a Friendbot-funded Testnet vault with the JS SDK (about 20-40 seconds), so the demo is fully interactive without Rust or the Stellar CLI.

- Run Agent on "Stellar RWA & Stablecoin Brief" or "Counterparty & Asset Risk Score": PAID on-chain, HTTP 200.
- Run Agent on "Institutional Whale Feed": BLOCKED: ExceedsPerTxLimit.
- Run Agent on "Unapproved Third-Party API": BLOCKED: MerchantNotAllowed.
- Freeze Agent Wallet: payments are BLOCKED: WalletPaused until resumed.
- Reset: Deploy Fresh Vault: deploys a new vault with a fresh 50 XLM balance and 100 XLM window budget.

Local vault keys live in .orbitguard/local-vault.json (gitignored). Set ORBITGUARD_READONLY=1 to skip vault creation.

## Terminal verifier

~~~bash
npm run demo:cli
~~~

## Tests

~~~bash
npm run typecheck      # TypeScript strict typecheck
npm test               # TypeScript unit tests
npm run test:contract  # Rust Soroban unit tests (requires Rust/Cargo)
~~~

## Documented proof deployment

Contract CBWSWTNO7PIBPH6Y7YSIKRRC4OBJPNAG74D7BFC3G3EZ7IOTW52YXRNS on Stellar Testnet. See README.md and deployments/testnet.json.
