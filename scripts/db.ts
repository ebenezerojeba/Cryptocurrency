// Local development database: its own cluster under .local/pg on its own port.
// Never touches any other PostgreSQL installation on this machine.
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import pg from "pg";

const root = resolve(import.meta.dirname, "..");
const envFile = join(root, ".env");
const data = join(root, ".local", "pg");
const port = 54329;
const ROLES = ["migrate", "web", "admin", "worker", "verifier", "signer"] as const;
const DATABASES = ["crypto_dev", "crypto_test"];

function bin(name: string): string {
  if (process.env.PG_BIN) return join(process.env.PG_BIN, name);
  const base = "C:\\Program Files\\PostgreSQL";
  if (process.platform === "win32" && existsSync(base)) {
    const version = readdirSync(base)
      .filter((v) => /^\d+$/.test(v))
      .sort((a, b) => Number(b) - Number(a))[0];
    if (version) return join(base, version, "bin", `${name}.exe`);
  }
  return name;
}

const running = (): boolean => {
  try {
    execFileSync(bin("pg_ctl"), ["status", "-D", data], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
};

async function start(): Promise<void> {
  if (running()) return;
  spawn(
    bin("pg_ctl"),
    ["start", "-D", data, "-l", join(root, ".local", "pg.log"), "-o", `-p ${port} -c listen_addresses=127.0.0.1`],
    { detached: true, stdio: "ignore" },
  ).unref();
  for (let i = 0; i < 120; i++) {
    try {
      const c = new pg.Client({ connectionString: superUrl("postgres") });
      await c.connect();
      await c.end();
      return;
    } catch {
      await new Promise((r) => setTimeout(r, 250));
    }
  }
  throw new Error("Database did not start; see .local/pg.log");
}

const prisma = (args: string[], url: string): void => {
  execFileSync(process.execPath, [join(root, "node_modules/prisma/build/index.js"), ...args], {
    cwd: join(root, "packages/db"),
    env: { ...process.env, DATABASE_URL_MIGRATE: url },
    stdio: "inherit",
  });
};

function withDatabase(base: string | undefined, db: string): string {
  const url = new URL(base ?? "");
  url.pathname = `/${db}`;
  return url.toString();
}
const migrateUrl = (db: string) => withDatabase(process.env.DATABASE_URL_MIGRATE, db);
const superUrl = (db: string) => withDatabase(process.env.DATABASE_URL_SUPERUSER, db);

async function setup(): Promise<void> {
  const fresh = !existsSync(data);
  if (fresh && existsSync(envFile)) throw new Error(".env exists but .local/pg does not; move .env aside first");
  if (fresh) {
    mkdirSync(join(root, ".local"), { recursive: true });
    const password = () => randomBytes(24).toString("hex");
    const superPassword = password();
    const pwfile = join(root, ".local", "pw");
    writeFileSync(pwfile, superPassword);
    try {
      execFileSync(
        bin("initdb"),
        ["-D", data, "-U", "postgres", "-A", "scram-sha-256", `--pwfile=${pwfile}`, "-E", "UTF8", "--locale=C"],
        { stdio: "ignore" },
      );
    } finally {
      rmSync(pwfile);
    }
    const url = (user: string, pw: string) => `postgresql://${user}:${pw}@127.0.0.1:${port}/crypto_dev`;
    const lines = [
      "APP_ENV=development",
      `DATABASE_URL_SUPERUSER=${url("postgres", superPassword)}`,
      ...ROLES.map((r) => `DATABASE_URL_${r.toUpperCase()}=${url(`cp_${r}`, password())}`),
      "ANCHOR_FILE=.local/anchors.jsonl",
    ];
    writeFileSync(envFile, `${lines.join("\n")}\n`);
    process.loadEnvFile(envFile);
  }
  const existing = readFileSync(envFile, "utf8");
  const additions = {
    FIELD_ENCRYPTION_KEY_WEB: randomBytes(32).toString("hex"),
    FIELD_ENCRYPTION_KEY_ADMIN: randomBytes(32).toString("hex"),
    WEB_ORIGIN: "http://localhost:3000",
    ADMIN_ORIGIN: "http://127.0.0.1:3001",
    TRUSTED_PROXY_HOPS: "0",
    // Added in Phase 5, for installations that already existed.
    DATABASE_URL_VERIFIER: `postgresql://cp_verifier:${randomBytes(24).toString("hex")}@127.0.0.1:${port}/crypto_dev`,
  };
  for (const [name, value] of Object.entries(additions)) {
    if (!new RegExp(`^${name}=`, "m").test(existing)) appendFileSync(envFile, `${name}=${value}\n`);
  }
  process.loadEnvFile(envFile);
  await start();
  const admin = new pg.Client({ connectionString: superUrl("postgres") });
  await admin.connect();
  for (const role of ROLES) {
    const pw = new URL(process.env[`DATABASE_URL_${role.toUpperCase()}`] ?? "").password;
    if (!/^[0-9a-f]+$/.test(pw)) throw new Error("Unexpected password format in .env");
    const found = await admin.query("select 1 from pg_roles where rolname = $1", [`cp_${role}`]);
    await admin.query(`${found.rowCount ? "alter" : "create"} role cp_${role} login password '${pw}'`);
  }
  for (const db of DATABASES) {
    const found = await admin.query("select 1 from pg_database where datname = $1", [db]);
    if (!found.rowCount) await admin.query(`create database ${db} owner cp_migrate`);
    await admin.query(`revoke all on database ${db} from public`);
    await admin.query(`grant connect on database ${db} to cp_web, cp_admin, cp_worker, cp_verifier, cp_signer`);
    const c = new pg.Client({ connectionString: superUrl(db) });
    await c.connect();
    await c.query("alter schema public owner to cp_migrate");
    await c.end();
  }
  await admin.end();
  console.log(
    readFileSync(envFile, "utf8")
      .replace(/:[0-9a-f]{48}@/g, ":***@")
      .replace(/=[0-9a-f]{64}/g, "=***"),
  );
}

if (existsSync(envFile)) process.loadEnvFile(envFile);
switch (process.argv[2]) {
  case "setup":
    await setup();
    break;
  case "start":
    await start();
    break;
  case "stop":
    if (running()) execFileSync(bin("pg_ctl"), ["stop", "-D", data, "-m", "fast"], { stdio: "ignore" });
    break;
  case "migrate":
    prisma(["migrate", "deploy"], migrateUrl("crypto_dev"));
    break;
  case "generate":
    prisma(["db", "pull"], migrateUrl("crypto_dev"));
    prisma(["generate"], migrateUrl("crypto_dev"));
    break;
  default:
    console.error("Usage: node scripts/db.ts setup|start|stop|migrate|generate");
    process.exitCode = 1;
}
