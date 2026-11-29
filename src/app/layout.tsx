import type { Metadata, Viewport } from "next";
import { Suspense } from "react";
import { Providers } from "./providers";
import "./globals.css";

export const metadata: Metadata = {
  title: "RemitSol",
  description:
    "Send money from South Africa to Nigeria. USDC settles on Solana devnet; the naira payout is simulated.",
};

export const viewport: Viewport = { width: "device-width", initialScale: 1, themeColor: "#0f5c45" };

// The whole app sits behind a browser-only Privy login, so its static shell is
// just the header (the Suspense fallback below). Opt out of dev-time
// instant-navigation/static-shell validation, which can't see past that.
export const instant = false;

function ShellFallback() {
  return (
    <div className="mx-auto flex w-full max-w-md flex-1 flex-col px-4">
      <div className="flex h-14 items-center font-semibold tracking-tight">RemitSol</div>
    </div>
  );
}

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" className="h-full antialiased">
      <body className="flex min-h-full flex-col">
        <Suspense fallback={<ShellFallback />}>
          <Providers appId={process.env.NEXT_PUBLIC_PRIVY_APP_ID ?? ""}>{children}</Providers>
        </Suspense>
      </body>
    </html>
  );
}
