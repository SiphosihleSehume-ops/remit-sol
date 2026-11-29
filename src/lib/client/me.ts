"use client";

import { useCallback, useState } from "react";
import { usePolling } from "./poll";
import { usePrivy } from "@privy-io/react-auth";
import { ApiError, useApi } from "./api";

export interface Me {
  email: string;
  phone: string | null;
  phoneVerified: boolean;
  wallet: string;
  usdc: string;
  hasPin: boolean;
  agent: { approved: boolean; bonded: string; reserved: string; openOrders: number } | null;
}

/** Profile of the signed-in user (synced from Privy on first call). */
export function useMe() {
  const { ready, authenticated } = usePrivy();
  const api = useApi();
  const [me, setMe] = useState<Me | null>(null);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    setError(null);
    // A first login creates the wallet asynchronously; give it a few seconds.
    for (let attempt = 0; attempt < 6; attempt++) {
      try {
        setMe(await api<Me>("/api/me", { method: "POST" }));
        return;
      } catch (e) {
        if (e instanceof ApiError && e.code === "no_wallet" && attempt < 5) {
          await new Promise((r) => setTimeout(r, 1500));
          continue;
        }
        setError((e as Error).message);
        return;
      }
    }
  }, [api]);

  usePolling(refresh, null, ready && authenticated);

  return { ready, authenticated, me, error, refresh };
}
