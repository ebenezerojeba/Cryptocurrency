import type { NextConfig } from "next";
import createNextIntlPlugin from "next-intl/plugin";

export default createNextIntlPlugin("./i18n/request.ts")({
  transpilePackages: [
    "@platform/auth",
    "@platform/ledger",
    "@platform/reports",
    "@platform/support",
    "@platform/transparency",
    "@platform/referrals",
    "@platform/market",
    "@platform/wallet",
    "@platform/withdrawals",
    "@platform/http",
    "@platform/ui",
  ],
  serverExternalPackages: ["pg", "@node-rs/argon2"],
  distDir: process.env.NEXT_DIST ?? ".next",
  poweredByHeader: false,
} satisfies NextConfig);
