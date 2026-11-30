// Starts one app with only the settings it is allowed to see, so that, for example,
// the customer site never has the administrator or migration credentials in its environment.
import { spawn } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";

const ALLOWED: Record<string, string[]> = {
  web: ["APP_ENV", "DATABASE_URL_WEB", "FIELD_ENCRYPTION_KEY_WEB", "WEB_ORIGIN", "TRUSTED_PROXY_HOPS"],
  admin: ["APP_ENV", "DATABASE_URL_ADMIN", "FIELD_ENCRYPTION_KEY_ADMIN", "ADMIN_ORIGIN", "TRUSTED_PROXY_HOPS"],
};
const ALL_SECRETS =
  /^(DATABASE_URL|FIELD_ENCRYPTION|AUTH_|SMTP_|KYC_|AML_|PRICE_|FX_|RPC_|CUSTODY_|ANCHOR_|.*_ORIGIN$)/;
const PORTS: Record<string, string> = { web: "3000", admin: "3001" };

const [app = "", command = "dev", port] = process.argv.slice(2);
const allowed = ALLOWED[app];
if (!allowed || !["dev", "build", "start"].includes(command)) {
  console.error("Usage: node scripts/app.ts web|admin dev|build|start [port]");
  process.exit(1);
}
const real = realpathSync.native(resolve(import.meta.dirname, ".."));
const root = real.replace(/^[a-z]:/, (d) => d.toUpperCase());
if (existsSync(join(root, ".env"))) process.loadEnvFile(join(root, ".env"));
const env = Object.fromEntries(
  Object.entries(process.env).filter(([k]) => allowed.includes(k) || !ALL_SECRETS.test(k)),
) as NodeJS.ProcessEnv;
env.NEXT_TELEMETRY_DISABLED = "1";

const args = [join(root, "node_modules/next/dist/bin/next"), command];
if (command !== "build") args.push("-p", port ?? PORTS[app] ?? "3000", "-H", "127.0.0.1");
spawn(process.execPath, args, { cwd: join(root, "apps", app), env, stdio: "inherit" }).on("exit", (code) => {
  process.exitCode = code ?? 1;
});
