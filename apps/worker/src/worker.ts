import { createServer, type IncomingMessage, type Server } from "node:http";
import { type AmlProvider, nodeUrls, processDeposits, reconcileAll, sandboxAml, scanAll } from "@platform/chain";
import { type KycProvider, pollKyc, processWebhooks, receiveWebhook, sandboxKyc } from "@platform/compliance";
import { type AppEnv, checkEnvironment, need, readAppEnv } from "@platform/http";
import { refreshFx, refreshPrices, snapshotPortfolios } from "@platform/market";
import { captureToFolder, deliverPending, type Send, smtp } from "@platform/notifications";
import { checkReports } from "@platform/transparency";
import { type CustodyProvider, issueAddresses, sandboxCustody } from "@platform/wallet";
import { type AddressScreener, completeWithdrawals, sandboxScreener, screenWithdrawals } from "@platform/withdrawals";
import pg from "pg";

const MINUTE = 60_000;
const LEADER_LOCK = 7100;

export interface Job {
  name: string;
  everyMs: number;
  run: () => Promise<unknown>;
}

export interface WorkerConfig {
  appEnv: AppEnv;
  custody: CustodyProvider | undefined;
  custodySecret: string | undefined;
  aml: AmlProvider | undefined;
  screener: AddressScreener | undefined;
  nodes: Map<string, string>;
  databaseUrl: string;
  send: Send;
  marketData: boolean;
  priceApiKey: string | undefined;
  kyc: { provider: KycProvider; secret: string } | undefined;
  port: number;
}

export function readWorkerConfig(env: Record<string, string | undefined>): WorkerConfig {
  const appEnv = readAppEnv(env);
  // Outside development mail must really be sent, so SMTP settings are required there.
  const send =
    env.SMTP_URL || appEnv !== "development"
      ? smtp(need(env, "SMTP_URL"), need(env, "MAIL_FROM"))
      : captureToFolder(env.MAIL_FOLDER ?? ".local/mail", appEnv);
  let kyc: WorkerConfig["kyc"];
  if (env.KYC_PROVIDER) {
    if (env.KYC_PROVIDER !== "SANDBOX") throw new Error(`Unknown KYC_PROVIDER ${env.KYC_PROVIDER}`);
    kyc = { provider: sandboxKyc(appEnv), secret: need(env, "KYC_WEBHOOK_SECRET") };
    if (kyc.secret.length < 32) throw new Error("KYC_WEBHOOK_SECRET must be at least 32 characters");
  }
  let custody: CustodyProvider | undefined;
  if (env.CUSTODY_PROVIDER) {
    if (env.CUSTODY_PROVIDER !== "SANDBOX") throw new Error(`Unknown CUSTODY_PROVIDER ${env.CUSTODY_PROVIDER}`);
    custody = sandboxCustody(appEnv, env.CUSTODY_SANDBOX_NODE || undefined);
  }
  const custodySecret = env.CUSTODY_WEBHOOK_SECRET || undefined;
  if (custodySecret && custodySecret.length < 32)
    throw new Error("CUSTODY_WEBHOOK_SECRET must be at least 32 characters");
  let aml: AmlProvider | undefined;
  let screener: AddressScreener | undefined;
  if (env.AML_PROVIDER) {
    if (env.AML_PROVIDER !== "SANDBOX") throw new Error(`Unknown AML_PROVIDER ${env.AML_PROVIDER}`);
    aml = sandboxAml(appEnv);
    screener = sandboxScreener(appEnv);
  }
  return {
    appEnv,
    custody,
    custodySecret,
    aml,
    screener,
    nodes: nodeUrls(env, "RPC_URL_"),
    databaseUrl: need(env, "DATABASE_URL_WORKER"),
    send,
    marketData: env.MARKET_DATA !== "off",
    priceApiKey: env.PRICE_API_KEY,
    kyc,
    port: Number(env.WORKER_PORT ?? "3002"),
  };
}

