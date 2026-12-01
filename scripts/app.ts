// Starts one app with only the settings it is allowed to see, so that, for example,
// the customer site never has the administrator or migration credentials in its environment.
import { spawn } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";

const ALLOWED: Record<string, string[]> = {
  web: ["APP_ENV", "DATABASE_URL_WEB", "FIELD_ENCRYPTION_KEY_WEB", "WEB_ORIGIN", "TRUSTED_PROXY_HOPS"],
  admin: ["APP_ENV", "DATABASE_URL_ADMIN", "FIELD_ENCRYPTION_KEY_ADMIN", "ADMIN_ORIGIN", "TRUSTED_PROXY_HOPS"],
  worker: [
    "APP_ENV",
    "DATABASE_URL_WORKER",
    "SMTP_URL",
    "MAIL_FROM",
    "MAIL_FOLDER",
    "PRICE_API_KEY",
    "KYC_PROVIDER",
    "KYC_API_KEY",
    "KYC_WEBHOOK_SECRET",
    "MARKET_DATA",
    "CUSTODY_PROVIDER",
    "CUSTODY_READ_API_KEY",
    "WORKER_PORT",
  ],
};
const ALL_SECRETS =
  /^(DATABASE_URL|FIELD_ENCRYPTION|AUTH_|SMTP_|KYC_|AML_|PRICE_|FX_|RPC_|CUSTODY_|ANCHOR_|MAIL_FROM|.*_ORIGIN$)/;
const PORTS: Record<string, string> = { web: "3000", admin: "3001" };

const [app = "", command = "dev", port] = process.argv.slice(2);
const allowed = ALLOWED[app];
if (!allowed || !["dev", "build", "start"].includes(command)) {
  console.error("Usage: node scripts/app.ts web|admin|worker dev|build|start [port]");
  process.exit(1);
}
const real = realpathSync.native(resolve(import.meta.dirname, ".."));
const root = real.replace(/^[a-z]:/, (d) => d.toUpperCase());
if (existsSync(join(root, ".env"))) process.loadEnvFile(join(root, ".env"));
const env = Object.fromEntries(
  Object.entries(process.env).filter(([k]) => allowed.includes(k) || !ALL_SECRETS.test(k)),
) as NodeJS.ProcessEnv;
env.NEXT_TELEMETRY_DISABLED = "1";

const args =
  app === "worker" ? [join(root, "apps/worker/src/main.ts")] : [join(root, "node_modules/next/dist/bin/next"), command];
if (app !== "worker" && command !== "build") args.push("-p", port ?? PORTS[app] ?? "3000", "-H", "127.0.0.1");
const cwd = app === "worker" ? root : join(root, "apps", app);
const child = spawn(process.execPath, args, { cwd, env, stdio: "inherit" });
for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => child.kill(signal));
child.on("exit", (code) => {
  process.exitCode = code ?? 1;
});
