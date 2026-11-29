"use client";

import Link from "next/link";
import { useCallback, useState } from "react";
import { Notice, PinField, Rows, Shell, Spinner, timeLeft } from "@/components/ui";
import { ApiError, useApi } from "@/lib/client/api";
import { useMe } from "@/lib/client/me";
import { usePolling } from "@/lib/client/poll";
import { useSponsored } from "@/lib/client/sponsored";
import { label, type State } from "@/lib/client/status";

interface Row {
  order: string;
  state: State;
  amount: string;
  payout: string;
  acceptBy: number;
  payBy: number | null;
  fitsBond: boolean;
}
interface Board {
  agent: { approved: boolean; bonded: string; available: string };
  open: Row[];
  mine: Row[];
}

export default function AgentPage() {
  const { me, refresh } = useMe();
  const api = useApi();
  const [board, setBoard] = useState<Board | null>(null);
  const [notAgent, setNotAgent] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setBoard(await api<Board>("/api/agent/orders"));
      setNotAgent(false);
    } catch (e) {
      if (e instanceof ApiError && e.code === "not_agent") setNotAgent(true);
      else setError((e as Error).message);
    }
  }, [api]);

  usePolling(load, 10_000, !!me);

  if (!me) return <Shell back="/"><Spinner label="Loading" /></Shell>;
  if (notAgent) return <Register wallet={me.wallet} onDone={() => { void refresh(); void load(); }} />;
  if (error) return <Shell back="/"><Notice tone="error">{error}</Notice></Shell>;
  if (!board) return <Shell back="/"><Spinner label="Loading" /></Shell>;

  return (
    <Shell back="/">
      <h1 className="mt-2 text-2xl font-semibold tracking-tight">Payout agent</h1>
      {!board.agent.approved && <Notice tone="warn">Waiting for approval. You can add your bond meanwhile.</Notice>}
      <div className="card px-4 py-1">
        <Rows rows={[["Bond", board.agent.bonded], ["Available for new orders", board.agent.available, true]]} />
      </div>
      <Bond wallet={me.wallet} onDone={load} />

      <OrderList title="Your orders" rows={board.mine} empty="No active orders." />
      {board.agent.approved && <OrderList title="Open orders" rows={board.open} empty="No open orders right now." showFit />}
    </Shell>
  );
}

function OrderList({ title, rows, empty, showFit }: { title: string; rows: Row[]; empty: string; showFit?: boolean }) {
  return (
    <section className="flex flex-col gap-2">
      <h2 className="text-sm font-medium text-muted">{title}</h2>
      {rows.length === 0 ? (
        <p className="text-sm text-muted">{empty}</p>
      ) : (
        <ul className="card divide-y divide-border">
          {rows.map((r) => (
            <li key={r.order}>
              <Link href={`/orders/${r.order}`} className="flex items-center justify-between gap-3 px-4 py-3 hover:bg-bg">
                <div>
                  <p className="money font-medium">{r.payout}</p>
                  <p className="text-sm text-muted">
                    {label(r.state, "agent")}
                    {r.state === "funded" && ` · accept within ${timeLeft(r.acceptBy)}`}
                    {r.state === "accepted" && r.payBy && ` · pay within ${timeLeft(r.payBy)}`}
                  </p>
                </div>
                <div className="text-right">
                  <p className="money text-sm">{r.amount}</p>
                  {showFit && !r.fitsBond && <p className="text-xs text-warn">Needs more bond</p>}
                </div>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function Register({ wallet, onDone }: { wallet: string; onDone: () => void }) {
  const sponsored = useSponsored(wallet);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const go = async () => {
    setBusy(true);
    setError(null);
    try {
      await sponsored({ action: "register_agent" });
      setTimeout(onDone, 2500);
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
    }
  };
  return (
    <Shell back="/">
      <h1 className="mt-2 text-2xl font-semibold tracking-tight">Become a payout agent</h1>
      <p className="text-muted">
        Agents pay recipients in naira and receive the USDC from escrow once the recipient confirms. You lock a
        USDC bond; if you accept an order and don&apos;t pay in time, 10% of that order comes out of your bond.
      </p>
      <p className="text-sm text-muted">After you register, an admin approves your account.</p>
      {error && <Notice tone="error">{error}</Notice>}
      <button className="btn btn-primary" disabled={busy} onClick={go}>{busy ? "Registering…" : "Register"}</button>
    </Shell>
  );
}

function Bond({ wallet, onDone }: { wallet: string; onDone: () => void }) {
  const sponsored = useSponsored(wallet);
  const [mode, setMode] = useState<"deposit_bond" | "withdraw_bond" | null>(null);
  const [amount, setAmount] = useState("");
  const [pin, setPin] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const go = async () => {
    if (!mode) return;
    setBusy(true);
    setError(null);
    try {
      await sponsored({ action: mode, amountUsdc: amount }, { pin: mode === "withdraw_bond" ? pin : undefined });
      setMode(null);
      setAmount("");
      setPin("");
      setTimeout(onDone, 2500);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  if (!mode) {
    return (
      <div className="grid grid-cols-2 gap-3">
        <button className="btn btn-secondary" onClick={() => setMode("deposit_bond")}>Add bond</button>
        <button className="btn btn-secondary" onClick={() => setMode("withdraw_bond")}>Withdraw</button>
      </div>
    );
  }
  return (
    <div className="card flex flex-col gap-3 p-4">
      <label className="block">
        <span className="label">{mode === "deposit_bond" ? "USDC to add" : "USDC to withdraw"}</span>
        <input className="field money" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value.replace(/[^\d.]/g, ""))} placeholder="10" autoFocus />
      </label>
      {mode === "withdraw_bond" && <PinField value={pin} onChange={setPin} />}
      {mode === "withdraw_bond" && <p className="text-xs text-muted">Only bond not held by active orders can be withdrawn.</p>}
      {error && <Notice tone="error">{error}</Notice>}
      <div className="grid grid-cols-2 gap-3">
        <button className="btn btn-secondary" onClick={() => { setMode(null); setError(null); }}>Cancel</button>
        <button className="btn btn-primary" disabled={busy || !amount || (mode === "withdraw_bond" && pin.length < 4)} onClick={go}>
          {busy ? "Working…" : "Confirm"}
        </button>
      </div>
    </div>
  );
}
