import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { Keypair } from "@stellar/stellar-sdk";
import { OrbitGuardAgent } from "./agent.js";
import { formatXlm, loadConfig } from "./config.js";
import {
  createTestnetVault,
  DEMO_POLICY,
  loadLocalVault,
  saveLocalVault,
  type DeployStep,
  type LocalVault,
} from "./deploy.js";
import {
  create402Challenge,
  encodeWwwAuthenticate,
  parsePaymentProof,
  verifyReceiptAgainstChallenge,
  challengeMatchesRequestedResource,
  verifyPaymentTransaction,
  consumeActiveChallenge,
  type Payment402Challenge,
} from "./protocol402.js";
import { OrbitGuardClient } from "./stellar.js";

export interface PaidEndpointSpec {
  path: string;
  title: string;
  description: string;
  amountStroops: string;
  usesRogueMerchant?: boolean;
  payload: () => Record<string, unknown>;
}

interface Runtime {
  mode: "interactive" | "readonly";
  contractId: string;
  client: OrbitGuardClient;
  agentKeypair: Keypair | null;
  ownerKeypair: Keypair | null;
  agent: OrbitGuardAgent | null;
  merchantPublicKey: string;
  rogueMerchantPublicKey: string;
  tokenContractId: string;
  localSteps: DeployStep[];
  setupError: string | null;
}

const rootDir = process.cwd();
const config = loadConfig(rootDir);
const proof = config.deployment;

const PAID_ENDPOINTS: PaidEndpointSpec[] = [
  {
    path: "/api/v1/market-brief",
    title: "Stellar RWA & Stablecoin Brief",
    description: "Approved merchant, 1.0 XLM (within the 2.5 XLM per-tx cap)",
    amountStroops: "10000000",
    payload: () => ({
      report: "Stellar Q4 2026 Network Snapshot",
      protocol: "Protocol 30 (Bell)",
      highlights: [
        "Tokenized RWAs on Stellar exceeded $5B across treasuries and funds",
        "Native agent payment rails (x402 & MPP) live on Soroban SAC",
        "Multi-oracle coverage active via Reflector, RedStone, Pyth, and Chainlink",
      ],
      generatedAt: new Date().toISOString(),
    }),
  },
  {
    path: "/api/v1/risk-score",
    title: "Counterparty & Asset Risk Score",
    description: "Approved merchant, 1.5 XLM (within the 2.5 XLM per-tx cap)",
    amountStroops: "15000000",
    payload: () => ({
      asset: "XLM / USDC (Testnet)",
      riskScore: 14,
      tier: "LOW",
      checks: { clawbackEnabled: false, authRequired: false, sorobanSacVerified: true },
      generatedAt: new Date().toISOString(),
    }),
  },
  {
    path: "/api/v1/whale-data",
    title: "Institutional Whale Feed (Over Per-Tx Cap)",
    description: "Approved merchant, 3.0 XLM (exceeds the 2.5 XLM per-tx cap, blocked on-chain)",
    amountStroops: "30000000",
    payload: () => ({ feed: "Whale Orderbook Feed", generatedAt: new Date().toISOString() }),
  },
  {
    path: "/api/v1/unapproved-vendor",
    title: "Unapproved Third-Party API (Rogue Merchant)",
    description: "Unapproved merchant, 0.5 XLM (not on allowlist, blocked on-chain)",
    amountStroops: "5000000",
    usesRogueMerchant: true,
    payload: () => ({ note: "Should never be unlocked while merchant is not allowlisted" }),
  },
];

function makeClient(contractId: string, readSource?: string): OrbitGuardClient {
  return new OrbitGuardClient({
    rpcUrl: config.rpcUrl,
    networkPassphrase: config.networkPassphrase,
    contractId,
    readSourcePublicKey: readSource || undefined,
  });
}

function runtimeFromLocal(v: LocalVault): Runtime {
  const client = makeClient(v.contractId, v.ownerPublicKey);
  const agentKeypair = Keypair.fromSecret(v.agentSecretKey);
  return {
    mode: "interactive",
    contractId: v.contractId,
    client,
    agentKeypair,
    ownerKeypair: Keypair.fromSecret(v.ownerSecretKey),
    agent: new OrbitGuardAgent(client, agentKeypair),
    merchantPublicKey: v.merchantPublicKey,
    rogueMerchantPublicKey: v.rogueMerchantPublicKey,
    tokenContractId: v.tokenContractId,
    localSteps: v.steps,
    setupError: null,
  };
}

