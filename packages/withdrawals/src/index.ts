import { hashToken } from "@platform/auth/crypto";
import { type Family, validAddress } from "@platform/wallet";
import type pg from "pg";

const CODES = [
  "UNAUTHENTICATED",
  "REAUTH_REQUIRED",
  "TWO_FACTOR_REQUIRED",
  "NOT_FOUND",
  "OWN_DEPOSIT_ADDRESS",
  "INVALID_ADDRESS",
  "INVALID_LABEL",
  "ALREADY_SAVED",
  "LIMIT",
  "KEY_REUSED",
  "ADDRESS_NOT_FOUND",
  "ADDRESS_TOO_NEW",
  "INVALID_AMOUNT",
  "BELOW_MINIMUM",
  "DAILY_LIMIT",
  "INSUFFICIENT_BALANCE",
  "NOT_CANCELLABLE",
  "BLOCKED_ACCOUNT",
  "BLOCKED_TWO_FACTOR",
  "BLOCKED_ASSET",
  "BLOCKED_SECURITY_HOLD",
  "BLOCKED_IDENTITY",
  "BLOCKED_PAUSED",
] as const;
export type WithdrawalCode = (typeof CODES)[number];
export class WithdrawalError extends Error {
  readonly code: WithdrawalCode;
  constructor(code: WithdrawalCode) {
    super(code);
    this.code = code;
  }
}

/** The database decides everything. This only names its refusals. */
async function call(pool: pg.Pool, text: string, params: unknown[]): Promise<string> {
  try {
    return (await pool.query(`select ${text} as v`, params)).rows[0].v;
  } catch (e) {
    const { message = "", code = "" } = e as { message?: string; code?: string };
    const known = CODES.find((c) => c === message);
    if (known) throw new WithdrawalError(known);
    if (code.startsWith("22")) throw new WithdrawalError("NOT_FOUND"); // malformed identifier
    throw e;
  }
}

/** Exact conversion of what a person typed into smallest units. Null when it is not a plain amount. */
export function toUnits(text: string, decimals: number): bigint | null {
  const m = /^(\d{1,60})(?:\.(\d+))?$/.exec(text.trim());
  const fraction = m?.[2] ?? "";
  if (!m || fraction.length > decimals) return null;
  return BigInt((m[1] ?? "") + fraction.padEnd(decimals, "0"));
}

export async function addAddress(
  pool: pg.Pool,
  sessionToken: string,
  input: { networkId: string; address: string; label: string },
): Promise<string> {
  const label = input.label.trim();
  if (!label || label.length > 60 || /[<>\p{Cc}‪-‮⁦-⁩]/u.test(label)) {
    throw new WithdrawalError("INVALID_LABEL");
  }
  if (!/^[0-9a-f-]{36}$/.test(input.networkId)) throw new WithdrawalError("NOT_FOUND");
  const { rows } = await pool.query("select family, is_test from networks where id = $1", [input.networkId]);
  if (!rows[0]) throw new WithdrawalError("NOT_FOUND");
  const address = input.address.trim();
  if (!validAddress(rows[0].family as Family, address, rows[0].is_test)) throw new WithdrawalError("INVALID_ADDRESS");
  return call(pool, "withdrawal_address_add($1,$2,$3,$4)", [hashToken(sessionToken), input.networkId, address, label]);
}

export const removeAddress = (pool: pg.Pool, sessionToken: string, id: string): Promise<string> =>
  call(pool, "withdrawal_address_remove($1,$2)", [hashToken(sessionToken), id]);

export const requestWithdrawal = (
  pool: pg.Pool,
  sessionToken: string,
  input: { pairId: string; addressId: string; amount: bigint; key: string },
): Promise<string> =>
  call(pool, "withdrawal_request($1,$2,$3,$4,$5)", [
    hashToken(sessionToken),
    input.pairId,
    input.addressId,
    input.amount.toString(),
    input.key,
  ]);

export const cancelWithdrawal = (pool: pg.Pool, sessionToken: string, id: string): Promise<string> =>
  call(pool, "withdrawal_cancel($1,$2)", [hashToken(sessionToken), id]);

export interface AddressScreener {
  readonly name: string;
  screenAddress(target: { address: string; network: string }): Promise<string[]>;
}

/** Screens every destination before review (cp_worker). Without a screener, requests wait. */
export async function screenWithdrawals(
  db: pg.Pool,
  screener: AddressScreener | undefined,
): Promise<{ done: number; failed: number }> {
  const { rows } = await db.query(
    `select w.id, w.address, n.code, k.family, k.is_test from withdrawals w
     join asset_networks a on a.id = w.asset_network_id join networks k on k.id = a.network_id
     join networks n on n.id = a.network_id
     where w.status in ('REQUESTED', 'PENDING_REVIEW', 'UNDER_REVIEW', 'FROZEN')
       and not exists (select 1 from withdrawal_screenings s where s.withdrawal_id = w.id) order by w.created_at`,
  );
  const out = { done: 0, failed: 0 };
  for (const w of rows) {
    try {
      if (!screener) throw new Error("no screening provider");
      const flags = await screener.screenAddress({ address: w.address, network: w.code });
      // A second, independent look at the address, by a process the customer site cannot influence.
      if (!validAddress(w.family, w.address, w.is_test)) flags.push("INVALID_ADDRESS");
      await db.query("select withdrawal_screened($1,$2,$3)", [w.id, screener.name, [...new Set(flags)].sort()]);
      out.done++;
    } catch {
      out.failed++;
    }
  }
  return out;
}

/** SANDBOX: screens nothing. Development only. Addresses ending in "dead" are flagged, to try the review screens. */
export function sandboxScreener(appEnv: string | undefined): AddressScreener {
  if (appEnv !== "development") throw new Error("The screening sandbox is allowed only when APP_ENV=development");
  return {
    name: "SANDBOX",
    screenAddress: async (t) => (t.address.toLowerCase().endsWith("dead") ? ["SANDBOX_FLAG"] : []),
  };
}

/** Settles every sent withdrawal that both observers have confirmed (cp_worker). */
export async function completeWithdrawals(db: pg.Pool): Promise<{ failed: number }> {
  const { rows } = await db.query(
    "select withdrawal_id as id from withdrawal_executions where status = 'BROADCAST' order by claimed_at",
  );
  let failed = 0;
  for (const r of rows) {
    try {
      await db.query("select withdrawal_complete($1)", [r.id]);
    } catch (e) {
      failed++;
      console.error(`withdrawal ${r.id}: ${e instanceof Error ? e.message : "failed"}`);
    }
  }
  return { failed };
}
