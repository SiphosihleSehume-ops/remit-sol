"use client";

import { useCallback } from "react";
import { useSignTransaction, useWallets } from "@privy-io/react-auth/solana";
import { useApi } from "./api";

const fromB64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const toB64 = (b: Uint8Array) => btoa(Array.from(b, (x) => String.fromCharCode(x)).join(""));

export interface Submitted {
  signature: string;
  action: string;
  order?: string;
  explorer: string;
}

/**
 * Server builds the exact transaction -> the user's embedded wallet signs it
 * (no SOL needed) -> server checks it and adds the fee payer's signature.
 */
export function useSponsored(walletAddress: string | undefined) {
  const api = useApi();
  const { wallets } = useWallets();
  const { signTransaction } = useSignTransaction();

  return useCallback(
    async (request: Record<string, unknown>, opts: { pin?: string } = {}): Promise<Submitted> => {
      const wallet = wallets.find((w) => w.address === walletAddress) ?? wallets[0];
      if (!wallet) throw new Error("Your wallet is still loading. Try again in a moment.");
      const prepared = await api<{ transaction: string }>("/api/tx/prepare", { body: request });
      const { signedTransaction } = await signTransaction({
        transaction: fromB64(prepared.transaction),
        wallet,
        chain: "solana:devnet",
      });
      return api<Submitted>("/api/tx/submit", { body: { transaction: toB64(signedTransaction), pin: opts.pin } });
    },
    [api, signTransaction, wallets, walletAddress],
  );
}