function runtimeFromEnvKeys(): Runtime | null {
  if (!config.agentSecretKey || !config.ownerSecretKey || !config.contractId) return null;
  const client = makeClient(config.contractId, config.ownerPublicKey);
  const agentKeypair = Keypair.fromSecret(config.agentSecretKey);
  return {
    mode: "interactive",
    contractId: config.contractId,
    client,
    agentKeypair,
    ownerKeypair: Keypair.fromSecret(config.ownerSecretKey),
    agent: new OrbitGuardAgent(client, agentKeypair),
    merchantPublicKey: config.merchantPublicKey,
    rogueMerchantPublicKey: config.rogueMerchantPublicKey,
    tokenContractId: config.tokenContractId,
    localSteps: [],
    setupError: null,
  };
}

function runtimeReadOnly(setupError: string | null): Runtime {
  return {
    mode: "readonly",
    contractId: proof?.contractId ?? config.contractId,
    client: makeClient(proof?.contractId ?? config.contractId, proof?.ownerPublicKey),
    agentKeypair: null,
    ownerKeypair: null,
    agent: null,
    merchantPublicKey: proof?.merchantPublicKey ?? config.merchantPublicKey,
    rogueMerchantPublicKey: proof?.rogueMerchantPublicKey ?? config.rogueMerchantPublicKey,
    tokenContractId: proof?.tokenContractId ?? config.tokenContractId,
    localSteps: [],
    setupError,
  };
}

let runtime: Runtime;
let setupPromise: Promise<void> | null = null;
let resetInFlight = false;

async function localVaultUsable(v: LocalVault): Promise<boolean> {
  try {
    const c = makeClient(v.contractId, v.ownerPublicKey);
    const p = await c.getPolicy();
    return p.owner === v.ownerPublicKey;
  } catch {
    return false;
  }
}

async function setupRuntime(forceNew = false): Promise<void> {
  if (!forceNew) {
    const saved = loadLocalVault(rootDir);
    if (saved && (await localVaultUsable(saved))) {
      runtime = runtimeFromLocal(saved);
      console.log("Using saved local Testnet vault " + saved.contractId);
      return;
    }
    const fromEnv = runtimeFromEnvKeys();
    if (fromEnv) {
      runtime = fromEnv;
      console.log("Using keys from .env.local for contract " + fromEnv.contractId);
      return;
    }
    if (process.env.ORBITGUARD_READONLY === "1") {
      runtime = runtimeReadOnly(null);
      return;
    }
  }

  console.log("Creating a fresh Friendbot-funded Testnet vault with the JS SDK (no Rust or Stellar CLI needed)...");
  try {
    const vault = await createTestnetVault({
      rootDir,
      rpcUrl: config.rpcUrl,
      friendbotUrl: config.friendbotUrl,
      proofWasmHash: proof?.wasmHash,
      policy: DEMO_POLICY,
      log: (m) => console.log("  " + m),
    });
    saveLocalVault(vault, rootDir);
    runtime = runtimeFromLocal(vault);
    console.log("Local interactive vault ready: " + vault.contractId + " (wasm via " + vault.wasmSource + ")");
  } catch (err: any) {
    const msg = err?.message ?? String(err);
    console.error("Could not create a local Testnet vault: " + msg);
    runtime = runtimeReadOnly(msg);
  }
}

// Active HTTP 402 challenges issued by this merchant server
const activeChallenges = new Map<string, Payment402Challenge>();

function sendJson(res: http.ServerResponse, status: number, body: unknown, extraHeaders: Record<string, string> = {}): void {
  const payload = JSON.stringify(body, (_k, v) => (typeof v === "bigint" ? v.toString() : v), 2);
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", ...extraHeaders });
  res.end(payload);
}

async function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return {};
  return JSON.parse(raw) as Record<string, unknown>;
}

