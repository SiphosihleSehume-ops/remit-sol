import "server-only";
import { address, type Address } from "@solana/kit";
import { getPrivyUser, verifyRequest, AuthError } from "@/lib/auth/privy";
import { supabaseAdmin } from "@/lib/supabase/server";
import { HttpError } from "./http";

export interface AppUser {
  id: string;
  privyUserId: string;
  email: string;
  phone: string | null;
  phoneVerified: boolean;
  wallet: Address;
  fullName: string | null;
}

type Row = {
  id: string;
  privy_user_id: string;
  email: string;
  phone_number: string | null;
  phone_verified: boolean;
  wallet_address: string | null;
  full_name: string | null;
};
const COLS = "id,privy_user_id,email,phone_number,phone_verified,wallet_address,full_name";

const toUser = (r: Row): AppUser => {
  if (!r.wallet_address) throw new HttpError(409, "no_wallet", "Your wallet is still being set up. Try again in a moment.");
  return {
    id: r.id,
    privyUserId: r.privy_user_id,
    email: r.email,
    phone: r.phone_number,
    phoneVerified: r.phone_verified,
    wallet: address(r.wallet_address),
    fullName: r.full_name,
  };
};

/**
 * Authenticated user for this request. First call per user syncs their
 * phone and embedded wallet from Privy into `users`.
 */
export async function requireUser(req: Request): Promise<AppUser> {
  const { privyUserId } = await verifyRequest(req);
  const db = supabaseAdmin();
  const { data, error } = await db
    .from("users")
    .select(COLS)
    .eq("privy_user_id", privyUserId)
    .maybeSingle<Row>();
  if (error) throw error;
  if (data?.wallet_address) return toUser(data);
  return toUser(await syncFromPrivy(privyUserId));
}

/** Create or refresh the `users` row from Privy (email + embedded Solana wallet). */
export async function syncFromPrivy(privyUserId: string): Promise<Row> {
  const p = await getPrivyUser(privyUserId);
  if (!p.email) throw new AuthError("log in with your email address");
  const db = supabaseAdmin();
  const { data, error } = await db
    .from("users")
    .upsert({ privy_user_id: p.id, email: p.email, wallet_address: p.solanaWallet }, { onConflict: "privy_user_id" })
    .select(COLS)
    .single<Row>();
  if (error) throw error;
  return data;
}

export async function hasPin(userId: string): Promise<boolean> {
  const { count, error } = await supabaseAdmin()
    .from("user_security")
    .select("user_id", { count: "exact", head: true })
    .eq("user_id", userId);
  if (error) throw error;
  return (count ?? 0) > 0;
}
