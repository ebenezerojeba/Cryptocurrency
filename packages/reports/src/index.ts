// Documents and reports, made only from the ledger, in one consistent snapshot, after it was verified.
import type pg from "pg";
import { type Column, Pdf, printable } from "./pdf.ts";

export type ReportErrorCode = "UNVERIFIED" | "INVALID_PERIOD" | "TOO_LARGE" | "NOT_FOUND" | "TOO_MANY";
export class ReportError extends Error {
  readonly code: ReportErrorCode;
  constructor(code: ReportErrorCode) {
    super(code);
    this.code = code;
  }
}

/** Exact decimal text from smallest units, without separators, so spreadsheets and people read the same number. */
export function decimal(amount: bigint, decimals: number): string {
  const negative = amount < 0n;
  const digits = (negative ? -amount : amount).toString().padStart(decimals + 1, "0");
  const fraction = decimals ? digits.slice(-decimals).replace(/0+$/, "") : "";
  return `${negative ? "-" : ""}${digits.slice(0, digits.length - decimals)}${fraction ? `.${fraction}` : ""}`;
}
/** A cell a spreadsheet would run as a formula is made plain text. Numbers stay numbers. */
function cell(v: string): string {
  const inert = /^-?\d+(\.\d+)?$/.test(v) || !/^[=+\-@\t\r]/.test(v) ? v : `'${v}`;
  return /[",\r\n]/.test(inert) ? `"${inert.replaceAll('"', '""')}"` : inert;
}
/** UTF-8 with a byte order mark, which spreadsheets need to read other alphabets. */
export const csv = (rows: readonly (readonly string[])[]): Buffer =>
  Buffer.from(`﻿${rows.map((r) => r.map(cell).join(",")).join("\r\n")}\r\n`, "utf8");

const utc = (d: Date) => `${d.toISOString().slice(0, 19).replace("T", " ")} UTC`;
export interface Period {
  from: string;
  to: string;
}
/** Whole UTC days, the last one included. Never the future, never more than a year. */
export function period(from: unknown, to: unknown, now = new Date()): Period {
  const day = (v: unknown) => {
    if (typeof v !== "string" || !/^20\d\d-\d\d-\d\d$/.test(v)) throw new ReportError("INVALID_PERIOD");
    const d = new Date(`${v}T00:00:00Z`);
    if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== v) throw new ReportError("INVALID_PERIOD");
    return d.getTime();
  };
  const [a, b] = [day(from), day(to)];
  if (a > b || b > now.getTime() || b - a > 366 * 86_400_000) throw new ReportError("INVALID_PERIOD");
  return { from: from as string, to: to as string };
}

async function snapshot<T>(pool: pg.Pool, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const c = await pool.connect();
  try {
    await c.query("begin transaction isolation level repeatable read read only");
    if ((await c.query("select ledger_verified() as ok")).rows[0].ok !== true) throw new ReportError("UNVERIFIED");
    const result = await fn(c);
    await c.query("commit");
    return result;
  } catch (e) {
    await c.query("rollback").catch(() => {});
    throw e;
  } finally {
    c.release();
  }
}

/** Making documents is work for the server, so each customer may ask only so often. */
export async function limitDocuments(pool: pg.Pool, userId: string): Promise<void> {
  const { rows } = await pool.query(
    `insert into rate_limits as r values ($1, clock_timestamp() + interval '15 minutes', 1) on conflict (key) do update set
       hits = case when r.window_ends_at <= clock_timestamp() then 1 else r.hits + 1 end,
       window_ends_at = case when r.window_ends_at <= clock_timestamp() then excluded.window_ends_at else r.window_ends_at end
     returning hits`,
    [`documents:${userId}`],
  );
  if (rows[0].hits > 30) throw new ReportError("TOO_MANY");
}

// ---------- customers ----------

