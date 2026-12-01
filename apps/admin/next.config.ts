import type { NextConfig } from "next";

export default {
  transpilePackages: ["@platform/admin", "@platform/auth", "@platform/ledger", "@platform/http", "@platform/ui"],
  serverExternalPackages: ["pg", "@node-rs/argon2"],
  poweredByHeader: false,
} satisfies NextConfig;
