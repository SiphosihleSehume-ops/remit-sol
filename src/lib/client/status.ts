/** Plain-language labels for on-chain states, per viewer. */
export type State = "funded" | "accepted" | "paid" | "released" | "refunded" | "disputed";
export type Role = "sender" | "recipient" | "agent" | "open_to_agents";

export const FINAL: ReadonlySet<State> = new Set(["released", "refunded"]);

export function label(state: State, role: Role): string {
  const sender: Record<State, string> = {
    funded: "Finding a payout agent",
    accepted: "Agent is paying out",
    paid: "Paid out",
    released: "Delivered",
    refunded: "Refunded to you",
    disputed: "We're looking into it",
  };
  const recipient: Record<State, string> = {
    funded: "Money on the way",
    accepted: "Money on the way",
    paid: "Did you receive it?",
    released: "Received",
    refunded: "Cancelled",
    disputed: "We're looking into it",
  };
  const agent: Record<State, string> = {
    funded: "Open",
    accepted: "Pay the recipient",
    paid: "Waiting for confirmation",
    released: "Settled to you",
    refunded: "Refunded to sender",
    disputed: "Under review",
  };
  return (role === "sender" ? sender : role === "recipient" ? recipient : agent)[state];
}

/** Steps shown on the timeline (sender view). */
export const STEPS: { state: State; title: string }[] = [
  { state: "funded", title: "Sent" },
  { state: "accepted", title: "Agent assigned" },
  { state: "paid", title: "Paid out" },
  { state: "released", title: "Delivered" },
];
const ORDER: State[] = ["funded", "accepted", "paid", "released"];
export const reached = (current: State, step: State) => ORDER.indexOf(current) >= ORDER.indexOf(step);
