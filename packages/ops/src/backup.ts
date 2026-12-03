import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { promisify } from "node:util";
import { type Anchor, takeAnchor, verify } from "@platform/ledger";
import pg from "pg";

const run = promisify(execFile);

/** Where PostgreSQL's own tools are: PG_BIN, or the newest version installed in the usual place on Windows. */
export function pgBin(name: string): string {
  if (process.env.PG_BIN) return join(process.env.PG_BIN, name);
  const base = "C:\\Program Files\\PostgreSQL";
  if (existsSync(base)) {
    const version = readdirSync(base)
      .filter((v) => /^\d+$/.test(v))
      .sort((a, b) => Number(b) - Number(a))[0];
    if (version) return join(base, version, "bin", `${name}.exe`);
  }
  return name;
}

/** Connection details for PostgreSQL's tools. The password goes in the environment, never on the command line. */
function target(url: string): { args: string[]; env: NodeJS.ProcessEnv; database: string } {
  const u = new URL(url);
  const database = decodeURIComponent(u.pathname.slice(1));
  return {
    args: ["--host", u.hostname, "--port", u.port || "5432", "--username", decodeURIComponent(u.username)],
    env: {
      ...process.env,
      PGPASSWORD: decodeURIComponent(u.password),
      PGSSLMODE: u.searchParams.get("sslmode") ?? "prefer",
    },
    database,
  };
}
const withDatabase = (url: string, database: string) => {
  const u = new URL(url);
  u.pathname = `/${database}`;
  return u.toString();
};

/** Tables whose row counts are recorded with each backup and compared after a restore. */
export const COUNTED = [
  "users",
  "ledger_accounts",
  "ledger_transactions",
  "ledger_entries",
  "audit_logs",
  "deposits",
  "withdrawals",
  "approval_requests",
  "support_tickets",
  "referrals",
] as const;

export interface Manifest {
  database: string;
  file: string;
  bytes: number;
  sha256: string;
  at: string;
  anchor: Anchor;
  counts: Record<string, number>;
  /** Problems the ledger and audit checks found at backup time; empty when both chains were intact. */
  problems: { source: string; problem: string; ref: string }[];
  /** The database's own triggers: its guards. A restore must bring back every one. */
  triggers: number;
}

async function sha256(file: string): Promise<string> {
  return createHash("sha256").update(readFileSync(file)).digest("hex");
}
async function countTriggers(client: pg.ClientBase): Promise<number> {
  return (
    await client.query(
      "select count(*)::int n from pg_trigger t join pg_class c on c.oid = t.tgrelid where c.relnamespace = 'public'::regnamespace and not t.tgisinternal",
    )
  ).rows[0].n;
}
async function countRows(client: pg.ClientBase): Promise<Record<string, number>> {
  // Only the tables this database has: an older schema is still backed up, and compared table for table.
  const counts: Record<string, number> = {};
  for (const counted of COUNTED) {
    const exists = (await client.query("select to_regclass($1) is not null e", [`public.${counted}`])).rows[0].e;
    if (exists) counts[counted] = (await client.query(`select count(*)::int n from ${counted}`)).rows[0].n;
  }
  return counts;
}

/**
 * Dumps one database. The anchor, the counts and the dump all come from one snapshot, so the manifest describes
 * exactly what the file holds. A database whose chains do not verify is still backed up, with the problems recorded:
 * a copy is evidence, too.
 */
export async function backup(url: string, dir: string): Promise<Manifest> {
  const t = target(url);
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    await client.query("begin isolation level repeatable read read only");
    const snapshot = (await client.query("select pg_export_snapshot() s")).rows[0].s as string;
    const anchor = await takeAnchor(client);
    const counts = await countRows(client);
    const triggers = await countTriggers(client);
    const problems = await verify(client);
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const file = join(dir, `${t.database}-${stamp}.dump`);
    await run(
      pgBin("pg_dump"),
      [...t.args, "--format=custom", `--snapshot=${snapshot}`, `--file=${file}`, t.database],
      {
        env: t.env,
        maxBuffer: 1024 * 1024 * 64,
      },
    );
    await client.query("commit");
    const manifest: Manifest = {
      database: t.database,
      file: basename(file),
      bytes: statSync(file).size,
      sha256: await sha256(file),
      at: new Date().toISOString(),
      anchor,
      counts,
      problems,
      triggers,
    };
    writeFileSync(`${file}.json`, `${JSON.stringify(manifest, null, 2)}\n`);
    return manifest;
  } finally {
    await client.end();
  }
}

