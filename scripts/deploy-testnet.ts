import fs from "node:fs";
import path from "node:path";
import { Keypair } from "@stellar/stellar-sdk";
import { create402Challenge } from "../src/protocol402.js";
import { createTestnetVault, sha256Hex, type DeployStep, type ProofDeployment } from "../src/deploy.js";
import { OrbitGuardClient } from "../src/stellar.js";

/**
 * Deploys the documented proof contract on Stellar Testnet (JS SDK only) and
 * records proof transactions in deployments/testnet.json. Throwaway keys only.
 */
async function main() {
  const rootDir = process.cwd();
  const wasmPath = path.join(rootDir, "wasm", "orbit_guard.wasm");
  const committedHash = sha256Hex(fs.readFileSync(wasmPath));

  const vault = await createTestnetVault({
    rootDir,
    log: (m) => console.log("  " + m),
    policy: {
      maxPerTx: 25_000_000n,
      dailyLimit: 50_000_000n,
      windowSecs: 86_400,
      deposit: 100_000_000n,
    },
  });
  console.log("Contract ID:", vault.contractId, "WASM:", vault.wasmHash, vault.wasmSource);

  const owner = Keypair.fromSecret(vault.ownerSecretKey);
  const agent = Keypair.fromSecret(vault.agentSecretKey);
  const client = new OrbitGuardClient({
    rpcUrl: vault.rpcUrl,
    networkPassphrase: vault.networkPassphrase,
    contractId: vault.contractId,
    readSourcePublicKey: vault.ownerPublicKey,
  });

  const proof: DeployStep[] = [...vault.steps];

  for (const [resource, amount, desc] of [
    ["/api/v1/market-brief", "10000000", "Stellar RWA & Stablecoin Brief"],
    ["/api/v1/risk-score", "15000000", "Counterparty & Asset Risk Score"],
  ] as const) {
    const ch = create402Challenge({
      network: "testnet",
      resource,
      merchant: vault.merchantPublicKey,
      tokenContractId: vault.tokenContractId,
      amountStroops: amount,
      description: desc,
    });
    const pay = await client.pay402(agent, {
      challengeIdHex: ch.challengeId,
      merchant: ch.merchant,
      token: ch.tokenContractId,
      amountStroops: ch.amountStroops,
      resource: ch.resource,
    });
    if (!pay.ok) throw new Error("pay_402 failed: " + pay.message);
    proof.push({
      label: "Agent HTTP 402 Payment (" + Number(amount) / 1e7 + " XLM)",
      txHash: pay.txHash,
      challengeId: ch.challengeId,
      resource,
      amountStroops: amount,
      outcome: "PAID_ON_CHAIN",
    });
  }

  // Policy rejections are simulated (no ledger change), so they have no tx hash.
  const rogueCh = create402Challenge({
    network: "testnet",
    resource: "/api/v1/unapproved-vendor",
    merchant: vault.rogueMerchantPublicKey,
    tokenContractId: vault.tokenContractId,
    amountStroops: "5000000",
    description: "Unapproved vendor",
  });
  const rogueBlock = await client.pay402(agent, {
    challengeIdHex: rogueCh.challengeId,
    merchant: rogueCh.merchant,
    token: rogueCh.tokenContractId,
    amountStroops: rogueCh.amountStroops,
    resource: rogueCh.resource,
  });
  if (rogueBlock.ok || rogueBlock.errorCode !== "MerchantNotAllowed") {
    throw new Error("Expected MerchantNotAllowed, got " + JSON.stringify(rogueBlock));
  }
  const capCh = create402Challenge({
    network: "testnet",
    resource: "/api/v1/whale-data",
    merchant: vault.merchantPublicKey,
    tokenContractId: vault.tokenContractId,
    amountStroops: "30000000",
    description: "Over per-tx cap",
  });
  const capBlock = await client.pay402(agent, {
    challengeIdHex: capCh.challengeId,
    merchant: capCh.merchant,
    token: capCh.tokenContractId,
    amountStroops: capCh.amountStroops,
    resource: capCh.resource,
  });
  if (capBlock.ok || capBlock.errorCode !== "ExceedsPerTxLimit") {
    throw new Error("Expected ExceedsPerTxLimit, got " + JSON.stringify(capBlock));
  }
  console.log("Policy rejections confirmed: MerchantNotAllowed, ExceedsPerTxLimit");

  const manifestPath = path.join(rootDir, "deployments", "testnet.json");
  const previous = fs.existsSync(manifestPath) ? JSON.parse(fs.readFileSync(manifestPath, "utf8")) : null;

  const manifest: ProofDeployment = {
    network: "testnet",
    rpcUrl: vault.rpcUrl,
    networkPassphrase: vault.networkPassphrase,
    contractId: vault.contractId,
    wasmHash: vault.wasmHash,
    wasmSource: vault.wasmSource,
    tokenContractId: vault.tokenContractId,
    tokenSymbol: "XLM",
    tokenDecimals: 7,
    deployTxHash: vault.deployTxHash,
    uploadTxHash: vault.uploadTxHash,
    ownerPublicKey: vault.ownerPublicKey,
    agentPublicKey: vault.agentPublicKey,
    merchantPublicKey: vault.merchantPublicKey,
    rogueMerchantPublicKey: vault.rogueMerchantPublicKey,
    deployedAt: new Date().toISOString(),
    createdAt: vault.createdAt,
    steps: vault.steps,
    policy: {
      maxPerTxStroops: "25000000",
      dailyLimitStroops: "50000000",
      windowSecs: 86400,
      depositStroops: "100000000",
    },
    proofTransactions: proof,
    note:
      "Proof deployment with constructor-based setup (deployment + initialization are atomic). " +
      "Committed wasm/orbit_guard.wasm sha256: " + committedHash + ". " +
      "Judges' fresh clones create their own vault automatically; this record is the documented proof.",
  };
  if (previous && previous.contractId !== vault.contractId) {
    manifest.superseded = {
      contractId: previous.contractId,
      wasmHash: previous.wasmHash,
      reason: "Earlier deployment used a separate initialize call, which could be front-run. Replaced by the constructor-based contract.",
    };
  }

  fs.mkdirSync(path.dirname(manifestPath), { recursive: true });
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n");

  // Keep throwaway proof keys locally only (gitignored).
  const keysDir = path.join(rootDir, ".orbitguard");
  fs.mkdirSync(keysDir, { recursive: true });
  fs.writeFileSync(
    path.join(keysDir, "proof-keys.json"),
    JSON.stringify({ ownerSecretKey: owner.secret(), agentSecretKey: agent.secret() }, null, 2) + "\n",
    { mode: 0o600 },
  );

  console.log("Wrote deployments/testnet.json");
  for (const p of proof) console.log("  - " + p.label + ": " + p.txHash);
}

main().catch((err) => {
  console.error("Proof deployment failed:", err);
  process.exit(1);
});
