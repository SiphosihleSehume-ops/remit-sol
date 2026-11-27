import {
  appendTransactionMessageInstructions,
  createSolanaRpc,
  createSolanaRpcSubscriptions,
  createTransactionMessage,
  getSignatureFromTransaction,
  pipe,
  sendAndConfirmTransactionFactory,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  signTransactionMessageWithSigners,
  type Commitment,
  type Instruction,
  type TransactionSigner,
} from "@solana/kit";

export type SolanaClients = ReturnType<typeof solanaClients>;

/** Devnet serves websockets on the same host; a local validator uses RPC port + 1. */
export function solanaClients(rpcUrl: string, wsUrl?: string) {
  const ws =
    wsUrl ?? rpcUrl.replace(/^http/, "ws").replace(/:(\d+)$/, (_, p: string) => `:${Number(p) + 1}`);
  return { rpc: createSolanaRpc(rpcUrl), rpcSubscriptions: createSolanaRpcSubscriptions(ws) };
}

/**
 * Sign with every signer referenced by the instructions (plus the fee payer)
 * and wait for `commitment`. Returns the transaction signature.
 */
export async function sendInstructions(
  { rpc, rpcSubscriptions }: SolanaClients,
  feePayer: TransactionSigner,
  instructions: Instruction[],
  commitment: Commitment = "confirmed",
): Promise<string> {
  const { value: blockhash } = await rpc.getLatestBlockhash({ commitment }).send();
  const message = pipe(
    createTransactionMessage({ version: 0 }),
    (m) => setTransactionMessageFeePayerSigner(feePayer, m),
    (m) => setTransactionMessageLifetimeUsingBlockhash(blockhash, m),
    (m) => appendTransactionMessageInstructions(instructions, m),
  );
  const tx = await signTransactionMessageWithSigners(message);
  const signature = getSignatureFromTransaction(tx);
  await sendAndConfirmTransactionFactory({ rpc, rpcSubscriptions })(
    tx as Parameters<ReturnType<typeof sendAndConfirmTransactionFactory>>[0],
    { commitment },
  );
  return signature;
}
