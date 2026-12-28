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

/**
 * A payment proof is only valid for the endpoint that issued the challenge.
 * Without this check, a proof paid for a cheaper endpoint could be redeemed
 * on a more expensive one.
 */
export function challengeMatchesRequestedResource(
  challenge: Payment402Challenge,
  requestedPath: string,
): boolean {
  return challenge.resource === requestedPath;
}

export interface InvokedContractCall {
  contractId: string; // C... strkey of the contract the operation invokes
  functionName: string;
}

export interface PaymentTxCheck {
  status: string; // "SUCCESS" | "FAILED" | "NOT_FOUND"
  returnValue: unknown;
  /**
   * Top-level contract invocations found in the transaction envelope
   * (one per InvokeHostFunction operation). Empty if the envelope could not
   * be decoded or contains no contract invocation.
   */
  invokedCalls: InvokedContractCall[];
}

function bytesToHex(v: unknown): string {
  if (v instanceof Uint8Array) return Buffer.from(v).toString("hex");
  if (typeof v === "string") return v.toLowerCase();
  return "";
}

function amountToBigInt(v: unknown): bigint | null {
  try {
    if (typeof v === "bigint") return v;
    if (typeof v === "number" && Number.isSafeInteger(v)) return BigInt(v);
    if (typeof v === "string" && /^-?\d+$/.test(v.trim())) return BigInt(v.trim());
  } catch {
    return null;
  }
  return null;
}

/**
 * Confirms that the transaction hash in X-Payment-Proof is a successful call
 * to pay_402 on THIS OrbitGuard contract (checked from the transaction
 * envelope, so another contract that returns a receipt-shaped value is
 * rejected), and that the returned receipt matches the challenge id,
 * resource, merchant, token and exact amount.
 */
export function verifyPaymentTransaction(
  tx: PaymentTxCheck | null,
  challenge: Payment402Challenge,
  expectedContractId: string,
): { ok: true } | { ok: false; reason: string } {
  if (!tx || tx.status === "NOT_FOUND") {
    return { ok: false, reason: "Payment transaction not found on Stellar" };
  }
  if (tx.status !== "SUCCESS") {
    return { ok: false, reason: "Payment transaction did not succeed" };
  }
  const calls = tx.invokedCalls ?? [];
  if (calls.length !== 1) {
    return { ok: false, reason: "Payment transaction does not invoke exactly one contract function" };
  }
  if (calls[0].contractId !== expectedContractId) {
    return { ok: false, reason: "Payment transaction invoked a different contract, not this OrbitGuard vault" };
  }
  if (calls[0].functionName !== "pay_402") {
    return { ok: false, reason: "Payment transaction did not call OrbitGuard.pay_402" };
  }
  const rv = tx.returnValue as Record<string, unknown> | null;
  if (!rv || typeof rv !== "object") {
    return { ok: false, reason: "Payment transaction has no OrbitGuard receipt return value" };
  }
  if (bytesToHex(rv.challenge_id) !== challenge.challengeId.toLowerCase()) {
    return { ok: false, reason: "Payment transaction is for a different challengeId" };
  }
  if (String(rv.resource ?? "") !== challenge.resource) {
    return { ok: false, reason: "Payment transaction resource does not match the challenge" };
  }
  if (String(rv.merchant ?? "") !== challenge.merchant) {
    return { ok: false, reason: "Payment transaction merchant does not match the challenge" };
  }
  if (String(rv.token ?? "") !== challenge.tokenContractId) {
    return { ok: false, reason: "Payment transaction token does not match the challenge" };
  }
  const paid = amountToBigInt(rv.amount);
  const required = amountToBigInt(challenge.amountStroops);
  if (paid === null || required === null || paid !== required) {
    return { ok: false, reason: "Payment transaction amount does not match the challenge" };
  }
  return { ok: true };
}

/**
 * Single-use guard for HTTP challenges. Must be called synchronously (no
 * await between this call and sending the paid response). Because JavaScript
 * runs synchronous code without interleaving, of several concurrent requests
 * carrying the same challengeId only the first one finds the challenge still
 * active and consumes it; the others are rejected.
 */
export function consumeActiveChallenge<T>(
  store: Map<string, T>,
  challengeId: string,
  expected: T,
): boolean {
  if (store.get(challengeId) !== expected) return false;
  store.delete(challengeId);
  return true;
}
