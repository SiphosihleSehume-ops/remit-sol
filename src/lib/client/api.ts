"use client";

import { useCallback } from "react";
import { usePrivy } from "@privy-io/react-auth";

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

/** fetch() with the Privy session token. Errors carry the server's plain-language message. */
export function useApi() {
  const { getAccessToken } = usePrivy();
  return useCallback(
    async <T,>(path: string, init: { method?: "GET" | "POST"; body?: unknown } = {}): Promise<T> => {
      const token = await getAccessToken();
      const res = await fetch(path, {
        method: init.method ?? (init.body === undefined ? "GET" : "POST"),
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: init.body === undefined ? undefined : JSON.stringify(init.body),
        cache: "no-store",
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new ApiError(res.status, data.error ?? "error", data.message ?? "Something went wrong.");
      return data as T;
    },
    [getAccessToken],
  );
}
