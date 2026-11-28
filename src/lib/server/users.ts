import "server-only";
import { address, type Address } from "@solana/kit";
import { getPrivyUser, verifyRequest, AuthError } from "@/lib/auth/privy";
import { supabaseAdmin } from "@/lib/supabase/server";
import { HttpError } from "./http";

export interface AppUser {
  id: string;
  privyUserId: string;
  phone: string;
  wallet: Address;
  fullName: string | null;
}

type Row = { id: string; privy_user_id: string; phone_number: string; wallet_address: string | null; full_name: string | null };

const toUser = (r: Row): AppUser => {
  if (!r.wallet_address) throw new HttpError(409, "no_wallet", "Your wallet is still being set up. Try again in a moment.");
  return { id: r.id, privyUserId: r.privy_user_id, phone: r.phone_number, wallet: address(r.wallet_address), fullName: r.full_name };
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
    .select("id,privy_user_id,phone_number,wallet_address,full_name")
    .eq("privy_user_id", privyUserId)
    .maybeSingle<Row>();
  if (error) throw error;
  if (data?.wallet_address) return toUser(data);
  return toUser(await syncFromPrivy(privyUserId));
}

/** Create or refresh the `users` row from Privy (phone + embedded Solana wallet). */
export async function syncFromPrivy(privyUserId: string): Promise<Row> {
  const p = await getPrivyUser(privyUserId);
  if (!p.phone) throw new AuthError("log in with your phone number");
  const db = supabaseAdmin();
  // A recipient may already exist as a pregenerated Privy user with a `users` row keyed by phone.
  const { data, error } = await db
    .from("users")
    .upsert(
      { phone_number: p.phone, privy_user_id: p.id, wallet_address: p.solanaWallet },
      { onConflict: "phone_number" },
    )
    .select("id,privy_user_id,phone_number,wallet_address,full_name")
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
