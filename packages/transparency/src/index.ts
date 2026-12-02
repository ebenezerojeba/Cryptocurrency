import { createHash } from "node:crypto";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { hashToken } from "@platform/auth/crypto";
import type pg from "pg";

// ---------- checking published documents ----------

export const MAX_DOCUMENT = 25 * 1024 * 1024;

/** Private, loopback, link-local and other addresses that are not on the public internet. */
export function isPrivateAddress(ip: string): boolean {
  if (isIP(ip) === 4) {
    const [a = 0, b = 0] = ip.split(".").map(Number);
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 198 && (b === 18 || b === 19)) ||
      a >= 224
    );
  }
  const v = ip.toLowerCase();
  if (v.startsWith("::ffff:")) return isPrivateAddress(v.slice(7));
  return v === "::" || v === "::1" || /^f[cd]/.test(v) || /^fe[89ab]/.test(v) || v.startsWith("ff");
}

export type Fetch = (url: string, init: RequestInit) => Promise<Response>;
export type Resolve = (host: string) => Promise<string[]>;
const resolveAll: Resolve = async (host) => (await lookup(host, { all: true })).map((a) => a.address);

/**
 * Downloads one document and returns its SHA-256 in hex, or throws with a reason. Only https, no redirects, no
 * private addresses, at most 25 MB and 30 seconds.
 */
export async function fingerprint(url: string, fetcher: Fetch = fetch, resolve: Resolve = resolveAll): Promise<string> {
  const u = new URL(url);
  if (u.protocol !== "https:" || u.username || u.password) throw new Error("not a plain https address");
  const addresses = await resolve(u.hostname);
  if (addresses.length === 0 || addresses.some(isPrivateAddress)) throw new Error("the address is not public");
  const r = await fetcher(url, { redirect: "manual", signal: AbortSignal.timeout(30_000) });
  if (r.status !== 200 || !r.body) throw new Error(`the server answered ${r.status}`);
  const declared = Number(r.headers.get("content-length") ?? 0);
  if (declared > MAX_DOCUMENT) throw new Error("the document is larger than 25 MB");
  const hash = createHash("sha256");
  let size = 0;
  const reader = r.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_DOCUMENT) {
      await reader.cancel();
      throw new Error("the document is larger than 25 MB");
    }
    hash.update(value);
  }
  return hash.digest("hex");
}

/** The worker's job: checks every report that is due. Returns how many did not match. */
export async function checkReports(
  pool: pg.Pool,
  fetcher: Fetch = fetch,
  resolve: Resolve = resolveAll,
): Promise<number> {
  const { rows } = await pool.query<{ id: string; document_url: string; document_sha256: string }>(
    "select id, document_url, document_sha256 from transparency_due()",
  );
  let failed = 0;
  for (const r of rows) {
    let matched: boolean | null;
    let detail = "";
    try {
      const got = await fingerprint(r.document_url, fetcher, resolve);
      matched = got === r.document_sha256.toLowerCase();
      if (!matched) {
        detail = `found ${got}`;
        failed++;
      }
    } catch (e) {
      matched = null;
      detail = e instanceof Error ? e.message : String(e);
    }
    await pool.query("select transparency_checked($1, $2, $3)", [r.id, matched, detail]);
  }
  return failed;
}

// ---------- what the public sees ----------

export interface PublicReport {
  id: string;
  kind: "PROOF_OF_RESERVES" | "AUDIT" | "SECURITY_ASSESSMENT";
  title: string;
  issuer: string;
  summary: string;
  period_end: string;
  document_url: string;
  document_sha256: string;
  published_at: Date;
  verified_at: Date;
  checked_at: Date;
}
export const publicReports = async (pool: pg.Pool): Promise<PublicReport[]> =>
  (
    await pool.query(
      "select id, kind, title, issuer, summary, period_end::text, document_url, document_sha256, published_at, verified_at, checked_at from public_transparency_reports order by period_end desc, published_at desc",
    )
  ).rows;

export interface CustodyRow {
  symbol: string;
  asset: string;
  network: string;
  is_test: boolean;
  provider: string | null;
}
export const custody = async (pool: pg.Pool): Promise<CustodyRow[]> =>
  (await pool.query("select * from public_custody order by symbol, network")).rows;

export const incidents = async (pool: pg.Pool): Promise<{ started_at: Date; ended_at: Date | null }[]> =>
  (await pool.query("select started_at, ended_at from public_incidents order by started_at desc limit 50")).rows;

// ---------- membership levels ----------

export const LEVELS = ["BRONZE", "SILVER", "GOLD", "PLATINUM"] as const;
export interface Level {
  level: (typeof LEVELS)[number];
  rank: number;
  min_days: number;
  min_deposits: number;
  priority_support: boolean;
  benefits: string[];
}
export const levels = async (pool: pg.Pool): Promise<Level[]> =>
  (
    await pool.query(
      "select level, rank, min_days, min_deposits, priority_support, benefits from loyalty_levels order by rank",
    )
  ).rows;

export interface LoyaltyStatus {
  level: Level["level"] | null;
  verified_since: Date | null;
  deposits: number;
  next_level: Level["level"] | null;
  next_min_days: number | null;
  next_min_deposits: number | null;
}
export async function loyaltyStatus(pool: pg.Pool, session: string): Promise<LoyaltyStatus> {
  const { rows } = await pool.query("select * from loyalty_status($1)", [hashToken(session)]);
  const r = rows[0];
  return { ...r, deposits: Number(r.deposits) };
}
