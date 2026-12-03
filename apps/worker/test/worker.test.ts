import { type ChildProcess, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sandboxKyc, signWebhook } from "@platform/compliance";
import { checkEnvironment } from "@platform/http";
import pg from "pg";
import { afterAll, afterEach, beforeEach, describe, expect, inject, it } from "vitest";
import {
  becomeLeader,
  type Job,
  jobsFor,
  lateJobs,
  loop,
  readWorkerConfig,
  runJob,
  webhookServer,
} from "../src/worker.ts";

const urls = inject("urls");
const owner = new pg.Pool({ connectionString: urls.migrate });
const pool = new pg.Pool({ connectionString: urls.worker });
afterAll(async () => {
  await owner.query("update webhook_events set processed_at = now() where processed_at is null");
  await Promise.all([owner.end(), pool.end()]);
});
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(check: () => boolean | Promise<boolean>, ms = 15_000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) throw new Error("timed out");
    await sleep(50);
  }
}
const health = async (name: string) => (await owner.query("select * from worker_jobs where name = $1", [name])).rows[0];

describe("configuration", () => {
  const good = { APP_ENV: "production", DATABASE_URL_WORKER: "x", SMTP_URL: "smtp://x", MAIL_FROM: "a@b.invalid" };
  it("accepts a complete production configuration", () => {
    expect(readWorkerConfig(good)).toMatchObject({ kyc: undefined, marketData: true });
  });
  for (const change of [
    { APP_ENV: undefined },
    { DATABASE_URL_WORKER: undefined },
    { SMTP_URL: undefined },
    { MAIL_FROM: undefined },
    { KYC_PROVIDER: "SANDBOX", KYC_WEBHOOK_SECRET: "s".repeat(32) },
    { KYC_PROVIDER: "OTHER" },
    { CUSTODY_PROVIDER: "SANDBOX" },
    { AML_PROVIDER: "SANDBOX" },
    { APP_ENV: "development", AML_PROVIDER: "OTHER" },
    { CUSTODY_WEBHOOK_SECRET: "short" },
    { CUSTODY_PROVIDER: "OTHER" },
    { APP_ENV: "staging", CUSTODY_PROVIDER: "SANDBOX" },
    { APP_ENV: "development", CUSTODY_PROVIDER: "OTHER" },
    { APP_ENV: "development", KYC_PROVIDER: "OTHER", KYC_WEBHOOK_SECRET: "s".repeat(32) },
    { APP_ENV: "development", KYC_PROVIDER: "SANDBOX" },
    { APP_ENV: "development", KYC_PROVIDER: "SANDBOX", KYC_WEBHOOK_SECRET: "short" },
  ]) {
    it(`refuses ${JSON.stringify(change)}`, () => {
      expect(() => readWorkerConfig({ ...good, ...change })).toThrow();
    });
  }
  it("turns market data off and identity jobs on only when asked", () => {
    const names = (extra: object) =>
      jobsFor(pool, readWorkerConfig({ ...good, APP_ENV: "development", ...extra })).map((j) => j.name);
    expect(names({})).toEqual([
      "mail",
      "prices",
      "exchange-rates",
      "portfolio-snapshots",
      "ledger-verification",
      "notifications",
      "security",
      "services",
      "overdue-reviews",
      "support",
      "referrals",
      "transparency",
      "withdrawal-completion",
      "withdrawal-monitor",
      "withdrawal-screening",
    ]);
    expect(names({ MARKET_DATA: "off", KYC_PROVIDER: "SANDBOX", KYC_WEBHOOK_SECRET: "s".repeat(32) })).toEqual([
      "mail",
      "portfolio-snapshots",
      "ledger-verification",
      "notifications",
      "security",
      "services",
      "overdue-reviews",
      "support",
      "referrals",
      "transparency",
      "withdrawal-completion",
      "withdrawal-monitor",
      "withdrawal-screening",
      "kyc-webhooks",
      "kyc-poll",
    ]);
  });
});

describe("environment", () => {
  it("must match the database", async () => {
    await checkEnvironment(pool, "development");
    await expect(checkEnvironment(pool, "production")).rejects.toThrow(/belongs to development/);
    await expect(checkEnvironment({ query: async () => ({ rows: [] }) }, "development")).rejects.toThrow();
  });
  it("runs the deposit address job only with custody", () => {
    const names = (extra: object) =>
      jobsFor(
        pool,
        readWorkerConfig({ APP_ENV: "development", DATABASE_URL_WORKER: "x", MARKET_DATA: "off", ...extra }),
      ).map((j) => j.name);
    expect(names({})).not.toContain("deposit-addresses");
    expect(names({ CUSTODY_PROVIDER: "SANDBOX" })).toContain("deposit-addresses");
  });
});

