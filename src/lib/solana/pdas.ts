import { getAddressEncoder, getProgramDerivedAddress, getU64Encoder, address, type Address } from "@solana/kit";
import { REMIT_ESCROW_PROGRAM_ADDRESS } from "@/generated/remit-escrow";

/** Seeds mirror programs/remit_escrow/src/state.rs. */
const programAddress = REMIT_ESCROW_PROGRAM_ADDRESS;
const enc = getAddressEncoder();
export const LOADER_V3 = address("BPFLoaderUpgradeab1e11111111111111111111111");

const pda = async (seeds: (string | Uint8Array)[]) => (await getProgramDerivedAddress({ programAddress, seeds }))[0];

export const configPda = () => pda(["config"]);
export const agentPda = (authority: Address) => pda(["agent", enc.encode(authority) as Uint8Array]);
export const bondVaultPda = async (authority: Address) =>
  pda(["bond_vault", enc.encode(await agentPda(authority)) as Uint8Array]);
export const orderPda = (sender: Address, orderId: bigint) =>
  pda(["order", enc.encode(sender) as Uint8Array, getU64Encoder().encode(orderId) as Uint8Array]);
export const vaultPda = async (order: Address) => pda(["vault", enc.encode(order) as Uint8Array]);
export const programDataPda = async () =>
  (await getProgramDerivedAddress({ programAddress: LOADER_V3, seeds: [enc.encode(programAddress)] }))[0];
