"use client";

import { useRouter } from "next/navigation";
import { useCallback, useEffect, useState } from "react";
import { Notice, PinField, Rows, Shell, Spinner } from "@/components/ui";
import { ApiError, useApi } from "@/lib/client/api";
import { useMe } from "@/lib/client/me";
import { usePolling } from "@/lib/client/poll";
import { useSponsored } from "@/lib/client/sponsored";

interface Recipient {
  id: string;
  full_name: string;
  email: string | null;
  phone_number: string | null;
}

interface Quote {
  quoteId: string;
  expiresAt: string;
  recipient: string;
  send: string;
  fee: string;
  total: string;
  receives: string;
  rate: string;
  usdc: { amount: string; fee: string; total: string };
  highValue: boolean;
}

export default function SendPage() {
  const { me, authenticated, ready } = useMe();
  const [recipient, setRecipient] = useState<Recipient | null>(null);
  const [quote, setQuote] = useState<Quote | null>(null);

  if (ready && !authenticated) {
    return (
      <Shell back="/">
        <Notice>Log in first.</Notice>
      </Shell>
    );
  }
  if (!me) return <Shell back="/"><Spinner label="Loading" /></Shell>;

  if (!recipient) return <PickRecipient onPick={setRecipient} />;
  if (!quote) return <EnterAmount recipient={recipient} onBack={() => setRecipient(null)} onQuote={setQuote} />;
  return <Confirm quote={quote} wallet={me.wallet} onBack={() => setQuote(null)} />;
}

function PickRecipient({ onPick }: { onPick: (r: Recipient) => void }) {
  const api = useApi();
  const [list, setList] = useState<Recipient[] | null>(null);
  const [adding, setAdding] = useState(false);
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [phone, setPhone] = useState("+234");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const { recipients } = await api<{ recipients: Recipient[] }>("/api/recipients");
      setList(recipients);
      if (recipients.length === 0) setAdding(true);
    } catch (e) {
      setError((e as Error).message);
    }
  }, [api]);
  usePolling(load, null);

  const add = async () => {
    setBusy(true);
    setError(null);
    try {
      const { recipient } = await api<{ recipient: Recipient }>("/api/recipients", { body: { fullName: name, email, phone } });
      onPick(recipient);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Shell back="/">
      <h1 className="mt-2 text-2xl font-semibold tracking-tight">Who are you sending to?</h1>
      {!list && !error && <Spinner label="Loading" />}
      {list && list.length > 0 && !adding && (
        <>
          <ul className="card divide-y divide-border">
            {list.map((r) => (
              <li key={r.id}>
                <button onClick={() => onPick(r)} className="flex w-full items-center justify-between px-4 py-3 text-left hover:bg-bg">
                  <span className="font-medium">{r.full_name}</span>
                  <span className="truncate text-sm text-muted">{r.email ?? r.phone_number}</span>
                </button>
              </li>
            ))}
          </ul>
          <button className="btn btn-secondary" onClick={() => setAdding(true)}>Add someone new</button>
        </>
      )}
      {adding && (
        <div className="flex flex-col gap-4">
          <label className="block">
            <span className="label">Their full name</span>
            <input className="field" value={name} onChange={(e) => setName(e.target.value)} autoComplete="name" />
          </label>
          <label className="block">
            <span className="label">Their email</span>
            <input className="field" value={email} onChange={(e) => setEmail(e.target.value)} inputMode="email" autoComplete="email" type="email" />
            <span className="mt-1 block text-xs text-muted">They log in with this email to confirm the money arrived.</span>
          </label>
          <label className="block">
            <span className="label">Their WhatsApp number (optional)</span>
            <input className="field money" value={phone} onChange={(e) => setPhone(e.target.value)} inputMode="tel" autoComplete="tel" />
          </label>
          {error && <Notice tone="error">{error}</Notice>}
          <button className="btn btn-primary" disabled={busy || name.trim().length < 2 || !/^\S+@\S+\.\S+$/.test(email.trim())} onClick={add}>
            {busy ? "Adding…" : "Continue"}
          </button>
          {list && list.length > 0 && (
            <button className="btn btn-secondary" onClick={() => setAdding(false)}>Choose from saved</button>
          )}
        </div>
      )}
      {error && !adding && <Notice tone="error">{error}</Notice>}
    </Shell>
  );
}

