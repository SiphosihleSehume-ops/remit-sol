/**
 * One-time devnet setup: calls `initialize_config` on the deployed escrow
 * program, signed by the program's upgrade authority. Idempotent: if the
 * config account already exists it is decoded and printed instead.
 *
 *   npx tsx scripts/devnet/init-config.ts
 *
 * Keys are read from ~/.config/remit-sol/*.json (never from the repo) and
 * only public keys are printed. The Codama client replaces the hand-written
 * encoding here in phase 4.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  AccountRole,
  address,
  appendTransactionMessageInstruction,
  createKeyPairSignerFromBytes,
  createSolanaRpc,
  createSolanaRpcSubscriptions,
  createTransactionMessage,
  fetchEncodedAccount,
  getAddressDecoder,
  getAddressEncoder,
  getI64Decoder,
  getI64Encoder,
  getProgramDerivedAddress,
  getSignatureFromTransaction,
  getStructDecoder,
  getStructEncoder,
  getU16Decoder,
  getU16Encoder,
  getU64Decoder,
  getU64Encoder,
  getU8Decoder,
  pipe,
  sendAndConfirmTransactionFactory,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  signTransactionMessageWithSigners,
  type Address,
} from "@solana/kit";

const RPC_URL = process.env.SOLANA_RPC_URL ?? "https://api.devnet.solana.com";
// Devnet serves websockets on the same host; a local validator uses RPC port + 1.
const WS_URL =
  process.env.SOLANA_WS_URL ??
  RPC_URL.replace(/^http/, "ws").replace(/:(\d+)$/, (_, p) => `:${Number(p) + 1}`);
const KEY_DIR = process.env.REMIT_KEY_DIR ?? join(homedir(), ".config/remit-sol");

const PROGRAM_ID = address("ACtjHqptPYYC5cKDijVxrsndRjzD5JcTAZzkQWjLUXqR");
const USDC_MINT = address(process.env.SOLANA_USDC_MINT ?? "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU");
const LOADER_V3 = address("BPFLoaderUpgradeab1e11111111111111111111111");
const SYSTEM_PROGRAM = address("11111111111111111111111111111111");

// Demo settings. All but the mint can be changed later by the admin.
const SETTINGS = {
  feeBps: 200, // 2%, added on top
  penaltyBps: 1_000, // 10% of amount
  zarPerUsdMicro: 18_000_000n, // R18 = $1 (simulated)
  ngnPerZarMicro: 45_000_000n, // R1 = N45 (simulated)
  rateMaxAge: 86_400n, // rates usable for 24h after set_rates
  highValueLimit: 55_555_555n, // ~R1,000 at R18/USD, in USDC base units
  acceptWindow: 900n, // 15 min for an agent to accept
  payWindow: 1_800n, // 30 min to pay out after accepting
  disputeWindow: 3_600n, // 1 h to dispute after "paid"
};

async function signer(name: string) {
  const bytes = new Uint8Array(JSON.parse(readFileSync(join(KEY_DIR, `${name}.json`), "utf8")));
  return createKeyPairSignerFromBytes(bytes);
}

function discriminator(ixName: string) {
  return createHash("sha256").update(`global:${ixName}`).digest().subarray(0, 8);
}

const addr = getAddressEncoder();
const initArgsEncoder = getStructEncoder([
  ["admin", addr],
  ["arbiter", addr],
  ["riskSigner", addr],
  ["feePayer", addr],
  ["treasury", addr],
  ["feeBps", getU16Encoder()],
  ["penaltyBps", getU16Encoder()],
  ["zarPerUsdMicro", getU64Encoder()],
  ["ngnPerZarMicro", getU64Encoder()],
  ["rateMaxAge", getI64Encoder()],
  ["highValueLimit", getU64Encoder()],
  ["acceptWindow", getI64Encoder()],
  ["payWindow", getI64Encoder()],
  ["disputeWindow", getI64Encoder()],
]);

const configDecoder = getStructDecoder([
  ["admin", getAddressDecoder()],
  ["arbiter", getAddressDecoder()],
  ["riskSigner", getAddressDecoder()],
  ["feePayer", getAddressDecoder()],
  ["mint", getAddressDecoder()],
  ["treasury", getAddressDecoder()],
  ["feeBps", getU16Decoder()],
  ["penaltyBps", getU16Decoder()],
  ["zarPerUsdMicro", getU64Decoder()],
  ["ngnPerZarMicro", getU64Decoder()],
  ["ratesUpdatedAt", getI64Decoder()],
  ["rateMaxAge", getI64Decoder()],
  ["highValueLimit", getU64Decoder()],
  ["acceptWindow", getI64Decoder()],
  ["payWindow", getI64Decoder()],
  ["disputeWindow", getI64Decoder()],
  ["bump", getU8Decoder()],
]);

async function printConfig(rpc: ReturnType<typeof createSolanaRpc>, configPda: Address) {
  const acc = await fetchEncodedAccount(rpc, configPda);
  if (!acc.exists) return false;
  if (acc.programAddress !== PROGRAM_ID) throw new Error("config account not owned by the program");
  const expected = discriminator("").length; // 8
  const c = configDecoder.decode(acc.data.subarray(expected));
  console.log("config", configPda);
  console.log(JSON.stringify(c, (_, v) => (typeof v === "bigint" ? v.toString() : v), 2));
  return true;
}

async function main() {
  const rpc = createSolanaRpc(RPC_URL);
  const rpcSubscriptions = createSolanaRpcSubscriptions(WS_URL);

  const [configPda] = await getProgramDerivedAddress({ programAddress: PROGRAM_ID, seeds: ["config"] });
  const [programData] = await getProgramDerivedAddress({
    programAddress: LOADER_V3,
    seeds: [addr.encode(PROGRAM_ID)],
  });

  if (await printConfig(rpc, configPda)) {
    console.log("already initialized; nothing to do");
    return;
  }

  const ua = await signer("upgrade-authority");
  const [admin, arbiter, risk, feePayer, treasury] = await Promise.all(
    ["admin", "arbiter", "risk-signer", "fee-payer", "treasury"].map(signer),
  );

  const data = new Uint8Array([
    ...discriminator("initialize_config"),
    ...initArgsEncoder.encode({
      admin: admin.address,
      arbiter: arbiter.address,
      riskSigner: risk.address,
      feePayer: feePayer.address,
      treasury: treasury.address,
      ...SETTINGS,
    }),
  ]);

  const ix = {
    programAddress: PROGRAM_ID,
    accounts: [
      { address: ua.address, role: AccountRole.WRITABLE_SIGNER, signer: ua },
      { address: configPda, role: AccountRole.WRITABLE },
      { address: USDC_MINT, role: AccountRole.READONLY },
      { address: PROGRAM_ID, role: AccountRole.READONLY },
      { address: programData, role: AccountRole.READONLY },
      { address: SYSTEM_PROGRAM, role: AccountRole.READONLY },
    ],
    data,
  };

  const { value: blockhash } = await rpc.getLatestBlockhash().send();
  const msg = pipe(
    createTransactionMessage({ version: 0 }),
    (m) => setTransactionMessageFeePayerSigner(ua, m),
    (m) => setTransactionMessageLifetimeUsingBlockhash(blockhash, m),
    (m) => appendTransactionMessageInstruction(ix, m),
  );
  const tx = await signTransactionMessageWithSigners(msg);
  const sig = getSignatureFromTransaction(tx);
  console.log("initialize_config signature", sig);
  await sendAndConfirmTransactionFactory({ rpc, rpcSubscriptions })(tx as Parameters<ReturnType<typeof sendAndConfirmTransactionFactory>>[0], {
    commitment: "finalized",
  });
  console.log("finalized");
  await printConfig(rpc, configPda);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
