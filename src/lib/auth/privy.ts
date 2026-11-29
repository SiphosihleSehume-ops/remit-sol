import "server-only";
import { PrivyClient } from "@privy-io/node";
import { address, type Address } from "@solana/kit";
import { env } from "@/lib/config";

/**
 * Privy server helpers. Sessions are verified locally (JWT, JWKS cached by
 * the SDK); user lookups use Privy's REST API with app-secret Basic auth.
 */

let client: PrivyClient | undefined;
const privy = () => {
  if (!client) {
    const e = env();
    client = new PrivyClient({ appId: e.NEXT_PUBLIC_PRIVY_APP_ID, appSecret: e.PRIVY_APP_SECRET });
  }
  return client;
};

export class AuthError extends Error {}

/** Verify `Authorization: Bearer <privy access token>`; returns the Privy user id. */
export async function verifyRequest(req: Request): Promise<{ privyUserId: string }> {
  const header = req.headers.get("authorization") ?? "";
  const token = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
  if (!token) throw new AuthError("missing session");
  try {
    const claims = await privy().utils().auth().verifyAccessToken(token);
    return { privyUserId: claims.user_id };
  } catch {
    throw new AuthError("invalid or expired session");
  }
}

export interface PrivyUserSummary {
  id: string;
  email: string | null;
  phone: string | null;
  /** The user's Privy embedded Solana wallet, if any. */
  solanaWallet: Address | null;
}

type LinkedAccount = {
  type: string;
  phoneNumber?: string;
  number?: string;
  /** Email address, or wallet address for wallet accounts. */
  address?: string;
  chain_type?: string;
  connector_type?: string;
  wallet_client_type?: string;
};

function summarize(user: { id: string; linked_accounts: LinkedAccount[] }): PrivyUserSummary {
  const phone = user.linked_accounts.find((a) => a.type === "phone");
  const email = user.linked_accounts.find((a) => a.type === "email");
  const wallet = user.linked_accounts.find(
    (a) => a.type === "wallet" && a.chain_type === "solana" && (a.connector_type === "embedded" || a.wallet_client_type === "privy"),
  );
  return {
    id: user.id,
    email: email?.address ? normalizeEmail(email.address) : null,
    phone: phone ? normalizePhone(phone.phoneNumber ?? phone.number ?? "") : null,
    solanaWallet: wallet?.address ? address(wallet.address) : null,
  };
}

async function rest<T>(method: "GET" | "POST", path: string, body?: unknown): Promise<{ status: number; data: T | null }> {
  const e = env();
  const res = await fetch(`https://api.privy.io${path}`, {
    method,
    headers: {
      Authorization: `Basic ${Buffer.from(`${e.NEXT_PUBLIC_PRIVY_APP_ID}:${e.PRIVY_APP_SECRET}`).toString("base64")}`,
      "privy-app-id": e.NEXT_PUBLIC_PRIVY_APP_ID,
      "content-type": "application/json",
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    cache: "no-store",
  });
  if (res.status === 404) return { status: 404, data: null };
  if (!res.ok) throw new Error(`Privy ${method} ${path.split("/").slice(0, 3).join("/")} failed: HTTP ${res.status}`);
  return { status: res.status, data: (await res.json()) as T };
}

type PrivyUser = { id: string; linked_accounts: LinkedAccount[] };

export async function getPrivyUser(privyUserId: string): Promise<PrivyUserSummary> {
  const { data } = await rest<PrivyUser>("GET", `/v1/users/${encodeURIComponent(privyUserId)}`);
  if (!data) throw new AuthError("user not found");
  return summarize(data);
}

/**
 * Recipient onboarding: find the Privy user for this email, or create one
 * with a pregenerated embedded Solana wallet. When the recipient later logs
 * in with the same email, Privy gives them this same wallet.
 */
export async function findOrCreateUserByEmail(emailInput: string): Promise<PrivyUserSummary> {
  const address = normalizeEmail(emailInput);
  const found = await rest<PrivyUser>("POST", "/v1/users/email/address", { address });
  if (found.data) {
    const s = summarize(found.data);
    if (s.solanaWallet) return s;
    const created = await rest<PrivyUser>("POST", `/v1/users/${encodeURIComponent(s.id)}/wallets`, {
      wallets: [{ chain_type: "solana" }],
    });
    return summarize(created.data ?? found.data);
  }
  const created = await rest<PrivyUser>("POST", "/v1/users", {
    linked_accounts: [{ type: "email", address }],
    wallets: [{ chain_type: "solana" }],
  });
  if (!created.data) throw new Error("Privy user creation returned no user");
  return summarize(created.data);
}

/** "+27 82 123 4567" -> "+27821234567". Throws if it is not E.164. */
export function normalizePhone(input: string): string {
  const digits = input.replace(/[^\d+]/g, "");
  const e164 = digits.startsWith("+") ? digits : `+${digits}`;
  if (!/^\+[1-9]\d{7,14}$/.test(e164)) throw new AuthError("invalid phone number");
  return e164;
}

export function normalizeEmail(input: string): string {
  const e = input.trim().toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e) || e.length > 254) throw new AuthError("invalid email address");
  return e;
}
