/**
 * Sponsored-transaction service. Two steps:
 *
 *  1. prepare: the SERVER builds the instruction(s), compiles the message
 *     with our fee payer as fee payer, records an intent (hash of the exact
 *     message bytes) and returns the unsigned transaction.
 *  2. submit: the user's Privy wallet has signed it. We rate-limit, match
 *     the intent byte-for-byte, run the policy, check the PIN (for sends),
 *     add the risk signer (only after a fresh second factor), consume the
 *     intent atomically, add the fee payer signature and send.
 */
import { createHash, randomUUID } from "node:crypto";
import {
  appendTransactionMessageInstructions,
  compileTransaction,
  createNoopSigner,
  createTransactionMessage,
  getBase64EncodedWireTransaction,
  partiallySignTransaction,
  pipe,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  type Address,
  type Blockhash,
  type Instruction,
  type KeyPairSigner,
  type Transaction,
} from "@solana/kit";
import {
  getSetComputeUnitLimitInstruction,
  getSetComputeUnitPriceInstruction,
} from "@solana-program/compute-budget";
import { checkSponsoredTransaction, decodeWireTransaction, type PolicyContext, type SponsoredAction } from "./policy";
import type { IntentStore, PinStore, RateLimiter } from "./stores";
import { verifyPin } from "@/lib/security/pin";

/** Actions that move the user's money need the PIN. */
export const PIN_ACTIONS: ReadonlySet<SponsoredAction> = new Set(["create_order", "withdraw_bond"]);

export interface ChainPort {
  latestBlockhash(): Promise<{ blockhash: Blockhash; lastValidBlockHeight: bigint }>;
  /** Submit a fully signed transaction; resolves with its signature. */
  send(wireBase64: string): Promise<string>;
}

export interface SponsorDeps {
  chain: ChainPort;
  feePayer: KeyPairSigner;
  riskSigner?: KeyPairSigner;
  intents: IntentStore;
  rateLimit: RateLimiter;
  pins: PinStore;
  pinPepper: string;
  limits: Pick<PolicyContext, "maxComputeUnitLimit" | "maxComputeUnitPrice">;
  computeUnitLimit: number;
  computeUnitPrice: bigint;
  intentTtlSeconds: number;
  /** Per user, per minute. */
  submitsPerMinute: number;
  now?: () => Date;
}

export class SponsorError extends Error {
  constructor(
    readonly code:
      | "rate_limited"
      | "unknown_intent"
      | "policy"
      | "action_mismatch"
      | "pin_required"
      | "pin_wrong"
      | "pin_locked"
      | "pin_not_set"
      | "step_up_required"
      | "risk_signer_unavailable"
      | "already_used",
    message: string,
  ) {
    super(message);
  }
}

export const messageHash = (tx: Pick<Transaction, "messageBytes">) =>
  createHash("sha256").update(tx.messageBytes as unknown as Uint8Array).digest("hex");

export async function prepareSponsored(
  deps: SponsorDeps,
  req: {
    userId: string;
    action: SponsoredAction;
    instructions: Instruction[];
    needsRiskSigner?: boolean;
    ref?: string;
  },
): Promise<{ intentId: string; transaction: string; expiresAt: Date }> {
  const now = deps.now?.() ?? new Date();
  const { blockhash, lastValidBlockHeight } = await deps.chain.latestBlockhash();
  const message = pipe(
    createTransactionMessage({ version: 0 }),
    (m) => setTransactionMessageFeePayerSigner(createNoopSigner(deps.feePayer.address), m),
    (m) => setTransactionMessageLifetimeUsingBlockhash({ blockhash, lastValidBlockHeight }, m),
    (m) =>
      appendTransactionMessageInstructions(
        [
          getSetComputeUnitLimitInstruction({ units: deps.computeUnitLimit }),
          getSetComputeUnitPriceInstruction({ microLamports: deps.computeUnitPrice }),
          ...req.instructions,
        ],
        m,
      ),
  );
  const tx = compileTransaction(message);
  const intentId = randomUUID();
  const expiresAt = new Date(now.getTime() + deps.intentTtlSeconds * 1000);
  await deps.intents.create({
    id: intentId,
    userId: req.userId,
    action: req.action,
    messageHash: messageHash(tx),
    needsRiskSigner: !!req.needsRiskSigner,
    ref: req.ref,
    expiresAt,
  });
  return { intentId, transaction: getBase64EncodedWireTransaction(tx), expiresAt };
}

export async function submitSponsored(
  deps: SponsorDeps,
  req: {
    userId: string;
    wallet: Address;
    transaction: string;
    pin?: string;
    /** True only if the caller verified a fresh second factor for this request. */
    stepUpVerified?: boolean;
  },
): Promise<{ signature: string; action: SponsoredAction; ref?: string }> {
  const now = deps.now?.() ?? new Date();

  if (!(await deps.rateLimit.hit(`sponsor:${req.userId}`, deps.submitsPerMinute, 60))) {
    throw new SponsorError("rate_limited", "Too many requests. Try again in a minute.");
  }

  let decoded: Transaction;
  try {
    decoded = decodeWireTransaction(req.transaction);
  } catch {
    throw new SponsorError("policy", "undecodable transaction");
  }
  const intent = await deps.intents.find(req.userId, messageHash(decoded), now);
  if (!intent) throw new SponsorError("unknown_intent", "This request expired or was not issued by us.");

  const verdict = await checkSponsoredTransaction(req.transaction, {
    feePayer: deps.feePayer.address,
    user: req.wallet,
    riskSigner: intent.needsRiskSigner ? deps.riskSigner?.address : undefined,
    ...deps.limits,
  });
  if (!verdict.ok) throw new SponsorError("policy", verdict.reason);
  if (verdict.action !== intent.action) throw new SponsorError("action_mismatch", "action does not match the request");

  if (PIN_ACTIONS.has(verdict.action)) {
    if (!req.pin) throw new SponsorError("pin_required", "Enter your PIN.");
    const r = await verifyPin(deps.pins, req.userId, req.pin, deps.pinPepper, now);
    if (r === "wrong") throw new SponsorError("pin_wrong", "Wrong PIN.");
    if (r === "locked") throw new SponsorError("pin_locked", "Too many wrong PINs. Try again in 15 minutes.");
    if (r === "not_set") throw new SponsorError("pin_not_set", "Set a PIN first.");
  }

  const signers: KeyPairSigner[] = [deps.feePayer];
  if (intent.needsRiskSigner) {
    if (!req.stepUpVerified) throw new SponsorError("step_up_required", "Confirm with your second factor.");
    if (!deps.riskSigner) throw new SponsorError("risk_signer_unavailable", "High-value sends are unavailable.");
    signers.push(deps.riskSigner);
  }

  // Single use: only the first concurrent submit gets past this line.
  if (!(await deps.intents.consume(intent.id, now))) {
    throw new SponsorError("already_used", "This request was already submitted.");
  }

  const signed = await partiallySignTransaction(
    signers.map((s) => s.keyPair),
    verdict.transaction as Parameters<typeof partiallySignTransaction>[1],
  );
  const signature = await deps.chain.send(getBase64EncodedWireTransaction(signed));
  return { signature, action: verdict.action, ref: intent.ref };
}
