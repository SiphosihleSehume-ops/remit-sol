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
        loginMethods: ["sms"],
        appearance: {
          theme: "light",
          accentColor: "#0f5c45",
          landingHeader: "Log in with your phone",
          loginMessage: "We'll text you a code.",
          walletChainType: "solana-only",
        },
        intl: { defaultCountry: "ZA" },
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
