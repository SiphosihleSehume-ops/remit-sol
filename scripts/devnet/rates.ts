/**
 * Show the on-chain rates, or refresh them (admin).
 *   npm run devnet:rates                          read-only status
 *   npm run devnet:rates -- --refresh             re-set the same rates (restarts the validity window)
 *   npm run devnet:rates -- --refresh 18.5 45     set ZAR/USD and NGN/ZAR
 * Quotes require fresh rates: create_order rejects stale ones on-chain.
 * Signs with ~/.config/remit-sol/admin.json; prints only public data.
 */
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createKeyPairSignerFromBytes } from "@solana/kit";
import { fetchConfig, getSetRatesInstructionAsync } from "../../src/generated/remit-escrow";
import { configPda } from "../../src/lib/solana/pdas";
import { sendInstructions, solanaClients } from "../../src/lib/solana/send";

const micro = (s: string) => {
  if (!/^\d+(\.\d{1,6})?$/.test(s)) throw new Error(`bad rate: ${s}`);
  const [w, f = ""] = s.split(".");
  return BigInt(w) * 1_000_000n + BigInt(f.padEnd(6, "0"));
};

async function status(clients: ReturnType<typeof solanaClients>) {
  const c = (await fetchConfig(clients.rpc, await configPda())).data;
  const now = Math.floor(Date.now() / 1000);
  const expires = Number(c.ratesUpdatedAt + c.rateMaxAge);
  console.log(`rates   R${Number(c.zarPerUsdMicro) / 1e6} = $1, R1 = N${Number(c.ngnPerZarMicro) / 1e6}`);
  console.log(`set     ${new Date(Number(c.ratesUpdatedAt) * 1000).toISOString()}`);
  console.log(`expires ${new Date(expires * 1000).toISOString()}`);
  console.log(now > expires ? `status  STALE for ${Math.round((now - expires) / 3600)} h` : `status  fresh for ${Math.round((expires - now) / 3600)} h`);
  return c;
}

async function main() {
  const args = process.argv.slice(2);
  const clients = solanaClients(process.env.SOLANA_RPC_URL ?? "https://api.devnet.solana.com", process.env.SOLANA_WS_URL || undefined);
  const c = await status(clients);
  if (!args.includes("--refresh")) return;

  const [zar, ngn] = args.filter((a) => a !== "--refresh");
  const keyDir = process.env.REMIT_KEY_DIR ?? join(homedir(), ".config/remit-sol");
  const admin = await createKeyPairSignerFromBytes(new Uint8Array(JSON.parse(readFileSync(join(keyDir, "admin.json"), "utf8"))));
  const sig = await sendInstructions(clients, admin, [
    await getSetRatesInstructionAsync({
      admin,
      zarPerUsdMicro: zar ? micro(zar) : c.zarPerUsdMicro,
      ngnPerZarMicro: ngn ? micro(ngn) : c.ngnPerZarMicro,
    }),
  ]);
  console.log(`\nset_rates tx ${sig}\nhttps://explorer.solana.com/tx/${sig}?cluster=devnet\n`);
  await status(clients);
}

main().then(() => process.exit(0), (e) => {
  console.error((e as Error).message);
  process.exit(1);
});
