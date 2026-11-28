import assert from "node:assert/strict";
import {
  buildQuote,
  bpsOf,
  parseZarToCents,
  formatZar,
  formatNgn,
  formatUsdc,
  formatRate,
} from "../src/lib/payments/quote";

const rates = {
  ngnPerZarMicro: 45_000_000n,
  zarPerUsdMicro: 18_000_000n,
  feeBps: 200,
  demoUsdcScaleMicro: 1_000_000n,
};

// Fee on top: send R500 -> fee R10 -> sender pays R510; recipient side converts R500 -> N22,500.
const q = buildQuote(50_000n, rates);
assert.equal(q.feeCents, 1_000n);
assert.equal(q.totalCents, 51_000n);
assert.equal(q.destinationKobo, 2_250_000n);
assert.equal(formatZar(q.totalCents), "R510");
assert.equal(formatNgn(q.destinationKobo), "₦22,500");
// R500 / 18 = 27.777777 USDC (truncated); fee = floor(27_777_777 * 200 / 10_000) = 555_555
assert.equal(q.usdcAmount, 27_777_777n);
assert.equal(q.usdcFee, 555_555n);
assert.equal(q.usdcTotal, 28_333_332n);
assert.equal(formatUsdc(q.usdcAmount), "27.777777 USDC");

// On-chain parity: the program's bps_of() floors the same way.
assert.equal(bpsOf(1_234_567n, 200), 24_691n);
assert.equal(bpsOf(1_234_567n, 1_000), 123_456n);

// Demo scale reduces only the on-chain amount.
const scaled = buildQuote(50_000n, { ...rates, demoUsdcScaleMicro: 10_000n }); // 1%
assert.equal(scaled.usdcAmount, 277_777n);
assert.equal(scaled.usdcFee, 5_555n);
assert.equal(scaled.destinationKobo, q.destinationKobo);

// Parsing
assert.equal(parseZarToCents("500"), 50_000n);
assert.equal(parseZarToCents("R1,250.75"), 125_075n);
assert.equal(parseZarToCents("0"), null);
assert.equal(parseZarToCents("abc"), null);
assert.equal(parseZarToCents("12.345"), null);

// Fee rounds down (matches the program): 2% of R0.75 = 1.5 cents -> 1
assert.equal(buildQuote(75n, rates).feeCents, 1n);
assert.equal(formatRate(45_000_000n), "45");
assert.equal(formatRate(18_500_000n), "18.5");

console.log("quote tests passed");
