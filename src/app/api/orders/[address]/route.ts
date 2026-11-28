import { address } from "@solana/kit";
import { OrderState } from "@/generated/remit-escrow";
import { getAgent, getOrder, stateName } from "@/lib/escrow/chain";
import { formatNgn, formatUsdc } from "@/lib/payments/quote";
import { handle, HttpError, json } from "@/lib/server/http";
import { chain } from "@/lib/server/solana";
import { requireUser } from "@/lib/server/users";
import { supabaseAdmin } from "@/lib/supabase/server";

const NO_KEY = "11111111111111111111111111111111";

/** On-chain order state (source of truth), visible to its parties and to approved agents while open. */
export const GET = handle(async (req, ctx: { params: Promise<{ address: string }> }) => {
  const user = await requireUser(req);
  let orderAddr;
  try {
    orderAddr = address((await ctx.params).address);
  } catch {
    throw new HttpError(400, "bad_address", "Invalid order.");
  }
  const { rpc } = chain();
  const o = await getOrder(rpc, orderAddr);
  if (!o) throw new HttpError(404, "order_not_found", "Order not found.");

  const role =
    o.sender === user.wallet ? "sender" : o.recipient === user.wallet ? "recipient" : o.agent === user.wallet ? "agent" : null;
  if (!role) {
    const agent = await getAgent(rpc, user.wallet);
    if (!(agent?.approved && o.state === OrderState.Funded)) throw new HttpError(404, "order_not_found", "Order not found.");
  }

  const state = stateName(o.state);
  await supabaseAdmin().from("transactions").update({ onchain_state: state }).eq("order_address", orderAddr);

  return json({
    order: orderAddr,
    role: role ?? "open_to_agents",
    state,
    amount: formatUsdc(o.amount),
    fee: formatUsdc(o.fee),
    payout: formatNgn(o.payoutNgnKobo),
    highValue: o.highValue,
    agentAssigned: o.agent !== NO_KEY,
    deadlines: {
      accept: Number(o.acceptDeadline),
      pay: o.payDeadline ? Number(o.payDeadline) : null,
      dispute: o.paidAt ? Number(o.paidAt + o.disputeWindow) : null,
    },
    disputed: o.state === OrderState.Disputed,
    simulatedPayout: true,
  });
});