export function jobsFor(pool: pg.Pool, c: WorkerConfig): Job[] {
  const jobs: Job[] = [{ name: "mail", everyMs: 3_000, run: () => deliverPending(pool, c.send) }];
  if (c.marketData) {
    jobs.push(
      {
        name: "prices",
        everyMs: 5 * MINUTE,
        run: async () => {
          const r = await refreshPrices(pool, { apiKey: c.priceApiKey });
          if (r.skipped.length) throw new Error(`No valid price for ${r.skipped.join(", ")}`);
        },
      },
      {
        name: "exchange-rates",
        everyMs: 6 * 60 * MINUTE,
        run: async () => {
          const r = await refreshFx(pool);
          if (r.skipped.length) throw new Error(`No valid rate for ${r.skipped.join(", ")}`);
        },
      },
    );
  }
  jobs.push({ name: "portfolio-snapshots", everyMs: 30 * MINUTE, run: () => snapshotPortfolios(pool) });
  jobs.push({
    name: "ledger-verification",
    everyMs: 30 * MINUTE,
    run: async () => {
      const { rows } = await pool.query("select ledger_check_run() as n");
      if (rows[0].n) throw new Error(`The ledger failed verification: ${rows[0].n} problems`);
    },
  });
  jobs.push(
    { name: "notifications", everyMs: 5_000, run: () => pool.query("select notifications_fanout()") },
    { name: "security", everyMs: MINUTE, run: () => pool.query("select security_scan()") },
    { name: "services", everyMs: MINUTE, run: () => pool.query("select services_check()") },
  );
  jobs.push({
    name: "overdue-reviews",
    everyMs: 30 * MINUTE,
    run: async () => {
      const { rows } = await pool.query("select overdue_alerts() as n");
      if (rows[0].n) throw new Error(`${rows[0].n} reviews are overdue`);
    },
  });
  jobs.push({ name: "support", everyMs: 60 * MINUTE, run: () => pool.query("select support_housekeeping()") });
  jobs.push({ name: "referrals", everyMs: 10 * MINUTE, run: () => pool.query("select referrals_process()") });
  jobs.push({
    name: "transparency",
    everyMs: 10 * MINUTE,
    run: async () => {
      const failed = await checkReports(pool);
      if (failed) throw new Error(`${failed} transparency documents no longer match and were withdrawn`);
    },
  });
  jobs.push({
    name: "withdrawal-completion",
    everyMs: 3_000,
    run: async () => {
      const { failed } = await completeWithdrawals(pool);
      if (failed) throw new Error(`${failed} withdrawals could not be settled`);
    },
  });
  jobs.push({
    name: "withdrawal-monitor",
    everyMs: 5 * MINUTE,
    run: async () => {
      const { rows } = await pool.query("select executions_stuck() as n");
      if (rows[0].n) throw new Error(`${rows[0].n} withdrawals are stuck or unusual while being sent`);
    },
  });
  jobs.push({
    name: "withdrawal-screening",
    everyMs: 3_000,
    run: async () => {
      const { failed } = await screenWithdrawals(pool, c.screener);
      if (failed) throw new Error(`${failed} withdrawals could not be screened`);
    },
  });
  if (c.nodes.size) {
    jobs.push({ name: "chain-scan", everyMs: 3_000, run: () => scanAll(pool, c.nodes) });
    jobs.push({
      name: "deposits",
      everyMs: 3_000,
      run: async () => {
        const { failed } = await processDeposits(pool, c.aml);
        if (failed) throw new Error(`${failed} deposits could not be processed or screened`);
      },
    });
    if (c.custodySecret) jobs.push({ name: "custody-reports", everyMs: 60_000, run: () => checkCustodyReports(pool) });
  }
  const custody = c.custody;
  if (custody) {
    jobs.push({
      name: "reconciliation",
      everyMs: 5 * MINUTE,
      run: async () => {
        const bad = await reconcileAll(pool, (p) => custody.balance(p));
        if (bad.length) throw new Error(bad.join("; "));
      },
    });
  }
  if (custody) {
    jobs.push({
      name: "deposit-addresses",
      everyMs: 3_000,
      run: async () => {
        const { failed } = await issueAddresses(pool, custody);
        if (failed) throw new Error(`${failed} deposit addresses could not be issued`);
      },
    });
  }
  const kyc = c.kyc;
  if (kyc) {
    const check = async (r: Promise<{ failed: number }>) => {
      const { failed } = await r;
      if (failed) throw new Error(`${failed} identity checks could not be processed`);
    };
    jobs.push(
      { name: "kyc-webhooks", everyMs: 10_000, run: () => check(processWebhooks(pool, kyc.provider)) },
      { name: "kyc-poll", everyMs: 30 * MINUTE, run: () => check(pollKyc(pool, kyc.provider)) },
    );
  }
  return jobs;
}

