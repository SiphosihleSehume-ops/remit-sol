import { z } from "zod";
import { normalizePhone } from "@/lib/auth/privy";
import { body, handle, HttpError, json } from "@/lib/server/http";
import { requireUser } from "@/lib/server/users";
import { supabaseAdmin } from "@/lib/supabase/server";

const Body = z.object({ phone: z.string().trim().max(20) });

/**
 * Save the user's WhatsApp number. Stored UNVERIFIED: verifying it needs a
 * WhatsApp code, which arrives with the WhatsApp integration.
 */
export const POST = handle(async (req) => {
  const user = await requireUser(req);
  const { phone } = await body(req, Body);
  const number = normalizePhone(phone);
  if (!number.startsWith("+27")) throw new HttpError(400, "unsupported_country", "Senders need a South African (+27) WhatsApp number.");
  const { error } = await supabaseAdmin()
    .from("users")
    .update({ phone_number: number, phone_verified: false })
    .eq("id", user.id);
  if (error?.code === "23505") throw new HttpError(409, "phone_taken", "That number is already linked to another account.");
  if (error) throw error;
  return json({ phone: number, verified: false });
});
