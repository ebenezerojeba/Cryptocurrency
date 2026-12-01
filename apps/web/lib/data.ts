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

export interface DepositOption {
  id: string;
  symbol: string;
  name: string;
  network: string;
  family: "BITCOIN" | "EVM" | "TRON";
  is_test: boolean;
  contract_address: string | null;
  decimals: number;
  required_confirmations: number;
  min_deposit: string;
  sandbox: boolean;
  reason: "ACCOUNT" | "ASSET" | "LAUNCH" | "COUNTRY" | "IDENTITY" | null;
  requested: boolean;
  address: string | null;
}

/** Pairs that are open for deposits, with this customer's own standing and address for each. */
export async function depositOptions(s: Session): Promise<DepositOption[]> {
  const { rows } = await services().pool.query(
    `select n.id, a.symbol, a.name, w.name as network, w.family, w.is_test, n.contract_address, n.decimals,
            n.required_confirmations, n.min_deposit::text, v.provider = 'SANDBOX' as sandbox,
            deposit_block_reason($1, n.id) as reason,
            exists (select 1 from deposit_address_requests r where r.user_id = $1 and r.asset_network_id = n.id) as requested,
            (select d.address from deposit_addresses d where d.user_id = $1 and d.asset_network_id = n.id
               order by d.created_at desc limit 1) as address
     from asset_networks n join assets a on a.id = n.asset_id join networks w on w.id = n.network_id
     join custody_vaults v on v.id = n.vault_id
     where n.deposits_enabled and a.active and w.active order by a.symbol, w.name`,
    [s.userId],
  );
  return rows;
}

export interface DepositRow {
  id: string;
  at: Date;
  symbol: string;
  network: string;
  decimals: number;
  amount: string;
  status: "PENDING" | "CONFIRMING" | "CONFIRMED" | "CREDITED" | "FAILED" | "UNDER_REVIEW";
  confirmations: string;
  required: number;
  txid: string;
}
export async function deposits(s: Session): Promise<DepositRow[]> {
  const { rows } = await services().pool.query(
    `select d.id, d.created_at as at, a.symbol, w.name as network, n.decimals, d.amount::text, d.status,
            d.confirmations::text, n.required_confirmations as required, d.txid
     from deposits d join asset_networks n on n.id = d.asset_network_id join assets a on a.id = n.asset_id
     join networks w on w.id = d.network_id where d.user_id = $1 order by d.created_at desc limit 200`,
    [s.userId],
  );
  return rows;
}

/** Notes the customer left that match nothing we have seen. */
export async function openClaims(
  s: Session,
): Promise<{ id: string; at: Date; network: string; txid: string; old: boolean }[]> {
  const { rows } = await services().pool.query(
    `select c.id, c.created_at as at, w.name as network, c.txid, c.created_at < now() - interval '24 hours' as old
     from deposit_claims c join networks w on w.id = c.network_id where c.user_id = $1
       and not exists (select 1 from deposits d where d.user_id = c.user_id and d.network_id = c.network_id and d.txid = c.txid)
     order by c.created_at desc limit 50`,
    [s.userId],
  );
  return rows;
}

/** Networks on which this customer has a deposit address. */
export async function claimNetworks(s: Session): Promise<{ id: string; name: string }[]> {
  const { rows } = await services().pool.query(
    `select distinct w.id, w.name from deposit_addresses d join asset_networks n on n.id = d.asset_network_id
     join networks w on w.id = n.network_id where d.user_id = $1 order by w.name`,
    [s.userId],
  );
  return rows;
}

