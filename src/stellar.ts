import {
  Address,
  Contract,
  Keypair,
  TransactionBuilder,
  nativeToScVal,
  rpc,
  scValToNative,
  xdr,
} from "@stellar/stellar-sdk";
import type { OnChainReceipt } from "./protocol402.js";

export const ORBIT_GUARD_ERRORS: Record<number, { code: string; message: string }> = {
  1: { code: "AlreadyInitialized", message: "Contract is already initialized" },
  2: { code: "NotInitialized", message: "Contract has not been initialized" },
  3: { code: "InvalidAmount", message: "Payment amount must be greater than zero" },
  4: { code: "InvalidPolicy", message: "Invalid spending policy parameters" },
  5: { code: "WalletPaused", message: "BLOCKED BY POLICY: Emergency kill switch is active (wallet paused)" },
  6: { code: "MerchantNotAllowed", message: "BLOCKED BY POLICY: Merchant is not on the owner-approved allowlist" },
  7: { code: "ExceedsPerTxLimit", message: "BLOCKED BY POLICY: Payment exceeds per-transaction cap" },
  8: { code: "ExceedsDailyLimit", message: "BLOCKED BY POLICY: Payment exceeds remaining 24h daily budget" },
  9: { code: "ChallengeAlreadyPaid", message: "BLOCKED BY POLICY: Challenge ID already paid (replay prevented)" },
  10: { code: "InsufficientVaultBalance", message: "BLOCKED BY POLICY: Insufficient token balance in OrbitGuard vault" },
  11: { code: "WrongToken", message: "BLOCKED BY POLICY: Token does not match vault policy token" },
  12: { code: "ResourceTooLong", message: "BLOCKED: Resource path exceeds 256 bytes" },
  13: { code: "TooManyMerchants", message: "Merchant allowlist is full (max 64)" },
  14: { code: "Overflow", message: "Arithmetic overflow rejected" },
};

export interface PolicyView {
  owner: string;
  agent: string;
  token: string;
  maxPerTx: bigint;
  dailyLimit: bigint;
  windowSecs: number;
  paused: boolean;
}

export interface SpendWindowView {
  windowId: number;
  spent: bigint;
  txCount: number;
}

export interface VaultSnapshot {
  contractId: string;
  policy: PolicyView;
  spendWindow: SpendWindowView;
  remainingBudget: bigint;
  vaultBalance: bigint;
  merchants: string[];
  totalSpent: bigint;
  totalTxCount: number;
}

export interface TxResult {
  ok: true;
  txHash: string;
  ledger: number;
  returnValue: unknown;
}

export interface TxErrorResult {
  ok: false;
  errorCode: string;
  contractErrorNumber?: number;
  message: string;
  rawError: string;
}

