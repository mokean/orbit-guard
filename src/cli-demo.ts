import { Keypair } from "@stellar/stellar-sdk";
import { formatXlm, loadConfig } from "./config.js";
import { loadLocalVault } from "./deploy.js";
import { create402Challenge } from "./protocol402.js";
import { OrbitGuardClient } from "./stellar.js";

async function main() {
  const config = loadConfig();
  const local = loadLocalVault();
  const proof = config.deployment;

  const contractId = local?.contractId ?? proof?.contractId ?? config.contractId;
  if (!contractId) {
    console.error("No contract ID found.");
    process.exit(1);
  }
  const agentSecret = local?.agentSecretKey ?? config.agentSecretKey;
  const merchant = local?.merchantPublicKey ?? proof?.merchantPublicKey ?? config.merchantPublicKey;
  const rogueMerchant = local?.rogueMerchantPublicKey ?? proof?.rogueMerchantPublicKey ?? config.rogueMerchantPublicKey;
  const token = local?.tokenContractId ?? proof?.tokenContractId ?? config.tokenContractId;

  console.log("=== OrbitGuard Stellar Testnet Live Verifier ===");
  console.log("Target      :", local ? "your local vault (.orbitguard/local-vault.json)" : "documented proof deployment");
  console.log("Contract ID :", contractId);
  console.log("Explorer    : https://stellar.expert/explorer/testnet/contract/" + contractId);

  const client = new OrbitGuardClient({
    rpcUrl: config.rpcUrl,
    networkPassphrase: config.networkPassphrase,
    contractId,
    readSourcePublicKey: local?.ownerPublicKey ?? proof?.ownerPublicKey ?? undefined,
  });

  const snap = await client.getSnapshot();
  console.log("\n--- On-Chain Policy State ---");
  console.log("Owner            :", snap.policy.owner);
  console.log("Delegated Agent  :", snap.policy.agent);
  console.log("Token SAC        :", snap.policy.token);
  console.log("Vault Balance    :", formatXlm(snap.vaultBalance), "XLM");
  console.log("Per-Tx Cap       :", formatXlm(snap.policy.maxPerTx), "XLM");
  console.log("Window Limit     :", formatXlm(snap.policy.dailyLimit), "XLM (window:", snap.policy.windowSecs, "s)");
  console.log("Window Spent     :", formatXlm(snap.spendWindow.spent), "XLM (", snap.spendWindow.txCount, "txs)");
  console.log("Remaining Budget :", formatXlm(snap.remainingBudget), "XLM");
  console.log("Emergency Paused :", snap.policy.paused);
  console.log("Allowed Merchants:", snap.merchants.join(", ") || "(none)");
  console.log("Lifetime Totals  :", formatXlm(snap.totalSpent), "XLM across", snap.totalTxCount, "payments");

  if (!local && proof?.proofTransactions) {
    const receiptChecks = proof.proofTransactions.filter((t) => t.challengeId);
    if (receiptChecks.length > 0) {
      console.log("\n--- Verifying Proof Deployment Receipts ---");
      for (const p of receiptChecks) {
        const receipt = await client.getReceipt(p.challengeId!);
        if (!receipt) {
          console.log("  [FAIL] " + p.label + ": receipt not found for " + p.challengeId);
          process.exitCode = 1;
        } else {
          console.log("  [OK]   " + p.label + ": " + formatXlm(receipt.amount) + " XLM -> " + receipt.merchant.slice(0, 8) + "... (" + receipt.resource + ") | tx: " + p.txHash);
        }
      }
    }
  }

  if (agentSecret && rogueMerchant && merchant) {
    console.log("\n--- Live Policy Enforcement Probes (simulation, nothing submitted) ---");
    const agentKp = Keypair.fromSecret(agentSecret);
    const probe = async (label: string, m: string, amount: string, resource: string) => {
      const ch = create402Challenge({
        network: config.network,
        resource,
        merchant: m,
        tokenContractId: token,
        amountStroops: amount,
        description: label,
      });
      const r = await client.pay402(agentKp, {
        challengeIdHex: ch.challengeId,
        merchant: ch.merchant,
        token: ch.tokenContractId,
        amountStroops: ch.amountStroops,
        resource: ch.resource,
      });
      console.log("  " + label.padEnd(24) + ":", !r.ok ? "[BLOCKED: " + r.errorCode + "]" : "[UNEXPECTED PASS]");
      if (r.ok) process.exitCode = 1;
    };
    await probe("Rogue merchant", rogueMerchant, "5000000", "/api/v1/unapproved-vendor");
    const overCap = (snap.policy.maxPerTx + 5_000_000n).toString();
    await probe("Over per-tx cap", merchant, overCap, "/api/v1/whale-data");
  }

  if (proof && local) {
    console.log("\nDocumented proof deployment:", proof.contractId);
  }
}

main().catch((err) => {
  console.error("CLI demo failed:", err);
  process.exit(1);
});
