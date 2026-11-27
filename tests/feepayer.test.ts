/**
 * Fee-payer policy + sponsor service. Real kit transactions, real ed25519
 * signatures, fake chain. Run: npm run test:ts
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  appendTransactionMessageInstructions,
  compileTransaction,
  createNoopSigner,
  createTransactionMessage,
  generateKeyPairSigner,
  getBase64EncodedWireTransaction,
  getPublicKeyFromAddress,
  partiallySignTransaction,
  pipe,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  verifySignature,
  type Address,
  type Blockhash,
  type Instruction,
  type KeyPairSigner,
  type Transaction,
  type TransactionMessageBytes,
} from "@solana/kit";
import { getTransferSolInstruction } from "@solana-program/system";
import { getSetComputeUnitLimitInstruction, getSetComputeUnitPriceInstruction } from "@solana-program/compute-budget";
import * as escrow from "../src/generated/remit-escrow";
import { checkSponsoredTransaction, decodeWireTransaction, type PolicyContext } from "../src/lib/feepayer/policy";
import { MemoryIntentStore, MemoryPinStore, MemoryRateLimiter } from "../src/lib/feepayer/stores";
import { prepareSponsored, submitSponsored, SponsorError, type SponsorDeps } from "../src/lib/feepayer/service";
import { hashPin, pinMatches, validatePinFormat, verifyPin, MAX_ATTEMPTS } from "../src/lib/security/pin";

const BLOCKHASH = "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU" as Blockhash; // any 32-byte base58
const PEPPER = "test-pepper-test-pepper-test-pepper!!";
const USDC = 1_000_000n;

async function keys() {
  const [feePayer, user, other, risk] = await Promise.all([1, 2, 3, 4].map(() => generateKeyPairSigner()));
  const mint = (await generateKeyPairSigner()).address;
  return { feePayer, user, other, risk, mint };
}
type Keys = Awaited<ReturnType<typeof keys>>;

const ctxFor = (k: Keys, over: Partial<PolicyContext> = {}): PolicyContext => ({
  feePayer: k.feePayer.address,
  user: k.user.address,
  maxComputeUnitLimit: 400_000,
  maxComputeUnitPrice: 50_000n,
  ...over,
});

async function createOrderIx(k: Keys, sender: Address | KeyPairSigner, opts: { amount?: bigint; risk?: Address } = {}) {
  const senderAddr = typeof sender === "string" ? sender : sender.address;
  return escrow.getCreateOrderInstructionAsync({
    sender: createNoopSigner(senderAddr),
    feePayer: createNoopSigner(k.feePayer.address),
    mint: k.mint,
    senderToken: k.other.address,
    order: k.other.address,
    riskSigner: opts.risk ? createNoopSigner(opts.risk) : undefined,
    orderId: 1n,
    recipient: k.other.address,
    amount: opts.amount ?? 50n * USDC,
    expectedZarPerUsdMicro: 18_000_000n,
    expectedNgnPerZarMicro: 45_000_000n,
    expectedFeeBps: 200,
  });
}

/** Compile with `feePayerAddr` as fee payer; sign with `signWith` keypairs. */
async function build(feePayerAddr: Address, ixs: Instruction[], signWith: KeyPairSigner[]): Promise<Transaction> {
  const msg = pipe(
    createTransactionMessage({ version: 0 }),
    (m) => setTransactionMessageFeePayerSigner(createNoopSigner(feePayerAddr), m),
    (m) => setTransactionMessageLifetimeUsingBlockhash({ blockhash: BLOCKHASH, lastValidBlockHeight: 100n }, m),
    (m) => appendTransactionMessageInstructions(ixs, m),
  );
  const tx = compileTransaction(msg);
  return signWith.length ? partiallySignTransaction(signWith.map((s) => s.keyPair), tx) : tx;
}
const wire = (tx: Transaction) => getBase64EncodedWireTransaction(tx as Parameters<typeof getBase64EncodedWireTransaction>[0]);

async function expectReject(tx: Transaction, ctx: PolicyContext, reason: RegExp) {
  const r = await checkSponsoredTransaction(wire(tx), ctx);
  assert.equal(r.ok, false, "expected rejection");
  if (!r.ok) assert.match(r.reason, reason);
}

