import { createHash } from "node:crypto";
import { address, type Address, type Instruction } from "@solana/kit";
import { fetchMaybeToken } from "@solana-program/token";
import { z } from "zod";
import { OrderState } from "@/generated/remit-escrow";
import { formatUsdc } from "@/lib/payments/quote";
import {
  ata,
  buildAccept,
  buildBond,
  buildConfirmReceipt,
  buildCreateOrder,
  buildDispute,
  buildMarkPaid,
  buildRegisterAgent,
  getConfig,
  getOrder,
} from "@/lib/escrow/chain";
import { sponsorDeps } from "@/lib/feepayer/runtime";
import { prepareSponsored } from "@/lib/feepayer/service";
import type { SponsoredAction } from "@/lib/feepayer/policy";
import { body, handle, HttpError, json } from "@/lib/server/http";
import { chain } from "@/lib/server/solana";
import { requireUser } from "@/lib/server/users";
import { supabaseAdmin } from "@/lib/supabase/server";

const Addr = z.string().min(32).max(44).transform((s) => address(s));
const Usdc = z
  .string()
  .regex(/^\d{1,9}(\.\d{1,6})?$/, "USDC amount like 10 or 2.5")
  .transform((s) => {
    const [w, f = ""] = s.split(".");
    return BigInt(w) * 1_000_000n + BigInt(f.padEnd(6, "0"));
  });

const Body = z.discriminatedUnion("action", [
  z.object({ action: z.literal("create_order"), quoteId: z.uuid() }),
  z.object({ action: z.literal("accept_order"), order: Addr }),
  z.object({ action: z.literal("mark_paid"), order: Addr, proofRef: z.string().trim().min(4).max(120) }),
  z.object({ action: z.literal("confirm_receipt"), order: Addr }),
  z.object({ action: z.literal("dispute"), order: Addr }),
  z.object({ action: z.literal("register_agent") }),
  z.object({ action: z.literal("deposit_bond"), amountUsdc: Usdc }),
  z.object({ action: z.literal("withdraw_bond"), amountUsdc: Usdc }),
]);

/** Build the exact transaction the user will sign. The fee payer co-signs it later only if unchanged. */
export const POST = handle(async (req) => {
  const user = await requireUser(req);
  const input = await body(req, Body);
  const { rpc } = chain();
  const deps = await sponsorDeps();
  const config = await getConfig(rpc);
  const feePayer = deps.feePayer.address;

  let ix: Instruction;
  let ref: string | undefined;
  let needsRiskSigner = false;
  const action: SponsoredAction = input.action;

  const loadOrder = async (order: Address) => {
    const o = await getOrder(rpc, order);
    if (!o) throw new HttpError(404, "order_not_found", "Order not found.");
    return o;
  };

  switch (input.action) {
    case "create_order": {
      const { data: q, error } = await supabaseAdmin()
        .from("transactions")
        .select("id,status,expires_at,usdc_amount,order_id,exchange_rate,recipients(wallet_address)")
        .eq("id", input.quoteId)
        .eq("sender_id", user.id)
        .maybeSingle<{
          id: string;
          status: string;
          expires_at: string;
          usdc_amount: number;
          order_id: number;
          exchange_rate: number;
          recipients: { wallet_address: string } | null;
        }>();
      if (error) throw error;
      if (!q) throw new HttpError(404, "quote_not_found", "Quote not found.");
      if (!["pending_confirm", "awaiting_stepup"].includes(q.status)) throw new HttpError(409, "quote_used", "This quote was already used.");
      if (new Date(q.expires_at) <= new Date()) throw new HttpError(409, "quote_expired", "This quote expired. Get a new one.");
      if (!q.recipients?.wallet_address) throw new HttpError(409, "recipient_wallet", "Recipient wallet missing.");
      const amount = BigInt(q.usdc_amount);
      // Escrow takes amount + fee from the sender's USDC account; say so plainly instead of failing on-chain.
      const total = amount + (amount * BigInt(config.feeBps)) / 10_000n;
      const balance = await fetchMaybeToken(rpc, await ata(user.wallet, config.mint));
      if (!balance.exists || balance.data.amount < total) {
        throw new HttpError(
          400,
          "insufficient_usdc",
          `Your wallet needs ${formatUsdc(total)} devnet USDC (it has ${formatUsdc(balance.exists ? balance.data.amount : 0n)}). Open "Test funds" on the home screen to get some.`,
        );
      }
      needsRiskSigner = amount > config.highValueLimit;
      ix = await buildCreateOrder({
        sender: user.wallet,
        feePayer,
        mint: config.mint,
        orderId: BigInt(q.order_id),
        recipient: address(q.recipients.wallet_address),
        amount,
        config,
        riskSigner: needsRiskSigner ? config.riskSigner : undefined,
      });
      ref = q.id;
      break;
    }
    case "accept_order": {
      const o = await loadOrder(input.order);
      if (o.state !== OrderState.Funded) throw new HttpError(409, "not_open", "This order is no longer open.");
      ix = await buildAccept(user.wallet, input.order);
      break;
    }
    case "mark_paid": {
      const o = await loadOrder(input.order);
      if (o.agent !== user.wallet) throw new HttpError(403, "not_your_order", "This order is assigned to another agent.");
      // Only a hash of the payout reference goes on-chain.
      const proof = new Uint8Array(createHash("sha256").update(input.proofRef).digest());
      ix = buildMarkPaid(user.wallet, input.order, proof);
      break;
    }
    case "confirm_receipt": {
      const o = await loadOrder(input.order);
      if (o.recipient !== user.wallet) throw new HttpError(403, "not_recipient", "Only the recipient can confirm.");
      ix = await buildConfirmReceipt(user.wallet, feePayer, input.order, o);
      break;
    }
    case "dispute": {
      const o = await loadOrder(input.order);
      if (o.sender !== user.wallet && o.recipient !== user.wallet) throw new HttpError(403, "not_party", "Only the sender or recipient can report a problem.");
      ix = buildDispute(user.wallet, input.order);
      break;
    }
    case "register_agent":
      ix = await buildRegisterAgent(user.wallet, feePayer, config.mint);
      break;
    case "deposit_bond":
    case "withdraw_bond":
      ix = await buildBond(input.action === "deposit_bond" ? "deposit" : "withdraw", user.wallet, config.mint, input.amountUsdc);
      break;
  }

  const prepared = await prepareSponsored(deps, { userId: user.id, action, instructions: [ix], needsRiskSigner, ref });
  return json({ action, ...prepared, needsStepUp: needsRiskSigner });
});
