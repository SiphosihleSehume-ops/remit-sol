import {
  createNoopSigner,
  getBase58Decoder,
  type Address,
  type Base58EncodedBytes,
  type Instruction,
  type Rpc,
  type SolanaRpcApi,
} from "@solana/kit";
import { findAssociatedTokenPda, TOKEN_PROGRAM_ADDRESS } from "@solana-program/token";
import {
  ORDER_DISCRIMINATOR,
  OrderState,
  REMIT_ESCROW_PROGRAM_ADDRESS,
  getOrderDecoder,
  fetchConfig,
  fetchMaybeAgent,
  fetchMaybeOrder,
  getAcceptOrderInstructionAsync,
  getConfirmReceiptInstructionAsync,
  getCreateOrderInstructionAsync,
  getDepositBondInstructionAsync,
  getDisputeInstruction,
  getMarkPaidInstruction,
  getRefundInstructionAsync,
  getRegisterAgentInstructionAsync,
  getReleaseInstructionAsync,
  getWithdrawBondInstructionAsync,
  type Config,
  type Order,
} from "@/generated/remit-escrow";
import { agentPda, bondVaultPda, configPda, orderPda } from "@/lib/solana/pdas";

/** Reads and instruction builders for the escrow program. No signing here. */

type AnyRpc = Rpc<SolanaRpcApi>;

let cachedConfig: { at: number; value: Config } | undefined;

/** On-chain config, cached 30 s. Rates here are the source of truth for quotes. */
export async function getConfig(rpc: AnyRpc): Promise<Config> {
  if (cachedConfig && Date.now() - cachedConfig.at < 30_000) return cachedConfig.value;
  const acc = await fetchConfig(rpc, await configPda());
  cachedConfig = { at: Date.now(), value: acc.data };
  return acc.data;
}

export const ata = async (owner: Address, mint: Address) =>
  (await findAssociatedTokenPda({ owner, mint, tokenProgram: TOKEN_PROGRAM_ADDRESS }))[0];

export async function getOrder(rpc: AnyRpc, order: Address): Promise<Order | null> {
  const acc = await fetchMaybeOrder(rpc, order);
  return acc.exists ? acc.data : null;
}

export async function getAgent(rpc: AnyRpc, authority: Address) {
  const acc = await fetchMaybeAgent(rpc, await agentPda(authority));
  return acc.exists ? acc.data : null;
}

/** All order accounts (fine at demo scale; filter client-side). */
export async function listOrders(rpc: AnyRpc): Promise<{ address: Address; order: Order }[]> {
  const disc = getBase58Decoder().decode(ORDER_DISCRIMINATOR) as Base58EncodedBytes;
  const rows = await rpc
    .getProgramAccounts(REMIT_ESCROW_PROGRAM_ADDRESS, {
      encoding: "base64",
      filters: [{ memcmp: { offset: 0n, bytes: disc, encoding: "base58" } }],
    })
    .send();
  const decoder = getOrderDecoder();
  return rows.map((r) => ({
    address: r.pubkey,
    order: decoder.decode(new Uint8Array(Buffer.from(r.account.data[0], "base64"))),
  }));
}

export const stateName = (s: OrderState) =>
  (["funded", "accepted", "paid", "released", "refunded", "disputed"] as const)[s];

// ------------------------------------------------------------ sponsored user actions
// The user and fee payer appear as no-op signers: the server compiles the
// message, the user's wallet adds its signature, the fee payer signs last.

export async function buildCreateOrder(p: {
  sender: Address;
  feePayer: Address;
  mint: Address;
  orderId: bigint;
  recipient: Address;
  amount: bigint;
  config: Config;
  riskSigner?: Address;
}): Promise<Instruction> {
  return getCreateOrderInstructionAsync({
    sender: createNoopSigner(p.sender),
    feePayer: createNoopSigner(p.feePayer),
    mint: p.mint,
    senderToken: await ata(p.sender, p.mint),
    order: await orderPda(p.sender, p.orderId),
    riskSigner: p.riskSigner ? createNoopSigner(p.riskSigner) : undefined,
    orderId: p.orderId,
    recipient: p.recipient,
    amount: p.amount,
    expectedZarPerUsdMicro: p.config.zarPerUsdMicro,
    expectedNgnPerZarMicro: p.config.ngnPerZarMicro,
    expectedFeeBps: p.config.feeBps,
  });
}

export const buildAccept = (agent: Address, order: Address) =>
  getAcceptOrderInstructionAsync({ agentAuthority: createNoopSigner(agent), order });

export const buildMarkPaid = (agent: Address, order: Address, proofHash: Uint8Array) =>
  getMarkPaidInstruction({ agentAuthority: createNoopSigner(agent), order, proofHash });

export const buildDispute = (party: Address, order: Address) =>
  getDisputeInstruction({ party: createNoopSigner(party), order });

export async function buildConfirmReceipt(recipient: Address, feePayer: Address, orderAddr: Address, o: Order) {
  return getConfirmReceiptInstructionAsync({
    recipient: createNoopSigner(recipient),
    payer: createNoopSigner(feePayer),
    order: orderAddr,
    mint: o.mint,
    agent: await agentPda(o.agent),
    agentAuthority: o.agent,
    agentToken: await ata(o.agent, o.mint),
    treasury: o.treasury,
    treasuryToken: await ata(o.treasury, o.mint),
    feePayer: o.feePayer,
  });
}

export const buildRegisterAgent = (authority: Address, feePayer: Address, mint: Address) =>
  getRegisterAgentInstructionAsync({ authority: createNoopSigner(authority), feePayer: createNoopSigner(feePayer), mint });

export async function buildBond(kind: "deposit" | "withdraw", authority: Address, mint: Address, amount: bigint) {
  const input = { authority: createNoopSigner(authority), mint, agentToken: await ata(authority, mint), amount };
  return kind === "deposit" ? getDepositBondInstructionAsync(input) : getWithdrawBondInstructionAsync(input);
}

// ------------------------------------------------------------ permissionless (run by our job)

export async function buildRelease(payer: Address, orderAddr: Address, o: Order) {
  return getReleaseInstructionAsync({
    payer: createNoopSigner(payer),
    order: orderAddr,
    mint: o.mint,
    agent: await agentPda(o.agent),
    agentAuthority: o.agent,
    agentToken: await ata(o.agent, o.mint),
    treasury: o.treasury,
    treasuryToken: await ata(o.treasury, o.mint),
    feePayer: o.feePayer,
  });
}

const NO_AGENT = "11111111111111111111111111111111";

export async function buildRefund(payer: Address, orderAddr: Address, o: Order) {
  const accepted = o.agent !== NO_AGENT;
  return getRefundInstructionAsync({
    payer: createNoopSigner(payer),
    order: orderAddr,
    mint: o.mint,
    sender: o.sender,
    senderToken: await ata(o.sender, o.mint),
    agent: accepted ? await agentPda(o.agent) : undefined,
    bondVault: accepted ? await bondVaultPda(o.agent) : undefined,
    feePayer: o.feePayer,
  });
}

/** What the scheduled job should do with an order right now, if anything. */
export function settlementDue(o: Order, nowSec: bigint): "release" | "refund" | null {
  if (o.state === OrderState.Paid && nowSec > o.paidAt + o.disputeWindow) return "release";
  if (o.state === OrderState.Funded && nowSec > o.acceptDeadline) return "refund";
  if (o.state === OrderState.Accepted && nowSec > o.payDeadline) return "refund";
  return null;
}
