import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import pg from "pg";
import type { TestProject } from "vitest/node";

const ROLES = ["superuser", "migrate", "web", "admin", "worker", "verifier", "signer"] as const;

declare module "vitest" {
  interface ProvidedContext {
    urls: Record<(typeof ROLES)[number], string>;
  }
}

/** Rebuilds crypto_test from the real migrations. Never touches crypto_dev. */
export default async function setup(project: TestProject): Promise<void> {
  const root = resolve(import.meta.dirname, "../../..");
  if (existsSync(`${root}/.env`)) process.loadEnvFile(`${root}/.env`);
  const urls = Object.fromEntries(
    ROLES.map((r) => {
      const url = new URL(process.env[`DATABASE_URL_${r.toUpperCase()}`] ?? "");
      url.pathname = "/crypto_test";
      return [r, url.toString()];
    }),
  ) as Record<(typeof ROLES)[number], string>;

  const c = new pg.Client({ connectionString: urls.superuser });
  await c.connect();
  await c.query("drop schema public cascade; create schema public authorization cp_migrate");
  await c.query("alter default privileges for role cp_migrate grant execute on functions to public");
  await c.end();
  execFileSync(process.execPath, [`${root}/node_modules/prisma/build/index.js`, "migrate", "deploy"], {
    cwd: `${root}/packages/db`,
    env: { ...process.env, DATABASE_URL_MIGRATE: urls.migrate },
    stdio: "pipe",
  });
  project.provide("urls", urls);
}
