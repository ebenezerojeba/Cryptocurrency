-- Core: assets, deposit attribution, chain events, double-entry ledger, audit log.
-- Runs as cp_migrate, which owns every object. Service roles (cp_web, cp_admin,
-- cp_worker, cp_signer) are created by scripts/db.ts and get only the grants below.

REVOKE ALL ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO cp_web, cp_admin, cp_worker, cp_signer;
-- Global default: new functions are not executable by everyone.
ALTER DEFAULT PRIVILEGES REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;

-- ---------- identity (extended in 2b and 2c) ----------
CREATE TABLE users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX users_email_key ON users (lower(email));

CREATE TABLE admin_users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX admin_users_email_key ON admin_users (lower(email));

-- ---------- configuration (everything starts disabled) ----------
CREATE TABLE assets (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  symbol text NOT NULL UNIQUE,
  name text NOT NULL,
  active boolean NOT NULL DEFAULT false
);
CREATE TABLE networks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  code text NOT NULL UNIQUE,
  name text NOT NULL,
  active boolean NOT NULL DEFAULT false
);
CREATE TABLE asset_networks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  asset_id uuid NOT NULL REFERENCES assets,
  network_id uuid NOT NULL REFERENCES networks,
  contract_address text, -- null for the native coin
  decimals int NOT NULL CHECK (decimals BETWEEN 0 AND 36),
  required_confirmations int NOT NULL CHECK (required_confirmations >= 1),
  min_deposit numeric(78,0) NOT NULL DEFAULT 0 CHECK (min_deposit >= 0),
  min_withdrawal numeric(78,0) NOT NULL DEFAULT 0 CHECK (min_withdrawal >= 0),
  withdrawal_fee numeric(78,0) NOT NULL DEFAULT 0 CHECK (withdrawal_fee >= 0),
  deposits_enabled boolean NOT NULL DEFAULT false,
  withdrawals_enabled boolean NOT NULL DEFAULT false,
  UNIQUE (asset_id, network_id)
);
CREATE UNIQUE INDEX asset_networks_contract_key
  ON asset_networks (network_id, coalesce(lower(contract_address), ''));

-- ---------- deposit attribution and chain events ----------
CREATE TABLE deposit_addresses (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users,
  asset_network_id uuid NOT NULL REFERENCES asset_networks,
  address text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (asset_network_id, address)
);
CREATE INDEX ON deposit_addresses (user_id);

CREATE TABLE chain_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  deposit_address_id uuid NOT NULL REFERENCES deposit_addresses,
  asset_network_id uuid NOT NULL REFERENCES asset_networks,
  network_id uuid NOT NULL REFERENCES networks,
  txid text NOT NULL CHECK (txid <> ''),
  output_index int NOT NULL CHECK (output_index >= 0),
  amount numeric(78,0) NOT NULL CHECK (amount > 0),
  confirmations int NOT NULL DEFAULT 0 CHECK (confirmations >= 0),
  orphaned boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (network_id, txid, output_index)
);

CREATE FUNCTION chain_event_guard() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'chain events cannot be deleted'; END IF;
  IF TG_OP = 'INSERT' THEN
    IF NOT EXISTS (SELECT 1 FROM deposit_addresses d JOIN asset_networks n ON n.id = d.asset_network_id
                   WHERE d.id = NEW.deposit_address_id AND n.id = NEW.asset_network_id
                     AND n.network_id = NEW.network_id) THEN
      RAISE EXCEPTION 'chain event does not match the deposit address network';
    END IF;
    RETURN NEW;
  END IF;
  IF (to_jsonb(NEW) - 'confirmations' - 'orphaned') IS DISTINCT FROM (to_jsonb(OLD) - 'confirmations' - 'orphaned') THEN
    RAISE EXCEPTION 'chain event identity is immutable';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER chain_event_guard BEFORE INSERT OR UPDATE OR DELETE ON chain_events
  FOR EACH ROW EXECUTE FUNCTION chain_event_guard();

