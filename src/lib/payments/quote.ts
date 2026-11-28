/**
 * Quote calculation. ALL money is integer minor units (bigint):
 *   ZAR cents, NGN kobo, USDC base units (6 decimals).
 * No floating point is used anywhere in the maths.
 *
 * Fee model (matches the escrow program): the fee is ADDED ON TOP.
 *   The recipient's side converts the full send amount; the sender pays
 *   send amount + fee. On-chain: fee = floor(amount * fee_bps / 10_000)
 *   in USDC base units, and the vault holds amount + fee.
 *
 * The NGN figure is SIMULATED: no fiat payout takes place. Only the USDC
 * transfer on Solana devnet is real.
 */

export interface Rates {
  /** ZAR per 1 USD(C), 6 decimals. */
  zarPerUsdMicro: bigint;
  /** NGN per 1 ZAR, 6 decimals. */
  ngnPerZarMicro: bigint;
  feeBps: number;
  /** Multiplies the on-chain USDC amount (1e6 = exact). Lets demos use faucet-sized amounts. */
  demoUsdcScaleMicro: bigint;
}

export interface Quote {
  sendCents: bigint; // what gets converted for the recipient, ZAR cents
  feeCents: bigint; // platform fee on top, ZAR cents (display)
  totalCents: bigint; // what the sender pays, ZAR cents
  destinationKobo: bigint; // what the recipient "receives", NGN kobo (simulated)
  usdcAmount: bigint; // on-chain order amount, USDC base units (agent receives this)
  usdcFee: bigint; // on-chain fee, exactly as the program computes it
  usdcTotal: bigint; // escrowed: usdcAmount + usdcFee
  rates: Rates;
}

/** Parse a ZAR amount string like "500", "500.5", "1,250.75" into cents. Returns null if invalid. */
export function parseZarToCents(input: string): bigint | null {
  const cleaned = input.replace(/[\s,]/g, "").replace(/^R/i, "");
  const m = /^(\d{1,9})(?:\.(\d{1,2}))?$/.exec(cleaned);
  if (!m) return null;
  const cents = BigInt(m[1]) * 100n + BigInt((m[2] ?? "").padEnd(2, "0") || "0");
  return cents > 0n ? cents : null;
}

/** floor(amount * bps / 10_000), identical to the program's bps_of(). */
export const bpsOf = (amount: bigint, bps: number) => (amount * BigInt(bps)) / 10_000n;

export function buildQuote(sendCents: bigint, rates: Rates): Quote {
  if (sendCents <= 0n) throw new Error("Amount must be positive");

  const feeCents = bpsOf(sendCents, rates.feeBps);
  const totalCents = sendCents + feeCents;

  // ZAR cents -> NGN kobo (both have 100 subunits, so the rate applies directly).
  const destinationKobo = (sendCents * rates.ngnPerZarMicro) / 1_000_000n;

  // USDC base units = sendZAR / (ZAR per USD) * 1e6 = sendCents * 1e4 * 1e6 / zarPerUsdMicro
  const exactUsdc = (sendCents * 10_000n * 1_000_000n) / rates.zarPerUsdMicro;
  const usdcAmount = (exactUsdc * rates.demoUsdcScaleMicro) / 1_000_000n;
  if (usdcAmount <= 0n) throw new Error("Amount too small to transfer");
  const usdcFee = bpsOf(usdcAmount, rates.feeBps);

  return {
    sendCents,
    feeCents,
    totalCents,
    destinationKobo,
    usdcAmount,
    usdcFee,
    usdcTotal: usdcAmount + usdcFee,
    rates,
  };
}

// ---------- formatting helpers (display only) ----------

function groupThousands(whole: string): string {
  return whole.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

function formatMinor(minor: bigint, decimals: number, dropZeroFraction: boolean): string {
  const base = 10n ** BigInt(decimals);
  const whole = minor / base;
  const frac = (minor % base).toString().padStart(decimals, "0");
  const wholeStr = groupThousands(whole.toString());
  if (dropZeroFraction && /^0+$/.test(frac)) return wholeStr;
  return `${wholeStr}.${frac}`;
}

export const formatZar = (cents: bigint) => `R${formatMinor(cents, 2, true)}`;
export const formatNgn = (kobo: bigint) => `₦${formatMinor(kobo, 2, true)}`;
export const formatUsdc = (base: bigint) => `${formatMinor(base, 6, false)} USDC`;
export const formatRate = (micro: bigint) => formatMinor(micro, 6, true).replace(/(\.\d*?)0+$/, "$1").replace(/\.$/, "");
