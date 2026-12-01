import { createHash } from "node:crypto";
import { type Family, validAddress } from "@platform/wallet";
import type pg from "pg";

/** What the database hands to the signer for one approved withdrawal. */
export interface Instruction {
  key: string;
  id: string;
  userId: string;
  pairId: string;
  round: number;
  address: string;
  amount: string;
  fee: string;
  net: string;
  terms: string;
  approvedTerms: string[];
  approvals: number;
  approvalsNeeded: number;
  provider: string;
  vault: string;
  network: string;
  family: Family;
  isTest: boolean;
  contract: string | null;
  maxNetworkFee: string;
}
export interface Report {
  /** UNKNOWN covers everything uncertain. REJECTED only when the provider guarantees nothing was sent. */
  state: "PENDING" | "BROADCAST" | "REJECTED" | "UNKNOWN";
  ref?: string | undefined;
  txid?: string | undefined;
  networkFee?: bigint | undefined;
  error?: string | undefined;
}
/** The signing side of a custody provider. Its credentials exist only in the signer process. */
export interface CustodySigner {
  readonly name: string;
  /** Must be idempotent by key: the same key can never pay twice. */
  submit(i: {
    key: string;
    vault: string;
    network: string;
    contract: string | null;
    to: string;
    amount: bigint;
    maxNetworkFee: bigint;
  }): Promise<Report>;
  status(key: string, vault: string): Promise<Report>;
}

/**
 * The approved terms, rebuilt here from the instruction's own fields. Must equal withdrawal_terms() in the
 * database: an altered address or amount then matches no approval, whoever altered it.
 */
export function termsOf(i: Instruction): string {
  const fields = [i.id, i.userId, i.pairId, i.address, i.amount, i.fee, i.net, i.round];
  return createHash("sha256")
    .update(`[${fields.map((f) => JSON.stringify(f)).join(", ")}]`)
    .digest("hex");
}

/** Why this instruction must not be sent, or null. Uses nothing but the instruction itself. */
export function refusal(i: Instruction, signer: CustodySigner, appEnv: string): string | null {
  const terms = termsOf(i);
  if (terms !== i.terms) return "terms do not match the instruction";
  if (i.approvedTerms.length !== 1 || i.approvedTerms[0] !== terms) return "approvals are for different terms";
  if (!(i.approvals >= 1 && i.approvals >= i.approvalsNeeded)) return "not enough approvals";
  if (![i.amount, i.fee, i.net, i.maxNetworkFee].every((n) => /^\d{1,78}$/.test(n))) return "malformed amount";
  if (BigInt(i.net) <= 0n || BigInt(i.net) + BigInt(i.fee) !== BigInt(i.amount)) return "amounts do not add up";
  if (BigInt(i.maxNetworkFee) > BigInt(i.fee)) return "network fee limit is above the fee";
  if (!validAddress(i.family, i.address, i.isTest)) return "invalid address";
  if (i.provider !== signer.name) return "wrong custody provider";
  if (appEnv === "production" && (i.isTest || i.provider === "SANDBOX")) return "test instruction in production";
  if (appEnv !== "production" && !i.isTest) return "real network outside production";
  return null;
}

/** Takes and sends at most one withdrawal. Returns false when there was nothing to do. */
export async function sendNext(db: pg.Pool, signer: CustodySigner, appEnv: string): Promise<boolean> {
  const i = (await db.query("select withdrawal_claim() as i")).rows[0].i as Instruction | null;
  if (!i) return false;
  const why = refusal(i, signer, appEnv);
  if (why) {
    await db.query("select withdrawal_refuse($1,$2)", [i.key, why]);
    console.error(`signer: refused ${i.id}: ${why}`);
    return true;
  }
  const go = (await db.query("select withdrawal_presubmit($1,$2) as go", [i.key, signer.name])).rows[0].go as boolean;
  if (!go) return true;
  let r: Report;
  try {
    r = await signer.submit({
      key: i.key,
      vault: i.vault,
      network: i.network,
      contract: i.contract,
      to: i.address,
      amount: BigInt(i.net),
      maxNetworkFee: BigInt(i.maxNetworkFee),
    });
  } catch (e) {
    // It may or may not have been sent. It is never submitted again: only its status is asked for.
    r = { state: "UNKNOWN", error: e instanceof Error ? e.message : "submit failed" };
  }
  await report(db, i.key, r);
  return true;
}

const report = (db: pg.Pool, key: string, r: Report) =>
  db.query("select withdrawal_report($1,$2,$3,$4,$5,$6)", [
    key,
    r.state,
    r.ref ?? null,
    r.txid ?? null,
    r.networkFee?.toString() ?? null,
    r.error ?? null,
  ]);

/** Asks the provider about everything not yet resolved. Never submits anything. */
export async function followUp(db: pg.Pool, signer: CustodySigner): Promise<{ failed: number }> {
  await db.query("select withdrawal_abandon()");
  const { rows } = await db.query("select * from withdrawal_followups()");
  let failed = 0;
  for (const e of rows) {
    if (e.provider !== signer.name) continue;
    try {
      await report(db, e.key, await signer.status(e.key, e.vault));
    } catch {
      failed++;
    }
  }
  return { failed };
}

/** SANDBOX: pays out on the simulated chain only. Development only. */
export function sandboxSigner(appEnv: string | undefined, simulator: string): CustodySigner {
  if (appEnv !== "development") throw new Error("The signing sandbox is allowed only when APP_ENV=development");
  const ask = async (path: string, body: unknown): Promise<Report> => {
    const r = await fetch(`${simulator.replace(/\/$/, "")}${path}`, {
      method: "POST",
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
    });
    const b = (await r.json()) as { state?: string; txid?: string; networkFee?: string; error?: string };
    if (b.state !== "PENDING" && b.state !== "BROADCAST" && b.state !== "REJECTED") return { state: "UNKNOWN" };
    return {
      state: b.state,
      txid: b.txid,
      error: b.error,
      networkFee: b.networkFee === undefined ? undefined : BigInt(b.networkFee),
    };
  };
  return {
    name: "SANDBOX",
    submit: (i) =>
      ask("/simulate/withdraw", { ...i, amount: i.amount.toString(), maxNetworkFee: i.maxNetworkFee.toString() }),
    status: (key) => ask("/simulate/withdrawal", { key }),
  };
}
