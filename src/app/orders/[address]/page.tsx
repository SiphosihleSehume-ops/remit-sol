"use client";

import { use, useCallback, useState } from "react";
import { useSearchParams } from "next/navigation";
import { Suspense } from "react";
import { usePrivy } from "@privy-io/react-auth";
import { Notice, Rows, Shell, Spinner, timeLeft } from "@/components/ui";
import { ApiError, useApi } from "@/lib/client/api";
import { useMe } from "@/lib/client/me";
import { FINAL, label, reached, STEPS, type Role, type State } from "@/lib/client/status";
import { useSponsored } from "@/lib/client/sponsored";
import { usePolling } from "@/lib/client/poll";

interface OrderView {
  order: string;
  role: Role;
  state: State;
  amount: string;
  fee: string;
  payout: string;
  agentAssigned: boolean;
  deadlines: { accept: number; pay: number | null; dispute: number | null };
}

export default function OrderPage({ params }: { params: Promise<{ address: string }> }) {
  const { address } = use(params);
  return (
    <Suspense fallback={<Shell back="/"><Spinner label="Loading" /></Shell>}>
      <OrderScreen address={address} />
    </Suspense>
  );
}

function OrderScreen({ address }: { address: string }) {
  const justSent = useSearchParams().get("sent") === "1";
  const { ready, authenticated, me } = useMe();
  const { login } = usePrivy();
  const api = useApi();
  const [view, setView] = useState<OrderView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pendingTries, setPendingTries] = useState(0);

  const load = useCallback(async () => {
    try {
      setView(await api<OrderView>(`/api/orders/${address}`));
      setError(null);
    } catch (e) {
      // Right after sending, the order may not be confirmed yet.
      if (e instanceof ApiError && e.code === "order_not_found" && justSent) setPendingTries((n) => n + 1);
      else setError((e as Error).message);
    }
  }, [api, address, justSent]);

  // Poll until the order reaches a final state.
  usePolling(load, 5000, authenticated && !(view && FINAL.has(view.state)));

  if (ready && !authenticated) {
    return (
      <Shell>
        <h1 className="mt-6 text-2xl font-semibold tracking-tight">Log in to see this transfer</h1>
        <p className="text-muted">Use the email address the money was sent to or from.</p>
        <button className="btn btn-primary" onClick={() => login()}>Log in with your email</button>
      </Shell>
    );
  }
  if (error) return <Shell back="/"><Notice tone="error">{error}</Notice></Shell>;
  if (!view || !me) {
    return (
      <Shell back="/">
        <Spinner label={pendingTries > 0 ? "Confirming on Solana…" : "Loading"} />
        {pendingTries > 12 && <Notice tone="warn">This is taking longer than usual. It&apos;s safe to come back later.</Notice>}
      </Shell>
    );
  }

  return (
    <Shell back="/">
      {view.role === "recipient" ? (
        <RecipientView view={view} wallet={me.wallet} onChange={load} />
      ) : view.role === "sender" ? (
        <SenderView view={view} wallet={me.wallet} onChange={load} />
      ) : (
        <AgentView view={view} wallet={me.wallet} onChange={load} />
      )}
      <a
        className="mt-auto text-center text-xs text-muted hover:text-text"
        href={`https://explorer.solana.com/address/${view.order}?cluster=devnet`}
        target="_blank"
        rel="noreferrer"
      >
        View on Solana Explorer (devnet)
      </a>
    </Shell>
  );
}

