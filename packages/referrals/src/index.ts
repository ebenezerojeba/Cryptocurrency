import { hashToken } from "@platform/auth/crypto";
import type pg from "pg";

/** 8 letters and digits, without look-alikes (no I, O, 0 or 1). */
export const CODE = /^[A-HJ-NP-Z2-9]{8}$/;

export interface Programme {
  active: boolean;
  symbol: string | null;
  network: string | null;
  decimals: number | null;
  reward: string | null;
  min_deposit: string | null;
  within_days: number | null;
  hold_days: number | null;
  monthly_cap: number | null;
}
/** null: never set, which means off. */
export async function programme(pool: pg.Pool): Promise<Programme | null> {
  const { rows } = await pool.query(
    `select p.active, a.symbol, w.name as network, n.decimals, p.reward::text, p.min_deposit::text, p.within_days,
            p.hold_days, p.monthly_cap
     from referral_programme p left join asset_networks n on n.id = p.asset_network_id
     left join assets a on a.id = n.asset_id left join networks w on w.id = n.network_id where p.id = 1`,
  );
  return rows[0] ?? null;
}

export const referralCode = async (pool: pg.Pool, session: string): Promise<string> =>
  (await pool.query("select referral_code($1) as c", [hashToken(session)])).rows[0].c;

export interface Referral {
  created_at: Date;
  status: "PENDING" | "QUALIFIED" | "REWARDED" | "REJECTED" | "EXPIRED";
  reason: string | null;
  symbol: string | null;
  decimals: number | null;
  reward: string | null;
  available_at: Date | null;
  decided_at: Date | null;
}
export const myReferrals = async (pool: pg.Pool, session: string): Promise<Referral[]> =>
  (
    await pool.query(
      "select created_at, status, reason, symbol, decimals, reward::text, available_at, decided_at from referrals_mine($1)",
      [hashToken(session)],
    )
  ).rows;

/** Invited, eligible (qualified or paid), and paid, as the referral dashboard shows them. */
export function summary(rows: Referral[]): { invited: number; eligible: number; rewarded: number } {
  return {
    invited: rows.length,
    eligible: rows.filter((r) => r.status === "QUALIFIED" || r.status === "REWARDED").length,
    rewarded: rows.filter((r) => r.status === "REWARDED").length,
  };
}
