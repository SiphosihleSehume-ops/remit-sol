import "server-only";
import { createKeyPairSignerFromBytes, type Base64EncodedWireTransaction, type KeyPairSigner } from "@solana/kit";
import { env } from "@/lib/config";
import { supabaseAdmin } from "@/lib/supabase/server";
import { solanaClients } from "@/lib/solana/send";
import type { ChainPort, SponsorDeps } from "./service";
import { SupabaseIntentStore, SupabasePinStore, SupabaseRateLimiter } from "./supabase-stores";

/** Production wiring for the sponsor service. Server only. */

const keyFromEnv = (json: string) => createKeyPairSignerFromBytes(new Uint8Array(JSON.parse(json)));

let deps: Promise<SponsorDeps> | undefined;

export function sponsorDeps(): Promise<SponsorDeps> {
  deps ??= (async () => {
    const e = env();
    const db = supabaseAdmin();
    const clients = solanaClients(e.SOLANA_RPC_URL, e.SOLANA_WS_URL);
    const chain: ChainPort = {
      async latestBlockhash() {
        const { value } = await clients.rpc.getLatestBlockhash({ commitment: "confirmed" }).send();
        return value;
      },
      async send(wire) {
        return clients.rpc
          .sendTransaction(wire as Base64EncodedWireTransaction, { encoding: "base64", preflightCommitment: "confirmed" })
          .send();
      },
    };
    const feePayer: KeyPairSigner = await keyFromEnv(e.SPONSOR_PRIVATE_KEY);
    const riskSigner = e.RISK_SIGNER_PRIVATE_KEY ? await keyFromEnv(e.RISK_SIGNER_PRIVATE_KEY) : undefined;
    return {
      chain,
      feePayer,
      riskSigner,
      intents: new SupabaseIntentStore(db),
      rateLimit: new SupabaseRateLimiter(db),
      pins: new SupabasePinStore(db),
      pinPepper: e.PIN_PEPPER,
      limits: { maxComputeUnitLimit: e.SPONSOR_MAX_CU_LIMIT, maxComputeUnitPrice: e.SPONSOR_MAX_CU_PRICE },
      computeUnitLimit: 200_000,
      computeUnitPrice: e.SPONSOR_CU_PRICE,
      intentTtlSeconds: 120,
      submitsPerMinute: e.SPONSOR_SUBMITS_PER_MINUTE,
    };
  })();
  return deps;
}
