import { fetchMaybeToken } from "@solana-program/token";
import { ata, getAgent, getConfig } from "@/lib/escrow/chain";
import { formatUsdc } from "@/lib/payments/quote";
import { handle, json } from "@/lib/server/http";
import { chain } from "@/lib/server/solana";
import { hasPin, requireUser } from "@/lib/server/users";

/** Sync the signed-in user from Privy and return their profile and devnet USDC balance. */
export const POST = handle(async (req) => {
  const user = await requireUser(req);
  const { rpc } = chain();
  const config = await getConfig(rpc);
  const [agent, token] = await Promise.all([
    getAgent(rpc, user.wallet),
    fetchMaybeToken(rpc, await ata(user.wallet, config.mint)),
  ]);
  return json({
    email: user.email,
    phone: user.phone,
    phoneVerified: user.phoneVerified,
    wallet: user.wallet,
    usdc: formatUsdc(token.exists ? token.data.amount : 0n),
    hasPin: await hasPin(user.id),
    agent: agent && { approved: agent.approved, bonded: agent.bonded, reserved: agent.reserved, openOrders: agent.openOrders },
  });
});
