import { randomBytes } from "node:crypto";
import { z } from "zod";
import { env } from "@/lib/config";
import { getConfig } from "@/lib/escrow/chain";
import { buildQuote, formatNgn, formatRate, formatUsdc, formatZar, parseZarToCents } from "@/lib/payments/quote";
import { body, handle, HttpError, json } from "@/lib/server/http";
import { chain } from "@/lib/server/solana";
import { requireUser } from "@/lib/server/users";
import { supabaseAdmin } from "@/lib/supabase/server";

const Body = z.object({ recipientId: z.uuid(), amountZar: z.string().max(20) });
const QUOTE_TTL_MINUTES = 10;

const cents = (c: bigint) => `${c / 100n}.${(c % 100n).toString().padStart(2, "0")}`;

/** Price a send using the on-chain rates. Stores a single-use quote (10 min). */
export const POST = handle(async (req) => {
  const user = await requireUser(req);
  const { recipientId, amountZar } = await body(req, Body);
  const e = env();

  const sendCents = parseZarToCents(amountZar);
  if (!sendCents) throw new HttpError(400, "invalid_amount", "Enter an amount like 500 or 500.50.");
  if (sendCents < BigInt(e.MIN_SEND_ZAR) * 100n) throw new HttpError(400, "too_small", `The minimum is R${e.MIN_SEND_ZAR}.`);
  if (sendCents > BigInt(e.MAX_SEND_ZAR) * 100n) throw new HttpError(400, "too_large", `The maximum per send is R${e.MAX_SEND_ZAR}.`);

  const db = supabaseAdmin();
  const { data: recipient, error: rErr } = await db
    .from("recipients")
    .select("id,full_name")
    .eq("id", recipientId)
    .eq("user_id", user.id)
    .maybeSingle();
  if (rErr) throw rErr;
  if (!recipient) throw new HttpError(404, "recipient_not_found", "Recipient not found.");

  // Daily limit across sends that did not fail or get cancelled.
  const since = new Date(Date.now() - 24 * 3600_000).toISOString();
  const { data: recent, error: dErr } = await db
    .from("transactions")
    .select("source_amount,status")
    .eq("sender_id", user.id)
    .gte("created_at", since)
    .in("status", ["processing", "submitted", "confirmed"]);
  if (dErr) throw dErr;
  const sentToday = (recent ?? []).reduce((s, r) => s + Math.round(Number(r.source_amount) * 100), 0);
  if (BigInt(sentToday) + sendCents > BigInt(e.DAILY_LIMIT_ZAR) * 100n) {
    throw new HttpError(400, "daily_limit", `This would pass your daily limit of R${e.DAILY_LIMIT_ZAR}.`);
  }

  const config = await getConfig(chain().rpc);
  const nowSec = BigInt(Math.floor(Date.now() / 1000));
  if (nowSec > config.ratesUpdatedAt + config.rateMaxAge) {
    throw new HttpError(503, "rates_stale", "Rates are being updated. Try again in a few minutes.");
  }
  const q = buildQuote(sendCents, {
    zarPerUsdMicro: config.zarPerUsdMicro,
    ngnPerZarMicro: config.ngnPerZarMicro,
    feeBps: config.feeBps,
    demoUsdcScaleMicro: e.DEMO_USDC_SCALE,
  });
  const highValue = q.usdcAmount > config.highValueLimit;
  const orderId = BigInt(`0x${randomBytes(6).toString("hex")}`); // 48-bit, fits JS numbers and u64

  const { data: row, error } = await db
    .from("transactions")
    .insert({
      sender_id: user.id,
      recipient_id: recipient.id,
      source_amount: cents(q.sendCents),
      platform_fee: cents(q.feeCents),
      net_amount: cents(q.sendCents), // fee is on top; the full send amount is converted
      exchange_rate: formatRate(config.ngnPerZarMicro),
      destination_amount: cents(q.destinationKobo),
      usdc_amount: q.usdcAmount.toString(),
      order_id: orderId.toString(),
      status: highValue ? "awaiting_stepup" : "pending_confirm",
      expires_at: new Date(Date.now() + QUOTE_TTL_MINUTES * 60_000).toISOString(),
    })
    .select("id,expires_at")
    .single();
  if (error) throw error;

  return json({
    quoteId: row.id,
    expiresAt: row.expires_at,
    recipient: recipient.full_name,
    send: formatZar(q.sendCents),
    fee: formatZar(q.feeCents),
    total: formatZar(q.totalCents),
    receives: formatNgn(q.destinationKobo),
    rate: `R1 = ₦${formatRate(config.ngnPerZarMicro)}`,
    usdc: { amount: formatUsdc(q.usdcAmount), fee: formatUsdc(q.usdcFee), total: formatUsdc(q.usdcTotal) },
    highValue,
    simulated: true,
  });
});
