import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  Address,
  Keypair,
  Operation,
  TransactionBuilder,
  nativeToScVal,
  rpc,
  scValToNative,
  xdr,
} from "@stellar/stellar-sdk";
import { fundWithFriendbot, OrbitGuardClient, parseContractError } from "./stellar.js";

export const TESTNET_RPC_URL = "https://soroban-testnet.stellar.org";
export const TESTNET_PASSPHRASE = "Test SDF Network ; September 2015";
export const NATIVE_XLM_SAC_TESTNET = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";

/** Judge-friendly demo defaults: every endpoint can be exercised many times. */
export const DEMO_POLICY = {
  maxPerTx: 25_000_000n, // 2.5 XLM (whale-data at 3.0 XLM is still blocked)
  dailyLimit: 1_000_000_000n, // 100 XLM per 24h window
  windowSecs: 86_400,
  deposit: 500_000_000n, // 50 XLM in the vault
};

export interface DeployStep {
  label: string;
  txHash: string;
  challengeId?: string;
  resource?: string;
  amountStroops?: string;
  outcome: string;
}

export interface LocalVault {
  network: "testnet";
  rpcUrl: string;
  networkPassphrase: string;
  contractId: string;
  wasmHash: string;
  wasmSource: "uploaded-hash" | "committed-wasm-upload";
  tokenContractId: string;
  deployTxHash: string;
  uploadTxHash?: string;
  ownerPublicKey: string;
  agentPublicKey: string;
  merchantPublicKey: string;
  rogueMerchantPublicKey: string;
  ownerSecretKey: string;
  agentSecretKey: string;
  createdAt: string;
  steps: DeployStep[];
}

export interface ProofDeployment extends Omit<LocalVault, "ownerSecretKey" | "agentSecretKey" | "network"> {
  network: string;
  tokenSymbol: string;
  tokenDecimals: number;
  deployedAt: string;
  proofTransactions: DeployStep[];
  policy: { maxPerTxStroops: string; dailyLimitStroops: string; windowSecs: number; depositStroops: string };
  note?: string;
  superseded?: Record<string, unknown>;
}

type SubmitResult = { txHash: string; returnValue: unknown };

export class DeployError extends Error {}

async function submitHostOp(
  server: rpc.Server,
  signer: Keypair,
  op: xdr.Operation,
  passphrase = TESTNET_PASSPHRASE,
): Promise<SubmitResult> {
  const account = await server.getAccount(signer.publicKey());
  const tx = new TransactionBuilder(account, { fee: "1000000", networkPassphrase: passphrase })
    .addOperation(op)
    .setTimeout(90)
    .build();
  const sim = await server.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(sim)) {
    throw new DeployError(sim.error);
  }
  const prepared = rpc.assembleTransaction(tx, sim).build();
  prepared.sign(signer);
  const sent = await server.sendTransaction(prepared);
  if (sent.status === "ERROR") {
    throw new DeployError(JSON.stringify(sent.errorResult ?? sent));
  }
  for (let i = 0; i < 40; i++) {
    await new Promise((r) => setTimeout(r, 1500));
    const got = await server.getTransaction(sent.hash);
    if (got.status === rpc.Api.GetTransactionStatus.SUCCESS) {
      return { txHash: sent.hash, returnValue: got.returnValue ? scValToNative(got.returnValue) : null };
    }
    if (got.status === rpc.Api.GetTransactionStatus.FAILED) {
      throw new DeployError("Transaction failed on-chain: " + sent.hash);
    }
  }
  throw new DeployError("Timed out waiting for " + sent.hash);
}

export async function wasmExistsOnChain(server: rpc.Server, wasmHashHex: string): Promise<boolean> {
  try {
    const wasm = await server.getContractWasmByHash(Buffer.from(wasmHashHex, "hex"));
    return Boolean(wasm && wasm.length > 0);
  } catch {
    return false;
  }
}