/** Custody told us about a transaction. If our own observers never see it, someone must look. */
export async function checkCustodyReports(pool: pg.Pool): Promise<void> {
  await pool.query(
    `update webhook_events e set processed_at = clock_timestamp() where provider = 'CUSTODY' and processed_at is null
       and exists (select 1 from deposits d where d.txid = lower(regexp_replace(e.payload->>'ref', '^0x', '')))`,
  );
  const { rows } = await pool.query(
    "select count(*)::int n from webhook_events where provider = 'CUSTODY' and processed_at is null and received_at < now() - interval '1 hour'",
  );
  if (rows[0].n) throw new Error(`${rows[0].n} transactions reported by custody were not found on chain`);
}

/** Runs a job, records its health, and never throws: one failing job must not stop the others. */
export async function runJob(pool: pg.Pool, job: Job): Promise<boolean> {
  const save = (sql: string, params: unknown[]) =>
    pool.query(sql, params).catch((e) => console.error(`worker: could not record ${job.name}: ${e.message}`));
  await save(
    `insert into worker_jobs(name, last_started_at) values ($1, clock_timestamp())
     on conflict (name) do update set last_started_at = excluded.last_started_at`,
    [job.name],
  );
  try {
    await job.run();
    await save(
      "update worker_jobs set last_ok_at = clock_timestamp(), last_error = null, failures = 0 where name = $1",
      [job.name],
    );
    return true;
  } catch (e) {
    const message = (e instanceof Error ? e.message : String(e)).slice(0, 300);
    console.error(`worker: ${job.name} failed: ${message}`);
    await save("update worker_jobs set last_error = $2, failures = failures + 1 where name = $1", [job.name, message]);
    return false;
  }
}

/** Repeats a job forever without overlapping itself. Resolves after the current run once stopped. */
export async function loop(pool: pg.Pool, job: Job, stop: AbortSignal): Promise<void> {
  while (!stop.aborted) {
    await runJob(pool, job);
    await new Promise<void>((done) => {
      const timer = setTimeout(done, job.everyMs);
      stop.addEventListener(
        "abort",
        () => {
          clearTimeout(timer);
          done();
        },
        { once: true },
      );
    });
  }
}

/**
 * Waits to become the only active worker. The lock belongs to the connection, so it is released
 * the moment this process dies. Losing the connection means losing the lock: `lost` then fires.
 */
export async function becomeLeader(
  databaseUrl: string,
  stop: AbortSignal,
  lost: () => void,
  lock = LEADER_LOCK,
): Promise<pg.Client | null> {
  const client = new pg.Client({ connectionString: databaseUrl, keepAlive: true });
  client.on("error", lost);
  client.on("end", () => {
    if (!stop.aborted) lost();
  });
  await client.connect();
  while (!stop.aborted) {
    const { rows } = await client.query("select pg_try_advisory_lock($1) as ok", [lock]);
    if (rows[0].ok) return client;
    await new Promise((r) => setTimeout(r, 500));
  }
  await client.end();
  return null;
}

