import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import type pg from "pg";

export type KycDocument = "PASSPORT" | "NATIONAL_ID" | "PROOF_OF_ADDRESS";
export interface KycResult {
  documents: KycDocument[];
  /** SANCTIONS, PEP, NAME_MISMATCH, ... Any flag sends the approval to two people. */
  flags: string[];
  expiresAt: Date | null;
}
export interface KycApplicant {
  userId: string;
  firstName: string;
  lastName: string;
  dateOfBirth: string;
  country: string;
}

/** Documents and images stay with the provider. The platform keeps references and results. */
export interface KycProvider {
  readonly name: string;
  start(applicant: KycApplicant): Promise<{ ref: string; url: string }>;
  /** Asked independently: webhook contents are never trusted as the result. Null while unfinished. */
  result(ref: string): Promise<KycResult | null>;
}

/** Called by the customer service with the cp_web role. */
export async function startKyc(pool: pg.Pool, provider: KycProvider, userId: string): Promise<{ url: string }> {
  const { rows } = await pool.query(
    `select p.first_name, p.last_name, p.date_of_birth::text, p.country,
            exists (select 1 from kyc_records k where k.user_id = p.user_id and k.status in ('STARTED', 'IN_REVIEW')) as open
     from user_profiles p join users u on u.id = p.user_id where p.user_id = $1 and u.status = 'ACTIVE'`,
    [userId],
  );
  const p = rows[0];
  if (!p) throw new Error("NOT_FOUND");
  if (p.open) throw new Error("KYC_ALREADY_OPEN");
  const { ref, url } = await provider.start({
    userId,
    firstName: p.first_name,
    lastName: p.last_name,
    dateOfBirth: p.date_of_birth,
    country: p.country,
  });
  try {
    await pool.query("select kyc_start($1, $2, $3)", [userId, provider.name, ref]);
  } catch (e) {
    if ((e as { constraint?: string }).constraint === "kyc_one_open") throw new Error("KYC_ALREADY_OPEN");
    throw e;
  }
  return { url };
}

const signature = (secret: string, timestamp: string, body: string) =>
  createHmac("sha256", secret).update(`${timestamp}.${body}`).digest();

export const signWebhook = (secret: string, timestamp: string, body: string): string =>
  signature(secret, timestamp, body).toString("hex");

/**
 * Stores a signed provider event (cp_worker role). The event only says which applicant to ask about.
 * Returns false for a repeat, which is safe to acknowledge.
 */
export async function receiveWebhook(
  pool: pg.Pool,
  provider: string,
  secret: string,
  request: { signature: string; timestamp: string; body: string },
  now = Date.now(),
): Promise<boolean> {
  if (secret.length < 32) throw new Error("Webhook secret is missing or too short");
  const given = Buffer.from(/^[0-9a-f]{64}$/.test(request.signature) ? request.signature : "", "hex");
  const expected = signature(secret, request.timestamp, request.body);
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) throw new Error("INVALID_SIGNATURE");
  if (!/^\d+$/.test(request.timestamp) || Math.abs(now - Number(request.timestamp)) > 5 * 60_000) {
    throw new Error("STALE_WEBHOOK");
  }
  const event: unknown = JSON.parse(request.body);
  const { id, ref } = (event ?? {}) as { id?: unknown; ref?: unknown };
  if (typeof id !== "string" || typeof ref !== "string" || !id || !ref) throw new Error("INVALID_WEBHOOK");
  const r = await pool.query(
    "insert into webhook_events(provider, event_id, payload) values ($1,$2,$3) on conflict do nothing",
    [provider, id, JSON.stringify({ id, ref })],
  );
  return r.rowCount === 1;
}

async function recordResult(pool: pg.Pool, provider: KycProvider, ref: string): Promise<void> {
  const result = await provider.result(ref);
  if (!result) return;
  await pool.query("select kyc_record_result($1, $2, $3, $4, $5)", [
    provider.name,
    ref,
    [...new Set(result.documents)].sort(),
    [...new Set(result.flags)].sort(),
    result.expiresAt,
  ]);
}

/** Processes stored events. A failing event stays queued and does not block the others. */
export async function processWebhooks(pool: pg.Pool, provider: KycProvider): Promise<{ done: number; failed: number }> {
  const { rows } = await pool.query(
    "select event_id, payload->>'ref' as ref from webhook_events where provider = $1 and processed_at is null order by received_at",
    [provider.name],
  );
  const out = { done: 0, failed: 0 };
  for (const e of rows) {
    try {
      await recordResult(pool, provider, e.ref);
      await pool.query(
        "update webhook_events set processed_at = clock_timestamp() where provider = $1 and event_id = $2",
        [provider.name, e.event_id],
      );
      out.done++;
    } catch {
      out.failed++;
    }
  }
  return out;
}

/** Catches anything a lost webhook missed, and picks up later screening hits on approved customers. */
export async function pollKyc(pool: pg.Pool, provider: KycProvider): Promise<{ done: number; failed: number }> {
  const { rows } = await pool.query(
    "select provider_ref from kyc_records where provider = $1 and status in ('STARTED', 'IN_REVIEW', 'APPROVED')",
    [provider.name],
  );
  const out = { done: 0, failed: 0 };
  for (const r of rows) {
    try {
      await recordResult(pool, provider, r.provider_ref);
      out.done++;
    } catch {
      out.failed++;
    }
  }
  return out;
}

/** SANDBOX: verifies nobody. Results are whatever the test or developer sets. Development only. */
export function sandboxKyc(appEnv: string | undefined) {
  if (appEnv !== "development") throw new Error("The KYC sandbox is allowed only when APP_ENV=development");
  const results = new Map<string, KycResult>();
  return {
    name: "SANDBOX",
    async start() {
      const ref = `sandbox-${randomUUID()}`;
      return { ref, url: `about:blank#SANDBOX-${ref}` };
    },
    async result(ref: string) {
      return results.get(ref) ?? null;
    },
    setResult(ref: string, result: KycResult) {
      results.set(ref, result);
    },
  } satisfies KycProvider & { setResult(ref: string, r: KycResult): void };
}
