import { OrderState } from "@/generated/remit-escrow";
import { getAgent, listOrders, stateName } from "@/lib/escrow/chain";
import { formatNgn, formatUsdc } from "@/lib/payments/quote";
import { handle, HttpError, json } from "@/lib/server/http";
import { chain } from "@/lib/server/solana";
import { requireUser } from "@/lib/server/users";

/** For approved agents: open orders they can accept, and their own active orders. */
export const GET = handle(async (req) => {
  const user = await requireUser(req);
  const { rpc } = chain();
  const agent = await getAgent(rpc, user.wallet);
  if (!agent) throw new HttpError(403, "not_agent", "Register as a payout agent first.");

  const now = BigInt(Math.floor(Date.now() / 1000));
  const all = await listOrders(rpc);
  const view = ({ address, order: o }: (typeof all)[number]) => ({
    order: address,
    state: stateName(o.state),
    amount: formatUsdc(o.amount),
    payout: formatNgn(o.payoutNgnKobo),
    acceptBy: Number(o.acceptDeadline),
    payBy: o.payDeadline ? Number(o.payDeadline) : null,
    fitsBond: agent.bonded - agent.reserved >= o.amount,
  });
  return json({
    agent: { approved: agent.approved, bonded: formatUsdc(agent.bonded), available: formatUsdc(agent.bonded - agent.reserved) },
    open: agent.approved
      ? all
          .filter((r) => r.order.state === OrderState.Funded && r.order.acceptDeadline >= now)
          .filter((r) => r.order.sender !== user.wallet && r.order.recipient !== user.wallet)
          .map(view)
      : [],
    mine: all.filter((r) => r.order.agent === user.wallet).map(view),
  });
});