export interface DrillReport {
  ok: boolean;
  backup: string;
  checks: { check: string; ok: boolean; detail?: string }[];
  seconds: number;
  at: string;
}

/**
 * Restores a backup into a new, temporary database on the same server, proves it is complete and untampered, and
 * removes it again. Needs a superuser: a restore recreates ownership, grants and triggers exactly.
 */
export async function drill(superuserUrl: string, manifestPath: string): Promise<DrillReport> {
  const started = performance.now();
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as Manifest;
  const file = join(manifestPath, "..", manifest.file);
  const checks: DrillReport["checks"] = [];
  const check = (name: string, ok: boolean, detail?: string) => {
    checks.push({ check: name, ok, ...(detail ? { detail } : {}) });
    return ok;
  };
  const finish = (): DrillReport => ({
    ok: checks.every((c) => c.ok),
    backup: manifest.file,
    checks,
    seconds: Math.round((performance.now() - started) / 100) / 10,
    at: new Date().toISOString(),
  });

  const got = existsSync(file) ? await sha256(file) : "missing";
  if (
    !check("the file is the one that was backed up", got === manifest.sha256, got === manifest.sha256 ? undefined : got)
  ) {
    return finish();
  }
  const name = `drill_${randomBytes(6).toString("hex")}`;
  const admin = new pg.Client({ connectionString: withDatabase(superuserUrl, "postgres") });
  await admin.connect();
  try {
    await admin.query(`create database ${name}`);
    const t = target(withDatabase(superuserUrl, name));
    try {
      // Rows are reloaded with the guards paused: they were checked when first written, and loading them in table
      // order would otherwise trip checks that look across tables. The checks below verify the result instead.
      await run(pgBin("pg_restore"), [...t.args, "--exit-on-error", "--disable-triggers", "--dbname", name, file], {
        env: t.env,
        maxBuffer: 1024 * 1024 * 64,
      });
      check("it restores without errors", true);
    } catch (e) {
      check("it restores without errors", false, String((e as { stderr?: string }).stderr ?? e).slice(0, 500));
      return finish();
    }
    const restored = new pg.Client({ connectionString: withDatabase(superuserUrl, name) });
    await restored.connect();
    try {
      const problems = await verify(restored, [manifest.anchor]);
      check(
        "both hash chains verify, up to the anchor taken at backup",
        problems.length === 0,
        problems.length ? JSON.stringify(problems.slice(0, 5)) : undefined,
      );
      const head = await takeAnchor(restored);
      check(
        "the latest ledger and audit entries are the ones backed up",
        head.ledgerSeq === manifest.anchor.ledgerSeq &&
          head.ledgerHash === manifest.anchor.ledgerHash &&
          head.auditSeq === manifest.anchor.auditSeq &&
          head.auditHash === manifest.anchor.auditHash,
      );
      const counts = await countRows(restored);
      const differ = [...new Set([...Object.keys(counts), ...Object.keys(manifest.counts)])].filter(
        (t) => counts[t] !== manifest.counts[t],
      );
      check("every counted table has the same number of rows", differ.length === 0, differ.join(", ") || undefined);
      const guards = await countTriggers(restored);
      check(
        "the database's guards came back",
        guards === manifest.triggers && guards > 0,
        `${guards} of ${manifest.triggers} triggers`,
      );
    } finally {
      await restored.end();
    }
  } finally {
    // The copy holds customer data: it must not be left behind, and if it is, the report says so.
    let dropped = "";
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        await admin.query(`drop database if exists ${name} with (force)`);
        dropped = "";
        break;
      } catch (e) {
        dropped = e instanceof Error ? e.message : String(e);
        await new Promise((r) => setTimeout(r, 1000));
      }
    }
    check("the temporary copy was removed", dropped === "", dropped ? `${name}: ${dropped}` : undefined);
    await admin.end();
  }
  return finish();
}