export interface Customer {
  email: string;
  name: string;
}
export interface Line {
  id: string;
  at: Date;
  kind: string;
  available: bigint;
  reserved: bigint;
  reference: string;
}
export interface UnitStatement {
  symbol: string;
  network: string;
  decimals: number;
  opening: { available: bigint; reserved: bigint };
  closing: { available: bigint; reserved: bigint };
  lines: Line[];
}
export interface Statement {
  customer: Customer;
  period: Period;
  madeAt: Date;
  ledgerSeq: string;
  units: UnitStatement[];
}
const MAX_LINES = 5000;

async function customerOf(c: pg.PoolClient, userId: string): Promise<Customer> {
  const { rows } = await c.query(
    "select u.email, p.first_name || ' ' || p.last_name as name from users u join user_profiles p on p.user_id = u.id where u.id = $1",
    [userId],
  );
  if (!rows[0]) throw new ReportError("NOT_FOUND");
  return rows[0];
}
const headOf = async (c: pg.PoolClient) =>
  (
    await c.query(
      "select clock_timestamp() as at, (select coalesce(max(seq), 0)::text from ledger_transactions) as seq",
    )
  ).rows[0] as { at: Date; seq: string };

/** What the customer had, every change, and what they have. Refused unless all of it adds up. */
export function statement(pool: pg.Pool, userId: string, p: Period): Promise<Statement> {
  return snapshot(pool, async (c) => {
    const customer = await customerOf(c, userId);
    const head = await headOf(c);
    const { rows: units } = await c.query(
      `select n.id, a.symbol, w.name as network, n.decimals,
              coalesce(sum(-e.amount) filter (where l.kind = 'CUSTOMER_AVAILABLE' and t.created_at < b.f), 0)::text as open_available,
              coalesce(sum(-e.amount) filter (where l.kind <> 'CUSTOMER_AVAILABLE' and t.created_at < b.f), 0)::text as open_reserved,
              coalesce(sum(-e.amount) filter (where l.kind = 'CUSTOMER_AVAILABLE' and t.created_at < b.t), 0)::text as close_available,
              coalesce(sum(-e.amount) filter (where l.kind <> 'CUSTOMER_AVAILABLE' and t.created_at < b.t), 0)::text as close_reserved,
              coalesce(sum(-e.amount), 0)::text as total,
              (select sum(x.balance)::text from ledger_accounts x where x.user_id = $1 and x.asset_network_id = n.id) as balance
       from ledger_accounts l join asset_networks n on n.id = l.asset_network_id join assets a on a.id = n.asset_id
       join networks w on w.id = n.network_id left join ledger_entries e on e.account_id = l.id
       left join ledger_transactions t on t.id = e.transaction_id
       cross join (select $2::date::timestamp at time zone 'UTC' as f, ($3::date + 1)::timestamp at time zone 'UTC' as t) b
       where l.user_id = $1 group by n.id, a.symbol, w.name, n.decimals order by a.symbol, w.name, n.id`,
      [userId, p.from, p.to],
    );
    const { rows: lines } = await c.query(
      `select t.id, t.seq, t.created_at as at, t.kind, l.asset_network_id as unit,
              coalesce(sum(-e.amount) filter (where l.kind = 'CUSTOMER_AVAILABLE'), 0)::text as available,
              coalesce(sum(-e.amount) filter (where l.kind <> 'CUSTOMER_AVAILABLE'), 0)::text as reserved,
              coalesce(max(ce.txid), max(x.txid), t.id::text) as reference
       from ledger_accounts l join ledger_entries e on e.account_id = l.id join ledger_transactions t on t.id = e.transaction_id
       left join chain_events ce on ce.id = t.chain_event_id
       left join withdrawal_executions x on x.status = 'COMPLETED' and x.withdrawal_id =
         case when t.kind in ('WITHDRAWAL_SETTLE', 'WITHDRAWAL_FEE') then split_part(t.idempotency_key, ':', 2)::uuid end
       where l.user_id = $1 and t.created_at >= $2::date::timestamp at time zone 'UTC'
         and t.created_at < ($3::date + 1)::timestamp at time zone 'UTC'
       group by t.id, t.seq, t.created_at, t.kind, l.asset_network_id order by t.seq limit $4`,
      [userId, p.from, p.to, MAX_LINES + 1],
    );
    if (lines.length > MAX_LINES) throw new ReportError("TOO_LARGE");
    const result = units.map((u): UnitStatement => {
      const own = lines
        .filter((l) => l.unit === u.id)
        .map((l) => ({
          id: l.id,
          at: l.at,
          kind: l.kind,
          available: BigInt(l.available),
          reserved: BigInt(l.reserved),
          reference: l.reference,
        }));
      const opening = { available: BigInt(u.open_available), reserved: BigInt(u.open_reserved) };
      const closing = { available: BigInt(u.close_available), reserved: BigInt(u.close_reserved) };
      for (const k of ["available", "reserved"] as const) {
        const sum = own.reduce((s, l) => s + l[k], opening[k]);
        if (sum !== closing[k] || opening[k] < 0n || closing[k] < 0n) throw new ReportError("UNVERIFIED");
      }
      if (u.total !== u.balance) throw new ReportError("UNVERIFIED");
      return { symbol: u.symbol, network: u.network, decimals: u.decimals, opening, closing, lines: own };
    });
    return {
      customer,
      period: p,
      madeAt: head.at,
      ledgerSeq: head.seq,
      units: result.filter((u) => u.lines.length || u.closing.available || u.closing.reserved || u.opening.available),
    };
  });
}

