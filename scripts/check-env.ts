/**
 * Verify .env.local without printing secrets.
 *   npm run check:env
 * Prints only pass/fail lines, variable NAMES and PUBLIC keys.
 */
import { createKeyPairSignerFromBytes, address } from "@solana/kit";
import { createClient } from "@supabase/supabase-js";
import { env } from "../src/lib/config";
import { fetchConfig } from "../src/generated/remit-escrow";
import { configPda } from "../src/lib/solana/pdas";
import { solanaClients } from "../src/lib/solana/send";

let failures = 0;
const ok = (m: string) => console.log(`  ok    ${m}`);
const bad = (m: string) => {
  failures++;
  console.log(`  FAIL  ${m}`);
};
const warn = (m: string) => console.log(`  warn  ${m}`);

async function main() {
  console.log("schema");
  let e: ReturnType<typeof env>;
  try {
    e = env();
    ok("all variables valid");
  } catch (err) {
    // Messages list variable names and rule violations only, never values.
    console.log(String((err as Error).message).replace(/^/gm, "  "));
    process.exit(1);
  }

  console.log("solana (devnet)");
  const clients = solanaClients(e.SOLANA_RPC_URL, e.SOLANA_WS_URL);
  const cfg = await fetchConfig(clients.rpc, await configPda());
  ok(`config account found, mint ${cfg.data.mint}`);
  if (cfg.data.mint === address(e.SOLANA_USDC_MINT)) ok("SOLANA_USDC_MINT matches config mint");
  else bad("SOLANA_USDC_MINT differs from the on-chain config mint");

  const feePayer = await createKeyPairSignerFromBytes(new Uint8Array(JSON.parse(e.SPONSOR_PRIVATE_KEY)));
  if (feePayer.address === cfg.data.feePayer) ok(`SPONSOR_PRIVATE_KEY is the config fee payer ${feePayer.address}`);
  else bad(`SPONSOR_PRIVATE_KEY is ${feePayer.address}, config fee payer is ${cfg.data.feePayer}`);
  const lamports = (await clients.rpc.getBalance(feePayer.address).send()).value;
  const sol = Number(lamports) / 1e9;
  if (sol >= 0.2) ok(`fee payer balance ${sol} SOL`);
  else warn(`fee payer balance low: ${sol} SOL`);

  if (e.RISK_SIGNER_PRIVATE_KEY) {
    const risk = await createKeyPairSignerFromBytes(new Uint8Array(JSON.parse(e.RISK_SIGNER_PRIVATE_KEY)));
    if (risk.address === cfg.data.riskSigner) ok(`RISK_SIGNER_PRIVATE_KEY is the config risk signer ${risk.address}`);
    else bad(`RISK_SIGNER_PRIVATE_KEY is ${risk.address}, config risk signer is ${cfg.data.riskSigner}`);
  } else warn("RISK_SIGNER_PRIVATE_KEY not set: high-value sends disabled");

  console.log("supabase");
  const db = createClient(e.NEXT_PUBLIC_SUPABASE_URL, e.SUPABASE_SERVICE_ROLE_KEY, { auth: { persistSession: false } });
  for (const table of ["users", "user_security", "recipients", "transactions", "conversations", "processed_messages", "rate_limits"]) {
    const { error } = await db.from(table).select("*", { head: true, count: "exact" }).limit(0);
    if (error) bad(`table ${table}: ${error.message} (apply 20261125000001_init.sql)`);
    else ok(`table ${table}`);
  }
  const intents = await db.from("tx_intents").select("*", { head: true, count: "exact" }).limit(0);
  if (intents.error) bad(`table tx_intents: ${intents.error.message} (apply 20261127000001_escrow.sql)`);
  else ok("table tx_intents (escrow migration applied)");
  const rl = await db.rpc("rate_limit_hit", { p_key: "check-env", p_limit: 1000, p_window_seconds: 60 });
  if (rl.error) bad(`rpc rate_limit_hit: ${rl.error.message}`);
  else ok("rpc rate_limit_hit");
  const ci = await db.rpc("consume_intent", { p_id: "00000000-0000-0000-0000-000000000000" });
  if (ci.error) bad(`rpc consume_intent: ${ci.error.message}`);
  else ok("rpc consume_intent");
  // RLS: the anon role must see nothing.
  const anonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  if (anonKey) {
    const anon = createClient(e.NEXT_PUBLIC_SUPABASE_URL, anonKey, { auth: { persistSession: false } });
    const r = await anon.from("users").select("id").limit(1);
    if (r.error || (r.data ?? []).length === 0) ok("anon key cannot read users (RLS)");
    else bad("anon key can read users: RLS is not locking the table");
  }

  console.log("privy");
  const res = await fetch(`https://api.privy.io/v1/apps/${e.NEXT_PUBLIC_PRIVY_APP_ID}`, {
    headers: {
      Authorization: `Basic ${Buffer.from(`${e.NEXT_PUBLIC_PRIVY_APP_ID}:${e.PRIVY_APP_SECRET}`).toString("base64")}`,
      "privy-app-id": e.NEXT_PUBLIC_PRIVY_APP_ID,
    },
  });
  if (!res.ok) {
    bad(`app id/secret rejected (HTTP ${res.status})`);
  } else {
    ok("app id + secret accepted");
    const app = (await res.json()) as Record<string, unknown>;
    if (app.email_auth === true) ok("email login enabled");
    else bad("email login is not enabled (dashboard: Login methods -> Email)");
    // Privy's default SMS regions exclude +27 / +234, so SMS is not used for now.
    const wallets_login = (app as { wallet_auth?: boolean }).wallet_auth;
    if (wallets_login) warn("external wallet login is on; turn it off (Login methods -> Wallet) to silence the connector warning");
    const wallets = JSON.stringify(app.embedded_wallet_config ?? {});
    if (/solana/i.test(wallets)) ok("embedded wallet config mentions Solana");
    else warn("could not confirm Solana embedded wallets are enabled; check the dashboard");
    const domains = (app.allowed_domains as string[] | undefined) ?? [];
    if (domains.length) ok(`allowed domains: ${domains.join(", ")}`);
    else warn("no allowed domains set (fine for localhost; add the Vercel URL before deploying)");
  }

  console.log(failures ? `\n${failures} check(s) failed` : "\nall checks passed");
  process.exit(failures ? 1 : 0);
}

main().catch((err) => {
  console.error("check-env crashed:", (err as Error).message);
  process.exit(1);
});
