/**
 * Fee-payer policy: decides whether our fee payer may co-sign a transaction.
 *
 * This is defence in depth. The primary gate is that the server built the
 * exact message itself (see intents.ts); this check still decodes every
 * instruction so a bug elsewhere cannot make the fee payer sign something
 * that spends its SOL or acts as anything other than a rent/fee payer.
 */
import {
  getBase64Encoder,
  getCompiledTransactionMessageDecoder,
  getPublicKeyFromAddress,
  getTransactionDecoder,
  decompileTransactionMessage,
  verifySignature,
  type Address,
  type Instruction,
  type Transaction,
  type TransactionMessageBytes,
} from "@solana/kit";
import {
  COMPUTE_BUDGET_PROGRAM_ADDRESS,
  ComputeBudgetInstruction,
  identifyComputeBudgetInstruction,
  parseSetComputeUnitLimitInstruction,
  parseSetComputeUnitPriceInstruction,
} from "@solana-program/compute-budget";
import {
  REMIT_ESCROW_PROGRAM_ADDRESS,
  RemitEscrowInstruction,
  parseRemitEscrowInstruction,
  type ParsedRemitEscrowInstruction,
} from "@/generated/remit-escrow";

export type SponsoredAction =
  | "create_order"
  | "accept_order"
  | "mark_paid"
  | "confirm_receipt"
  | "dispute"
  | "register_agent"
  | "deposit_bond"
  | "withdraw_bond";

interface Rule {
  action: SponsoredAction;
  /** Account that must be the authenticated user (and a signer). */
  userSlot: string;
  /** The only accounts in which the fee payer may appear. */
  feePayerSlots: readonly string[];
}

/** Only user actions are sponsored. Admin/arbiter instructions and the
 * permissionless release/refund (run by our own job) are never co-signed. */
const RULES: Partial<Record<RemitEscrowInstruction, Rule>> = {
  [RemitEscrowInstruction.CreateOrder]: { action: "create_order", userSlot: "sender", feePayerSlots: ["feePayer"] },
  [RemitEscrowInstruction.AcceptOrder]: { action: "accept_order", userSlot: "agentAuthority", feePayerSlots: [] },
  [RemitEscrowInstruction.MarkPaid]: { action: "mark_paid", userSlot: "agentAuthority", feePayerSlots: [] },
  [RemitEscrowInstruction.ConfirmReceipt]: {
    action: "confirm_receipt",
    userSlot: "recipient",
    feePayerSlots: ["payer", "feePayer"],
  },
  [RemitEscrowInstruction.Dispute]: { action: "dispute", userSlot: "party", feePayerSlots: [] },
  [RemitEscrowInstruction.RegisterAgent]: { action: "register_agent", userSlot: "authority", feePayerSlots: ["feePayer"] },
  [RemitEscrowInstruction.DepositBond]: { action: "deposit_bond", userSlot: "authority", feePayerSlots: [] },
  [RemitEscrowInstruction.WithdrawBond]: { action: "withdraw_bond", userSlot: "authority", feePayerSlots: [] },
};

export interface PolicyContext {
  feePayer: Address;
  /** Wallet of the authenticated user making the request. */
  user: Address;
  /** Configured risk signer; may be an (unsigned) signer only on create_order. */
  riskSigner?: Address;
  maxComputeUnitLimit: number;
  /** Micro-lamports per compute unit. Caps what the fee payer can be charged. */
  maxComputeUnitPrice: bigint;
}

export type PolicyOk = {
  ok: true;
  action: SponsoredAction;
  instruction: ParsedRemitEscrowInstruction<string>;
  transaction: Transaction;
  /** Signers still missing (fee payer, and the risk signer if requested). */
  pendingSigners: Address[];
};
export type PolicyResult = PolicyOk | { ok: false; reason: string };

const fail = (reason: string): PolicyResult => ({ ok: false, reason });

export function decodeWireTransaction(base64: string): Transaction {
  return getTransactionDecoder().decode(getBase64Encoder().encode(base64)) as Transaction;
}