function useAction(wallet: string, onChange: () => void) {
  const sponsored = useSponsored(wallet);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = async (req: Record<string, unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await sponsored(req);
      // Give the network a moment, then refresh.
      setTimeout(onChange, 2500);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return { busy, error, run };
}

function Timeline({ state }: { state: State }) {
  if (state === "refunded" || state === "disputed") return null;
  return (
    <ol className="flex flex-col gap-3">
      {STEPS.map((s) => {
        const done = reached(state, s.state);
        return (
          <li key={s.state} className="flex items-center gap-3">
            <span
              className={`flex h-6 w-6 items-center justify-center rounded-full border text-xs ${
                done ? "border-accent bg-accent text-[var(--accent-ink)]" : "border-border text-muted"
              }`}
              aria-hidden
            >
              {done ? "✓" : ""}
            </span>
            <span className={done ? "font-medium" : "text-muted"}>{s.title}</span>
          </li>
        );
      })}
    </ol>
  );
}

function SenderView({ view, wallet, onChange }: { view: OrderView; wallet: string; onChange: () => void }) {
  const { busy, error, run } = useAction(wallet, onChange);
  const link = typeof window !== "undefined" ? `${window.location.origin}/orders/${view.order}` : "";
  const share = `https://wa.me/?text=${encodeURIComponent(`I've sent you ${view.payout} with RemitSol. When it arrives, confirm here: ${link}`)}`;

  return (
    <>
      <div>
        <p className="text-sm text-muted">Transfer</p>
        <h1 className="text-2xl font-semibold tracking-tight">{label(view.state, "sender")}</h1>
      </div>
      <div className="card px-4 py-1">
        <Rows rows={[["They receive", view.payout, true], ["Held in escrow", view.amount], ["Fee", view.fee]]} />
      </div>
      <Timeline state={view.state} />
      {view.state === "funded" && (
        <p className="text-sm text-muted">If no agent takes it within {timeLeft(view.deadlines.accept)}, you get everything back.</p>
      )}
      {view.state === "refunded" && <Notice>Your money, including the fee, was returned.</Notice>}
      {view.state === "disputed" && <Notice tone="warn">The money is on hold while we review what happened.</Notice>}
      {!FINAL.has(view.state) && (
        <a className="btn btn-secondary" href={share} target="_blank" rel="noreferrer">
          Tell them on WhatsApp
        </a>
      )}
      {/* The server enforces the dispute window and explains if it has closed. */}
      {view.state === "paid" && (
        <button className="btn btn-danger" disabled={busy} onClick={() => run({ action: "dispute", order: view.order })}>
          Something&apos;s wrong
        </button>
      )}
      {error && <Notice tone="error">{error}</Notice>}
    </>
  );
}

function RecipientView({ view, wallet, onChange }: { view: OrderView; wallet: string; onChange: () => void }) {
  const { busy, error, run } = useAction(wallet, onChange);

  if (view.state === "paid") {
    return (
      <>
        <h1 className="mt-4 text-2xl font-semibold tracking-tight">Did you receive {view.payout}?</h1>
        <p className="text-muted">Check your bank account or mobile money before you answer.</p>
        <button className="btn btn-primary" disabled={busy} onClick={() => run({ action: "confirm_receipt", order: view.order })}>
          {busy ? "Confirming…" : "Yes, I received it"}
        </button>
        <button className="btn btn-danger" disabled={busy} onClick={() => run({ action: "dispute", order: view.order })}>
          No, I didn&apos;t
        </button>
        {error && <Notice tone="error">{error}</Notice>}
        <p className="text-xs text-muted">Demo: the naira payout is simulated.</p>
      </>
    );
  }
  return (
    <>
      <p className="text-sm text-muted">Money for you</p>
      <h1 className="text-2xl font-semibold tracking-tight">{label(view.state, "recipient")}</h1>
      <p className="money text-3xl font-semibold">{view.payout}</p>
      {view.state === "released" && <Notice>Thanks for confirming.</Notice>}
      {view.state === "disputed" && <Notice tone="warn">We&apos;re reviewing this transfer and will be in touch.</Notice>}
    </>
  );
}

function AgentView({ view, wallet, onChange }: { view: OrderView; wallet: string; onChange: () => void }) {
  const { busy, error, run } = useAction(wallet, onChange);
  const [proof, setProof] = useState("");

  return (
    <>
      <div>
        <p className="text-sm text-muted">Payout order</p>
        <h1 className="text-2xl font-semibold tracking-tight">{label(view.state, "agent")}</h1>
      </div>
      <div className="card px-4 py-1">
        <Rows rows={[["Pay the recipient", view.payout, true], ["You receive", view.amount]]} />
      </div>
      {view.role === "open_to_agents" && view.state === "funded" && (
        <>
          <p className="text-sm text-muted">
            Accepting holds {view.amount} of your bond until this is settled. Accept within {timeLeft(view.deadlines.accept)}.
          </p>
          <button className="btn btn-primary" disabled={busy} onClick={() => run({ action: "accept_order", order: view.order })}>
            {busy ? "Accepting…" : "Accept this order"}
          </button>
        </>
      )}
      {view.role === "agent" && view.state === "accepted" && (
        <>
          <p className="text-sm text-muted">Pay out within {view.deadlines.pay ? timeLeft(view.deadlines.pay) : "the deadline"}, or 10% of the amount comes out of your bond.</p>
          <label className="block">
            <span className="label">Payout reference (bank or mobile money)</span>
            <input className="field money" value={proof} onChange={(e) => setProof(e.target.value)} placeholder="e.g. GTB-2026-118734" />
          </label>
          <button className="btn btn-primary" disabled={busy || proof.trim().length < 4} onClick={() => run({ action: "mark_paid", order: view.order, proofRef: proof })}>
            {busy ? "Saving…" : "I've paid"}
          </button>
          <p className="text-xs text-muted">Only a fingerprint (hash) of the reference is stored on-chain.</p>
        </>
      )}
      {view.state === "paid" && <Notice>Waiting for the recipient to confirm. If they don&apos;t, it settles to you automatically.</Notice>}
      {error && <Notice tone="error">{error}</Notice>}
    </>
  );
}