export interface WithdrawalPair {
  id: string;
  symbol: string;
  network: string;
  network_id: string;
  decimals: number;
  available: string;
  fee: string;
  minimum: string;
  reason: "ACCOUNT" | "TWO_FACTOR" | "ASSET" | "SECURITY_HOLD" | "IDENTITY" | "PAUSED" | null;
}
/** Pairs the customer has something in, with why it cannot be withdrawn now, if so. */
export async function withdrawalPairs(s: Session): Promise<WithdrawalPair[]> {
  const { rows } = await services().pool.query(
    `select n.id, a.symbol, w.name as network, w.id as network_id, n.decimals, l.balance::text as available,
            n.withdrawal_fee::text as fee, n.min_withdrawal::text as minimum, withdrawal_block_reason($1, n.id) as reason
     from ledger_accounts l join asset_networks n on n.id = l.asset_network_id join assets a on a.id = n.asset_id
     join networks w on w.id = n.network_id
     where l.user_id = $1 and l.kind = 'CUSTOMER_AVAILABLE' and l.balance > 0 order by a.symbol, w.name`,
    [s.userId],
  );
  return rows;
}
export interface SavedAddress {
  id: string;
  network_id: string;
  network: string;
  address: string;
  label: string;
  usable_at: Date;
  usable: boolean;
}
export async function savedAddresses(s: Session): Promise<SavedAddress[]> {
  const { rows } = await services().pool.query(
    `select d.id, d.network_id, w.name as network, d.address, d.label, d.usable_at, d.usable_at <= now() as usable
     from withdrawal_addresses d join networks w on w.id = d.network_id where d.user_id = $1 and d.removed_at is null order by d.created_at`,
    [s.userId],
  );
  return rows;
}
export async function activeNetworks(): Promise<{ id: string; name: string }[]> {
  return (await services().pool.query("select id, name from networks where active order by name")).rows;
}
export interface WithdrawalRow {
  id: string;
  at: Date;
  symbol: string;
  network: string;
  decimals: number;
  amount: string;
  fee: string;
  net: string;
  address: string;
  status:
    | "REQUESTED"
    | "PENDING_REVIEW"
    | "UNDER_REVIEW"
    | "APPROVED"
    | "PROCESSING"
    | "BROADCAST"
    | "COMPLETED"
    | "REJECTED"
    | "FROZEN"
    | "FAILED"
    | "CANCELLED";
  customer_message: string | null;
  review_at: Date | null;
  txid: string | null;
}
export async function withdrawals(s: Session): Promise<WithdrawalRow[]> {
  const { rows } = await services().pool.query(
    `select w.id, w.created_at as at, a.symbol, k.name as network, n.decimals, w.amount::text, w.fee::text, w.net::text, w.address,
            w.status, w.customer_message, w.review_at,
            (select e.txid from withdrawal_executions e where e.withdrawal_id = w.id and e.txid is not null limit 1) as txid
     from withdrawals w join asset_networks n on n.id = w.asset_network_id join assets a on a.id = n.asset_id
     join networks k on k.id = n.network_id where w.user_id = $1 order by w.created_at desc limit 100`,
    [s.userId],
  );
  return rows;
}

export interface WithdrawalNotice {
  message: string;
  review_at: Date;
  subject: string;
}
export async function withdrawalNotices(s: Session): Promise<WithdrawalNotice[]> {
  return (await services().pool.query("select message, review_at, subject from withdrawal_notices($1)", [s.userId]))
    .rows;
}

export interface NotificationRow {
  id: string;
  category: "SECURITY" | "ACCOUNT" | "DEPOSIT" | "WITHDRAWAL" | "ANNOUNCEMENT" | "MAINTENANCE";
  subject: string;
  body: string;
  at: Date;
  unread: boolean;
}
export const NOTIFICATION_CATEGORIES = ["SECURITY", "ACCOUNT", "DEPOSIT", "WITHDRAWAL", "ANNOUNCEMENT", "MAINTENANCE"];
const SHOWN =
  "not exists (select 1 from announcements a where a.id = n.announcement_id and a.retracted_at is not null)";
export async function notifications(
  s: Session,
  category: string | null,
  before: string | null,
  limit = 50,
): Promise<NotificationRow[]> {
  const { rows } = await services().pool.query(
    `select n.id, n.category, n.subject, n.body, n.created_at as at, n.read_at is null as unread from user_notifications n
     where n.user_id = $1 and ($2::text is null or n.category = $2) and ${SHOWN}
       and ($3::uuid is null or (n.created_at, n.id) < (select b.created_at, b.id from user_notifications b where b.id = $3 and b.user_id = $1))
     order by n.created_at desc, n.id desc limit $4`,
    [s.userId, category, before, limit],
  );
  return rows;
}
export async function unreadCount(s: Session): Promise<number> {
  const { rows } = await services().pool.query(
    `select count(*)::int as c from user_notifications n where n.user_id = $1 and n.read_at is null and ${SHOWN}`,
    [s.userId],
  );
  return rows[0].c;
}
export async function emailPreferences(
  s: Session,
): Promise<Record<"DEPOSIT" | "WITHDRAWAL" | "ANNOUNCEMENT", boolean>> {
  const { rows } = await services().pool.query(
    "select wants_email($1,'DEPOSIT') as deposit, wants_email($1,'WITHDRAWAL') as withdrawal, wants_email($1,'ANNOUNCEMENT') as announcement",
    [s.userId],
  );
  return { DEPOSIT: rows[0].deposit, WITHDRAWAL: rows[0].withdrawal, ANNOUNCEMENT: rows[0].announcement };
}
export async function savedAddressCount(s: Session): Promise<number> {
  const { rows } = await services().pool.query(
    "select count(*)::int as c from withdrawal_addresses where user_id = $1 and removed_at is null",
    [s.userId],
  );
  return rows[0].c;
}