-- ---------- ledger ----------
CREATE TABLE ledger_account_kinds (
  kind text PRIMARY KEY,
  normal int NOT NULL CHECK (normal IN (1, -1)), -- 1 debit, -1 credit
  customer boolean NOT NULL
);
INSERT INTO ledger_account_kinds VALUES
  ('CUSTODY', 1, false), ('CUSTOMER_AVAILABLE', -1, true), ('CUSTOMER_WITHDRAWAL_HOLD', -1, true);

CREATE TABLE ledger_accounts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind text NOT NULL REFERENCES ledger_account_kinds,
  asset_network_id uuid NOT NULL REFERENCES asset_networks,
  user_id uuid REFERENCES users,
  balance numeric(78,0) NOT NULL DEFAULT 0 CHECK (balance >= 0),
  UNIQUE NULLS NOT DISTINCT (kind, asset_network_id, user_id)
);
CREATE INDEX ON ledger_accounts (user_id);

-- Which transaction kinds may touch which account kinds, and in which direction.
CREATE TABLE ledger_flow_rules (
  tx_kind text NOT NULL,
  account_kind text NOT NULL REFERENCES ledger_account_kinds,
  sign int NOT NULL CHECK (sign IN (1, -1)), -- 1 debit, -1 credit
  PRIMARY KEY (tx_kind, account_kind, sign)
);
INSERT INTO ledger_flow_rules VALUES
  ('DEPOSIT', 'CUSTODY', 1), ('DEPOSIT', 'CUSTOMER_AVAILABLE', -1),
  ('DEPOSIT_REVERSAL', 'CUSTODY', -1), ('DEPOSIT_REVERSAL', 'CUSTOMER_AVAILABLE', 1),
  ('WITHDRAWAL_HOLD', 'CUSTOMER_AVAILABLE', 1), ('WITHDRAWAL_HOLD', 'CUSTOMER_WITHDRAWAL_HOLD', -1),
  ('WITHDRAWAL_RELEASE', 'CUSTOMER_WITHDRAWAL_HOLD', 1), ('WITHDRAWAL_RELEASE', 'CUSTOMER_AVAILABLE', -1);

CREATE TABLE ledger_transactions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  seq bigint NOT NULL UNIQUE,
  idempotency_key text NOT NULL UNIQUE CHECK (idempotency_key <> ''),
  kind text NOT NULL,
  chain_event_id uuid UNIQUE REFERENCES chain_events,
  reverses_id uuid UNIQUE REFERENCES ledger_transactions, -- one reversal or release each
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  prev_hash bytea NOT NULL,
  hash bytea NOT NULL,
  CHECK ((kind = 'DEPOSIT') = (chain_event_id IS NOT NULL)),
  CHECK ((kind IN ('DEPOSIT_REVERSAL', 'WITHDRAWAL_RELEASE')) = (reverses_id IS NOT NULL))
);
CREATE TABLE ledger_entries (
  transaction_id uuid NOT NULL REFERENCES ledger_transactions,
  line int NOT NULL,
  account_id uuid NOT NULL REFERENCES ledger_accounts,
  amount numeric(78,0) NOT NULL CHECK (amount <> 0), -- debit positive, credit negative
  PRIMARY KEY (transaction_id, line)
);
CREATE INDEX ON ledger_entries (account_id);

CREATE TABLE ledger_reversal_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  transaction_id uuid NOT NULL REFERENCES ledger_transactions,
  requested_by uuid NOT NULL REFERENCES admin_users,
  reason text NOT NULL CHECK (length(trim(reason)) >= 10),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE ledger_reversal_approvals (
  request_id uuid NOT NULL REFERENCES ledger_reversal_requests,
  admin_id uuid NOT NULL REFERENCES admin_users,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (request_id, admin_id)
);
CREATE FUNCTION reversal_no_self_approval() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM ledger_reversal_requests WHERE id = NEW.request_id AND requested_by = NEW.admin_id) THEN
    RAISE EXCEPTION 'requester cannot approve their own reversal';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER no_self_approval BEFORE INSERT ON ledger_reversal_approvals
  FOR EACH ROW EXECUTE FUNCTION reversal_no_self_approval();

