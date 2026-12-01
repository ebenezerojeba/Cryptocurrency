// Starts everything on this computer with one command: npm run local
// Uses production builds, which need far less memory than development servers. Stop with Ctrl+C.
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { resolve } from "node:path";

const root = realpathSync.native(resolve(import.meta.dirname, "..")).replace(/^[a-z]:/, (d) => d.toUpperCase());
process.loadEnvFile(`${root}/.env`);
const step = (label: string, args: string[]): void => {
  console.log(label);
  const r = spawnSync(process.execPath, args, { cwd: root, stdio: ["ignore", "pipe", "inherit"], encoding: "utf8" });
  if (r.status !== 0) {
    console.error(r.stdout);
    process.exit(1);
  }
};
step("Starting the database", ["scripts/db.ts", "start"]);
step("Applying database updates", ["scripts/db.ts", "migrate"]);
const rebuild = process.argv.includes("--build");
for (const app of ["web", "admin"]) {
  if (rebuild || !existsSync(`${root}/apps/${app}/.next/BUILD_ID`)) {
    step(`Building the ${app} site (a minute or two)`, ["scripts/app.ts", app, "build"]);
  }
}

const children: ChildProcess[] = [];
let stopping = false;
function stop(code: number): void {
  if (stopping) return;
  stopping = true;
  for (const c of children) {
    if (!c.pid || c.exitCode !== null) continue;
    // On Windows a launcher's child would otherwise be left running.
    if (process.platform === "win32") spawnSync("taskkill", ["/pid", String(c.pid), "/t", "/f"], { stdio: "ignore" });
    else c.kill("SIGTERM");
  }
  process.exit(code);
}
function run(name: string, args: string[]): void {
  const c = spawn(process.execPath, args, { cwd: root, stdio: ["ignore", "pipe", "pipe"] });
  children.push(c);
  for (const stream of [c.stdout, c.stderr]) {
    stream?.on("data", (d) => {
      for (const line of String(d).split("\n")) if (line.trim()) console.log(`[${name}] ${line}`);
    });
  }
  c.on("exit", (code) => {
    if (stopping) return;
    console.error(`[${name}] stopped unexpectedly (${code}). Stopping everything.`);
    stop(1);
  });
}
for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => stop(0));
if (process.env.RPC_URL_SIMULATED) run("chain", ["scripts/sim.ts", "serve"]);
run("worker", ["scripts/app.ts", "worker"]);
if (Object.keys(process.env).some((k) => k.startsWith("VERIFIER_RPC_URL_")))
  run("verifier", ["scripts/app.ts", "verifier"]);
if (process.env.CUSTODY_PROVIDER && process.env.CUSTODY_SANDBOX_NODE) run("signer", ["scripts/app.ts", "signer"]);
run("web", ["scripts/app.ts", "web", "start"]);
run("admin", ["scripts/app.ts", "admin", "start"]);
console.log("\nCustomers:      http://localhost:3000\nAdministrators: http://127.0.0.1:3001\nStop with Ctrl+C\n");
