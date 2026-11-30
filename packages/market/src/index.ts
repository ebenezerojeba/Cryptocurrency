import type pg from "pg";

export const FIAT = ["USD", "EUR", "GBP", "NGN"] as const;
type Fetch = (url: string, init?: RequestInit) => Promise<Response>;
interface Options {
  fetcher?: Fetch;
  now?: Date;
  apiKey?: string | undefined;
}

async function getJson(fetcher: Fetch, url: string, headers: Record<string, string> = {}): Promise<unknown> {
  const r = await fetcher(url, { headers, signal: AbortSignal.timeout(10_000), redirect: "error" });
  if (!r.ok) throw new Error(`Market data provider answered ${r.status}`);
  return r.json();
}

/** Rejects anything but a plain positive finite number, so a bad feed never becomes a price. */
const positive = (v: unknown): string | null =>
  typeof v === "number" && Number.isFinite(v) && v > 0 && v < 1e15 ? String(v) : null;

/** Fetches prices for active assets (cp_worker). An asset with a missing or invalid price is skipped. */
export async function refreshPrices(pool: pg.Pool, { fetcher = fetch, now = new Date(), apiKey }: Options = {}) {
  const { rows } = await pool.query(
    "select id, symbol, price_id from assets where active and price_id is not null order by symbol",
  );
  const result = { stored: 0, skipped: [] as string[] };
  if (rows.length === 0) return result;
  const ids = [...new Set(rows.map((r) => encodeURIComponent(r.price_id)))].join(",");
  const data = (await getJson(
    fetcher,
    `https://api.coingecko.com/api/v3/simple/price?ids=${ids}&vs_currencies=usd`,
    apiKey ? { "x-cg-demo-api-key": apiKey } : {},
  )) as Record<string, { usd?: unknown } | undefined>;
  for (const r of rows) {
    const usd = positive(data?.[r.price_id]?.usd);
    if (!usd) {
      result.skipped.push(r.symbol);
      continue;
    }
    await pool.query("insert into price_snapshots values ($1,$2,'CoinGecko',$3) on conflict do nothing", [
      r.id,
      usd,
      now,
    ]);
    result.stored++;
  }
  return result;
}

export async function refreshFx(pool: pg.Pool, { fetcher = fetch, now = new Date() }: Options = {}) {
  const data = (await getJson(fetcher, "https://open.er-api.com/v6/latest/USD")) as {
    base_code?: unknown;
    rates?: Record<string, unknown>;
  };
  if (data?.base_code !== "USD") throw new Error("Unexpected exchange-rate base");
  const result = { stored: 0, skipped: [] as string[] };
  for (const currency of FIAT) {
    const rate = currency === "USD" ? "1" : positive(data.rates?.[currency]);
    if (!rate) {
      result.skipped.push(currency);
      continue;
    }
    await pool.query("insert into fx_snapshots values ($1,$2,'open.er-api.com',$3) on conflict do nothing", [
      currency,
      rate,
      now,
    ]);
    result.stored++;
  }
  return result;
}

/** Records today's value for every customer with a balance, skipping any with an unpriced holding. */
export async function snapshotPortfolios(pool: pg.Pool, now = new Date()): Promise<number> {
  const r = await pool.query(
    `insert into portfolio_snapshots
     select u.user_id, ($1::timestamptz at time zone 'UTC')::date, p.usd
     from (select distinct user_id from ledger_accounts where user_id is not null and balance > 0) u
     cross join lateral portfolio_usd(u.user_id, $1) p where p.unpriced = 0
     on conflict do nothing`,
    [now],
  );
  return r.rowCount ?? 0;
}

export interface Valuation {
  currency: string;
  /** Null when there is no usable exchange rate. Never a guess. */
  total: string | null;
  unpriced: number;
  pricedAt: Date | null;
  rateAt: Date | null;
}

export async function valuePortfolio(
  pool: pg.Pool,
  userId: string,
  currency: string,
  now = new Date(),
): Promise<Valuation> {
  const fx = await pool.query(
    `select per_usd::text, at from fx_snapshots
     where currency = $1 and at <= $2 and at > $2::timestamptz - interval '48 hours' order by at desc limit 1`,
    [currency, now],
  );
  const { rows } = await pool.query(
    "select round(usd * $3::numeric, 2)::text as total, unpriced, priced_at from portfolio_usd($1, $2)",
    [userId, now, fx.rows[0]?.per_usd ?? null],
  );
  return {
    currency,
    total: rows[0].total,
    unpriced: rows[0].unpriced,
    pricedAt: rows[0].priced_at,
    rateAt: fx.rows[0]?.at ?? null,
  };
}

/** Daily USD values. Days without a complete valuation are absent, not interpolated. */
export async function portfolioHistory(pool: pg.Pool, userId: string): Promise<{ day: string; usd: number }[]> {
  const { rows } = await pool.query(
    "select day::text, usd::float8 from portfolio_snapshots where user_id = $1 order by day desc limit 365",
    [userId],
  );
  return rows.reverse();
}

export async function latestPrices(pool: pg.Pool, now = new Date()) {
  const { rows } = await pool.query(
    `select a.symbol, a.name, p.usd::text, p.at, p.source from assets a
     join lateral (select usd, at, source from price_snapshots s where s.asset_id = a.id and s.at <= $1
       and s.at > $1::timestamptz - interval '1 hour' order by s.at desc limit 1) p on true
     where a.active order by a.symbol`,
    [now],
  );
  return rows as { symbol: string; name: string; usd: string; at: Date; source: string }[];
}
