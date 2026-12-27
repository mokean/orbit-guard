import { Keypair } from "@stellar/stellar-sdk";
import type { Payment402Challenge } from "./protocol402.js";
import { OrbitGuardClient } from "./stellar.js";

export interface AgentCallTrace {
  endpoint: string;
  initialStatus: number;
  challenge: Payment402Challenge | null;
  onChainDecision: "PAID" | "BLOCKED" | "NOT_REQUIRED" | "ERROR";
  txHash?: string;
  ledger?: number;
  blockCode?: string;
  blockMessage?: string;
  finalStatus: number;
  data?: unknown;
  elapsedMs: number;
}

export class OrbitGuardAgent {
  constructor(
    private readonly client: OrbitGuardClient,
    private readonly agentKeypair: Keypair,
  ) {}

  async fetchPaidEndpoint(url: string): Promise<AgentCallTrace> {
    const start = Date.now();
    const res1 = await fetch(url);
    if (res1.status !== 402) {
      const data = await res1.json().catch(() => null);
      return {
        endpoint: url,
        initialStatus: res1.status,
        challenge: null,
        onChainDecision: "NOT_REQUIRED",
        finalStatus: res1.status,
        data,
        elapsedMs: Date.now() - start,
      };
    }

    const body1 = (await res1.json()) as { challenge: Payment402Challenge };
    const ch = body1.challenge;

    const tx = await this.client.pay402(this.agentKeypair, {
      challengeIdHex: ch.challengeId,
      merchant: ch.merchant,
      token: ch.tokenContractId,
      amountStroops: ch.amountStroops,
      resource: ch.resource,
    });

    if (!tx.ok) {
      return {
        endpoint: url,
        initialStatus: 402,
        challenge: ch,
        onChainDecision: "BLOCKED",
        blockCode: tx.errorCode,
        blockMessage: tx.message,
        finalStatus: 402,
        elapsedMs: Date.now() - start,
      };
    }

    const res2 = await fetch(url, {
      headers: {
        "X-Payment-Proof": `${tx.txHash}:${ch.challengeId}`,
      },
    });
    const data2 = await res2.json().catch(() => null);

    return {
      endpoint: url,
      initialStatus: 402,
      challenge: ch,
      onChainDecision: "PAID",
      txHash: tx.txHash,
      ledger: tx.ledger,
      finalStatus: res2.status,
      data: data2,
      elapsedMs: Date.now() - start,
    };
  }
}