export async function checkSponsoredTransaction(base64: string, ctx: PolicyContext): Promise<PolicyResult> {
  let transaction: Transaction;
  try {
    transaction = decodeWireTransaction(base64);
  } catch {
    return fail("undecodable transaction");
  }

  const compiled = getCompiledTransactionMessageDecoder().decode(transaction.messageBytes);
  if ("addressTableLookups" in compiled && (compiled.addressTableLookups?.length ?? 0) > 0) {
    return fail("address lookup tables are not allowed");
  }
  if (compiled.staticAccounts[0] !== ctx.feePayer) return fail("fee payer is not ours");

  const message = decompileTransactionMessage(compiled);
  if (!("blockhash" in message.lifetimeConstraint)) return fail("durable nonces are not allowed");

  // ---- instructions: our program once, plus capped compute-budget settings
  let escrowIx: Instruction | undefined;
  const seenBudget = new Set<ComputeBudgetInstruction>();
  for (const ix of message.instructions) {
    if (ix.programAddress === REMIT_ESCROW_PROGRAM_ADDRESS) {
      if (escrowIx) return fail("only one escrow instruction per transaction");
      escrowIx = ix;
      continue;
    }
    if (ix.programAddress === COMPUTE_BUDGET_PROGRAM_ADDRESS) {
      const r = checkComputeBudget(ix, ctx, seenBudget);
      if (r) return fail(r);
      continue;
    }
    return fail(`program ${ix.programAddress} is not allowed`);
  }
  if (!escrowIx) return fail("no escrow instruction");

  let parsed: ParsedRemitEscrowInstruction<string>;
  try {
    parsed = parseRemitEscrowInstruction(escrowIx as Parameters<typeof parseRemitEscrowInstruction>[0]);
  } catch {
    return fail("unrecognised escrow instruction");
  }
  const rule = RULES[parsed.instructionType];
  if (!rule) return fail(`instruction ${RemitEscrowInstruction[parsed.instructionType]} is not sponsored`);

  // ---- accounts: no extras, user in its slot, fee payer only in payer slots
  const named = Object.entries(parsed.accounts as Record<string, { address: Address } | undefined>);
  const declared = named.length;
  if ((escrowIx.accounts?.length ?? 0) !== declared) return fail("unexpected extra accounts");

  const userMeta = (parsed.accounts as Record<string, { address: Address } | undefined>)[rule.userSlot];
  if (!userMeta || userMeta.address !== ctx.user) return fail(`${rule.userSlot} must be the signed-in user`);

  for (const [name, meta] of named) {
    if (meta?.address === ctx.feePayer && !rule.feePayerSlots.includes(name)) {
      return fail(`fee payer may not be used as ${name}`);
    }
  }

  // ---- signatures
  const allowedUnsigned = new Set<Address>([ctx.feePayer]);
  const riskMeta = (parsed.accounts as { riskSigner?: { address: Address } }).riskSigner;
  if (riskMeta) {
    if (rule.action !== "create_order" || !ctx.riskSigner || riskMeta.address !== ctx.riskSigner) {
      return fail("unexpected risk signer");
    }
    allowedUnsigned.add(ctx.riskSigner);
  }
  const signers = Object.keys(transaction.signatures) as Address[];
  if (!signers.includes(ctx.user)) return fail("user is not a signer");

  const pendingSigners: Address[] = [];
  for (const signer of signers) {
    const sig = transaction.signatures[signer];
    if (allowedUnsigned.has(signer)) {
      if (sig) return fail(`${signer === ctx.feePayer ? "fee payer" : "risk signer"} slot is pre-filled`);
      pendingSigners.push(signer);
      continue;
    }
    if (signer !== ctx.user) return fail("unknown signer");
    if (!sig) return fail("user has not signed");
    const ok = await verifySignature(
      await getPublicKeyFromAddress(signer),
      sig,
      transaction.messageBytes as TransactionMessageBytes,
    );
    if (!ok) return fail("invalid user signature");
  }

  return { ok: true, action: rule.action, instruction: parsed, transaction, pendingSigners };
}

function checkComputeBudget(
  ix: Instruction,
  ctx: PolicyContext,
  seen: Set<ComputeBudgetInstruction>,
): string | null {
  let kind: ComputeBudgetInstruction;
  try {
    kind = identifyComputeBudgetInstruction(ix as Parameters<typeof identifyComputeBudgetInstruction>[0]);
  } catch {
    return "unrecognised compute-budget instruction";
  }
  if (seen.has(kind)) return "duplicate compute-budget instruction";
  seen.add(kind);
  const data = ix as Parameters<typeof parseSetComputeUnitLimitInstruction>[0];
  if (kind === ComputeBudgetInstruction.SetComputeUnitLimit) {
    return parseSetComputeUnitLimitInstruction(data).data.units > ctx.maxComputeUnitLimit
      ? "compute unit limit too high"
      : null;
  }
  if (kind === ComputeBudgetInstruction.SetComputeUnitPrice) {
    return parseSetComputeUnitPriceInstruction(data).data.microLamports > ctx.maxComputeUnitPrice
      ? "compute unit price too high"
      : null;
  }
  return "compute-budget instruction not allowed";
}