CREATE FUNCTION append_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION '% is append-only', TG_TABLE_NAME; END $$;

CREATE FUNCTION ledger_entry_apply() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE v_tx text; v_kind text; v_normal int;
BEGIN
  SELECT kind INTO v_tx FROM ledger_transactions WHERE id = NEW.transaction_id;
  SELECT a.kind, k.normal INTO v_kind, v_normal
    FROM ledger_accounts a JOIN ledger_account_kinds k USING (kind) WHERE a.id = NEW.account_id;
  IF NOT EXISTS (SELECT 1 FROM ledger_flow_rules WHERE tx_kind = v_tx AND account_kind = v_kind AND sign = sign(NEW.amount)) THEN
    RAISE EXCEPTION 'ledger flow not allowed: % on %', v_tx, v_kind;
  END IF;
  UPDATE ledger_accounts SET balance = balance + NEW.amount * v_normal WHERE id = NEW.account_id;
  RETURN NULL;
END $$;
CREATE TRIGGER ledger_entry_apply AFTER INSERT ON ledger_entries
  FOR EACH ROW EXECUTE FUNCTION ledger_entry_apply();

-- Balances change only from inside the entry trigger; identity never changes.
CREATE FUNCTION ledger_account_guard() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'ledger accounts cannot be deleted'; END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.balance <> 0 THEN RAISE EXCEPTION 'ledger accounts must open at zero'; END IF;
    IF (SELECT customer FROM ledger_account_kinds WHERE kind = NEW.kind) IS DISTINCT FROM (NEW.user_id IS NOT NULL) THEN
      RAISE EXCEPTION 'account owner does not fit account kind %', NEW.kind;
    END IF;
    RETURN NEW;
  END IF;
  IF pg_trigger_depth() < 2 OR (to_jsonb(NEW) - 'balance') IS DISTINCT FROM (to_jsonb(OLD) - 'balance') THEN
    RAISE EXCEPTION 'ledger accounts cannot be edited';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER ledger_account_guard BEFORE INSERT OR UPDATE OR DELETE ON ledger_accounts
  FOR EACH ROW EXECUTE FUNCTION ledger_account_guard();

CREATE FUNCTION ledger_hash(p_tx uuid) RETURNS bytea LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT sha256(t.prev_hash || convert_to(jsonb_build_array(
    t.id, t.seq, t.idempotency_key, t.kind, t.chain_event_id, t.reverses_id,
    (extract(epoch FROM t.created_at) * 1000000)::bigint,
    (SELECT jsonb_agg(jsonb_build_array(e.line, e.account_id, e.amount::text) ORDER BY e.line)
       FROM ledger_entries e WHERE e.transaction_id = t.id))::text, 'UTF8'))
  FROM ledger_transactions t WHERE t.id = p_tx
$$;

