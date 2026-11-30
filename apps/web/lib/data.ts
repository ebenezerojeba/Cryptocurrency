import "server-only";
import type { Session } from "@platform/auth";
import { services } from "./server";

export interface Holding {
  symbol: string;
  name: string;
  network: string;
  decimals: number;
  available: string;
  invested: string;
  held: string;
}

/** One row per asset and network. The same symbol on two networks is never merged. */
export async function holdings(s: Session): Promise<Holding[]> {
  const { rows } = await services().pool.query(
    `select a.symbol, a.name, w.name as network, n.decimals,
            coalesce(sum(l.balance) filter (where l.kind = 'CUSTOMER_AVAILABLE'), 0)::text as available,
            coalesce(sum(l.balance) filter (where l.kind = 'CUSTOMER_INVESTED'), 0)::text as invested,
            coalesce(sum(l.balance) filter (where l.kind = 'CUSTOMER_WITHDRAWAL_HOLD'), 0)::text as held
     from ledger_accounts l join asset_networks n on n.id = l.asset_network_id
     join assets a on a.id = n.asset_id join networks w on w.id = n.network_id
     where l.user_id = $1 group by a.symbol, a.name, w.name, n.decimals, n.id order by a.symbol, w.name`,
    [s.userId],
  );
  return rows;
}

export interface Movement {
  id: string;
  kind: string;
  at: Date;
  symbol: string;
  network: string;
  decimals: number;
  amount: string;
  txid: string | null;
}

/** Posted ledger transactions, each shown once from the customer's available balance. */
export async function movements(s: Session, limit: number): Promise<Movement[]> {
  const { rows } = await services().pool.query(
    `select t.id, t.kind, t.created_at as at, a.symbol, w.name as network, n.decimals, (-e.amount)::text as amount, c.txid
     from ledger_entries e join ledger_accounts l on l.id = e.account_id
     join ledger_transactions t on t.id = e.transaction_id
     join asset_networks n on n.id = l.asset_network_id join assets a on a.id = n.asset_id
     join networks w on w.id = n.network_id left join chain_events c on c.id = t.chain_event_id
     where l.user_id = $1 and l.kind = 'CUSTOMER_AVAILABLE' order by t.seq desc limit $2`,
    [s.userId, limit],
  );
  return rows;
}

export async function identityStatus(s: Session): Promise<"APPROVED" | "IN_PROGRESS" | "NONE"> {
  const { rows } = await services().pool.query(
    `select user_kyc_approved($1) as approved,
            exists (select 1 from kyc_records where user_id = $1 and status in ('STARTED', 'IN_REVIEW')) as open`,
    [s.userId],
  );
  return rows[0].approved ? "APPROVED" : rows[0].open ? "IN_PROGRESS" : "NONE";
}

export async function supportedAssets(): Promise<{ symbol: string; name: string; network: string }[]> {
  const { rows } = await services().pool.query(
    `select a.symbol, a.name, w.name as network from asset_networks n join assets a on a.id = n.asset_id
     join networks w on w.id = n.network_id where a.active and w.active order by a.symbol, w.name`,
  );
  return rows;
}
