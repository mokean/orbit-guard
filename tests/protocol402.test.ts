import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { formatXlm } from "../src/config.js";
import {
  computeChallengeId,
  create402Challenge,
  encodeWwwAuthenticate,
  parsePaymentProof,
  verifyReceiptAgainstChallenge,
} from "../src/protocol402.js";
import { parseContractError } from "../src/stellar.js";

describe("HTTP 402 Protocol & Receipt Verification", () => {
  const merchant = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";
  const token = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";

  it("computes deterministic 32-byte hex challenge IDs", () => {
    const a = computeChallengeId({
      resource: "/api/v1/market-brief",
      merchant,
      tokenContractId: token,
      amountStroops: "10000000",
      nonce: "fixed-nonce-1",
    });
    const b = computeChallengeId({
      resource: "/api/v1/market-brief",
      merchant,
      tokenContractId: token,
      amountStroops: "10000000",
      nonce: "fixed-nonce-1",
    });
    const c = computeChallengeId({
      resource: "/api/v1/market-brief",
      merchant,
      tokenContractId: token,
      amountStroops: "10000000",
      nonce: "fixed-nonce-2",
    });
    assert.equal(a.length, 64);
    assert.equal(a, b);
    assert.notEqual(a, c);
  });

  it("encodes WWW-Authenticate header and parses X-Payment-Proof", () => {
    const ch = create402Challenge({
      network: "testnet",
      resource: "/api/v1/risk-score",
      merchant,
      tokenContractId: token,
      amountStroops: "15000000",
      description: "Risk score",
      nonce: "n1",
    });
    const hdr = encodeWwwAuthenticate(ch);
    assert.ok(hdr.includes('Payment scheme="stellar-orbitguard-402"'));
    assert.ok(hdr.includes(`challenge="${ch.challengeId}"`));
    assert.ok(hdr.includes('amount="15000000"'));

    const fakeTx = "a".repeat(64);
    const parsed = parsePaymentProof(`${fakeTx}:${ch.challengeId}`);
    assert.deepEqual(parsed, { txHash: fakeTx, challengeId: ch.challengeId });
    assert.equal(parsePaymentProof("malformed"), null);
    assert.equal(parsePaymentProof(undefined), null);
  });

  it("accepts matching on-chain receipt and rejects mismatches or expiry", () => {
    const ch = create402Challenge({
      network: "testnet",
      resource: "/api/v1/market-brief",
      merchant,
      tokenContractId: token,
      amountStroops: "10000000",
      description: "Brief",
      ttlSeconds: 300,
      nonce: "n2",
    });

    const goodReceipt = {
      challengeId: ch.challengeId,
      merchant,
      token,
      amount: 10_000_000n,
      paidAt: Math.floor(Date.now() / 1000),
      resource: "/api/v1/market-brief",
    };

    assert.deepEqual(verifyReceiptAgainstChallenge(ch, goodReceipt), { ok: true });
    assert.equal(verifyReceiptAgainstChallenge(ch, null).ok, false);
    assert.equal(
      verifyReceiptAgainstChallenge(ch, { ...goodReceipt, amount: 9_999_999n }).ok,
      false,
    );
    assert.equal(
      verifyReceiptAgainstChallenge(ch, { ...goodReceipt, merchant: "GBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB" }).ok,
      false,
    );
    assert.equal(
      verifyReceiptAgainstChallenge(ch, goodReceipt, ch.expiresAt + 1).ok,
      false,
    );
  });
});

describe("Soroban Contract Error Decoding & Formatting", () => {
  it("decodes OrbitGuardError codes from Soroban simulation errors", () => {
    const e6 = parseContractError("HostError: Error(Contract, #6)");
    assert.equal(e6.errorCode, "MerchantNotAllowed");
    assert.equal(e6.contractErrorNumber, 6);

    const e7 = parseContractError("HostError: Error(Contract, #7)");
    assert.equal(e7.errorCode, "ExceedsPerTxLimit");

    const e8 = parseContractError("HostError: Error(Contract, #8)");
    assert.equal(e8.errorCode, "ExceedsDailyLimit");

    const e5 = parseContractError("HostError: Error(Contract, #5)");
    assert.equal(e5.errorCode, "WalletPaused");
  });

  it("formats stroops into human-readable XLM", () => {
    assert.equal(formatXlm(10_000_000n), "1");
    assert.equal(formatXlm(25_000_000n), "2.5");
    assert.equal(formatXlm(500_000n), "0.05");
    assert.equal(formatXlm(0n), "0");
  });
});
