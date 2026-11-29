/**
 * Admin: approve (or revoke) a payout agent on devnet.
 *   npm run devnet:approve-agent -- <agent wallet address> [revoke]
 * Signs with ~/.config/remit-sol/admin.json. Prints only public data.
 */
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { address, createKeyPairSignerFromBytes } from "@solana/kit";
import { fetchMaybeAgent, getSetAgentApprovalInstructionAsync } from "../../src/generated/remit-escrow";
import { agentPda } from "../../src/lib/solana/pdas";
import { sendInstructions, solanaClients } from "../../src/lib/solana/send";

async function main() {
  const [wallet, flag] = process.argv.slice(2);
  if (!wallet) throw new Error("usage: approve-agent <agent wallet> [revoke]");
  const approved = flag !== "revoke";
  const clients = solanaClients(process.env.SOLANA_RPC_URL ?? "https://api.devnet.solana.com", process.env.SOLANA_WS_URL || undefined);
  const keyDir = process.env.REMIT_KEY_DIR ?? join(homedir(), ".config/remit-sol");
  const admin = await createKeyPairSignerFromBytes(new Uint8Array(JSON.parse(readFileSync(join(keyDir, "admin.json"), "utf8"))));

  const agent = await agentPda(address(wallet));
  const before = await fetchMaybeAgent(clients.rpc, agent);
  if (!before.exists) throw new Error(`no agent account for ${wallet}: register in the app first`);

  const sig = await sendInstructions(clients, admin, [
    await getSetAgentApprovalInstructionAsync({ admin, agent, approved }),
  ]);
  console.log(`${approved ? "approved" : "revoked"} ${wallet}`);
  console.log(`tx ${sig}  https://explorer.solana.com/tx/${sig}?cluster=devnet`);
}

main().then(() => process.exit(0), (e) => {
  console.error((e as Error).message);
  process.exit(1);
});