// ================================================================ policy

describe("fee-payer policy", () => {
  it("accepts a user-signed create_order with the fee payer pending", async () => {
    const k = await keys();
    const tx = await build(k.feePayer.address, [await createOrderIx(k, k.user)], [k.user]);
    const r = await checkSponsoredTransaction(wire(tx), ctxFor(k));
    assert.ok(r.ok, !r.ok ? r.reason : "");
    if (r.ok) {
      assert.equal(r.action, "create_order");
      assert.deepEqual(r.pendingSigners, [k.feePayer.address]);
    }
  });

  it("rejects a transaction whose fee payer is not ours", async () => {
    const k = await keys();
    const tx = await build(k.other.address, [await createOrderIx(k, k.user)], [k.user]);
    await expectReject(tx, ctxFor(k), /fee payer is not ours/);
  });

  it("rejects an appended SOL transfer out of the fee payer", async () => {
    const k = await keys();
    const drain = getTransferSolInstruction({
      source: createNoopSigner(k.feePayer.address),
      destination: k.user.address,
      amount: 1_000_000_000n,
    });
    const tx = await build(k.feePayer.address, [await createOrderIx(k, k.user), drain], [k.user]);
    await expectReject(tx, ctxFor(k), /program 1{32} is not allowed/);
  });

  it("rejects admin and permissionless instructions", async () => {
    const k = await keys();
    const setRates = await escrow.getSetRatesInstructionAsync({
      admin: createNoopSigner(k.user.address),
      zarPerUsdMicro: 1n,
      ngnPerZarMicro: 1n,
    });
    await expectReject(await build(k.feePayer.address, [setRates], [k.user]), ctxFor(k), /SetRates is not sponsored/);

    const release = await escrow.getReleaseInstructionAsync({
      payer: createNoopSigner(k.user.address),
      order: k.other.address,
      mint: k.mint,
      agent: k.other.address,
      agentAuthority: k.other.address,
      agentToken: k.other.address,
      treasury: k.other.address,
      treasuryToken: k.other.address,
      feePayer: k.feePayer.address,
    });
    await expectReject(await build(k.feePayer.address, [release], [k.user]), ctxFor(k), /Release is not sponsored/);
  });

  it("rejects two escrow instructions in one transaction", async () => {
    const k = await keys();
    const ix = await createOrderIx(k, k.user);
    await expectReject(await build(k.feePayer.address, [ix, ix], [k.user]), ctxFor(k), /only one escrow instruction/);
  });

  it("rejects when the user slot is someone other than the signed-in user", async () => {
    const k = await keys();
    const tx = await build(k.feePayer.address, [await createOrderIx(k, k.other)], [k.other]);
    await expectReject(tx, ctxFor(k), /sender must be the signed-in user/);
  });

  it("rejects the fee payer in any non-payer slot", async () => {
    const k = await keys();
    const ix = await escrow.getDepositBondInstructionAsync({
      authority: createNoopSigner(k.user.address),
      mint: k.mint,
      agentToken: k.feePayer.address, // fee payer's (hypothetical) token account as the source
      amount: 1n,
    });
    await expectReject(await build(k.feePayer.address, [ix], [k.user]), ctxFor(k), /fee payer may not be used as agentToken/);
  });

  it("rejects a missing user signature", async () => {
    const k = await keys();
    const tx = await build(k.feePayer.address, [await createOrderIx(k, k.user)], []);
    await expectReject(tx, ctxFor(k), /user has not signed/);
  });

  it("rejects a user signature that is for a different message", async () => {
    const k = await keys();
    const a = await build(k.feePayer.address, [await createOrderIx(k, k.user, { amount: 1n })], [k.user]);
    const b = await build(k.feePayer.address, [await createOrderIx(k, k.user, { amount: 500n * USDC })], []);
    const forged = { ...b, signatures: a.signatures } as Transaction;
    await expectReject(forged, ctxFor(k), /invalid user signature/);
  });

  it("rejects a pre-filled fee payer signature slot", async () => {
    const k = await keys();
    const tx = await build(k.feePayer.address, [await createOrderIx(k, k.user)], [k.user]);
    const filled = { ...tx, signatures: { ...tx.signatures, [k.feePayer.address]: tx.signatures[k.user.address] } } as Transaction;
    await expectReject(filled, ctxFor(k), /fee payer slot is pre-filled/);
  });

  it("caps compute-budget settings and rejects duplicates", async () => {
    const k = await keys();
    const ix = await createOrderIx(k, k.user);
    const pricey = getSetComputeUnitPriceInstruction({ microLamports: 50_001n });
    await expectReject(await build(k.feePayer.address, [pricey, ix], [k.user]), ctxFor(k), /price too high/);
    const big = getSetComputeUnitLimitInstruction({ units: 1_400_000 });
    await expectReject(await build(k.feePayer.address, [big, ix], [k.user]), ctxFor(k), /limit too high/);
    const ok = getSetComputeUnitLimitInstruction({ units: 200_000 });
    await expectReject(await build(k.feePayer.address, [ok, ok, ix], [k.user]), ctxFor(k), /duplicate compute-budget/);
  });

  it("rejects extra accounts appended to the escrow instruction", async () => {
    const k = await keys();
    const ix = await createOrderIx(k, k.user);
    const padded = { ...ix, accounts: [...ix.accounts, { address: k.other.address, role: 1 }] } as Instruction;
    await expectReject(await build(k.feePayer.address, [padded], [k.user]), ctxFor(k), /unexpected extra accounts/);
  });

  it("allows the configured risk signer only on create_order", async () => {
    const k = await keys();
    const ix = await createOrderIx(k, k.user, { risk: k.risk.address });
    const tx = await build(k.feePayer.address, [ix], [k.user]);
    await expectReject(tx, ctxFor(k), /unexpected risk signer/); // not configured
    await expectReject(tx, ctxFor(k, { riskSigner: k.other.address }), /unexpected risk signer/); // wrong key
    const r = await checkSponsoredTransaction(wire(tx), ctxFor(k, { riskSigner: k.risk.address }));
    assert.ok(r.ok);
    if (r.ok) assert.deepEqual(new Set(r.pendingSigners), new Set([k.feePayer.address, k.risk.address]));
  });
});