function EnterAmount({ recipient, onBack, onQuote }: { recipient: Recipient; onBack: () => void; onQuote: (q: Quote) => void }) {
  const api = useApi();
  const [amount, setAmount] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const next = async () => {
    setBusy(true);
    setError(null);
    try {
      onQuote(await api<Quote>("/api/quotes", { body: { recipientId: recipient.id, amountZar: amount } }));
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Shell>
      <button onClick={onBack} className="-mb-2 self-start text-sm text-muted hover:text-text">← {recipient.full_name}</button>
      <h1 className="text-2xl font-semibold tracking-tight">How much?</h1>
      <label className="block">
        <span className="label">Amount in rand</span>
        <div className="relative">
          <span className="money pointer-events-none absolute left-3.5 top-1/2 -translate-y-1/2 text-xl text-muted">R</span>
          <input
            className="field money pl-8 text-xl"
            inputMode="decimal"
            autoFocus
            placeholder="500"
            value={amount}
            onChange={(e) => setAmount(e.target.value.replace(/[^\d.]/g, ""))}
            onKeyDown={(e) => e.key === "Enter" && amount && void next()}
          />
        </div>
      </label>
      <p className="text-sm text-muted">The 2% fee is added on top. You&apos;ll see the total before you pay.</p>
      {error && <Notice tone="error">{error}</Notice>}
      <button className="btn btn-primary" disabled={busy || !amount} onClick={next}>
        {busy ? "Getting price…" : "See the total"}
      </button>
    </Shell>
  );
}

function Confirm({ quote, wallet, onBack }: { quote: Quote; wallet: string; onBack: () => void }) {
  const router = useRouter();
  const sponsored = useSponsored(wallet);
  const [pin, setPin] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [expired, setExpired] = useState(false);

  useEffect(() => {
    const ms = new Date(quote.expiresAt).getTime() - Date.now();
    const t = setTimeout(() => setExpired(true), Math.max(0, ms));
    return () => clearTimeout(t);
  }, [quote.expiresAt]);

  const send = async () => {
    setBusy(true);
    setError(null);
    try {
      const res = await sponsored({ action: "create_order", quoteId: quote.quoteId }, { pin });
      router.replace(`/orders/${res.order}?sent=1`);
    } catch (e) {
      setError(e instanceof ApiError && e.code === "pin_wrong" ? "Wrong PIN. Try again." : (e as Error).message);
      setPin("");
      setBusy(false);
    }
  };

  return (
    <Shell>
      <button onClick={onBack} className="-mb-2 self-start text-sm text-muted hover:text-text">← Change amount</button>
      <h1 className="text-2xl font-semibold tracking-tight">Check and confirm</h1>

      <div className="card px-4 py-1">
        <Rows
          rows={[
            ["To", quote.recipient],
            ["You send", quote.send],
            ["Fee (2%)", quote.fee],
            ["You pay", quote.total, true],
          ]}
        />
      </div>
      <div className="card bg-accent-soft px-4 py-3">
        <p className="text-sm text-muted">{quote.recipient} receives</p>
        <p className="money text-3xl font-semibold">{quote.receives}</p>
        <p className="money mt-1 text-sm text-muted">{quote.rate} · simulated payout</p>
      </div>

      {quote.highValue ? (
        <Notice tone="warn">
          Sends over about R1,000 need an extra security check that isn&apos;t available yet. Choose a smaller amount.
        </Notice>
      ) : expired ? (
        <>
          <Notice tone="warn">This price expired. Get a new one.</Notice>
          <button className="btn btn-secondary" onClick={onBack}>Get a new price</button>
        </>
      ) : (
        <>
          <PinField value={pin} onChange={setPin} label="Enter your PIN to send" autoFocus />
          {error && <Notice tone="error">{error}</Notice>}
          <button className="btn btn-primary" disabled={busy || pin.length < 4} onClick={send}>
            {busy ? "Sending…" : `Send ${quote.total}`}
          </button>
        </>
      )}

      <details className="text-sm text-muted">
        <summary className="cursor-pointer">What happens on-chain</summary>
        <p className="mt-2">
          {quote.usdc.total} is held in escrow on Solana devnet. A bonded payout agent pays out, then the
          recipient confirms and the agent receives {quote.usdc.amount}. If no one pays out in time, it all comes
          back to you. You don&apos;t need SOL; we cover network fees.
        </p>
      </details>
    </Shell>
  );
}
