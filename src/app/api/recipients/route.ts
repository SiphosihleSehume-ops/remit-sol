import { z } from "zod";
import { findOrCreateUserByEmail, normalizeEmail, normalizePhone } from "@/lib/auth/privy";
import { body, handle, HttpError, json } from "@/lib/server/http";
import { requireUser } from "@/lib/server/users";
import { supabaseAdmin } from "@/lib/supabase/server";

const COLS = "id,full_name,email,phone_number,country";

export const GET = handle(async (req) => {
  const user = await requireUser(req);
  const { data, error } = await supabaseAdmin()
    .from("recipients")
    .select(COLS)
    .eq("user_id", user.id)
    .order("created_at", { ascending: false });
  if (error) throw error;
  return json({ recipients: data });
});

const Body = z.object({
  fullName: z.string().trim().min(2).max(80),
  email: z.string().trim().max(254),
  /** Optional WhatsApp number for notifications (+234). Not used to log in. */
  phone: z.string().trim().max(20).optional(),
});

/**
 * Add a recipient. Their Privy wallet is pregenerated from their email, so
 * when they log in with that email to confirm receipt, it is the same wallet
 * the escrow names as recipient.
 */
export const POST = handle(async (req) => {
  const user = await requireUser(req);
  const input = await body(req, Body);
  const email = normalizeEmail(input.email);
  if (email === user.email) throw new HttpError(400, "self_recipient", "You can't send money to yourself.");

  let phone: string | null = null;
  if (input.phone && input.phone.replace(/\D/g, "").length > 3) {
    phone = normalizePhone(input.phone);
    if (!phone.startsWith("+234")) throw new HttpError(400, "unsupported_country", "The WhatsApp number must be Nigerian (+234).");
  }

  const privyUser = await findOrCreateUserByEmail(email);
  if (!privyUser.solanaWallet) throw new HttpError(502, "wallet_unavailable", "Couldn't set up the recipient's wallet. Try again.");
  if (privyUser.solanaWallet === user.wallet) throw new HttpError(400, "self_recipient", "You can't send money to yourself.");

  const { data, error } = await supabaseAdmin()
    .from("recipients")
    .insert({
      user_id: user.id,
      full_name: input.fullName,
      email,
      phone_number: phone,
      country: "NG",
      wallet_address: privyUser.solanaWallet,
      privy_user_id: privyUser.id,
    })
    .select(COLS)
    .single();
  if (error?.code === "23505") throw new HttpError(409, "duplicate_recipient", "You already saved this recipient.");
  if (error) throw error;
  return json({ recipient: data }, 201);
});