const KINDS: Record<string, string> = {
  DEPOSIT: "Deposit credited",
  DEPOSIT_REVERSAL: "Deposit reversed",
  WITHDRAWAL_HOLD: "Reserved for withdrawal",
  WITHDRAWAL_RELEASE: "Reservation returned",
  WITHDRAWAL_SETTLE: "Withdrawal sent",
  WITHDRAWAL_FEE: "Withdrawal fee",
  REFERRAL_REWARD: "Referral reward",
};
const kindName = (k: string) => KINDS[k] ?? k;
const signed = (v: bigint, d: number) => (v === 0n ? "" : `${v > 0n ? "+" : ""}${decimal(v, d)}`);
const BASIS =
  "Made from the platform's ledger, which was verified before this document was produced. Times are UTC. Amounts are in the asset itself: no currency values are stated. Anyone can alter a copy of a file, so compare it with the account if in doubt.";
const who = (c: Customer): (readonly [string, string])[] => {
  const name = printable(c.name);
  return [...(name ? [["Customer", name] as const] : []), ["Account", c.email]];
};

export function statementPdf(s: Statement, brand: string, sandbox: boolean): Buffer {
  const doc = new Pdf("Account statement", `${brand}. Account statement, ${s.period.from} to ${s.period.to}`);
  doc.text(brand, { size: 11, bold: true }).heading("Account statement", 18);
  if (sandbox) doc.text("TEST ENVIRONMENT. NOT A REAL DOCUMENT.", { bold: true });
  doc.pairs([
    ...who(s.customer),
    ["Period", `${s.period.from} to ${s.period.to}, both days included`],
    ["Produced", utc(s.madeAt)],
    ["Ledger position", s.ledgerSeq],
  ]);
  if (s.units.length === 0) doc.text("There were no balances and no transactions in this period.");
  const columns: Column[] = [
    { title: "Date (UTC)", width: 84 },
    { title: "Type", width: 105 },
    { title: "Available", width: 95, right: true },
    { title: "Reserved", width: 95, right: true },
    { title: "Reference", width: 120 },
  ];
  for (const u of s.units) {
    const n = (v: bigint) => decimal(v, u.decimals);
    doc.heading(`${u.symbol} on ${u.network}`);
    doc.table(columns, [
      ["", "Opening balance", n(u.opening.available), n(u.opening.reserved), ""],
      ...u.lines.map((l) => [
        utc(l.at).slice(0, 16),
        kindName(l.kind),
        signed(l.available, u.decimals),
        signed(l.reserved, u.decimals),
        l.reference,
      ]),
      ["", "Closing balance", n(u.closing.available), n(u.closing.reserved), ""],
    ]);
  }
  return doc.space(8).text(BASIS, { size: 8, gray: 0.35 }).render();
}
export function statementCsv(s: Statement): Buffer {
  const rows = [["date_utc", "asset", "network", "type", "available_change", "reserved_change", "reference", "id"]];
  for (const u of s.units) {
    for (const l of u.lines) {
      rows.push([
        l.at.toISOString(),
        u.symbol,
        u.network,
        kindName(l.kind),
        decimal(l.available, u.decimals),
        decimal(l.reserved, u.decimals),
        l.reference,
        l.id,
      ]);
    }
  }
  return csv(rows);
}

