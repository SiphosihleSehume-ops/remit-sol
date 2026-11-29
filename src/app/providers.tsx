"use client";

import { use } from "react";
import { browser } from "react-dom";
import { PrivyProvider } from "@privy-io/react-auth";

/** Privy runs only in the browser; the layout's Suspense fallback is the prerendered shell. */
export function Providers({ appId, children }: { appId: string; children: React.ReactNode }) {
  use(browser("Privy reads window and local storage."));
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
