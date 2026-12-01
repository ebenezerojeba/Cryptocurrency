import { createServer, type IncomingMessage, type Server } from "node:http";
import { type KycProvider, pollKyc, processWebhooks, receiveWebhook, sandboxKyc } from "@platform/compliance";
import { type AppEnv, checkEnvironment, need, readAppEnv } from "@platform/http";
import { refreshFx, refreshPrices, snapshotPortfolios } from "@platform/market";
import { captureToFolder, deliverPending, type Send, smtp } from "@platform/notifications";
import { type CustodyProvider, issueAddresses, sandboxCustody } from "@platform/wallet";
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
    custody = sandboxCustody(appEnv);
  }
  return {
    appEnv,
    custody,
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
  const custody = c.custody;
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
): Promise<pg.Client | null> {
  const client = new pg.Client({ connectionString: databaseUrl, keepAlive: true });
  client.on("error", lost);
  client.on("end", () => {
    if (!stop.aborted) lost();
  });
  await client.connect();
  while (!stop.aborted) {
    const { rows } = await client.query("select pg_try_advisory_lock($1) as ok", [LEADER_LOCK]);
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

/** The only inbound HTTP the worker accepts: signed provider webhooks. Answers carry no detail. */
export function webhookServer(pool: pg.Pool, c: WorkerConfig): Server {
  const server = createServer(async (req, res) => {
    const end = (status: number) => res.writeHead(status, { connection: "close" }).end();
    try {
      if (!c.kyc || req.method !== "POST" || req.url !== "/webhooks/kyc") return end(404);
      const body = await readBody(req);
      if (body === null) return end(413);
      await receiveWebhook(pool, c.kyc.provider.name, c.kyc.secret, {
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
  if (c.kyc) await new Promise<void>((ok) => server.listen(c.port, "127.0.0.1", ok));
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