-- Runs at commit, so it also catches writes that bypass ledger_post.
CREATE FUNCTION ledger_check() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE v_id uuid; t ledger_transactions; o ledger_transactions;
BEGIN
  IF TG_TABLE_NAME = 'ledger_transactions' THEN v_id := (to_jsonb(NEW)->>'id')::uuid;
  ELSE v_id := (to_jsonb(NEW)->>'transaction_id')::uuid; END IF;
  SELECT * INTO t FROM ledger_transactions WHERE id = v_id;

  IF (SELECT count(*) FROM ledger_entries WHERE transaction_id = v_id) <> 2
     OR (SELECT sum(amount) FROM ledger_entries WHERE transaction_id = v_id) <> 0 THEN
    RAISE EXCEPTION 'ledger transaction is unbalanced';
  END IF;
  IF (SELECT count(DISTINCT a.asset_network_id) > 1 OR count(DISTINCT a.user_id) <> 1
        FROM ledger_entries e JOIN ledger_accounts a ON a.id = e.account_id WHERE e.transaction_id = v_id) THEN
    RAISE EXCEPTION 'ledger transaction mixes assets or owners';
  END IF;
  IF t.kind = 'DEPOSIT' AND NOT EXISTS (
       SELECT 1 FROM chain_events c
         JOIN deposit_addresses d ON d.id = c.deposit_address_id
         JOIN asset_networks n ON n.id = c.asset_network_id
         JOIN ledger_entries e ON e.transaction_id = v_id AND e.amount = -c.amount
         JOIN ledger_accounts a ON a.id = e.account_id AND a.kind = 'CUSTOMER_AVAILABLE'
              AND a.user_id = d.user_id AND a.asset_network_id = c.asset_network_id
        WHERE c.id = t.chain_event_id AND NOT c.orphaned AND c.confirmations >= n.required_confirmations) THEN
    RAISE EXCEPTION 'deposit is not backed by a confirmed chain event';
  END IF;
  IF t.reverses_id IS NOT NULL THEN
    SELECT * INTO o FROM ledger_transactions WHERE id = t.reverses_id;
    IF (t.kind, o.kind) NOT IN (('DEPOSIT_REVERSAL', 'DEPOSIT'), ('WITHDRAWAL_RELEASE', 'WITHDRAWAL_HOLD')) THEN
      RAISE EXCEPTION '% cannot reverse %', t.kind, o.kind;
    END IF;
    IF EXISTS (SELECT account_id, amount FROM ledger_entries WHERE transaction_id = v_id
               EXCEPT SELECT account_id, -amount FROM ledger_entries WHERE transaction_id = o.id) THEN
      RAISE EXCEPTION 'reversal does not mirror the original';
    END IF;
    IF t.kind = 'DEPOSIT_REVERSAL' AND NOT EXISTS (
         SELECT 1 FROM ledger_reversal_requests r WHERE r.transaction_id = o.id
           AND (SELECT count(*) FROM ledger_reversal_approvals p WHERE p.request_id = r.id) >= 2) THEN
      RAISE EXCEPTION 'reversal needs two approvals';
    END IF;
  END IF;
  IF t.hash IS DISTINCT FROM ledger_hash(v_id) THEN RAISE EXCEPTION 'ledger hash mismatch'; END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER ledger_check_tx AFTER INSERT ON ledger_transactions
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION ledger_check();
CREATE CONSTRAINT TRIGGER ledger_check_entry AFTER INSERT ON ledger_entries
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION ledger_check();

-- Internal posting primitive, granted to no service role. Moves p_amount from the
-- credited account to the debited account and extends the hash chain.
-- All posts serialize on one advisory lock, taken first, so they cannot deadlock.
CREATE FUNCTION ledger_post(p_key text, p_kind text, p_debit uuid, p_credit uuid, p_amount numeric,
                            p_event uuid, p_reverses uuid)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE v_id uuid := gen_random_uuid(); v_seq bigint; v_prev bytea; v_now timestamptz := clock_timestamp();
        v_old ledger_transactions; v_hash bytea;
