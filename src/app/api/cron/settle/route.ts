import { timingSafeEqual } from "node:crypto";
import { env } from "@/lib/config";
import { buildRefund, buildRelease, listOrders, settlementDue } from "@/lib/escrow/chain";
import { sponsorDeps } from "@/lib/feepayer/runtime";
import { sendInstructions } from "@/lib/solana/send";
import { handle, HttpError, json } from "@/lib/server/http";
import { chain } from "@/lib/server/solana";
import { supabaseAdmin } from "@/lib/supabase/server";

const MAX_PER_RUN = 10;

function authorized(req: Request) {
  const secret = env().CRON_SECRET;
  if (!secret) return false;
  const got = Buffer.from(req.headers.get("authorization") ?? "");
  const want = Buffer.from(`Bearer ${secret}`);
  return got.length === want.length && timingSafeEqual(got, want);
}

/**
 * Scheduled settlement: release Paid orders whose dispute window closed, and
 * refund Funded/Accepted orders past their deadline. Both instructions are
 * permissionless on-chain; our fee payer just pays for them.
 */
export const GET = handle(async (req) => {
  if (!authorized(req)) throw new HttpError(401, "unauthorized", "Missing or wrong cron secret.");
  const clients = chain();
  const { feePayer } = await sponsorDeps();
  const now = BigInt(Math.floor(Date.now() / 1000));
  const due = (await listOrders(clients.rpc))
    .map((r) => ({ ...r, action: settlementDue(r.order, now) }))
    .filter((r) => r.action)
    .slice(0, MAX_PER_RUN);

  const results = [];
  for (const r of due) {
    try {
      const ix = r.action === "release" ? await buildRelease(feePayer.address, r.address, r.order) : await buildRefund(feePayer.address, r.address, r.order);
      const signature = await sendInstructions(clients, feePayer, [ix]);
      await supabaseAdmin()
        .from("transactions")
        .update({ onchain_state: r.action === "release" ? "released" : "refunded" })
        .eq("order_address", r.address);
      results.push({ order: r.address, action: r.action, signature });
    } catch (e) {
      results.push({ order: r.address, action: r.action, error: (e as Error).message.slice(0, 200) });
    }
  }
  return json({ checked: now.toString(), settled: results });
});
