import { handle, json } from "@/lib/server/http";
import { requireUser } from "@/lib/server/users";
import { supabaseAdmin } from "@/lib/supabase/server";

const zar = (v: number | string) => `R${Number(v).toLocaleString("en-ZA", { maximumFractionDigits: 2 })}`;
const ngn = (v: number | string) => `₦${Number(v).toLocaleString("en-NG", { maximumFractionDigits: 2 })}`;

/** The signed-in user's recent sends (submitted ones only). */
export const GET = handle(async (req) => {
  const user = await requireUser(req);
  const { data, error } = await supabaseAdmin()
    .from("transactions")
    .select("id,created_at,source_amount,platform_fee,destination_amount,order_address,onchain_state,status,recipients(full_name)")
    .eq("sender_id", user.id)
    .not("order_address", "is", null)
    .order("created_at", { ascending: false })
    .limit(20);
  if (error) throw error;
  return json({
    sends: (data ?? []).map((r) => ({
      id: r.id,
      createdAt: r.created_at,
      recipient: (r.recipients as unknown as { full_name: string } | null)?.full_name ?? "Recipient",
      send: zar(r.source_amount),
      total: zar(Number(r.source_amount) + Number(r.platform_fee)),
      receives: ngn(r.destination_amount),
      order: r.order_address,
      state: r.onchain_state ?? "funded",
    })),
  });
});
