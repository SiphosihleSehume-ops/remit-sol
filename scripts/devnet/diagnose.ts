/**
 * Read-only: the latest quote, its sender's wallet and devnet USDC balance.
 *   npm run devnet:diagnose
 */
import { address } from "@solana/kit";
import { fetchMaybeToken } from "@solana-program/token";
import { createClient } from "@supabase/supabase-js";
import { ata, getConfig } from "../../src/lib/escrow/chain";
import { formatUsdc } from "../../src/lib/payments/quote";
import { solanaClients } from "../../src/lib/solana/send";

async function main() {
  const db = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!, { auth: { persistSession: false } });
  const { rpc } = solanaClients(process.env.SOLANA_RPC_URL!, process.env.SOLANA_WS_URL || undefined);
  const config = await getConfig(rpc);

  const { data: rows, error } = await db
    .from("transactions")
    .select("id,status,usdc_amount,created_at,sender_id,order_address")
    .order("created_at", { ascending: false })
    .limit(1);
  if (error) throw error;
  const q = rows?.[0];
  if (!q) return console.log("no quotes yet");
  const { data: sender } = await db.from("users").select("wallet_address").eq("id", q.sender_id).single();
  const wallet = address(sender!.wallet_address);
  const need = BigInt(q.usdc_amount) + (BigInt(q.usdc_amount) * BigInt(config.feeBps)) / 10_000n;
  const tok = await fetchMaybeToken(rpc, await ata(wallet, config.mint));

  console.log(`latest quote  ${q.id}  status=${q.status}  created=${q.created_at}`);
  console.log(`needs         ${formatUsdc(need)} (amount + fee)`);
  console.log(`sender wallet ${wallet}`);
  console.log(`USDC account  ${tok.exists ? formatUsdc(tok.data.amount) : "does not exist (wallet never received devnet USDC)"}`);
  if (!tok.exists || tok.data.amount < need) console.log("=> not enough devnet USDC to send this order");
}

main().then(() => process.exit(0), (e) => {
  console.error((e as Error).message);
  process.exit(1);
});
