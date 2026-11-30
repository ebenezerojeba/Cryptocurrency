-- Market data is for display only. Nothing in the ledger reads these tables.
ALTER TABLE assets ADD COLUMN price_id text; -- the price provider's identifier

CREATE TABLE price_snapshots (
  asset_id uuid NOT NULL REFERENCES assets,
  usd numeric NOT NULL CHECK (usd > 0 AND usd < 'Infinity'),
  source text NOT NULL,
  at timestamptz NOT NULL,
  PRIMARY KEY (asset_id, at)
);
CREATE TABLE fx_snapshots (
  currency text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  per_usd numeric NOT NULL CHECK (per_usd > 0 AND per_usd < 'Infinity'),
  source text NOT NULL,
  at timestamptz NOT NULL,
  PRIMARY KEY (currency, at)
);
-- One valuation per customer per UTC day, recorded only when every holding had a fresh price.
CREATE TABLE portfolio_snapshots (
  user_id uuid NOT NULL REFERENCES users,
  day date NOT NULL,
  usd numeric NOT NULL CHECK (usd >= 0),
  PRIMARY KEY (user_id, day)
);

CREATE FUNCTION portfolio_usd(p_user uuid, p_now timestamptz, OUT usd numeric, OUT unpriced int, OUT priced_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT coalesce(sum(a.balance / power(10::numeric, n.decimals) * p.usd), 0),
         (count(*) FILTER (WHERE p.usd IS NULL))::int, min(p.at)
  FROM ledger_accounts a JOIN asset_networks n ON n.id = a.asset_network_id
  LEFT JOIN LATERAL (SELECT s.usd, s.at FROM price_snapshots s
    WHERE s.asset_id = n.asset_id AND s.at <= p_now AND s.at > p_now - interval '1 hour' ORDER BY s.at DESC LIMIT 1) p ON true
  WHERE a.user_id = p_user AND a.balance > 0
$$;
REVOKE EXECUTE ON FUNCTION portfolio_usd(uuid, timestamptz) FROM PUBLIC;

GRANT EXECUTE ON FUNCTION portfolio_usd(uuid, timestamptz) TO cp_web, cp_admin, cp_worker;
GRANT SELECT ON price_snapshots, fx_snapshots, portfolio_snapshots TO cp_web, cp_admin;
GRANT SELECT, INSERT ON price_snapshots, fx_snapshots, portfolio_snapshots TO cp_worker;
