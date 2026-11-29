import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  /* config options here */
  cacheComponents: true,
  partialPrefetching: true,
  experimental: {
    // Every page sits behind a browser-only Privy login (client components
    // under one Suspense boundary), so implicit dev-time instant-UI validation
    // of every page always fails. Validate only segments that opt in via `instant`.
    instantInsights: { validationLevel: "manual-warning" },
    // The persistent dev cache corrupted here (Turbopack panic "task is
    // missing in memory or persistent storage") and took 70-80 s per write on
    // this slow filesystem. Compile fresh each `next dev` instead.
    turbopackFileSystemCacheForDev: false,
  },
  turbopack: {
    rules: {
      "*.css": {
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
    },
  },
};

export default nextConfig;
