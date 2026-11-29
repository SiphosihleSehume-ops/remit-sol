"use client";

import Link from "next/link";
import { useCallback, useState } from "react";
import { usePrivy } from "@privy-io/react-auth";
import { Notice, PinField, Shell, Spinner } from "@/components/ui";
import { useApi } from "@/lib/client/api";
import { useMe } from "@/lib/client/me";
import { usePolling } from "@/lib/client/poll";
import { label, type State } from "@/lib/client/status";

export default function Home() {
  const { ready, authenticated, me, error, refresh } = useMe();
  const { login } = usePrivy();

  if (!ready) return <Shell><Spinner label="Loading" /></Shell>;

  if (!authenticated) {
    return (
      <Shell>
        <section className="mt-10 flex flex-col gap-4">
          <h1 className="text-3xl font-semibold tracking-tight">Send money to Nigeria</h1>
          <p className="text-muted">
            Pay in rand, your family receives naira. You see the exact amount and fee before you confirm.
          </p>
        </section>
        <div className="card p-4">
          <p className="money text-sm text-muted">Today&apos;s demo rate</p>
          <p className="money mt-1 text-2xl font-semibold">R1 = ₦45</p>
          <p className="mt-1 text-sm text-muted">2% fee, added on top</p>
        </div>
        <button className="btn btn-primary" onClick={() => login()}>
          Log in with your email
        </button>
        <p className="text-xs text-muted">
          Demo on Solana devnet. USDC moves for real on devnet; the naira payout is simulated.
        </p>
      </Shell>
    );
  }

  if (error) {
    return (
      <Shell>
        <Notice tone="error">{error}</Notice>
        <button className="btn btn-secondary" onClick={() => void refresh()}>Try again</button>
      </Shell>
    );
  }
  if (!me) return <Shell><Spinner label="Setting up your account" /></Shell>;
  if (!me.hasPin) return <PinSetup hasPhone={!!me.phone} onDone={() => void refresh()} />;
  return <Dashboard isAgent={!!me.agent} wallet={me.wallet} usdc={me.usdc} />;
}

function PinSetup({ hasPhone, onDone }: { hasPhone: boolean; onDone: () => void }) {
  const api = useApi();
  const [phone, setPhone] = useState("+27");
  const [pin, setPin] = useState("");
  const [confirm, setConfirm] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const save = async () => {
    if (pin !== confirm) return setError("The two PINs don't match.");
    setBusy(true);
    setError(null);
    try {
      // WhatsApp number is optional for now and saved unverified.
      if (!hasPhone && phone.replace(/\D/g, "").length > 4) await api("/api/profile", { body: { phone } });
      await api("/api/pin", { body: { pin } });
      onDone();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Shell>
      <h1 className="mt-6 text-2xl font-semibold tracking-tight">Finish setting up</h1>
      {!hasPhone && (
        <label className="block">
          <span className="label">Your WhatsApp number (optional)</span>
          <input className="field money" value={phone} onChange={(e) => setPhone(e.target.value)} inputMode="tel" autoComplete="tel" />
          <span className="mt-1 block text-xs text-muted">For receipts on WhatsApp. You log in with email.</span>
        </label>
      )}
      <h2 className="text-lg font-semibold tracking-tight">Choose a PIN</h2>
      <p className="text-muted">You&apos;ll enter it every time you send money. 4 to 6 digits.</p>
      <PinField value={pin} onChange={setPin} autoFocus />
      <PinField value={confirm} onChange={setConfirm} label="Enter it again" />
      {error && <Notice tone="error">{error}</Notice>}
      <button className="btn btn-primary" disabled={busy || pin.length < 4 || confirm.length < 4} onClick={save}>
        {busy ? "Saving…" : "Save PIN"}
      </button>
    </Shell>
  );
}

interface Send {
  id: string;
  createdAt: string;
  recipient: string;
  total: string;
  receives: string;
  order: string;
  state: State;
}

function Dashboard({ isAgent, wallet, usdc }: { isAgent: boolean; wallet: string; usdc: string }) {
  const api = useApi();
  const [sends, setSends] = useState<Send[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setSends((await api<{ sends: Send[] }>("/api/sends")).sends);
    } catch (e) {
      setError((e as Error).message);
    }
  }, [api]);
  usePolling(load, 15_000);

  return (
    <Shell>
      <Link href="/send" className="btn btn-primary mt-4">Send money</Link>

      <section className="flex flex-col gap-2">
        <h2 className="text-sm font-medium text-muted">Recent</h2>
        {error && <Notice tone="error">{error}</Notice>}
        {!sends && !error && <Spinner label="Loading" />}
        {sends?.length === 0 && <p className="text-sm text-muted">Nothing sent yet.</p>}
        {sends && sends.length > 0 && (
          <ul className="card divide-y divide-border">
            {sends.map((s) => (
              <li key={s.id}>
                <Link href={`/orders/${s.order}`} className="flex items-center justify-between gap-3 px-4 py-3 hover:bg-bg">
                  <div className="min-w-0">
                    <p className="truncate font-medium">{s.recipient}</p>
                    <p className="text-sm text-muted">{label(s.state, "sender")}</p>
                  </div>
                  <div className="text-right">
                    <p className="money font-medium">{s.receives}</p>
                    <p className="money text-sm text-muted">{s.total}</p>
                  </div>
                </Link>
              </li>
            ))}
          </ul>
        )}
      </section>

      <TestFunds wallet={wallet} usdc={usdc} />

      <Link href="/agent" className="mt-auto text-center text-sm text-muted hover:text-text">
        {isAgent ? "Payout agent dashboard" : "Become a payout agent"}
      </Link>
    </Shell>
  );
}

/** Devnet only: where to get test USDC for this wallet. */
function TestFunds({ wallet, usdc }: { wallet: string; usdc: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <details className="card px-4 py-3 text-sm">
      <summary className="cursor-pointer font-medium">Test funds · <span className="money">{usdc}</span></summary>
      <div className="mt-3 flex flex-col gap-2 text-muted">
        <p>This demo uses devnet USDC. Get some free from Circle&apos;s faucet (choose Solana Devnet) and send it to your wallet:</p>
        <code className="money break-all rounded bg-bg px-2 py-1.5 text-text">{wallet}</code>
        <div className="flex gap-3">
          <button
            className="text-accent underline"
            onClick={() => void navigator.clipboard.writeText(wallet).then(() => setCopied(true))}
          >
            {copied ? "Copied" : "Copy address"}
          </button>
          <a className="text-accent underline" href="https://faucet.circle.com" target="_blank" rel="noreferrer">
            Open faucet
          </a>
        </div>
        <p>You never need SOL: network fees are covered.</p>
      </div>
    </details>
  );
}