// ================================================================ PIN

describe("PIN", () => {
  it("validates format", () => {
    assert.equal(validatePinFormat("4821"), null);
    assert.match(validatePinFormat("12") ?? "", /4 to 6 digits/);
    assert.match(validatePinFormat("1111") ?? "", /repeated/);
    assert.match(validatePinFormat("1234") ?? "", /sequence/);
    assert.match(validatePinFormat("98a1") ?? "", /digits/);
  });

  it("hashes with salt and pepper", async () => {
    const h1 = await hashPin("4821", PEPPER);
    const h2 = await hashPin("4821", PEPPER);
    assert.notEqual(h1, h2, "per-hash salt");
    assert.ok(await pinMatches("4821", h1, PEPPER));
    assert.ok(!(await pinMatches("4822", h1, PEPPER)));
    assert.ok(!(await pinMatches("4821", h1, "another-pepper-another-pepper!!")));
    assert.ok(!h1.includes("4821"));
  });

  it(`locks after ${MAX_ATTEMPTS} wrong attempts, then unlocks after 15 minutes`, async () => {
    const pins = new MemoryPinStore();
    pins.rows.set("u", { pinHash: await hashPin("4821", PEPPER), failedAttempts: 0, lockedUntil: null });
    const t0 = new Date("2026-11-27T10:00:00Z");
    for (let i = 1; i < MAX_ATTEMPTS; i++) assert.equal(await verifyPin(pins, "u", "0000", PEPPER, t0), "wrong");
    assert.equal(await verifyPin(pins, "u", "0000", PEPPER, t0), "locked");
    assert.equal(await verifyPin(pins, "u", "4821", PEPPER, t0), "locked", "correct PIN still locked");
    const later = new Date(t0.getTime() + 15 * 60_000 + 1);
    assert.equal(await verifyPin(pins, "u", "4821", PEPPER, later), "ok");
    assert.equal(pins.rows.get("u")!.failedAttempts, 0);
    assert.equal(await verifyPin(new MemoryPinStore(), "x", "4821", PEPPER), "not_set");
  });
});

// ================================================================ sponsor service

