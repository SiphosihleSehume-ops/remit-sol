import { z } from "zod";
import { sponsorDeps } from "@/lib/feepayer/runtime";
import { submitSponsored } from "@/lib/feepayer/service";
import { orderPda } from "@/lib/solana/pdas";
import { body, handle, json } from "@/lib/server/http";
import { requireUser } from "@/lib/server/users";
import { supabaseAdmin } from "@/lib/supabase/server";

const Body = z.object({
  transaction: z.string().min(100).max(4000), // base64 wire transaction signed by the user
  pin: z.string().max(6).optional(),
});

/** Verify, co-sign as fee payer and send. See src/lib/feepayer/service.ts. */
export const POST = handle(async (req) => {
  const user = await requireUser(req);
  const { transaction, pin } = await body(req, Body);
  const deps = await sponsorDeps();
  // No second-factor flow yet: high-value sends are refused with step_up_required.
  const res = await submitSponsored(deps, { userId: user.id, wallet: user.wallet, transaction, pin, stepUpVerified: false });

  let order: string | undefined;
  if (res.action === "create_order" && res.ref) {
    const db = supabaseAdmin();
    const { data: q } = await db.from("transactions").select("order_id").eq("id", res.ref).single();
    order = await orderPda(user.wallet, BigInt(q!.order_id));
    await db
      .from("transactions")
      .update({ status: "submitted", transaction_signature: res.signature, order_address: order, onchain_state: "funded" })
      .eq("id", res.ref);
  }
  return json({
    signature: res.signature,
    action: res.action,
    order,
    explorer: `https://explorer.solana.com/tx/${res.signature}?cluster=devnet`,
  });
});
