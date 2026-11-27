/**
 * End-to-end check of the generated Codama client against a LOCAL validator:
 * config -> agent + bond -> create -> accept -> mark_paid -> confirm_receipt.
 * Sender, recipient and agent hold 0 SOL; the fee payer sponsors every tx.
 *
 *   npm run e2e:local        (starts nothing; expects solana-test-validator
 *                             with the program loaded, see README)
 *
 * Uses a throwaway local USDC-like mint, because the devnet USDC mint
 * authority is Circle's. Keys for roles come from ~/.config/remit-sol.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  address,
  airdropFactory,
  createKeyPairSignerFromBytes,
  generateKeyPairSigner,
  lamports,
  type KeyPairSigner,
} from "@solana/kit";
import { getCreateAccountInstruction } from "@solana-program/system";
import {
  TOKEN_PROGRAM_ADDRESS,
  fetchToken,
  findAssociatedTokenPda,
  getCreateAssociatedTokenIdempotentInstructionAsync,
  getInitializeMintInstruction,
  getMintSize,
  getMintToInstruction,
} from "@solana-program/token";

import * as escrow from "../src/generated/remit-escrow";
import { agentPda, configPda, orderPda, programDataPda } from "../src/lib/solana/pdas";
import { sendInstructions, solanaClients } from "../src/lib/solana/send";

const RPC = process.env.SOLANA_RPC_URL ?? "http://127.0.0.1:8899";
if (!/127\.0\.0\.1|localhost/.test(RPC)) throw new Error("e2e-local refuses to run against a non-local RPC");
const KEYS = process.env.REMIT_KEY_DIR ?? join(homedir(), ".config/remit-sol");
const USDC = 1_000_000n;

const load = (n: string) =>
  createKeyPairSignerFromBytes(new Uint8Array(JSON.parse(readFileSync(join(KEYS, `${n}.json`), "utf8"))));

async function main() {
  const clients = solanaClients(RPC);
  const { rpc } = clients;
  const airdrop = airdropFactory(clients);
  const [ua, admin, arbiter, risk, feePayer, treasury] = await Promise.all(
    ["upgrade-authority", "admin", "arbiter", "risk-signer", "fee-payer", "treasury"].map(load),
  );
  for (const s of [ua, admin, feePayer]) {
    await airdrop({ recipientAddress: s.address, lamports: lamports(20_000_000_000n), commitment: "confirmed" });
  }
  const send = (payer: KeyPairSigner, ixs: Parameters<typeof sendInstructions>[2]) =>
    sendInstructions(clients, payer, ixs);
  const ata = async (owner: string, mint: string) =>
    (await findAssociatedTokenPda({ owner: address(owner), mint: address(mint), tokenProgram: TOKEN_PROGRAM_ADDRESS }))[0];
  const balance = async (owner: string, mint: string) => {
    try {
      return (await fetchToken(rpc, await ata(owner, mint))).data.amount;
    } catch {
      return 0n;
    }
  };

  // ---- throwaway mint (6 decimals) ----
  const mint = await generateKeyPairSigner();
  const space = BigInt(getMintSize());
  const rent = await rpc.getMinimumBalanceForRentExemption(space).send();
  await send(feePayer, [
    getCreateAccountInstruction({ payer: feePayer, newAccount: mint, lamports: rent, space, programAddress: TOKEN_PROGRAM_ADDRESS }),
    getInitializeMintInstruction({ mint: mint.address, decimals: 6, mintAuthority: ua.address }),
  ]);

  // ---- config (upgrade authority only) ----
  const programData = await programDataPda();
  const sig = {} as Record<string, string>;
  sig.initializeConfig = await send(ua, [
    await escrow.getInitializeConfigInstructionAsync({
      upgradeAuthority: ua,
      mint: mint.address,
      programData,
      admin: admin.address,
      arbiter: arbiter.address,
      riskSigner: risk.address,
      feePayer: feePayer.address,
      treasury: treasury.address,
      feeBps: 200,
      penaltyBps: 1000,
      zarPerUsdMicro: 18_000_000n,
      ngnPerZarMicro: 45_000_000n,
      rateMaxAge: 86_400n,
      highValueLimit: 55_555_555n,
      acceptWindow: 900n,
      payWindow: 1_800n,
      disputeWindow: 3_600n,
    }),
  ]);
  const config = await escrow.fetchConfig(rpc, await configPda());
  assert.equal(config.data.mint, mint.address);

  // ---- people with zero SOL ----
  const [sender, recipient, agent] = await Promise.all([1, 2, 3].map(() => generateKeyPairSigner()));
  const mintTo = async (owner: KeyPairSigner, amount: bigint) => [
    await getCreateAssociatedTokenIdempotentInstructionAsync({ payer: feePayer, owner: owner.address, mint: mint.address }),
    getMintToInstruction({ mint: mint.address, token: await ata(owner.address, mint.address), mintAuthority: ua, amount }),
  ];
  await send(feePayer, [...(await mintTo(sender, 500n * USDC)), ...(await mintTo(agent, 200n * USDC))]);

  // ---- agent: register (sponsored), approve (admin), bond ----
  sig.registerAgent = await send(feePayer, [
    await escrow.getRegisterAgentInstructionAsync({ authority: agent, feePayer, mint: mint.address }),
  ]);
  const agentAccount = await agentPda(agent.address);
  sig.approve = await send(admin, [
    await escrow.getSetAgentApprovalInstructionAsync({ admin, agent: agentAccount, approved: true }),
  ]);
  sig.depositBond = await send(feePayer, [
    await escrow.getDepositBondInstructionAsync({
      authority: agent,
      mint: mint.address,
      agentToken: await ata(agent.address, mint.address),
      amount: 200n * USDC,
    }),
  ]);

  // ---- order lifecycle ----
  const orderId = 1n;
  const order = await orderPda(sender.address, orderId);
  sig.createOrder = await send(feePayer, [
    await escrow.getCreateOrderInstructionAsync({
      sender,
      feePayer,
      mint: mint.address,
      senderToken: await ata(sender.address, mint.address),
      order,
      orderId,
      recipient: recipient.address,
      amount: 50n * USDC, // below the 55.56 USDC high-value limit
      expectedZarPerUsdMicro: 18_000_000n,
      expectedNgnPerZarMicro: 45_000_000n,
      expectedFeeBps: 200,
    }),
  ]);
  let o = await escrow.fetchOrder(rpc, order);
  assert.equal(o.data.state, escrow.OrderState.Funded);
  assert.equal(o.data.fee, 1n * USDC);
  assert.equal(o.data.payoutNgnKobo, 4_050_000n); // N40,500

  sig.acceptOrder = await send(feePayer, [
    await escrow.getAcceptOrderInstructionAsync({ agentAuthority: agent, order }),
  ]);
  sig.markPaid = await send(feePayer, [
    escrow.getMarkPaidInstruction({ agentAuthority: agent, order, proofHash: new Uint8Array(32).fill(7) }),
  ]);
  o = await escrow.fetchOrder(rpc, order);
  assert.equal(o.data.state, escrow.OrderState.Paid);

  sig.confirmReceipt = await send(feePayer, [
    await escrow.getConfirmReceiptInstructionAsync({
      recipient,
      payer: feePayer,
      order,
      mint: mint.address,
      agent: agentAccount,
      agentAuthority: agent.address,
      agentToken: await ata(agent.address, mint.address),
      treasury: treasury.address,
      treasuryToken: await ata(treasury.address, mint.address),
      feePayer: feePayer.address,
    }),
  ]);
  o = await escrow.fetchOrder(rpc, order);
  assert.equal(o.data.state, escrow.OrderState.Released);

  const result = {
    agentUsdc: await balance(agent.address, mint.address),
    treasuryUsdc: await balance(treasury.address, mint.address),
    senderUsdc: await balance(sender.address, mint.address),
    senderSol: (await rpc.getBalance(sender.address).send()).value,
    recipientSol: (await rpc.getBalance(recipient.address).send()).value,
    agentSol: (await rpc.getBalance(agent.address).send()).value,
  };
  assert.equal(result.agentUsdc, 50n * USDC);
  assert.equal(result.treasuryUsdc, 1n * USDC);
  assert.equal(result.senderUsdc, 449n * USDC);
  assert.deepEqual([result.senderSol, result.recipientSol, result.agentSol], [0n, 0n, 0n]);

  console.log(JSON.stringify({ signatures: sig, ...result }, (_, v) => (typeof v === "bigint" ? v.toString() : v), 2));
  console.log("e2e-local passed");
}

main().then(() => process.exit(0), (e) => {
  console.error(e);
  process.exit(1);
});