async function service(k: Keys, over: Partial<SponsorDeps> = {}) {
  const sent: string[] = [];
  let clock = new Date("2026-11-27T10:00:00Z");
  const pins = new MemoryPinStore();
  pins.rows.set("alice", { pinHash: await hashPin("4821", PEPPER), failedAttempts: 0, lockedUntil: null });
  const deps: SponsorDeps = {
    chain: {
      latestBlockhash: async () => ({ blockhash: BLOCKHASH, lastValidBlockHeight: 100n }),
      send: async (w) => {
        sent.push(w);
        return `sig${sent.length}`;
      },
    },
    feePayer: k.feePayer,
    riskSigner: k.risk,
    intents: new MemoryIntentStore(),
    rateLimit: new MemoryRateLimiter(() => clock.getTime()),
    pins,
    pinPepper: PEPPER,
    limits: { maxComputeUnitLimit: 400_000, maxComputeUnitPrice: 50_000n },
    computeUnitLimit: 200_000,
    computeUnitPrice: 1_000n,
    intentTtlSeconds: 120,
    submitsPerMinute: 10,
    now: () => clock,
    ...over,
  };
  return { deps, sent, advance: (ms: number) => (clock = new Date(clock.getTime() + ms)) };
}

/** What the browser does with Privy: sign the server-built tx as the user. */
async function userSigns(b64: string, user: KeyPairSigner) {
  return wire(await partiallySignTransaction([user.keyPair], decodeWireTransaction(b64)));
}

async function assertCode(p: Promise<unknown>, code: SponsorError["code"]) {
  await assert.rejects(p, (e: unknown) => e instanceof SponsorError && e.code === code);
}

