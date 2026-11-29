"use client";

import { useEffect, useRef } from "react";

/**
 * Run `fn` now (on the next tick) and then every `ms` while `enabled`.
 * Calls happen from timer callbacks, so state updates never run inside the
 * effect body itself.
 */
export function usePolling(fn: () => void | Promise<void>, ms: number | null, enabled = true) {
  const latest = useRef(fn);
  useEffect(() => {
    latest.current = fn;
  }, [fn]);
  useEffect(() => {
    if (!enabled) return;
    const first = setTimeout(() => void latest.current(), 0);
    const every = ms ? setInterval(() => void latest.current(), ms) : undefined;
    return () => {
      clearTimeout(first);
      if (every) clearInterval(every);
    };
  }, [ms, enabled]);
}