export interface Receipt {
  title: string;
  customer: Customer;
  rows: (readonly [string, string])[];
}
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

/** Only for a deposit the ledger credited, with the amount the ledger holds. */
export function depositReceipt(pool: pg.Pool, userId: string, id: string): Promise<Receipt> {
  if (!UUID.test(id)) return Promise.reject(new ReportError("NOT_FOUND"));
  return snapshot(pool, async (c) => {
    const { rows } = await c.query(
      `select a.symbol, w.name as network, w.is_test, n.decimals, d.txid, d.amount::text, (-e.amount)::text as credited, t.id as tx, t.created_at,
              ad.address, exists (select 1 from ledger_transactions r where r.reverses_id = t.id) as reversed
       from deposits d join chain_events c on c.network_id = d.network_id and c.txid = d.txid and c.output_index = d.output_index
       join ledger_transactions t on t.chain_event_id = c.id and t.kind = 'DEPOSIT'
       join ledger_entries e on e.transaction_id = t.id join ledger_accounts l on l.id = e.account_id and l.user_id = d.user_id
       join deposit_addresses ad on ad.id = c.deposit_address_id
       join asset_networks n on n.id = d.asset_network_id join assets a on a.id = n.asset_id join networks w on w.id = n.network_id
       where d.id = $1 and d.user_id = $2 and d.status = 'CREDITED'`,
      [id, userId],
    );
    const r = rows[0];
    if (!r) throw new ReportError("NOT_FOUND");
    if (r.amount !== r.credited) throw new ReportError("UNVERIFIED");
    return {
      title: "Deposit receipt",
      customer: await customerOf(c, userId),
      rows: [
        ["Status", r.reversed ? "REVERSED: this deposit was credited and later reversed" : "Credited"],
        ["Amount", `${decimal(BigInt(r.credited), r.decimals)} ${r.symbol}`],
        ["Network", r.is_test ? `${r.network} (test network, no value)` : r.network],
        ["To address", r.address],
        ["Transaction", r.txid],
        ["Credited", utc(r.created_at)],
        ["Ledger reference", r.tx],
        ["Deposit reference", id],
        ["Produced", utc((await headOf(c)).at)],
      ],
    };
  });
}
/** Only for a withdrawal that was settled, with the amounts the ledger settled. */
export function withdrawalReceipt(pool: pg.Pool, userId: string, id: string): Promise<Receipt> {
  if (!UUID.test(id)) return Promise.reject(new ReportError("NOT_FOUND"));
  return snapshot(pool, async (c) => {
    const { rows } = await c.query(
      `select a.symbol, k.name as network, k.is_test, n.decimals, w.amount::text, w.fee::text, w.net::text, w.address, w.created_at as requested,
              x.txid, s.id as tx, s.created_at,
              (select e.amount::text from ledger_entries e join ledger_accounts l on l.id = e.account_id where e.transaction_id = s.id and l.user_id = w.user_id) as settled,
              coalesce((select e.amount::text from ledger_transactions f join ledger_entries e on e.transaction_id = f.id
                 join ledger_accounts l on l.id = e.account_id where f.idempotency_key = 'fee:' || w.id and l.user_id = w.user_id), '0') as charged
       from withdrawals w join withdrawal_executions x on x.withdrawal_id = w.id and x.status = 'COMPLETED'
       join ledger_transactions s on s.idempotency_key = 'settle:' || w.id and s.kind = 'WITHDRAWAL_SETTLE'
       join asset_networks n on n.id = w.asset_network_id join assets a on a.id = n.asset_id join networks k on k.id = n.network_id
       where w.id = $1 and w.user_id = $2 and w.status = 'COMPLETED'`,
      [id, userId],
    );
    const r = rows[0];
    if (!r) throw new ReportError("NOT_FOUND");
    if (r.settled !== r.net || r.charged !== r.fee) throw new ReportError("UNVERIFIED");
    const n = (v: string) => `${decimal(BigInt(v), r.decimals)} ${r.symbol}`;
    return {
      title: "Withdrawal receipt",
      customer: await customerOf(c, userId),
      rows: [
        ["Status", "Completed"],
        ["Sent", n(r.settled)],
        ["Fee", n(r.charged)],
        ["Taken from balance", n(r.amount)],
        ["Network", r.is_test ? `${r.network} (test network, no value)` : r.network],
        ["To address", r.address],
        ["Transaction", r.txid],
        ["Requested", utc(r.requested)],
        ["Completed", utc(r.created_at)],
        ["Ledger reference", r.tx],
        ["Withdrawal reference", id],
        ["Produced", utc((await headOf(c)).at)],
      ],
    };
  });
}
export function receiptPdf(r: Receipt, brand: string, sandbox: boolean): Buffer {
  const doc = new Pdf(r.title, `${brand}. ${r.title}`);
  doc.text(brand, { size: 11, bold: true }).heading(r.title, 18);
  if (sandbox) doc.text("TEST ENVIRONMENT. NOT A REAL DOCUMENT.", { bold: true });
  return doc
    .pairs([...who(r.customer), ...r.rows])
    .space(8)
    .text(BASIS, { size: 8, gray: 0.35 })
    .render();
}