BEGIN
  IF p_amount IS NULL OR p_amount <= 0 OR p_amount <> trunc(p_amount) THEN RAISE EXCEPTION 'amount must be a positive integer'; END IF;
  PERFORM pg_advisory_xact_lock(7001);
  SELECT * INTO v_old FROM ledger_transactions WHERE idempotency_key = p_key;
  IF FOUND THEN
    IF v_old.kind <> p_kind OR v_old.chain_event_id IS DISTINCT FROM p_event OR v_old.reverses_id IS DISTINCT FROM p_reverses
       OR NOT EXISTS (SELECT 1 FROM ledger_entries WHERE transaction_id = v_old.id AND account_id = p_debit AND amount = p_amount)
       OR NOT EXISTS (SELECT 1 FROM ledger_entries WHERE transaction_id = v_old.id AND account_id = p_credit AND amount = -p_amount) THEN
      RAISE EXCEPTION 'idempotency key reused with a different request';
    END IF;
    RETURN v_old.id;
  END IF;
  SELECT seq, hash INTO v_seq, v_prev FROM ledger_transactions ORDER BY seq DESC LIMIT 1;
  v_seq := coalesce(v_seq, 0) + 1;
  v_prev := coalesce(v_prev, sha256('ledger-genesis'::bytea));
  -- The hash is computed up front so the row never needs updating; ledger_check recomputes it at commit.
  v_hash := sha256(v_prev || convert_to(jsonb_build_array(
    v_id, v_seq, p_key, p_kind, p_event, p_reverses, (extract(epoch FROM v_now) * 1000000)::bigint,
    jsonb_build_array(jsonb_build_array(1, p_debit, p_amount::numeric(78,0)::text),
                      jsonb_build_array(2, p_credit, (-p_amount)::numeric(78,0)::text)))::text, 'UTF8'));
  INSERT INTO ledger_transactions (id, seq, idempotency_key, kind, chain_event_id, reverses_id, created_at, prev_hash, hash)
    VALUES (v_id, v_seq, p_key, p_kind, p_event, p_reverses, v_now, v_prev, v_hash);
  INSERT INTO ledger_entries VALUES (v_id, 1, p_debit, p_amount), (v_id, 2, p_credit, -p_amount);
  RETURN v_id;
END $$;

CREATE FUNCTION ledger_account(p_kind text, p_unit uuid, p_user uuid)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE v uuid;
BEGIN
  PERFORM pg_advisory_xact_lock(7001); -- same lock and order as ledger_post
  INSERT INTO ledger_accounts (kind, asset_network_id, user_id) VALUES (p_kind, p_unit, p_user) ON CONFLICT DO NOTHING;
  SELECT id INTO v FROM ledger_accounts
    WHERE kind = p_kind AND asset_network_id = p_unit AND user_id IS NOT DISTINCT FROM p_user;
  RETURN v;
END $$;

-- Everything is derived from the chain event: the caller supplies no amount and no owner.
CREATE FUNCTION ledger_credit_deposit(p_event uuid)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE c record;
BEGIN
  -- Lock the event so an orphan mark cannot slip in between the check and the commit.
  SELECT e.amount, e.asset_network_id, d.user_id, e.orphaned, e.confirmations, n.required_confirmations INTO c
    FROM chain_events e JOIN deposit_addresses d ON d.id = e.deposit_address_id
    JOIN asset_networks n ON n.id = e.asset_network_id WHERE e.id = p_event FOR UPDATE OF e;
  IF NOT FOUND THEN RAISE EXCEPTION 'unknown chain event'; END IF;
  IF c.orphaned OR c.confirmations < c.required_confirmations THEN
    RAISE EXCEPTION 'deposit is not backed by a confirmed chain event';
  END IF;
  RETURN ledger_post('deposit:' || p_event, 'DEPOSIT',
    ledger_account('CUSTODY', c.asset_network_id, NULL),
    ledger_account('CUSTOMER_AVAILABLE', c.asset_network_id, c.user_id), c.amount, p_event, NULL);
END $$;

CREATE FUNCTION ledger_hold_withdrawal(p_key text, p_user uuid, p_unit uuid, p_amount numeric)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  RETURN ledger_post('hold:' || p_user || ':' || p_key, 'WITHDRAWAL_HOLD',
    ledger_account('CUSTOMER_AVAILABLE', p_unit, p_user),
    ledger_account('CUSTOMER_WITHDRAWAL_HOLD', p_unit, p_user), p_amount, NULL, NULL);
END $$;

-- Always returns the full hold to the customer who owns it (I11).
CREATE FUNCTION ledger_release_hold(p_hold uuid)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE d ledger_entries; c ledger_entries;
BEGIN
  SELECT e.* INTO d FROM ledger_entries e JOIN ledger_transactions t ON t.id = e.transaction_id
    WHERE t.id = p_hold AND t.kind = 'WITHDRAWAL_HOLD' AND e.amount > 0;
  IF NOT FOUND THEN RAISE EXCEPTION 'unknown hold'; END IF;
  SELECT * INTO c FROM ledger_entries WHERE transaction_id = p_hold AND amount < 0;
  RETURN ledger_post('release:' || p_hold, 'WITHDRAWAL_RELEASE', c.account_id, d.account_id, d.amount, NULL, p_hold);