describe("sponsor service", () => {
  it("prepare -> user signs -> submit sends a fully signed transaction once", async () => {
    const k = await keys();
    const { deps, sent } = await service(k);
    const prep = await prepareSponsored(deps, { userId: "alice", action: "create_order", instructions: [await createOrderIx(k, k.user)], ref: "q1" });
    const signed = await userSigns(prep.transaction, k.user);
    const res = await submitSponsored(deps, { userId: "alice", wallet: k.user.address, transaction: signed, pin: "4821" });
    assert.deepEqual(res, { signature: "sig1", action: "create_order", ref: "q1" });
    assert.equal(sent.length, 1);

    const final = decodeWireTransaction(sent[0]);
    for (const signer of [k.user, k.feePayer]) {
      const sig = final.signatures[signer.address];
      assert.ok(sig, `${signer.address} signed`);
      assert.ok(await verifySignature(await getPublicKeyFromAddress(signer.address), sig!, final.messageBytes as TransactionMessageBytes));
    }

    // Replay of the same signed transaction is refused (intent consumed).
    await assertCode(submitSponsored(deps, { userId: "alice", wallet: k.user.address, transaction: signed, pin: "4821" }), "unknown_intent");
    assert.equal(sent.length, 1);
  });

  it("refuses transactions the server did not build, other users' intents, and expired intents", async () => {
    const k = await keys();
    const { deps, advance } = await service(k);
    await prepareSponsored(deps, { userId: "alice", action: "create_order", instructions: [await createOrderIx(k, k.user)] });

    // Client swaps in a bigger amount: message differs from every intent.
    const own = await build(k.feePayer.address, [await createOrderIx(k, k.user, { amount: 999n * USDC })], [k.user]);
    await assertCode(submitSponsored(deps, { userId: "alice", wallet: k.user.address, transaction: wire(own), pin: "4821" }), "unknown_intent");

    const prep = await prepareSponsored(deps, { userId: "alice", action: "create_order", instructions: [await createOrderIx(k, k.user, { amount: 2n })] });
    const signed = await userSigns(prep.transaction, k.user);
    await assertCode(submitSponsored(deps, { userId: "mallory", wallet: k.user.address, transaction: signed, pin: "4821" }), "unknown_intent");

    advance(121_000);
    await assertCode(submitSponsored(deps, { userId: "alice", wallet: k.user.address, transaction: signed, pin: "4821" }), "unknown_intent");
  });

  it("requires the PIN for sends, and a wrong PIN does not burn the request", async () => {
    const k = await keys();
    const { deps, sent } = await service(k);
    const prep = await prepareSponsored(deps, { userId: "alice", action: "create_order", instructions: [await createOrderIx(k, k.user)] });
    const signed = await userSigns(prep.transaction, k.user);
    const base = { userId: "alice", wallet: k.user.address, transaction: signed };
    await assertCode(submitSponsored(deps, base), "pin_required");
    await assertCode(submitSponsored(deps, { ...base, pin: "0000" }), "pin_wrong");
    assert.equal(sent.length, 0);
    const ok = await submitSponsored(deps, { ...base, pin: "4821" });
    assert.equal(ok.signature, "sig1");
  });

  it("locks the PIN after repeated failures", async () => {
    const k = await keys();
    const { deps } = await service(k);
    const prep = await prepareSponsored(deps, { userId: "alice", action: "create_order", instructions: [await createOrderIx(k, k.user)] });
    const base = { userId: "alice", wallet: k.user.address, transaction: await userSigns(prep.transaction, k.user) };
    for (let i = 1; i < MAX_ATTEMPTS; i++) await assertCode(submitSponsored(deps, { ...base, pin: "0000" }), "pin_wrong");
    await assertCode(submitSponsored(deps, { ...base, pin: "0000" }), "pin_locked");
    await assertCode(submitSponsored(deps, { ...base, pin: "4821" }), "pin_locked");
  });

  it("adds the risk signer only after a fresh second factor", async () => {
    const k = await keys();
    const { deps, sent } = await service(k);
    const ix = await createOrderIx(k, k.user, { amount: 1_000n * USDC, risk: k.risk.address });
    const prep = await prepareSponsored(deps, { userId: "alice", action: "create_order", instructions: [ix], needsRiskSigner: true });
    const base = { userId: "alice", wallet: k.user.address, transaction: await userSigns(prep.transaction, k.user), pin: "4821" };
    await assertCode(submitSponsored(deps, base), "step_up_required");
    await submitSponsored(deps, { ...base, stepUpVerified: true });
    const final = decodeWireTransaction(sent[0]);
    assert.ok(final.signatures[k.risk.address], "risk signer signed");
    assert.ok(final.signatures[k.feePayer.address], "fee payer signed");
  });

  it("does not sponsor a risk-signer slot the server did not ask for", async () => {
    const k = await keys();
    const { deps } = await service(k);
    const ix = await createOrderIx(k, k.user, { risk: k.risk.address });
    // Intent prepared WITHOUT needsRiskSigner: policy sees an unexpected risk signer.
    const prep = await prepareSponsored(deps, { userId: "alice", action: "create_order", instructions: [ix] });
    const t = await userSigns(prep.transaction, k.user);
    await assertCode(submitSponsored(deps, { userId: "alice", wallet: k.user.address, transaction: t, pin: "4821", stepUpVerified: true }), "policy");
  });

  it("rejects an intent whose action does not match the instruction", async () => {
    const k = await keys();
    const { deps } = await service(k);
    const prep = await prepareSponsored(deps, { userId: "alice", action: "dispute", instructions: [await createOrderIx(k, k.user)] });
    const t = await userSigns(prep.transaction, k.user);
    await assertCode(submitSponsored(deps, { userId: "alice", wallet: k.user.address, transaction: t, pin: "4821" }), "action_mismatch");
  });

  it("sends only once when the same request is submitted concurrently", async () => {
    const k = await keys();
    const { deps, sent } = await service(k);
    const prep = await prepareSponsored(deps, { userId: "alice", action: "create_order", instructions: [await createOrderIx(k, k.user)] });
    const req = { userId: "alice", wallet: k.user.address, transaction: await userSigns(prep.transaction, k.user), pin: "4821" };
    const results = await Promise.allSettled([submitSponsored(deps, req), submitSponsored(deps, req), submitSponsored(deps, req)]);
    assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
    assert.equal(sent.length, 1);
  });

  it("rate-limits submits per user", async () => {
    const k = await keys();
    const { deps } = await service(k, { submitsPerMinute: 3 });
    const req = { userId: "alice", wallet: k.user.address, transaction: "AA==" };
    for (let i = 0; i < 3; i++) await assertCode(submitSponsored(deps, req), "policy");
    await assertCode(submitSponsored(deps, req), "rate_limited");
  });
});