// ---------- administrators ----------

export interface Position {
  symbol: string;
  network: string;
  decimals: number;
  custody: bigint;
  customers: bigint;
  fees: bigint;
  difference: bigint;
  /** The last comparison with the custody provider before the end of the day, if there was one. */
  reconciled: string | null;
  reconciledAt: Date | null;
}
export interface MovementTotal {
  symbol: string;
  network: string;
  decimals: number;
  kind: string;
  count: number;
  total: bigint;
}
export interface FinancialReport {
  positions: Position[];
  movements: MovementTotal[];
}
async function financial(c: pg.PoolClient, p: Period): Promise<FinancialReport> {
  const { rows: positions } = await c.query(
    `select a.symbol, w.name as network, n.decimals,
            coalesce(sum(e.amount) filter (where l.kind = 'CUSTODY'), 0)::text as custody,
            coalesce(sum(-e.amount) filter (where k.customer), 0)::text as customers,
            coalesce(sum(-e.amount) filter (where l.kind = 'FEE_REVENUE'), 0)::text as fees,
            coalesce(sum(e.amount), 0)::text as difference, r.status, r.at
     from ledger_accounts l join ledger_account_kinds k using (kind) join asset_networks n on n.id = l.asset_network_id
     join assets a on a.id = n.asset_id join networks w on w.id = n.network_id
     join ledger_entries e on e.account_id = l.id
     join ledger_transactions t on t.id = e.transaction_id and t.created_at < ($1::date + 1)::timestamp at time zone 'UTC'
     left join lateral (select status, at from reconciliation_runs x where x.asset_network_id = n.id
       and x.at < ($1::date + 1)::timestamp at time zone 'UTC' order by x.id desc limit 1) r on true
     group by n.id, a.symbol, w.name, n.decimals, r.status, r.at order by a.symbol, w.name, n.id`,
    [p.to],
  );
  const { rows: movements } = await c.query(
    `select a.symbol, w.name as network, n.decimals, t.kind, count(distinct t.id)::int as count, sum(e.amount)::text as total
     from ledger_transactions t join ledger_entries e on e.transaction_id = t.id and e.amount > 0
     join ledger_accounts l on l.id = e.account_id join asset_networks n on n.id = l.asset_network_id
     join assets a on a.id = n.asset_id join networks w on w.id = n.network_id
     where t.created_at >= $1::date::timestamp at time zone 'UTC' and t.created_at < ($2::date + 1)::timestamp at time zone 'UTC'
     group by n.id, a.symbol, w.name, n.decimals, t.kind order by a.symbol, w.name, n.id, t.kind`,
    [p.from, p.to],
  );
  return {
    positions: positions.map((r) => ({
      symbol: r.symbol,
      network: r.network,
      decimals: r.decimals,
      custody: BigInt(r.custody),
      customers: BigInt(r.customers),
      fees: BigInt(r.fees),
      difference: BigInt(r.difference),
      reconciled: r.status,
      reconciledAt: r.at,
    })),
    movements: movements.map((r) => ({ ...r, total: BigInt(r.total) })),
  };
}
export const financialReport = (pool: pg.Pool, p: Period): Promise<FinancialReport> =>
  snapshot(pool, (c) => financial(c, p));