END $$;

-- Reverses a credited deposit after a chain reorganization. Fails if the customer has
-- already committed the funds, and leaves that shortfall for human review.
CREATE FUNCTION ledger_reverse_deposit(p_request uuid)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE v_tx uuid; d ledger_entries; c ledger_entries;
BEGIN
  SELECT transaction_id INTO v_tx FROM ledger_reversal_requests WHERE id = p_request;
  IF NOT FOUND THEN RAISE EXCEPTION 'unknown reversal request'; END IF;
  IF (SELECT count(*) FROM ledger_reversal_approvals WHERE request_id = p_request) < 2 THEN
    RAISE EXCEPTION 'reversal needs two approvals';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM ledger_transactions t JOIN chain_events e ON e.id = t.chain_event_id
                 WHERE t.id = v_tx AND e.orphaned) THEN
    RAISE EXCEPTION 'only a deposit orphaned on chain can be reversed';
  END IF;
  SELECT * INTO d FROM ledger_entries WHERE transaction_id = v_tx AND amount > 0;
  SELECT * INTO c FROM ledger_entries WHERE transaction_id = v_tx AND amount < 0;
  RETURN ledger_post('reversal:' || v_tx, 'DEPOSIT_REVERSAL', c.account_id, d.account_id, d.amount, NULL, v_tx);
END $$;