const MAX_BODY = 64 * 1024;
async function readBody(req: IncomingMessage): Promise<string | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY) return null;
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/**
 * Late jobs: those that have not succeeded within three of their intervals, and at least two minutes. Outside
 * monitoring reads this through /health, because the platform cannot report that it has stopped altogether.
 */
export async function lateJobs(pool: pg.Pool, jobs: Job[], now = Date.now()): Promise<string[]> {
  const { rows } = await pool.query<{ name: string; last_ok_at: Date | null }>(
    "select name, last_ok_at from worker_jobs",
  );
  const ok = new Map(rows.map((r) => [r.name, r.last_ok_at?.getTime() ?? 0]));
  return jobs.filter((j) => now - (ok.get(j.name) ?? 0) > Math.max(3 * j.everyMs, 120_000)).map((j) => j.name);
}

/** The only inbound HTTP the worker accepts: signed provider webhooks, and a health check that names nothing. */
export function webhookServer(pool: pg.Pool, c: WorkerConfig): Server {
  const jobs = jobsFor(pool, c);
  const server = createServer(async (req, res) => {
    const end = (status: number) => res.writeHead(status, { connection: "close" }).end();
    try {
      if (req.url === "/health" && req.method === "GET") {
        const late = await lateJobs(pool, jobs);
        res.writeHead(late.length ? 503 : 200, {
          connection: "close",
          "content-type": "text/plain",
          "cache-control": "no-store",
        });
        return res.end(late.length ? `late: ${late.length}` : "ok");
      }
      const target =
        req.url === "/webhooks/kyc" && c.kyc
          ? { provider: c.kyc.provider.name, secret: c.kyc.secret }
          : req.url === "/webhooks/custody" && c.custodySecret
            ? { provider: "CUSTODY", secret: c.custodySecret }
            : undefined;
      if (!target || req.method !== "POST") return end(404);
      const body = await readBody(req);
      if (body === null) return end(413);
      await receiveWebhook(pool, target.provider, target.secret, {
        signature: String(req.headers["x-signature"] ?? ""),
        timestamp: String(req.headers["x-timestamp"] ?? ""),
        body,
      });
      return end(204);
    } catch (e) {
      const known = e instanceof SyntaxError || (e instanceof Error && /^(INVALID_|STALE_)/.test(e.message));
      if (!known) console.error(`worker: webhook failed: ${e instanceof Error ? e.message : e}`);
      return end(known ? 400 : 500);
    }
  });
  server.requestTimeout = 10_000;
  server.headersTimeout = 5_000;
  return server;
}

export async function startWorker(c: WorkerConfig, onLost: () => void): Promise<() => Promise<void>> {
  const stopper = new AbortController();
  const pool = new pg.Pool({ connectionString: c.databaseUrl, max: 8 });
  pool.on("error", (e) => console.error(`worker: idle connection lost: ${e.message}`));
  await checkEnvironment(pool, c.appEnv);
  // Every instance accepts webhooks, since storing one is idempotent. Only the leader runs jobs.
  const server = webhookServer(pool, c);
  if (c.kyc || c.custodySecret) await new Promise<void>((ok) => server.listen(c.port, "127.0.0.1", ok));
  const running = becomeLeader(c.databaseUrl, stopper.signal, onLost).then(async (leader) => {
    if (!leader) return;
    console.log("worker: active");
    await Promise.all(jobsFor(pool, c).map((j) => loop(pool, j, stopper.signal)));
    await leader.end();
  });
  running.catch((e) => {
    console.error(`worker: stopped: ${e.message}`);
    onLost();
  });
  return async () => {
    stopper.abort();
    await running.catch(() => {});
    server.close();
    await pool.end();
  };
}