export const EXPORTS = ["POSITION", "MOVEMENTS", "LEDGER"] as const;
export type ExportKind = (typeof EXPORTS)[number];
export const MAX_EXPORT = 100_000;

/** The caller must have recorded the export first (report_export_begin). */
export function exportCsv(pool: pg.Pool, kind: ExportKind, p: Period, max = MAX_EXPORT): Promise<Buffer> {
  return snapshot(pool, async (c) => {
    if (kind === "LEDGER") {
      const { rows } = await c.query(
        `select t.seq::text, t.created_at, t.id, t.kind, a.symbol, w.name as network, n.decimals, l.kind as account, l.user_id,
                e.amount::text, coalesce(ce.txid, '') as txid, encode(t.hash, 'hex') as hash
         from ledger_transactions t join ledger_entries e on e.transaction_id = t.id join ledger_accounts l on l.id = e.account_id
         join asset_networks n on n.id = l.asset_network_id join assets a on a.id = n.asset_id join networks w on w.id = n.network_id
         left join chain_events ce on ce.id = t.chain_event_id
         where t.created_at >= $1::date::timestamp at time zone 'UTC' and t.created_at < ($2::date + 1)::timestamp at time zone 'UTC'
         order by t.seq, e.line limit $3`,
        [p.from, p.to, max + 1],
      );
      if (rows.length > max) throw new ReportError("TOO_LARGE");
      return csv([
        [
          "seq",
          "time_utc",
          "transaction",
          "kind",
          "asset",
          "network",
          "account",
          "customer_id",
          "debit",
          "credit",
          "txid",
          "hash",
        ],
        ...rows.map((r) => {
          const v = BigInt(r.amount);
          return [
            r.seq,
            r.created_at.toISOString(),
            r.id,
            r.kind,
            r.symbol,
            r.network,
            r.account,
            r.user_id ?? "",
            v > 0n ? decimal(v, r.decimals) : "",
            v < 0n ? decimal(-v, r.decimals) : "",
            r.txid,
            r.hash,
          ];
        }),
      ]);
    }
    const f = await financial(c, p);
    if (kind === "MOVEMENTS") {
      return csv([
        ["asset", "network", "kind", "count", "total"],
        ...f.movements.map((m) => [m.symbol, m.network, m.kind, String(m.count), decimal(m.total, m.decimals)]),
      ]);
    }
    return csv([
      [
        "asset",
        "network",
        "custody",
        "owed_to_customers",
        "fee_revenue",
        "difference",
        "reconciliation",
        "reconciled_at_utc",
      ],
      ...f.positions.map((x) => [
        x.symbol,
        x.network,
        decimal(x.custody, x.decimals),
        decimal(x.customers, x.decimals),
        decimal(x.fees, x.decimals),
        decimal(x.difference, x.decimals),
        x.reconciled ?? "never",
        x.reconciledAt?.toISOString() ?? "",
      ]),
    ]);
  });
}
