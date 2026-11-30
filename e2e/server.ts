// Rebuilds crypto_test, then serves the production build against it. Never touches crypto_dev.
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import pg from "pg";

const root = resolve(import.meta.dirname, "..");
process.loadEnvFile(`${root}/.env`);
const onTest = (name: string): string => {
  const url = new URL(process.env[name] ?? "");
  url.pathname = "/crypto_test";
  return url.toString();
};
const superuser = new pg.Client({ connectionString: onTest("DATABASE_URL_SUPERUSER") });
await superuser.connect();
await superuser.query("drop schema public cascade; create schema public authorization cp_migrate");
await superuser.query("alter default privileges for role cp_migrate grant execute on functions to public");
await superuser.end();
execFileSync(process.execPath, [`${root}/node_modules/prisma/build/index.js`, "migrate", "deploy"], {
  cwd: `${root}/packages/db`,
  env: { ...process.env, DATABASE_URL_MIGRATE: onTest("DATABASE_URL_MIGRATE") },
  stdio: "pipe",
});

const owner = new pg.Client({ connectionString: onTest("DATABASE_URL_MIGRATE") });
await owner.connect();
await owner.query(
  "update jurisdictions set registration_enabled = true, legal_evidence = 'TEST ONLY evidence' where code in ('GB','DE')",
);
for (const kind of ["TERMS", "RISK", "PRIVACY"]) {
  await owner.query(
    "insert into legal_documents(kind,jurisdiction,version,body,published_at) values ($1,'GB',1,'TEST DOCUMENT',now())",
    [kind],
  );
}
for (const [code, rate] of [
  ["USD", 1],
  ["EUR", 0.5],
  ["GBP", 0.8],
  ["NGN", 1500],
]) {
  await owner.query("insert into fx_snapshots values ($1,$2,'TEST',now() - interval '1 minute')", [code, rate]);
}
await owner.end();

process.env.APP_ENV = "development";
process.env.DATABASE_URL_WEB = onTest("DATABASE_URL_WEB");
process.env.WEB_ORIGIN = "http://127.0.0.1:3100";
process.env.TRUSTED_PROXY_HOPS = "1";
process.argv.splice(2, process.argv.length, "web", "start", "3100");
await import("../scripts/app.ts");
