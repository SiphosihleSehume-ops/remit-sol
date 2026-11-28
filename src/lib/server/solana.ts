import "server-only";
import { env } from "@/lib/config";
import { solanaClients, type SolanaClients } from "@/lib/solana/send";

let clients: SolanaClients | undefined;

export function chain(): SolanaClients {
  if (!clients) {
    const e = env();
    clients = solanaClients(e.SOLANA_RPC_URL, e.SOLANA_WS_URL);
  }
  return clients;
}
