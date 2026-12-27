import fs from "node:fs";
import path from "node:path";

export interface DeploymentRecord {
  network: string;
  rpcUrl: string;
  networkPassphrase: string;
  contractId: string;
  wasmHash: string;
  wasmSource?: string;
  deployTxHash?: string;
  uploadTxHash?: string;
  tokenContractId: string;
  tokenSymbol: string;
  tokenDecimals: number;
  ownerPublicKey: string;
  agentPublicKey: string;
  merchantPublicKey: string;
  rogueMerchantPublicKey: string;
  deployedAt: string;
  proofTransactions: Array<{
    label: string;
    txHash: string;
    challengeId?: string;
    resource?: string;
    amountStroops?: string;
    outcome: string;
  }>;
}

export interface AppConfig {
  network: string;
  rpcUrl: string;
  networkPassphrase: string;
  friendbotUrl: string;
  contractId: string;
  tokenContractId: string;
  ownerPublicKey: string;
  agentPublicKey: string;
  merchantPublicKey: string;
  rogueMerchantPublicKey: string;
  ownerSecretKey: string;
  agentSecretKey: string;
  port: number;
  deployment: DeploymentRecord | null;
}

function parseEnvFile(filePath: string): Record<string, string> {
  if (!fs.existsSync(filePath)) return {};
  const out: Record<string, string> = {};
  const lines = fs.readFileSync(filePath, "utf8").split(/\r?\n/);
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    out[key] = val;
  }
  return out;
}

export function loadDeploymentRecord(rootDir = process.cwd()): DeploymentRecord | null {
  const filePath = path.join(rootDir, "deployments", "testnet.json");
  if (!fs.existsSync(filePath)) return null;
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8")) as DeploymentRecord;
  } catch {
    return null;
  }
}

export function loadConfig(rootDir = process.cwd()): AppConfig {
  const envFile = {
    ...parseEnvFile(path.join(rootDir, ".env")),
    ...parseEnvFile(path.join(rootDir, ".env.local")),
  };
  const get = (k: string, fallback = ""): string =>
    process.env[k] ?? envFile[k] ?? fallback;

  const deployment = loadDeploymentRecord(rootDir);

  return {
    network: get("STELLAR_NETWORK", deployment?.network ?? "testnet"),
    rpcUrl: get("STELLAR_RPC_URL", deployment?.rpcUrl ?? "https://soroban-testnet.stellar.org"),
    networkPassphrase: get(
      "STELLAR_NETWORK_PASSPHRASE",
      deployment?.networkPassphrase ?? "Test SDF Network ; September 2015",
    ),
    friendbotUrl: get("STELLAR_FRIENDBOT_URL", "https://friendbot.stellar.org"),
    contractId: get("ORBIT_GUARD_CONTRACT_ID", deployment?.contractId ?? ""),
    tokenContractId: get(
      "TOKEN_CONTRACT_ID",
      deployment?.tokenContractId ?? "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC",
    ),
    ownerPublicKey: get("OWNER_PUBLIC_KEY", deployment?.ownerPublicKey ?? ""),
    agentPublicKey: get("AGENT_PUBLIC_KEY", deployment?.agentPublicKey ?? ""),
    merchantPublicKey: get("MERCHANT_PUBLIC_KEY", deployment?.merchantPublicKey ?? ""),
    rogueMerchantPublicKey: get("ROGUE_MERCHANT_PUBLIC_KEY", deployment?.rogueMerchantPublicKey ?? ""),
    ownerSecretKey: get("OWNER_SECRET_KEY", ""),
    agentSecretKey: get("AGENT_SECRET_KEY", ""),
    port: Number(get("PORT", "4020")) || 4020,
    deployment,
  };
}

export function formatXlm(stroops: bigint | number | string): string {
  const v = typeof stroops === "bigint" ? stroops : BigInt(stroops);
  const whole = v / 10_000_000n;
  const frac = (v < 0n ? -v : v) % 10_000_000n;
  const fracStr = frac.toString().padStart(7, "0").replace(/0+$/, "");
  return fracStr ? `${whole}.${fracStr}` : `${whole}`;
}
