// Builds both sites into their own test folder, then runs the browser tests. Never touches a running site.
import { spawnSync } from "node:child_process";

const env = { ...process.env, NEXT_DIST: ".next-e2e" };
for (const args of [
  ["scripts/app.ts", "web", "build"],
  ["scripts/app.ts", "admin", "build"],
  ["node_modules/@playwright/test/cli.js", "test", ...process.argv.slice(2)],
]) {
  const r = spawnSync(process.execPath, args, { env, stdio: "inherit" });
  if (r.status !== 0) process.exit(r.status ?? 1);
}
