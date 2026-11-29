"use client";

import Link from "next/link";
import { usePrivy } from "@privy-io/react-auth";

/** Page frame: narrow, phone-first, one column. */
export function Shell({ children, back }: { children: React.ReactNode; back?: string }) {
  const { authenticated, logout } = usePrivy();
  return (
    <div className="mx-auto flex w-full max-w-md flex-1 flex-col px-4 pb-10">
      <header className="flex h-14 items-center justify-between">
        <div className="flex items-center gap-3">
          {back && (
            <Link href={back} className="-ml-1 rounded px-1 text-muted hover:text-text" aria-label="Back">
              ←
            </Link>
          )}
          <Link href="/" className="font-semibold tracking-tight">
            RemitSol
          </Link>
        </div>
        {authenticated && (
          <button onClick={() => void logout()} className="text-sm text-muted hover:text-text">
            Log out
          </button>
        )}
      </header>
      <main className="flex flex-1 flex-col gap-5">{children}</main>
    </div>
  );
}

export function Notice({ tone = "info", children }: { tone?: "info" | "error" | "warn"; children: React.ReactNode }) {
  const styles = {
    info: "bg-accent-soft text-text",
    error: "bg-danger-soft text-danger",
    warn: "bg-warn-soft text-warn",
  }[tone];
  return (
    <p role={tone === "error" ? "alert" : "status"} className={`rounded-lg px-3 py-2.5 text-sm ${styles}`}>
      {children}
    </p>
  );
}

/** Label/value rows for amounts. */
export function Rows({ rows }: { rows: [string, React.ReactNode, boolean?][] }) {
  return (
    <dl className="divide-y divide-border">
      {rows.map(([label, value, strong]) => (
        <div key={label} className="flex items-baseline justify-between gap-4 py-2.5">
          <dt className="text-sm text-muted">{label}</dt>
          <dd className={`money text-right ${strong ? "text-lg font-semibold" : ""}`}>{value}</dd>
        </div>
      ))}
    </dl>
  );
}

export function PinField({
  value,
  onChange,
  label = "PIN",
  autoFocus,
}: {
  value: string;
  onChange: (v: string) => void;
  label?: string;
  autoFocus?: boolean;
}) {
  return (
    <label className="block">
      <span className="label">{label}</span>
      <input
        className="field money text-center text-xl tracking-[0.5em]"
        type="password"
        inputMode="numeric"
        autoComplete="off"
        maxLength={6}
        autoFocus={autoFocus}
        value={value}
        onChange={(e) => onChange(e.target.value.replace(/\D/g, ""))}
      />
    </label>
  );
}

export function Spinner({ label }: { label: string }) {
  return (
    <p className="flex items-center gap-2 text-sm text-muted" role="status">
      <span className="inline-block h-3 w-3 animate-spin rounded-full border-2 border-border border-t-accent" />
      {label}
    </p>
  );
}

export const timeLeft = (unixSec: number) => {
  const s = unixSec - Math.floor(Date.now() / 1000);
  if (s <= 0) return "now";
  const m = Math.round(s / 60);
  return m < 60 ? `${m} min` : `${Math.round(m / 60)} h`;
};