export function sha256Hex(buf: Buffer): string {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

/**
 * Creates a fresh Friendbot-funded Testnet vault using only the JS SDK.
 * Instantiates from the already-uploaded WASM hash; if that hash is not on
 * Testnet, uploads the committed prebuilt wasm/orbit_guard.wasm instead.
 * The constructor sets the policy atomically with deployment.
 */
export async function createTestnetVault(opts: {
  rootDir?: string;
  rpcUrl?: string;
  friendbotUrl?: string;
  proofWasmHash?: string;
  policy?: typeof DEMO_POLICY;
  log?: (msg: string) => void;
} = {}): Promise<LocalVault> {
  const rootDir = opts.rootDir ?? process.cwd();
  const rpcUrl = opts.rpcUrl ?? TESTNET_RPC_URL;
  const log = opts.log ?? (() => {});
  const policy = opts.policy ?? DEMO_POLICY;
  const server = new rpc.Server(rpcUrl);

  log("Generating throwaway Stellar Testnet keypairs...");
  const owner = Keypair.random();
  const agent = Keypair.random();
  const merchant = Keypair.random();
  const rogue = Keypair.random();

  log("Funding throwaway accounts with Testnet Friendbot...");
  await Promise.all(
    [owner, agent, merchant, rogue].map((kp) => fundWithFriendbot(kp.publicKey(), opts.friendbotUrl)),
  );

  let wasmHash = opts.proofWasmHash ?? "";
  let wasmSource: LocalVault["wasmSource"] = "uploaded-hash";
  let uploadTxHash: string | undefined;

  const committedWasmPath = path.join(rootDir, "wasm", "orbit_guard.wasm");
  if (!wasmHash || !(await wasmExistsOnChain(server, wasmHash))) {
    if (!fs.existsSync(committedWasmPath)) {
      throw new DeployError("Uploaded WASM hash unavailable and wasm/orbit_guard.wasm is missing");
    }
    const wasm = fs.readFileSync(committedWasmPath);
    const localHash = sha256Hex(wasm);
    if (await wasmExistsOnChain(server, localHash)) {
      wasmHash = localHash;
    } else {
      log("Uploading committed prebuilt wasm/orbit_guard.wasm...");
      const up = await submitHostOp(server, owner, Operation.uploadContractWasm({ wasm }));
      wasmHash = localHash;
      uploadTxHash = up.txHash;
    }
    wasmSource = "committed-wasm-upload";
  }

  log("Deploying OrbitGuard from WASM hash " + wasmHash + " (constructor sets policy)...");
  const deployOp = Operation.createCustomContract({
    address: new Address(owner.publicKey()),
    wasmHash: Buffer.from(wasmHash, "hex"),
    constructorArgs: [
      new Address(owner.publicKey()).toScVal(),
      new Address(agent.publicKey()).toScVal(),
      new Address(NATIVE_XLM_SAC_TESTNET).toScVal(),
      nativeToScVal(policy.maxPerTx, { type: "i128" }),
      nativeToScVal(policy.dailyLimit, { type: "i128" }),
      nativeToScVal(policy.windowSecs, { type: "u64" }),
    ],
  });
  const deployed = await submitHostOp(server, owner, deployOp);
  const contractId = String(deployed.returnValue);
  if (!/^C[A-Z2-7]{55}$/.test(contractId)) {
    throw new DeployError("Unexpected deploy return value: " + contractId);
  }

  const client = new OrbitGuardClient({
    rpcUrl,
    networkPassphrase: TESTNET_PASSPHRASE,
    contractId,
    readSourcePublicKey: owner.publicKey(),
  });

  const steps: DeployStep[] = [
    {
      label: "Deploy OrbitGuard (constructor sets owner, agent, token, limits)",
      txHash: deployed.txHash,
      outcome: "SUCCESS",
    },
  ];
  if (uploadTxHash) {
    steps.unshift({ label: "Upload orbit_guard.wasm", txHash: uploadTxHash, outcome: "SUCCESS" });
  }

  const onChainPolicy = await client.getPolicy();
  if (onChainPolicy.owner !== owner.publicKey() || onChainPolicy.agent !== agent.publicKey()) {
    throw new DeployError("Constructor policy mismatch after deployment");
  }

  log("Depositing " + Number(policy.deposit) / 1e7 + " XLM into the vault...");
  const dep = await client.deposit(owner, policy.deposit);
  if (!dep.ok) throw new DeployError("deposit failed: " + dep.message + " " + parseContractError(dep.rawError).errorCode);
  steps.push({ label: "Owner Deposit", txHash: dep.txHash, amountStroops: policy.deposit.toString(), outcome: "SUCCESS" });

  log("Allowlisting the demo merchant...");
  const mer = await client.setMerchant(owner, merchant.publicKey(), true);
  if (!mer.ok) throw new DeployError("set_merchant failed: " + mer.message);
  steps.push({ label: "Approve Merchant on Allowlist", txHash: mer.txHash, outcome: "SUCCESS" });

  return {
    network: "testnet",
    rpcUrl,
    networkPassphrase: TESTNET_PASSPHRASE,
    contractId,
    wasmHash,
    wasmSource,
    tokenContractId: NATIVE_XLM_SAC_TESTNET,
    deployTxHash: deployed.txHash,
    uploadTxHash,
    ownerPublicKey: owner.publicKey(),
    agentPublicKey: agent.publicKey(),
    merchantPublicKey: merchant.publicKey(),
    rogueMerchantPublicKey: rogue.publicKey(),
    ownerSecretKey: owner.secret(),
    agentSecretKey: agent.secret(),
    createdAt: new Date().toISOString(),
    steps,
  };
}

export function localVaultPath(rootDir = process.cwd()): string {
  return path.join(rootDir, ".orbitguard", "local-vault.json");
}

export function saveLocalVault(vault: LocalVault, rootDir = process.cwd()): void {
  const p = localVaultPath(rootDir);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, JSON.stringify(vault, null, 2) + "\n", { mode: 0o600 });
}

export function loadLocalVault(rootDir = process.cwd()): LocalVault | null {
  const p = localVaultPath(rootDir);
  if (!fs.existsSync(p)) return null;
  try {
    const v = JSON.parse(fs.readFileSync(p, "utf8")) as LocalVault;
    if (!v.contractId || !v.ownerSecretKey || !v.agentSecretKey) return null;
    return v;
  } catch {
    return null;
  }
}
