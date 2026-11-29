"use client";

import { use } from "react";
import { browser } from "react-dom";
import { PrivyProvider } from "@privy-io/react-auth";

/** Privy runs only in the browser; the layout's Suspense fallback is the prerendered shell. */
export function Providers({ appId, children }: { appId: string; children: React.ReactNode }) {
  use(browser("Privy reads window and local storage."));
  // Without an app ID Privy throws and the whole app shows a generic crash page.
  if (!appId) {
    return (
      <div className="mx-auto w-full max-w-md px-4 py-10">
        <p className="font-semibold">RemitSol isn&apos;t configured yet</p>
        <p className="mt-2 text-sm text-muted">
          NEXT_PUBLIC_PRIVY_APP_ID is missing on this deployment. Add it in the hosting settings and redeploy.
        </p>
      </div>
    );
  }
  return (
    <PrivyProvider
      appId={appId}
      config={{
        // Email for now: Privy SMS doesn't cover +27/+234. See docs/ESCROW_PLAN.md.
        loginMethods: ["email"],
        appearance: {
          theme: "light",
          accentColor: "#0f5c45",
          landingHeader: "Log in with your email",
          loginMessage: "We'll email you a 6-digit code.",
          walletChainType: "solana-only",
        },
        embeddedWallets: {
          solana: { createOnLogin: "all-users" },
          // Our own confirm screen replaces Privy's wallet popups.
          showWalletUIs: false,
        },
      }}
    >
      {children}
    </PrivyProvider>
  );
}