describe("jobs", () => {
  const job = (run: () => Promise<unknown>): Job => ({ name: randomUUID(), everyMs: 5, run });
  it("records success, failures in a row, and recovery", async () => {
    let fail = true;
    const j = job(async () => {
      if (fail) throw new Error("provider down");
    });
    expect(await runJob(pool, j)).toBe(false);
    expect(await runJob(pool, j)).toBe(false);
    expect(await health(j.name)).toMatchObject({ failures: 2, last_error: "provider down", last_ok_at: null });
    fail = false;
    expect(await runJob(pool, j)).toBe(true);
    expect(await health(j.name)).toMatchObject({ failures: 0, last_error: null });
  });
  it("never overlaps itself, keeps going after failures, and finishes the current run when stopped", async () => {
    let active = 0;
    let most = 0;
    let runs = 0;
    let finished = 0;
    const stop = new AbortController();
    const j = job(async () => {
      most = Math.max(most, ++active);
      runs++;
      await sleep(40);
      active--;
      finished++;
      if (runs % 2) throw new Error("odd");
    });
    const done = loop(pool, j, stop.signal);
    await until(() => runs >= 4);
    stop.abort();
    await done;
    expect(most).toBe(1);
    expect(finished).toBe(runs);
    const total = runs;
    await sleep(100);
    expect(runs).toBe(total);
  });
  it("the admin service can see health but not change it", async () => {
    const admin = new pg.Pool({ connectionString: urls.admin });
    await admin.query("select * from worker_jobs");
    await expect(admin.query("update worker_jobs set failures = 0")).rejects.toThrow(/permission denied/);
    await admin.end();
  });
});

describe("leadership", () => {
  it("allows one leader, and hands over when its connection dies", async () => {
    const stop = new AbortController();
    let lost = false;
    const first = await becomeLeader(urls.worker, stop.signal, () => {
      lost = true;
    });
    let second: pg.Client | null = null;
    const waiting = becomeLeader(urls.worker, stop.signal, () => {}).then((c) => {
      second = c;
    });
    await sleep(800);
    expect(second).toBeNull();
    const superuser = new pg.Client({ connectionString: urls.superuser });
    await superuser.connect();
    const { rows } = await superuser.query(
      "select pid from pg_locks where locktype = 'advisory' and database = (select oid from pg_database where datname = current_database()) and objid = 7100 and granted",
    );
    expect(rows).toHaveLength(1);
    await superuser.query("select pg_terminate_backend($1)", [rows[0].pid]);
    await superuser.end();
    await waiting;
    expect(second).not.toBeNull();
    await until(() => lost);
    stop.abort();
    await (second as unknown as pg.Client).end();
    await first?.end().catch(() => {});
  });
  it("stops waiting when told to stop", async () => {
    const stop = new AbortController();
    const first = await becomeLeader(urls.worker, stop.signal, () => {});
    const waiting = becomeLeader(urls.worker, stop.signal, () => {});
    await sleep(100);
    stop.abort();
    expect(await waiting).toBeNull();
    await first?.end();
  });
});

describe("the real process", () => {
  const children: ChildProcess[] = [];
  let folder = "";
  beforeEach(async () => {
    folder = mkdtempSync(join(tmpdir(), "worker-mail-"));
    await owner.query("update email_outbox set sent_at = now() where sent_at is null");
  });
  afterEach(() => {
    for (const c of children.splice(0)) c.kill("SIGKILL");
  });
  function start(): { child: ChildProcess; log: () => string } {
    const child = spawn(process.execPath, [join(import.meta.dirname, "../src/main.ts")], {
      env: {
        PATH: process.env.PATH,
        SystemRoot: process.env.SystemRoot,
        APP_ENV: "development",
        DATABASE_URL_WORKER: urls.worker,
        MAIL_FOLDER: folder,
        MARKET_DATA: "off",
      } as unknown as NodeJS.ProcessEnv,
    });
    let log = "";
    child.stdout?.on("data", (d) => {
      log += d;
    });
    child.stderr?.on("data", (d) => {
      log += d;
    });
    children.push(child);
    return { child, log: () => log };
  }
  const queue = (to: string) =>
    owner.query(
      "insert into email_outbox(recipient,subject,body,created_at,next_attempt_at) values ($1,'S','B',now(),now())",
      [to],
    );
  const delivered = (to: string) =>
    readdirSync(folder).filter((f) => readFileSync(join(folder, f), "utf8").startsWith(`To: ${to}\n`)).length;

  it("delivers mail, a second instance waits, and takes over after a crash without losing or repeating mail", async () => {
    const a = start();
    await until(() => a.log().includes("worker: active"));
    const b = start();
    await until(() => b.log().includes("worker: started"));
    await queue("one@test.invalid");
    await until(() => delivered("one@test.invalid") === 1);
    expect(b.log()).not.toContain("worker: active");
    a.child.kill("SIGKILL");
    await queue("two@test.invalid");
    await until(() => b.log().includes("worker: active"));
    await until(() => delivered("two@test.invalid") === 1);
    await sleep(3500);
    expect(delivered("one@test.invalid")).toBe(1);
    expect(delivered("two@test.invalid")).toBe(1);
  }, 60_000);
  it("exits when it loses the database instead of running without the lock", async () => {
    const a = start();
    await until(() => a.log().includes("worker: active"));
    const exit = new Promise<number | null>((r) => a.child.once("exit", r));
    const superuser = new pg.Client({ connectionString: urls.superuser });
    await superuser.connect();
    await superuser.query(
      "select pg_terminate_backend(pid) from pg_locks where locktype = 'advisory' and database = (select oid from pg_database where datname = current_database()) and objid = 7100",
    );
    await superuser.end();
    expect(await exit).toBe(1);
  }, 60_000);
});

