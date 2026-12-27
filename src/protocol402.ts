import crypto from "node:crypto";

export interface Payment402Challenge {
  scheme: "stellar-orbitguard-402";
  network: string;
  challengeId: string; // 64-char hex (32 bytes)
  resource: string;
  merchant: string;
  tokenContractId: string;
  amountStroops: string;
  expiresAt: number; // unix seconds
  description: string;
}

export interface OnChainReceipt {
  challengeId: string;
  merchant: string;
  token: string;
  amount: bigint;
  paidAt: number;
  resource: string;
}

export interface PaymentProofHeader {
  txHash: string;
  challengeId: string;
}

export function computeChallengeId(input: {
  resource: string;
  merchant: string;
  tokenContractId: string;
  amountStroops: string;
  nonce: string;
}): string {
  const payload = [
    "orbitguard:v1",
    input.resource,
    input.merchant,
    input.tokenContractId,
    input.amountStroops,
    input.nonce,
  ].join("|");
  return crypto.createHash("sha256").update(payload).digest("hex");
}

export function create402Challenge(params: {
  network: string;
  resource: string;
  merchant: string;
  tokenContractId: string;
  amountStroops: string;
  description: string;
  ttlSeconds?: number;
  nonce?: string;
}): Payment402Challenge {
  const nonce = params.nonce ?? crypto.randomBytes(16).toString("hex");
  const challengeId = computeChallengeId({
    resource: params.resource,
    merchant: params.merchant,
    tokenContractId: params.tokenContractId,
    amountStroops: params.amountStroops,
    nonce,
  });
  const expiresAt = Math.floor(Date.now() / 1000) + (params.ttlSeconds ?? 300);

  return {
    scheme: "stellar-orbitguard-402",
    network: params.network,
    challengeId,
    resource: params.resource,
    merchant: params.merchant,
    tokenContractId: params.tokenContractId,
    amountStroops: params.amountStroops,
    expiresAt,
    description: params.description,
  };
}

export function encodeWwwAuthenticate(ch: Payment402Challenge): string {
  return [
    `Payment scheme="${ch.scheme}"`,
    `network="${ch.network}"`,
    `challenge="${ch.challengeId}"`,
    `merchant="${ch.merchant}"`,
    `token="${ch.tokenContractId}"`,
    `amount="${ch.amountStroops}"`,
    `resource="${ch.resource}"`,
    `expires="${ch.expiresAt}"`,
  ].join(", ");
}

export function parsePaymentProof(headerValue: string | undefined): PaymentProofHeader | null {
  if (!headerValue) return null;
  const trimmed = headerValue.trim();
  const parts = trimmed.split(":");
  if (parts.length !== 2) return null;
  const [txHash, challengeId] = parts;
  if (!/^[0-9a-fA-F]{64}$/.test(txHash) || !/^[0-9a-fA-F]{64}$/.test(challengeId)) {
    return null;
  }
  return { txHash: txHash.toLowerCase(), challengeId: challengeId.toLowerCase() };
}

export function verifyReceiptAgainstChallenge(
  challenge: Payment402Challenge,
  receipt: OnChainReceipt | null,
  nowSec = Math.floor(Date.now() / 1000),
): { ok: true } | { ok: false; reason: string } {
  if (nowSec > challenge.expiresAt) {
    return { ok: false, reason: "Challenge expired" };
  }
  if (!receipt) {
    return { ok: false, reason: "No on-chain OrbitGuard receipt found for challengeId" };
  }
  if (receipt.challengeId.toLowerCase() !== challenge.challengeId.toLowerCase()) {
    return { ok: false, reason: "Receipt challengeId mismatch" };
  }
  if (receipt.merchant !== challenge.merchant) {
    return { ok: false, reason: "Receipt merchant mismatch" };
  }
  if (receipt.token !== challenge.tokenContractId) {
    return { ok: false, reason: "Receipt token mismatch" };
  }
  if (receipt.amount < BigInt(challenge.amountStroops)) {
    return { ok: false, reason: "Receipt amount below required challenge amount" };
  }
  if (receipt.resource !== challenge.resource) {
    return { ok: false, reason: "Receipt resource mismatch" };
  }
  return { ok: true };
}