export function parseContractError(raw: string): {
  errorCode: string;
  contractErrorNumber?: number;
  message: string;
} {
  const match = raw.match(/Error\(Contract,\s*#(\d+)\)/);
  if (match) {
    const num = Number(match[1]);
    const info = ORBIT_GUARD_ERRORS[num];
    if (info) {
      return { errorCode: info.code, contractErrorNumber: num, message: info.message };
    }
    return { errorCode: `ContractError_${num}`, contractErrorNumber: num, message: `Contract rejected with error #${num}` };
  }
  return { errorCode: "SimulationOrRpcError", message: raw };
}

export function hexToBytes32ScVal(hex: string): xdr.ScVal {
  const clean = hex.replace(/^0x/, "");
  const buf = Buffer.from(clean, "hex");
  if (buf.length !== 32) {
    throw new Error(`Expected 32-byte hex string, got ${buf.length} bytes`);
  }
  return xdr.ScVal.scvBytes(buf);
}

export async function fundWithFriendbot(publicKey: string, friendbotUrl = "https://friendbot.stellar.org"): Promise<void> {
  const res = await fetch(`${friendbotUrl}?addr=${encodeURIComponent(publicKey)}`);
  if (!res.ok) {
    const text = await res.text();
    if (!text.includes("createAccountAlreadyExist")) {
      throw new Error(`Friendbot failed (${res.status}): ${text.slice(0, 200)}`);
    }
  }
}

export class OrbitGuardClient {
  public readonly server: rpc.Server;
  public readonly contract: Contract;
  public readonly contractId: string;
  public readonly networkPassphrase: string;
  private readonly readSourcePublicKey: string;

  constructor(opts: {
    rpcUrl: string;
    networkPassphrase: string;
    contractId: string;
    readSourcePublicKey?: string;
  }) {
    this.server = new rpc.Server(opts.rpcUrl);
    this.contractId = opts.contractId;
    this.contract = new Contract(opts.contractId);
    this.networkPassphrase = opts.networkPassphrase;
    this.readSourcePublicKey = opts.readSourcePublicKey || Keypair.random().publicKey();
  }

  private async simulateRead(method: string, args: xdr.ScVal[] = []): Promise<unknown> {
    const source = await this.server.getAccount(this.readSourcePublicKey).catch(() => ({
      accountId: () => this.readSourcePublicKey,
      sequenceNumber: () => "0",
      incrementSequenceNumber: () => {},
    }));

    const tx = new TransactionBuilder(source as any, {
      fee: "100",
      networkPassphrase: this.networkPassphrase,
    })
      .addOperation(this.contract.call(method, ...args))
      .setTimeout(30)
      .build();

    const sim = await this.server.simulateTransaction(tx);
    if (rpc.Api.isSimulationError(sim)) {
      throw new Error(sim.error);
    }
    if (!sim.result?.retval) {
      return null;
    }
    return scValToNative(sim.result.retval);
  }

  private async invokeWrite(
    signer: Keypair,
    method: string,
    args: xdr.ScVal[],
  ): Promise<TxResult | TxErrorResult> {
    try {
      const account = await this.server.getAccount(signer.publicKey());
      const tx = new TransactionBuilder(account, {
        fee: "100000",
        networkPassphrase: this.networkPassphrase,
      })
        .addOperation(this.contract.call(method, ...args))
        .setTimeout(60)
        .build();

      const sim = await this.server.simulateTransaction(tx);
      if (rpc.Api.isSimulationError(sim)) {
        const parsed = parseContractError(sim.error);
        return {
          ok: false,
          ...parsed,
          rawError: sim.error,
        };
      }

      const prepared = rpc.assembleTransaction(tx, sim).build();
      prepared.sign(signer);

      const sent = await this.server.sendTransaction(prepared);
      if (sent.status === "ERROR") {
        const raw = JSON.stringify(sent.errorResult ?? sent);
        return { ok: false, errorCode: "SendTransactionError", message: raw, rawError: raw };
      }

      // Poll until confirmed
      for (let i = 0; i < 30; i++) {
        await new Promise((r) => setTimeout(r, 1500));
        const got = await this.server.getTransaction(sent.hash);
        if (got.status === rpc.Api.GetTransactionStatus.SUCCESS) {
          const returnValue = got.returnValue ? scValToNative(got.returnValue) : null;
          return {
            ok: true,
            txHash: sent.hash,
            ledger: got.ledger,
            returnValue,
          };
        }
        if (got.status === rpc.Api.GetTransactionStatus.FAILED) {
          const raw = `Transaction failed on-chain: ${sent.hash}`;
          return { ok: false, errorCode: "TransactionFailed", message: raw, rawError: raw };
        }
      }

      return {
        ok: false,
        errorCode: "Timeout",
        message: `Timed out waiting for transaction ${sent.hash}`,
        rawError: sent.hash,
      };
    } catch (err: any) {
      const raw = err?.message ?? String(err);
      const parsed = parseContractError(raw);
      return { ok: false, ...parsed, rawError: raw };
    }
  }

  async getPolicy(): Promise<PolicyView> {
    const raw = (await this.simulateRead("get_policy")) as any;
    return {
      owner: String(raw.owner),
      agent: String(raw.agent),
      token: String(raw.token),
      maxPerTx: BigInt(raw.max_per_tx),
      dailyLimit: BigInt(raw.daily_limit),
      windowSecs: Number(raw.window_secs),
      paused: Boolean(raw.paused),
    };
  }

  async getSpendWindow(): Promise<SpendWindowView> {
    const raw = (await this.simulateRead("get_spend_window")) as any;
    return {
      windowId: Number(raw.window_id),
      spent: BigInt(raw.spent),
      txCount: Number(raw.tx_count),
    };
  }

  async getRemainingBudget(): Promise<bigint> {
    return BigInt((await this.simulateRead("get_remaining_budget")) as any);
  }

  async getVaultBalance(): Promise<bigint> {
    return BigInt((await this.simulateRead("get_vault_balance")) as any);
  }

  async getMerchants(): Promise<string[]> {
    const list = (await this.simulateRead("get_merchants")) as any[];
    return (list ?? []).map(String);
  }

  async getTotals(): Promise<{ totalSpent: bigint; totalTxCount: number }> {
    const tuple = (await this.simulateRead("get_totals")) as [any, any];
    return {
      totalSpent: BigInt(tuple[0]),
      totalTxCount: Number(tuple[1]),
    };
  }

  async getReceipt(challengeIdHex: string): Promise<OnChainReceipt | null> {
    const raw = (await this.simulateRead("get_receipt", [hexToBytes32ScVal(challengeIdHex)])) as any;
    if (!raw) return null;
    const cidBuf = Buffer.isBuffer(raw.challenge_id)
      ? raw.challenge_id
      : Buffer.from(raw.challenge_id as Uint8Array);
    return {
      challengeId: cidBuf.toString("hex"),
      merchant: String(raw.merchant),
      token: String(raw.token),
      amount: BigInt(raw.amount),
      paidAt: Number(raw.paid_at),
      resource: String(raw.resource),
    };
  }

  async getSnapshot(): Promise<VaultSnapshot> {
    const [policy, spendWindow, remainingBudget, vaultBalance, merchants, totals] = await Promise.all([
      this.getPolicy(),
      this.getSpendWindow(),
      this.getRemainingBudget(),
      this.getVaultBalance(),
      this.getMerchants(),
      this.getTotals(),
    ]);
    return {
      contractId: this.contractId,
      policy,
      spendWindow,
      remainingBudget,
      vaultBalance,
      merchants,
      totalSpent: totals.totalSpent,
      totalTxCount: totals.totalTxCount,
    };
  }

  async pay402(
    agentSigner: Keypair,
    params: {
      challengeIdHex: string;
      merchant: string;
      token: string;
      amountStroops: bigint | string;
      resource: string;
    },
  ): Promise<TxResult | TxErrorResult> {
    return this.invokeWrite(agentSigner, "pay_402", [
      hexToBytes32ScVal(params.challengeIdHex),
      new Address(params.merchant).toScVal(),
      new Address(params.token).toScVal(),
      nativeToScVal(BigInt(params.amountStroops), { type: "i128" }),
      nativeToScVal(params.resource, { type: "string" }),
    ]);
  }

  async deposit(ownerSigner: Keypair, amountStroops: bigint): Promise<TxResult | TxErrorResult> {
    return this.invokeWrite(ownerSigner, "deposit", [
      nativeToScVal(amountStroops, { type: "i128" }),
    ]);
  }

  async setPaused(ownerSigner: Keypair, paused: boolean): Promise<TxResult | TxErrorResult> {
    return this.invokeWrite(ownerSigner, "set_paused", [
      nativeToScVal(paused, { type: "bool" }),
    ]);
  }

  async setMerchant(ownerSigner: Keypair, merchant: string, allowed: boolean): Promise<TxResult | TxErrorResult> {
    return this.invokeWrite(ownerSigner, "set_merchant", [
      new Address(merchant).toScVal(),
      nativeToScVal(allowed, { type: "bool" }),
    ]);
  }

  async updateLimits(
    ownerSigner: Keypair,
    maxPerTx: bigint,
    dailyLimit: bigint,
    windowSecs: number,
  ): Promise<TxResult | TxErrorResult> {
    return this.invokeWrite(ownerSigner, "update_limits", [
      nativeToScVal(maxPerTx, { type: "i128" }),
      nativeToScVal(dailyLimit, { type: "i128" }),
      nativeToScVal(BigInt(windowSecs), { type: "u64" }),
    ]);
  }
}