describe("webhook endpoint", () => {
  const secret = "s".repeat(32);
  const provider = sandboxKyc("development");
  let url = "";
  let close: () => void = () => {};
  async function listen(kyc: { provider: typeof provider; secret: string } | undefined) {
    const server = webhookServer(pool, {
      appEnv: "development",
      custody: undefined,
      custodySecret: undefined,
      aml: undefined,
      screener: undefined,
      nodes: new Map(),
      databaseUrl: "",
      send: async () => {},
      marketData: false,
      priceApiKey: undefined,
      kyc,
      port: 0,
    });
    await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    close = () => server.close();
  }
  afterEach(() => close());
  const post = (body: string, extra: Record<string, string> = {}, path = "/webhooks/kyc") => {
    const timestamp = String(Date.now());
    return fetch(url + path, {
      method: "POST",
      body,
      headers: { "x-timestamp": timestamp, "x-signature": signWebhook(secret, timestamp, body), ...extra },
    });
  };
  it("stores a signed event once and acknowledges repeats", async () => {
    await listen({ provider, secret });
    const id = randomUUID();
    const body = JSON.stringify({ id, ref: "r" });
    expect((await post(body)).status).toBe(204);
    expect((await post(body)).status).toBe(204);
    expect((await owner.query("select 1 from webhook_events where event_id = $1", [id])).rowCount).toBe(1);
  });
  it("refuses unsigned, malformed, oversized and misdirected requests, without detail", async () => {
    await listen({ provider, secret });
    const body = JSON.stringify({ id: randomUUID(), ref: "r" });
    const bad = await post(body, { "x-signature": "0".repeat(64) });
    expect(bad.status).toBe(400);
    expect(await bad.text()).toBe("");
    expect((await post("not json")).status).toBe(400);
    expect((await post("x".repeat(70_000))).status).toBe(413);
    expect((await post(body, {}, "/other")).status).toBe(404);
    expect((await fetch(`${url}/webhooks/kyc`)).status).toBe(404);
  });
  it("answers a health check with a count of late jobs, and nothing else", async () => {
    await listen(undefined);
    const r = await fetch(`${url}/health`);
    expect([503, 200]).toContain(r.status);
    expect(await r.text()).toMatch(/^(ok|late: \d+)$/);
    expect((await fetch(`${url}/health`, { method: "POST" })).status).toBe(404);
  });
  it("is closed when no identity provider is configured", async () => {
    await listen(undefined);
    expect((await post(JSON.stringify({ id: "a", ref: "b" }))).status).toBe(404);
  });
});

describe("health", () => {
  it("names jobs that have not succeeded within three of their intervals", async () => {
    const tag = randomUUID();
    const job = (name: string, everyMs: number): Job => ({ name: `${name}-${tag}`, everyMs, run: async () => {} });
    const [fresh, stale, never, slow] = [
      job("fresh", 60_000),
      job("stale", 60_000),
      job("never", 60_000),
      job("slow", 3_600_000),
    ];
    await owner.query(
      "insert into worker_jobs(name,last_ok_at) values ($1, now() - interval '1 minute'), ($2, now() - interval '4 minutes'), ($3, now() - interval '2 hours')",
      [fresh.name, stale.name, slow.name],
    );
    expect(await lateJobs(pool, [fresh, stale, never, slow])).toEqual([stale.name, never.name]);
  });
});