-- Returns one row per problem found. No rows means the ledger is sound.
CREATE FUNCTION ledger_verify() RETURNS TABLE (problem text, ref text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  WITH c AS (SELECT id, seq, hash, prev_hash, lag(hash) OVER (ORDER BY seq) AS expected,
                    row_number() OVER (ORDER BY seq) AS n FROM ledger_transactions)
  SELECT 'sequence gap', seq::text FROM c WHERE seq <> n
  UNION ALL SELECT 'broken link', seq::text FROM c WHERE prev_hash <> coalesce(expected, sha256('ledger-genesis'::bytea))
  UNION ALL SELECT 'altered transaction', seq::text FROM c WHERE hash IS DISTINCT FROM ledger_hash(id)
  UNION ALL SELECT 'balance drift', a.id::text
    FROM ledger_accounts a JOIN ledger_account_kinds k USING (kind)
    WHERE a.balance <> coalesce((SELECT sum(e.amount) FROM ledger_entries e WHERE e.account_id = a.id), 0) * k.normal
$$;

-- ---------- audit log ----------
CREATE TABLE audit_logs (
  seq bigint PRIMARY KEY,
  at timestamptz NOT NULL,
  actor_type text NOT NULL CHECK (actor_type IN ('CUSTOMER', 'ADMIN', 'SYSTEM')),
  actor_id uuid,
  action text NOT NULL CHECK (action <> ''),
  target text,
  detail jsonb NOT NULL,
  db_role text NOT NULL,
  prev_hash bytea NOT NULL,
  hash bytea NOT NULL,
  CHECK ((actor_type = 'SYSTEM') = (actor_id IS NULL))
);
CREATE FUNCTION audit_hash(a audit_logs) RETURNS bytea LANGUAGE sql IMMUTABLE SET search_path = public, pg_temp AS $$
  SELECT sha256(a.prev_hash || convert_to(jsonb_build_array(a.seq, (extract(epoch FROM a.at) * 1000000)::bigint,
    a.actor_type, a.actor_id, a.action, a.target, a.detail, a.db_role)::text, 'UTF8'))
$$;
CREATE FUNCTION audit_append(p_type text, p_actor uuid, p_action text, p_target text, p_detail jsonb)
RETURNS bigint LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE r audit_logs;
BEGIN
  PERFORM pg_advisory_xact_lock(7002); -- callers post to the ledger first, then audit
  SELECT seq, hash INTO r.seq, r.prev_hash FROM audit_logs ORDER BY seq DESC LIMIT 1;
  r.seq := coalesce(r.seq, 0) + 1;
  r.prev_hash := coalesce(r.prev_hash, sha256('audit-genesis'::bytea));
  r.at := clock_timestamp(); r.actor_type := p_type; r.actor_id := p_actor; r.action := p_action;
  r.target := p_target; r.detail := coalesce(p_detail, '{}'); r.db_role := session_user;
  r.hash := audit_hash(r);
  INSERT INTO audit_logs SELECT r.*;
  RETURN r.seq;
END $$;
CREATE FUNCTION audit_verify() RETURNS TABLE (problem text, ref text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  WITH c AS (SELECT seq, hash, prev_hash, lag(hash) OVER (ORDER BY seq) AS expected,
                    row_number() OVER (ORDER BY seq) AS n, audit_hash(a) AS actual FROM audit_logs a)
  SELECT 'sequence gap', seq::text FROM c WHERE seq <> n
  UNION ALL SELECT 'broken link', seq::text FROM c WHERE prev_hash <> coalesce(expected, sha256('audit-genesis'::bytea))
  UNION ALL SELECT 'altered record', seq::text FROM c WHERE hash IS DISTINCT FROM actual
$$;

-- ---------- append-only protection ----------
DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['ledger_transactions','ledger_entries','ledger_reversal_requests','ledger_reversal_approvals','audit_logs'] LOOP
    EXECUTE format('CREATE TRIGGER append_only BEFORE UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION append_only()', t);
  END LOOP;
  FOREACH t IN ARRAY ARRAY['ledger_transactions','ledger_entries','ledger_reversal_requests','ledger_reversal_approvals','audit_logs','ledger_accounts','chain_events'] LOOP
    EXECUTE format('CREATE TRIGGER no_truncate BEFORE TRUNCATE ON %I FOR EACH STATEMENT EXECUTE FUNCTION append_only()', t);
  END LOOP;
END $$;

-- ---------- grants ----------
-- Belt and braces: nothing created above is callable unless granted here.
REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA public FROM PUBLIC;

GRANT SELECT ON users, assets, networks, asset_networks, deposit_addresses, chain_events,
  ledger_account_kinds, ledger_accounts, ledger_transactions, ledger_entries TO cp_web, cp_admin, cp_worker;
GRANT SELECT ON ledger_reversal_requests, ledger_reversal_approvals, admin_users, audit_logs, ledger_flow_rules TO cp_admin;
GRANT SELECT ON audit_logs TO cp_worker;

GRANT INSERT ON users TO cp_web;
GRANT INSERT, UPDATE ON assets, networks TO cp_admin;
-- Identity columns (asset, network, contract, decimals) are fixed: changing them would rescale balances.
GRANT INSERT, UPDATE (required_confirmations, min_deposit, min_withdrawal, withdrawal_fee, deposits_enabled, withdrawals_enabled)
  ON asset_networks TO cp_admin;
GRANT INSERT ON ledger_reversal_requests, ledger_reversal_approvals TO cp_admin;
GRANT INSERT ON deposit_addresses, chain_events TO cp_worker;
GRANT UPDATE (confirmations, orphaned) ON chain_events TO cp_worker;

GRANT EXECUTE ON FUNCTION ledger_hold_withdrawal(text, uuid, uuid, numeric) TO cp_web;
GRANT EXECUTE ON FUNCTION ledger_release_hold(uuid) TO cp_admin, cp_worker;
GRANT EXECUTE ON FUNCTION ledger_credit_deposit(uuid) TO cp_worker;
GRANT EXECUTE ON FUNCTION ledger_reverse_deposit(uuid) TO cp_admin;
GRANT EXECUTE ON FUNCTION ledger_verify(), audit_verify() TO cp_admin, cp_worker;
GRANT EXECUTE ON FUNCTION audit_append(text, uuid, text, text, jsonb) TO cp_web, cp_admin, cp_worker, cp_signer;
