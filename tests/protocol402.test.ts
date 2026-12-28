import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { formatXlm } from "../src/config.js";
import {
  computeChallengeId,
  create402Challenge,
  encodeWwwAuthenticate,
  parsePaymentProof,
  verifyReceiptAgainstChallenge,
  challengeMatchesRequestedResource,
  verifyPaymentTransaction,
  consumeActiveChallenge,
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

describe("Payment proof binding (resource + transaction)", () => {
  const merchant = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";
  const token = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
  const vault = "CBWSWTNO7PIBPH6Y7YSIKRRC4OBJPNAG74D7BFC3G3EZ7IOTW52YXRNS";
  const otherVault = "CALNAQEQENUZWZ6HOY2WTUAJGE4VA2OKHOZCFBT6ZOCNTNAWAQOZTQBY";
  const brief = create402Challenge({
    network: "testnet",
    resource: "/api/v1/market-brief",
    merchant,
    tokenContractId: token,
    amountStroops: "10000000",
    description: "Brief",
    nonce: "bind-1",
  });
  const payCall = [{ contractId: vault, functionName: "pay_402" }];
  const receipt = (over: Record<string, unknown> = {}) => ({
    challenge_id: brief.challengeId,
    resource: brief.resource,
    merchant,
    token,
    amount: "10000000",
    ...over,
  });

  it("accepts a proof only on the endpoint that issued the challenge", () => {
    assert.equal(challengeMatchesRequestedResource(brief, "/api/v1/market-brief"), true);
    assert.equal(challengeMatchesRequestedResource(brief, "/api/v1/risk-score"), false);
  });

  it("rejects missing, failed, or unrelated payment transactions", () => {
    assert.equal(verifyPaymentTransaction(null, brief, vault).ok, false);
    assert.equal(verifyPaymentTransaction({ status: "NOT_FOUND", returnValue: null, invokedCalls: [] }, brief, vault).ok, false);
    assert.equal(verifyPaymentTransaction({ status: "FAILED", returnValue: null, invokedCalls: payCall }, brief, vault).ok, false);
    assert.equal(verifyPaymentTransaction({ status: "SUCCESS", returnValue: null, invokedCalls: payCall }, brief, vault).ok, false);
    const other = { status: "SUCCESS", returnValue: receipt({ challenge_id: "f".repeat(64) }), invokedCalls: payCall };
    assert.equal(verifyPaymentTransaction(other, brief, vault).ok, false);
  });

  it("accepts the successful pay_402 transaction for this challenge", () => {
    const good = { status: "SUCCESS", returnValue: receipt(), invokedCalls: payCall };
    assert.equal(verifyPaymentTransaction(good, brief, vault).ok, true);
    const bytes = {
      status: "SUCCESS",
      returnValue: receipt({ challenge_id: Uint8Array.from(Buffer.from(brief.challengeId, "hex")), amount: 10000000n }),
      invokedCalls: payCall,
    };
    assert.equal(verifyPaymentTransaction(bytes, brief, vault).ok, true);
    const wrongResource = { status: "SUCCESS", returnValue: receipt({ resource: "/api/v1/risk-score" }), invokedCalls: payCall };
    assert.equal(verifyPaymentTransaction(wrongResource, brief, vault).ok, false);
  });

  it("rejects a receipt-shaped result from a different contract or a different function", () => {
    const foreign = { status: "SUCCESS", returnValue: receipt(), invokedCalls: [{ contractId: otherVault, functionName: "pay_402" }] };
    const r1 = verifyPaymentTransaction(foreign, brief, vault);
    assert.equal(r1.ok, false);
    assert.match((r1 as { reason: string }).reason, /different contract/);

    const readBack = { status: "SUCCESS", returnValue: receipt(), invokedCalls: [{ contractId: vault, functionName: "get_receipt" }] };
    assert.equal(verifyPaymentTransaction(readBack, brief, vault).ok, false);

    const noInvocation = { status: "SUCCESS", returnValue: receipt(), invokedCalls: [] };
    assert.equal(verifyPaymentTransaction(noInvocation, brief, vault).ok, false);

    const bundled = {
      status: "SUCCESS",
      returnValue: receipt(),
      invokedCalls: [...payCall, { contractId: otherVault, functionName: "pay_402" }],
    };
    assert.equal(verifyPaymentTransaction(bundled, brief, vault).ok, false);
  });

  it("rejects a returned amount or token that does not match the challenge", () => {
    const under = { status: "SUCCESS", returnValue: receipt({ amount: "9999999" }), invokedCalls: payCall };
    const over = { status: "SUCCESS", returnValue: receipt({ amount: "15000000" }), invokedCalls: payCall };
    const missing = { status: "SUCCESS", returnValue: receipt({ amount: undefined }), invokedCalls: payCall };
    const wrongToken = { status: "SUCCESS", returnValue: receipt({ token: vault }), invokedCalls: payCall };
    for (const tx of [under, over, missing, wrongToken]) {
      assert.equal(verifyPaymentTransaction(tx, brief, vault).ok, false);
    }
  });

  it("lets only one of several concurrent redemptions consume a challenge", async () => {
    const store = new Map<string, typeof brief>([[brief.challengeId, brief]]);
    // Simulate requests that all looked up the challenge before any of them finished verifying.
    const seen = await Promise.all([1, 2, 3].map(async () => {
      const c = store.get(brief.challengeId);
      await new Promise((r) => setTimeout(r, 5));
      return c;
    }));
    const results = seen.map((c) => consumeActiveChallenge(store, brief.challengeId, c));
    assert.deepEqual(results, [true, false, false]);
    assert.equal(store.has(brief.challengeId), false);
    // A challenge cleared by a vault reset is not consumed either.
    const reset = new Map<string, typeof brief>();
    assert.equal(consumeActiveChallenge(reset, brief.challengeId, brief), false);
  });
});