const indexHtmlPath = path.join(rootDir, "public", "index.html");

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url || "/", "http://localhost:" + config.port);
    const pathname = url.pathname;

    if (req.method === "GET" && (pathname === "/" || pathname === "/index.html")) {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(fs.readFileSync(indexHtmlPath, "utf8"));
      return;
    }

    if (req.method === "GET" && pathname === "/api/status") {
      if (setupPromise) await setupPromise;
      const rt = runtime;
      const snap = await rt.client.getSnapshot();
      sendJson(res, 200, {
        mode: rt.mode,
        setupError: rt.setupError,
        network: config.network,
        rpcUrl: config.rpcUrl,
        contractId: snap.contractId,
        explorerContractUrl: "https://stellar.expert/explorer/testnet/contract/" + snap.contractId,
        policy: {
          owner: snap.policy.owner,
          agent: snap.policy.agent,
          token: snap.policy.token,
          maxPerTxXlm: formatXlm(snap.policy.maxPerTx),
          dailyLimitXlm: formatXlm(snap.policy.dailyLimit),
          windowSecs: snap.policy.windowSecs,
          paused: snap.policy.paused,
        },
        spendWindow: {
          spentXlm: formatXlm(snap.spendWindow.spent),
          txCount: snap.spendWindow.txCount,
        },
        remainingBudgetXlm: formatXlm(snap.remainingBudget),
        vaultBalanceXlm: formatXlm(snap.vaultBalance),
        merchants: snap.merchants,
        rogueMerchantPublicKey: rt.rogueMerchantPublicKey,
        totalSpentXlm: formatXlm(snap.totalSpent),
        totalTxCount: snap.totalTxCount,
        localSigners: {
          agentConfigured: Boolean(rt.agentKeypair),
          ownerConfigured: Boolean(rt.ownerKeypair),
        },
        endpoints: PAID_ENDPOINTS.map((e) => ({
          path: e.path,
          title: e.title,
          description: e.description,
          amountXlm: formatXlm(e.amountStroops),
          usesRogueMerchant: Boolean(e.usesRogueMerchant),
        })),
        localVaultSteps: rt.localSteps,
        proofDeployment: proof
          ? {
              contractId: proof.contractId,
              wasmHash: proof.wasmHash,
              explorerContractUrl: "https://stellar.expert/explorer/testnet/contract/" + proof.contractId,
              proofTransactions: proof.proofTransactions ?? [],
            }
          : null,
      });
      return;
    }

    if (req.method === "GET" && pathname.startsWith("/api/receipt/")) {
      if (setupPromise) await setupPromise;
      const challengeId = pathname.slice("/api/receipt/".length).trim();
      if (!/^[0-9a-fA-F]{64}$/.test(challengeId)) {
        sendJson(res, 400, { error: "challengeId must be a 64-character hex string" });
        return;
      }
      const receipt = await runtime.client.getReceipt(challengeId);
      sendJson(res, 200, { found: Boolean(receipt), receipt });
      return;
    }

    if (req.method === "POST" && pathname === "/api/agent/call") {
      if (setupPromise) await setupPromise;
      const rt = runtime;
      if (!rt.agent) {
        sendJson(res, 400, { error: "No local agent key available. " + (rt.setupError ?? "") });
        return;
      }
      const body = await readJsonBody(req);
      const endpointPath = String(body.endpoint ?? "/api/v1/market-brief");
      const spec = PAID_ENDPOINTS.find((e) => e.path === endpointPath);
      if (!spec) {
        sendJson(res, 404, { error: "Unknown paid endpoint: " + endpointPath });
        return;
      }
      const trace = await rt.agent.fetchPaidEndpoint("http://127.0.0.1:" + config.port + spec.path);
      sendJson(res, 200, { trace });
      return;
    }

    if (req.method === "POST" && pathname === "/api/owner/pause") {
      if (setupPromise) await setupPromise;
      const rt = runtime;
      if (!rt.ownerKeypair) {
        sendJson(res, 400, { error: "No local owner key available. " + (rt.setupError ?? "") });
        return;
      }
      const body = await readJsonBody(req);
      const tx = await rt.client.setPaused(rt.ownerKeypair, Boolean(body.paused));
      sendJson(res, tx.ok ? 200 : 400, tx);
      return;
    }

    // Reset: deploy a brand-new local vault (fresh budget, fresh balance, unpaused).
    if (req.method === "POST" && pathname === "/api/vault/reset") {
      if (setupPromise) await setupPromise;
      if (resetInFlight) {
        sendJson(res, 409, { error: "A reset is already in progress" });
        return;
      }
      resetInFlight = true;
      try {
        const previous = runtime.contractId;
        await setupRuntime(true);
        if (runtime.mode !== "interactive") {
          sendJson(res, 500, { error: "Reset failed: " + (runtime.setupError ?? "unknown error") });
          return;
        }
        activeChallenges.clear();
        sendJson(res, 200, {
          reset: true,
          previousContractId: previous,
          contractId: runtime.contractId,
          steps: runtime.localSteps,
        });
      } finally {
        resetInFlight = false;
      }
      return;
    }

    const paidSpec = PAID_ENDPOINTS.find((e) => e.path === pathname);
    if (req.method === "GET" && paidSpec) {
      if (setupPromise) await setupPromise;
      const rt = runtime;
      const proofHeader = parsePaymentProof(req.headers["x-payment-proof"] as string | undefined);
      if (proofHeader) {
        const challenge = activeChallenges.get(proofHeader.challengeId);
        if (!challenge) {
          sendJson(res, 402, { error: "Unknown or already consumed challengeId" });
          return;
        }
        if (!challengeMatchesRequestedResource(challenge, paidSpec.path)) {
          sendJson(res, 402, {
            error: "Payment proof was issued for a different resource",
            issuedFor: challenge.resource,
            requested: paidSpec.path,
          });
          return;
        }
        const txCheck = await rt.client.getPaymentTransaction(proofHeader.txHash);
        const txVerify = verifyPaymentTransaction(txCheck, challenge, rt.contractId);
        if (!txVerify.ok) {
          sendJson(res, 402, { error: txVerify.reason, challenge });
          return;
        }
        const receipt = await rt.client.getReceipt(proofHeader.challengeId);
        const check = verifyReceiptAgainstChallenge(challenge, receipt);
        if (!check.ok) {
          sendJson(res, 402, { error: check.reason, challenge });
          return;
        }
        // Atomic re-check + consume: no await between here and the 200 response,
        // so a second concurrent request with the same challengeId cannot also pass.
        if (!consumeActiveChallenge(activeChallenges, proofHeader.challengeId, challenge)) {
          sendJson(res, 402, { error: "Unknown or already consumed challengeId" });
          return;
        }
        sendJson(res, 200, {
          paid: true,
          txHash: proofHeader.txHash,
          challengeId: proofHeader.challengeId,
          verifiedOnChain: true,
          receipt,
          data: paidSpec.payload(),
        });
        return;
      }

      const merchant = paidSpec.usesRogueMerchant ? rt.rogueMerchantPublicKey : rt.merchantPublicKey;
      const challenge = create402Challenge({
        network: config.network,
        resource: paidSpec.path,
        merchant,
        tokenContractId: rt.tokenContractId,
        amountStroops: paidSpec.amountStroops,
        description: paidSpec.description,
      });
      activeChallenges.set(challenge.challengeId, challenge);
      sendJson(
        res,
        402,
        { error: "Payment Required", protocol: "HTTP 402 (Stellar OrbitGuard)", challenge },
        { "WWW-Authenticate": encodeWwwAuthenticate(challenge) },
      );
      return;
    }

    sendJson(res, 404, { error: "Not found" });
  } catch (err: any) {
    console.error("Server error:", err);
    sendJson(res, 500, { error: err?.message ?? String(err) });
  }
});

setupPromise = setupRuntime(false).finally(() => {
    setupPromise = null;
    console.log("  Mode        : " + runtime.mode);
    console.log("  Contract ID : " + runtime.contractId);
    console.log("  Explorer    : https://stellar.expert/explorer/testnet/contract/" + runtime.contractId + "\n");
  });
server.listen(config.port, "127.0.0.1", () => {
  console.log("\nOrbitGuard Demo Server starting at http://localhost:" + config.port);
});
