import type { NextConfig } from "next";
import createNextIntlPlugin from "next-intl/plugin";

export default createNextIntlPlugin("./i18n/request.ts")({
  transpilePackages: ["@platform/auth", "@platform/ledger", "@platform/market"],
  serverExternalPackages: ["pg", "@node-rs/argon2"],
  poweredByHeader: false,
} satisfies NextConfig);
