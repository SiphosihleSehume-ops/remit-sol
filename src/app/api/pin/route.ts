import { z } from "zod";
import { env } from "@/lib/config";
import { SupabasePinStore } from "@/lib/feepayer/supabase-stores";
import { hashPin, validatePinFormat, verifyPin } from "@/lib/security/pin";
import { body, handle, HttpError, json } from "@/lib/server/http";
import { hasPin, requireUser } from "@/lib/server/users";
import { supabaseAdmin } from "@/lib/supabase/server";

const Body = z.object({ pin: z.string(), currentPin: z.string().optional() });

/** Set the PIN, or change it (needs the current PIN). */
export const POST = handle(async (req) => {
  const user = await requireUser(req);
  const { pin, currentPin } = await body(req, Body);
  const formatError = validatePinFormat(pin);
  if (formatError) throw new HttpError(400, "weak_pin", formatError);

  const store = new SupabasePinStore(supabaseAdmin());
  const pepper = env().PIN_PEPPER;
  if (await hasPin(user.id)) {
    if (!currentPin) throw new HttpError(400, "pin_required", "Enter your current PIN.");
    const r = await verifyPin(store, user.id, currentPin, pepper);
    if (r === "locked") throw new HttpError(423, "pin_locked", "Too many wrong PINs. Try again in 15 minutes.");
    if (r !== "ok") throw new HttpError(400, "pin_wrong", "Current PIN is wrong.");
  }
  await store.setPin(user.id, await hashPin(pin, pepper));
  return json({ ok: true });
});
