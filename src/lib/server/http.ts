import "server-only";
import { ZodError } from "zod";
import { AuthError } from "@/lib/auth/privy";
import { SponsorError } from "@/lib/feepayer/service";

/** JSON with bigint support (serialised as strings). */
export function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body, (_, v) => (typeof v === "bigint" ? v.toString() : v)), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });
}

export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

const SPONSOR_STATUS: Partial<Record<SponsorError["code"], number>> = {
  rate_limited: 429,
  pin_locked: 423,
  unknown_intent: 409,
  already_used: 409,
};

/** Wrap a route handler: maps known errors to user-safe JSON, hides the rest. */
export function handle<C = unknown>(fn: (req: Request, ctx: C) => Promise<Response>) {
  return async (req: Request, ctx: C): Promise<Response> => {
    try {
      return await fn(req, ctx);
    } catch (e) {
      if (e instanceof AuthError) return json({ error: "unauthorized", message: "Please log in again." }, 401);
      if (e instanceof HttpError) return json({ error: e.code, message: e.message }, e.status);
      if (e instanceof SponsorError) return json({ error: e.code, message: e.message }, SPONSOR_STATUS[e.code] ?? 400);
      const rejected = programRejection(e);
      if (rejected) {
        console.error("[api] transaction rejected", req.method, new URL(req.url).pathname, rejected.logs.join("\n"));
        return json({ error: "tx_rejected", message: rejected.message }, 400);
      }
      if (e instanceof ZodError) {
        return json({ error: "invalid_request", message: "Some details are missing or invalid.", fields: e.issues.map((i) => i.path.join(".")) }, 400);
      }
      console.error("[api]", req.method, new URL(req.url).pathname, e);
      return json({ error: "server_error", message: "Something went wrong. Please try again." }, 500);
    }
  };
}

export async function body<T>(req: Request, schema: { parse(v: unknown): T }): Promise<T> {
  let raw: unknown;
  try {
    raw = await req.json();
  } catch {
    throw new HttpError(400, "invalid_json", "Request body must be JSON.");
  }
  return schema.parse(raw);
}

/**
 * A failed preflight simulation (SolanaError with program logs). Returns the
 * program's own error message, e.g. "Rates are stale", for the user, and the
 * full logs for the server log.
 */
function programRejection(e: unknown): { message: string; logs: string[] } | null {
  const ctx = (e as { context?: { logs?: unknown }; cause?: { context?: { logs?: unknown } } })?.context;
  const logs = Array.isArray(ctx?.logs) ? (ctx!.logs as string[]) : null;
  if (!logs) return null;
  const anchor = logs.map((l) => /Error Message: (.+?)\.?$/.exec(l)?.[1]).find(Boolean);
  const insufficient = logs.some((l) => /insufficient (funds|lamports)/i.test(l));
  const message = anchor
    ? `The network rejected this: ${anchor}.`
    : insufficient
      ? "The network rejected this: not enough funds."
      : "The network rejected this transaction. Please try again.";
  return { message, logs };
}
