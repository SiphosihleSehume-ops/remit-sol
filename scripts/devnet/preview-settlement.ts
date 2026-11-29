import { env } from "@/lib/config";
import { solanaClients } from "@/lib/solana/send";
import {
  listOrders,
  settlementDue,
  stateName,
} from "@/lib/escrow/chain";
import { formatUsdc } from "@/lib/payments/quote";

async function main() {
  const e = env();
  const clients = solanaClients(e.SOLANA_RPC_URL, e.SOLANA_WS_URL);

  const now = BigInt(Math.floor(Date.now() / 1000));
  const orders = await listOrders(clients.rpc);

  console.log("\n========== REMIT SOL SETTLEMENT PREVIEW ==========");
  console.log("Network:", e.SOLANA_RPC_URL);
  console.log("Checked at:", new Date(Number(now) * 1000).toISOString());
  console.log("Total orders:", orders.length);
  console.log("--------------------------------------------------");

  let releases = 0;
  let refunds = 0;
  let notDue = 0;

  for (const item of orders) {
    const { address, order } = item;
    const action = settlementDue(order, now);

    if (action === "release") releases++;
    else if (action === "refund") refunds++;
    else notDue++;

    console.log("\nOrder:", address);
    console.log("State:", stateName(order.state));
    console.log("Amount:", formatUsdc(order.amount));
    console.log("Fee:", formatUsdc(order.fee));
    console.log("Settlement action:", action ?? "NONE");

    if (order.state === 0) {
      console.log(
        "Accept deadline:",
        new Date(Number(order.acceptDeadline) * 1000).toISOString()
      );
    }

    if (order.state === 1 && order.payDeadline) {
      console.log(
        "Payment deadline:",
        new Date(Number(order.payDeadline) * 1000).toISOString()
      );
    }

    if (order.state === 2) {
      console.log(
        "Dispute deadline:",
        new Date(
          Number(order.paidAt + order.disputeWindow) * 1000
        ).toISOString()
      );
    }

    console.log("--------------------------------------------------");
  }

  console.log("\n================ SUMMARY ========================");
  console.log("Total orders:", orders.length);
  console.log("Releases due:", releases);
  console.log("Refunds due:", refunds);
  console.log("No action due:", notDue);
  console.log("==================================================");
  console.log("READ-ONLY PREVIEW: No transactions were submitted.");
}

main().catch((error) => {
  console.error("Settlement preview failed:", error);
  process.exitCode = 1;
});
