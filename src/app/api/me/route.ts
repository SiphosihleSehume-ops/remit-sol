import { getAgent } from "@/lib/escrow/chain";
import { handle, json } from "@/lib/server/http";
import { chain } from "@/lib/server/solana";
import { hasPin, requireUser } from "@/lib/server/users";

/** Sync the signed-in user from Privy and return their profile. */
export const POST = handle(async (req) => {
  const user = await requireUser(req);
  const agent = await getAgent(chain().rpc, user.wallet);
  return json({
    phone: user.phone,
    wallet: user.wallet,
    hasPin: await hasPin(user.id),
    agent: agent && { approved: agent.approved, bonded: agent.bonded, reserved: agent.reserved, openOrders: agent.openOrders },
  });
});
