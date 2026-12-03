import type { NextConfig } from "next";

export default {
  transpilePackages: [
    "@platform/admin",
    "@platform/auth",
    "@platform/ledger",
    "@platform/reports",
    "@platform/support",
    "@platform/transparency",
    "@platform/referrals",
    "@platform/http",
    "@platform/ui",
  ],
  serverExternalPackages: ["pg", "@node-rs/argon2"],
  distDir: process.env.NEXT_DIST ?? ".next",
  poweredByHeader: false,
} satisfies NextConfig;
