-- Deposit detection by two independent observers, review, screening, reconciliation.
-- cp_worker and cp_verifier run as separate processes with separate logins and nodes. The database
-- takes the observer's identity from the login itself, so neither can speak for the other.

GRANT USAGE ON SCHEMA public TO cp_verifier;
GRANT SELECT ON platform_environment TO cp_verifier;
GRANT SELECT ON networks, asset_networks, deposit_addresses TO cp_verifier;

-- ---------- what each observer has seen ----------
CREATE TABLE chain_cursors (
  source text NOT NULL CHECK (source IN ('cp_worker', 'cp_verifier')),
  network_id uuid NOT NULL REFERENCES networks,
  host text NOT NULL CHECK (host <> ''), -- which node; the two observers must differ in production
  height bigint NOT NULL CHECK (height >= 0),
  tip bigint NOT NULL CHECK (tip >= height),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (source, network_id)
);
CREATE TABLE chain_blocks (
  source text NOT NULL,
  network_id uuid NOT NULL,
  height bigint NOT NULL,
  hash text NOT NULL CHECK (hash <> ''),
  PRIMARY KEY (source, network_id, height),
  FOREIGN KEY (source, network_id) REFERENCES chain_cursors
);
CREATE TABLE chain_observations (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  source text NOT NULL,
  network_id uuid NOT NULL REFERENCES networks,
  txid text NOT NULL CHECK (txid ~ '^[0-9a-f]{64}$'),
  output_index int NOT NULL CHECK (output_index >= 0),
  asset_network_id uuid NOT NULL REFERENCES asset_networks,
  address_key text NOT NULL,
  amount numeric(78,0) NOT NULL CHECK (amount > 0 AND amount <> 'NaN'),
  height bigint NOT NULL,
  block_hash text NOT NULL,
  removed_at timestamptz -- set when the block left the chain
);
CREATE UNIQUE INDEX chain_observations_live ON chain_observations (source, network_id, txid, output_index) WHERE removed_at IS NULL;
CREATE INDEX ON chain_observations (network_id, txid, output_index);

CREATE FUNCTION observation_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' OR OLD.removed_at IS NOT NULL OR (to_jsonb(NEW) - 'removed_at') IS DISTINCT FROM (to_jsonb(OLD) - 'removed_at') THEN
    RAISE EXCEPTION 'observations are permanent';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER observation_guard BEFORE UPDATE OR DELETE ON chain_observations FOR EACH ROW EXECUTE FUNCTION observation_guard();

CREATE FUNCTION chain_source() RETURNS text LANGUAGE plpgsql STABLE AS $$
BEGIN
  IF session_user NOT IN ('cp_worker', 'cp_verifier') THEN RAISE EXCEPTION 'not an observer'; END IF;
  RETURN session_user;
END $$;

-- Records one block and the transfers in it, all or nothing. Blocks must connect to the last one.
CREATE FUNCTION chain_observe(p_network uuid, p_host text, p_height bigint, p_hash text, p_parent text, p_tip bigint, p_transfers jsonb)
RETURNS int LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE s text := chain_source(); c chain_cursors; x jsonb; k text; n networks; o uuid; a uuid; v_count int := 0;
BEGIN
  SELECT * INTO n FROM networks WHERE id = p_network;
  IF NOT FOUND THEN RAISE EXCEPTION 'unknown network'; END IF;
  PERFORM pg_advisory_xact_lock(7300, hashtext(s || p_network::text));
  SELECT * INTO c FROM chain_cursors WHERE source = s AND network_id = p_network;
  IF FOUND THEN
    IF p_height <> c.height + 1 THEN RAISE EXCEPTION 'block out of order'; END IF;
    IF (SELECT hash FROM chain_blocks WHERE source = s AND network_id = p_network AND height = c.height) IS DISTINCT FROM p_parent THEN
      RAISE EXCEPTION 'block does not connect';
    END IF;
    UPDATE chain_cursors SET height = p_height, tip = greatest(p_tip, p_height), host = p_host, updated_at = clock_timestamp()
      WHERE source = s AND network_id = p_network;
  ELSE
    INSERT INTO chain_cursors (source, network_id, host, height, tip) VALUES (s, p_network, p_host, p_height, greatest(p_tip, p_height));
  END IF;
  INSERT INTO chain_blocks VALUES (s, p_network, p_height, p_hash);
  FOR x IN SELECT * FROM jsonb_array_elements(p_transfers) LOOP
    k := CASE n.family WHEN 'EVM' THEN lower(x->>'to') ELSE x->>'to' END;
    SELECT user_id INTO o FROM address_owners WHERE network_id = p_network AND address_key = k;
    IF NOT FOUND THEN CONTINUE; END IF;
    -- The asset is decided by the contract that actually moved, never by the address or a symbol.
    SELECT id INTO a FROM asset_networks WHERE network_id = p_network
      AND coalesce(CASE n.family WHEN 'EVM' THEN lower(contract_address) ELSE contract_address END, '')
        = coalesce(CASE n.family WHEN 'EVM' THEN lower(x->>'contract') ELSE x->>'contract' END, '');
    IF NOT FOUND THEN CONTINUE; END IF; -- unsupported token: never credited
    INSERT INTO chain_observations (source, network_id, txid, output_index, asset_network_id, address_key, amount, height, block_hash)
      VALUES (s, p_network, lower(x->>'txid'), (x->>'index')::int, a, k, (x->>'amount')::numeric, p_height, p_hash);
    v_count := v_count + 1;
  END LOOP;
  DELETE FROM chain_blocks WHERE source = s AND network_id = p_network AND height < p_height - 2000;
  RETURN v_count;
END $$;

CREATE FUNCTION chain_tip(p_network uuid, p_host text, p_tip bigint) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE s text := chain_source();
BEGIN
  UPDATE chain_cursors SET tip = greatest(height, p_tip), host = p_host, updated_at = clock_timestamp() WHERE source = s AND network_id = p_network;
END $$;

-- The last block was replaced on the chain: forget it and withdraw what it contained.
CREATE FUNCTION chain_undo_block(p_network uuid) RETURNS bigint
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE s text := chain_source(); h bigint;
BEGIN
  PERFORM pg_advisory_xact_lock(7300, hashtext(s || p_network::text));
  SELECT height INTO h FROM chain_cursors WHERE source = s AND network_id = p_network;
  IF NOT EXISTS (SELECT 1 FROM chain_blocks WHERE source = s AND network_id = p_network AND height = h - 1) THEN
    RAISE EXCEPTION 'reorganization is deeper than the recorded history';
  END IF;
  UPDATE chain_observations SET removed_at = clock_timestamp() WHERE source = s AND network_id = p_network AND height = h AND removed_at IS NULL;
  DELETE FROM chain_blocks WHERE source = s AND network_id = p_network AND height = h;
  UPDATE chain_cursors SET height = h - 1, updated_at = clock_timestamp() WHERE source = s AND network_id = p_network;
  RETURN h - 1;
END $$;

-- Confirmations both observers agree on: 0 unless both hold the same live observation of this transfer.
-- Never looks at a claim by one observer alone.
CREATE FUNCTION chain_agreed(p_network uuid, p_txid text, p_index int, OUT confirmations bigint, OUT observation chain_observations,
                             OUT seen int, OUT conflict boolean)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE w chain_observations; v chain_observations; cw chain_cursors; cv chain_cursors;
BEGIN
  confirmations := 0; conflict := false;
  SELECT * INTO w FROM chain_observations WHERE source = 'cp_worker' AND network_id = p_network AND txid = p_txid AND output_index = p_index AND removed_at IS NULL;
  SELECT * INTO v FROM chain_observations WHERE source = 'cp_verifier' AND network_id = p_network AND txid = p_txid AND output_index = p_index AND removed_at IS NULL;
  seen := (w.id IS NOT NULL)::int + (v.id IS NOT NULL)::int;
  IF seen < 2 THEN RETURN; END IF;
  IF (w.asset_network_id, w.address_key, w.amount, w.block_hash, w.height) IS DISTINCT FROM (v.asset_network_id, v.address_key, v.amount, v.block_hash, v.height) THEN
    conflict := true; RETURN;
  END IF;
  SELECT * INTO cw FROM chain_cursors WHERE source = 'cp_worker' AND network_id = p_network;
  SELECT * INTO cv FROM chain_cursors WHERE source = 'cp_verifier' AND network_id = p_network;
  -- Two observers asking the same node are one source.
  IF is_production() AND cw.host = cv.host THEN RETURN; END IF;
  observation := w;
  -- Counted only to blocks each observer has itself read and linked, not to a tip it was merely told about.
  confirmations := least(cw.height, cv.height) - w.height + 1;
END $$;

-- ---------- deposits ----------
CREATE TABLE deposits (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users,
  network_id uuid NOT NULL REFERENCES networks,
  txid text NOT NULL,
  output_index int NOT NULL,
  asset_network_id uuid NOT NULL REFERENCES asset_networks,
  amount numeric(78,0) NOT NULL CHECK (amount > 0 AND amount <> 'NaN'),
  status text NOT NULL CHECK (status IN ('PENDING', 'CONFIRMING', 'CONFIRMED', 'CREDITED', 'FAILED', 'UNDER_REVIEW')),
  reason text, -- why it is waiting or under review
  confirmations bigint NOT NULL DEFAULT 0,
  released boolean NOT NULL DEFAULT false, -- two people accepted the review reasons that people may accept
  chain_event_id uuid UNIQUE REFERENCES chain_events,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (network_id, txid, output_index),
  CHECK (status <> 'CREDITED' OR chain_event_id IS NOT NULL)
);
CREATE INDEX ON deposits (user_id, created_at DESC);
CREATE INDEX ON deposits (status);

-- A customer's note that they sent something. It never credits anything.
CREATE TABLE deposit_claims (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users,
  network_id uuid NOT NULL REFERENCES networks,
  txid text NOT NULL CHECK (txid ~ '^[0-9a-f]{64}$'),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (user_id, network_id, txid)
);
CREATE TABLE deposit_screenings (
  deposit_id uuid PRIMARY KEY REFERENCES deposits,
  provider text NOT NULL,
  flags text[] NOT NULL,
  at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE TRIGGER append_only BEFORE UPDATE OR DELETE ON deposit_screenings FOR EACH ROW EXECUTE FUNCTION append_only();

-- The last word on every deposit credit, whoever posts it and however.
CREATE FUNCTION deposit_two_sources() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE e chain_events; d deposit_addresses; n asset_networks; a record; f text;
BEGIN
  IF NEW.kind <> 'DEPOSIT' THEN RETURN NULL; END IF;
  SELECT * INTO e FROM chain_events WHERE id = NEW.chain_event_id;
  SELECT * INTO d FROM deposit_addresses WHERE id = e.deposit_address_id;
  SELECT * INTO n FROM asset_networks WHERE id = e.asset_network_id;
  SELECT family INTO f FROM networks WHERE id = e.network_id;
  SELECT * INTO a FROM chain_agreed(e.network_id, e.txid, e.output_index);
  IF (a.confirmations >= n.required_confirmations AND (a.observation).amount = e.amount
      AND (a.observation).asset_network_id = e.asset_network_id
      AND (a.observation).address_key = CASE f WHEN 'EVM' THEN lower(d.address) ELSE d.address END) IS NOT TRUE THEN
    RAISE EXCEPTION 'deposit is not confirmed by two independent observers';
  END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER deposit_two_sources AFTER INSERT ON ledger_transactions
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION deposit_two_sources();
REVOKE INSERT ON chain_events FROM cp_worker;
REVOKE UPDATE (confirmations, orphaned) ON chain_events FROM cp_worker;
REVOKE EXECUTE ON FUNCTION ledger_credit_deposit(uuid) FROM cp_worker;

CREATE FUNCTION deposit_notify(p deposits, p_subject text, p_body text) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = public, pg_temp AS $$
  INSERT INTO email_outbox (recipient, subject, body, created_at, next_attempt_at)
    SELECT email, p_subject, p_body || E'\n\nTransaction: ' || p.txid, clock_timestamp(), clock_timestamp() FROM users WHERE id = p.user_id
$$;

-- Turns new observations into deposit records (one per transfer, whichever observer saw it first).
CREATE FUNCTION deposits_collect() RETURNS int LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE r record; d deposits; n int := 0;
BEGIN
  FOR r IN SELECT DISTINCT ON (o.network_id, o.txid, o.output_index) o.*, w.user_id
           FROM chain_observations o JOIN address_owners w ON w.network_id = o.network_id AND w.address_key = o.address_key
           WHERE o.removed_at IS NULL AND NOT EXISTS
             (SELECT 1 FROM deposits x WHERE x.network_id = o.network_id AND x.txid = o.txid AND x.output_index = o.output_index)
           ORDER BY o.network_id, o.txid, o.output_index, o.id LOOP
    INSERT INTO deposits (user_id, network_id, txid, output_index, asset_network_id, amount, status, reason)
      VALUES (r.user_id, r.network_id, r.txid, r.output_index, r.asset_network_id, r.amount, 'PENDING', 'SECOND_SOURCE')
      ON CONFLICT DO NOTHING RETURNING * INTO d;
    IF FOUND THEN
      n := n + 1;
      PERFORM audit_write('SYSTEM', NULL, 'deposit.detected', d.id::text, jsonb_build_object('txid', d.txid, 'amount', d.amount::text));
      PERFORM deposit_notify(d, 'Deposit detected', 'We detected a deposit to your account. It will be credited after it is confirmed and checked.');
    END IF;
  END LOOP;
  RETURN n;
END $$;

CREATE FUNCTION deposit_set(p deposits, p_status text, p_reason text, p_conf bigint) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF (p.status, p.reason) IS DISTINCT FROM (p_status, p_reason) THEN
    PERFORM audit_write('SYSTEM', NULL, 'deposit.status', p.id::text, jsonb_build_object('from', p.status, 'to', p_status, 'reason', p_reason));
    IF p_status = 'UNDER_REVIEW' AND p.status <> 'UNDER_REVIEW' THEN
      PERFORM deposit_notify(p, 'Deposit under review', 'Your deposit was received and is being reviewed by our team. We will email you when the review is finished.');
    END IF;
  END IF;
  UPDATE deposits SET status = p_status, reason = p_reason, confirmations = greatest(p_conf, 0), updated_at = clock_timestamp()
    WHERE id = p.id AND (status, reason, confirmations) IS DISTINCT FROM (p_status, p_reason, greatest(p_conf, 0));
  RETURN p_status;
END $$;

-- Moves one deposit as far as the evidence allows. Safe to repeat at any time.
CREATE FUNCTION deposit_advance(p_deposit uuid) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE d deposits; a record; n asset_networks; w networks; e uuid; b text; addr uuid; s deposit_screenings; o chain_observations;
BEGIN
  SELECT * INTO d FROM deposits WHERE id = p_deposit FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'NOT_FOUND'; END IF;
  IF d.status = 'FAILED' THEN RETURN d.status; END IF;
  SELECT * INTO n FROM asset_networks WHERE id = d.asset_network_id;
  SELECT * INTO w FROM networks WHERE id = d.network_id;
  SELECT * INTO a FROM chain_agreed(d.network_id, d.txid, d.output_index);

  IF d.chain_event_id IS NOT NULL THEN -- already credited: watch for the transaction leaving the chain
    IF EXISTS (SELECT 1 FROM ledger_transactions r JOIN ledger_transactions t ON t.id = r.reverses_id WHERE t.chain_event_id = d.chain_event_id) THEN
      RETURN deposit_set(d, CASE WHEN a.seen > 0 THEN 'UNDER_REVIEW' ELSE 'FAILED' END,
                         CASE WHEN a.seen > 0 THEN 'RETURNED_AFTER_REVERSAL' ELSE 'REVERSED' END, 0);
    END IF;
    IF a.seen = 0 THEN
      UPDATE chain_events SET orphaned = true WHERE id = d.chain_event_id AND NOT orphaned;
      RETURN deposit_set(d, 'UNDER_REVIEW', 'ORPHANED', 0);
    END IF;
    IF a.confirmations < 1 THEN RETURN deposit_set(d, 'UNDER_REVIEW', 'SOURCES_DISAGREE', 0); END IF;
    IF (a.observation).amount <> d.amount OR (a.observation).asset_network_id <> d.asset_network_id THEN
      RETURN deposit_set(d, 'UNDER_REVIEW', 'CHANGED', 0);
    END IF;
    UPDATE chain_events SET orphaned = false WHERE id = d.chain_event_id AND orphaned;
    RETURN deposit_set(d, 'CREDITED', NULL, a.confirmations);
  END IF;

  IF a.seen = 0 THEN RETURN deposit_set(d, 'PENDING', 'NOT_ON_CHAIN', 0); END IF;
  IF a.conflict THEN RETURN deposit_set(d, 'UNDER_REVIEW', 'SOURCES_DISAGREE', 0); END IF;
  IF a.confirmations < 1 THEN RETURN deposit_set(d, 'PENDING', 'SECOND_SOURCE', 0); END IF;
  o := a.observation;
  -- A reorganization may have changed what this transaction pays. Follow the chain, and start the checks again.
  IF (o.amount, o.asset_network_id) IS DISTINCT FROM (d.amount, d.asset_network_id)
     OR d.user_id IS DISTINCT FROM (SELECT user_id FROM address_owners WHERE network_id = d.network_id AND address_key = o.address_key) THEN
    RETURN deposit_set(d, 'UNDER_REVIEW', 'CHANGED', 0);
  END IF;
  IF a.confirmations < n.required_confirmations THEN RETURN deposit_set(d, 'CONFIRMING', NULL, a.confirmations); END IF;

  SELECT * INTO s FROM deposit_screenings WHERE deposit_id = d.id;
  IF s.deposit_id IS NULL THEN RETURN deposit_set(d, 'CONFIRMED', 'SCREENING', a.confirmations); END IF;
  IF NOT d.released THEN
    b := deposit_block_reason(d.user_id, d.asset_network_id);
    IF s.flags <> '{}' THEN RETURN deposit_set(d, 'UNDER_REVIEW', 'SCREENING_FLAGGED', a.confirmations); END IF;
    IF d.amount < n.min_deposit THEN RETURN deposit_set(d, 'UNDER_REVIEW', 'BELOW_MINIMUM', a.confirmations); END IF;
    IF b IS NOT NULL THEN RETURN deposit_set(d, 'UNDER_REVIEW', 'NOT_ELIGIBLE_' || b, a.confirmations); END IF;
  END IF;

  SELECT id INTO addr FROM deposit_addresses WHERE user_id = d.user_id AND asset_network_id = d.asset_network_id
    AND CASE w.family WHEN 'EVM' THEN lower(address) ELSE address END = o.address_key;
  IF NOT FOUND THEN -- a supported asset sent to this customer's address for another asset on the same network
    INSERT INTO deposit_addresses (user_id, asset_network_id, address)
      SELECT d.user_id, d.asset_network_id, x.address FROM deposit_addresses x JOIN asset_networks y ON y.id = x.asset_network_id
      WHERE x.user_id = d.user_id AND y.network_id = d.network_id
        AND CASE w.family WHEN 'EVM' THEN lower(x.address) ELSE x.address END = o.address_key LIMIT 1
      RETURNING id INTO addr;
  END IF;
  INSERT INTO chain_events (deposit_address_id, asset_network_id, network_id, txid, output_index, amount, confirmations)
    VALUES (addr, d.asset_network_id, d.network_id, d.txid, d.output_index, d.amount, least(a.confirmations, 2000000000)::int) RETURNING id INTO e;
  UPDATE deposits SET chain_event_id = e WHERE id = d.id;
  PERFORM ledger_credit_deposit(e);
  PERFORM deposit_notify(d, 'Deposit credited', 'Your deposit is confirmed and was added to your available balance.');
  RETURN deposit_set(d, 'CREDITED', NULL, a.confirmations);
END $$;

CREATE FUNCTION deposit_screened(p_deposit uuid, p_provider text, p_flags text[]) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  INSERT INTO deposit_screenings (deposit_id, provider, flags) VALUES (p_deposit, p_provider, p_flags) ON CONFLICT DO NOTHING;
  IF FOUND THEN
    PERFORM audit_write('SYSTEM', NULL, 'deposit.screened', p_deposit::text, jsonb_build_object('provider', p_provider, 'flags', p_flags));
  END IF;
END $$;

CREATE FUNCTION deposit_claim(p_user uuid, p_network uuid, p_txid text) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE t text := lower(regexp_replace(trim(p_txid), '^0x', '', 'i'));
BEGIN
  IF coalesce(t, '') !~ '^[0-9a-f]{64}$' THEN RETURN 'INVALID'; END IF;
  PERFORM pg_advisory_xact_lock(7301, hashtext(p_user::text));
  IF NOT EXISTS (SELECT 1 FROM address_owners WHERE user_id = p_user AND network_id = p_network) THEN RETURN 'NO_ADDRESS'; END IF;
  IF (SELECT count(*) FROM deposit_claims WHERE user_id = p_user AND created_at > clock_timestamp() - interval '24 hours') >= 10 THEN RETURN 'LIMIT'; END IF;
  INSERT INTO deposit_claims (user_id, network_id, txid) VALUES (p_user, p_network, t) ON CONFLICT DO NOTHING;
  RETURN NULL;
END $$;

-- ---------- review ----------
INSERT INTO admin_role_permissions VALUES ('COMPLIANCE', 'deposits.review'), ('FINANCE', 'deposits.read'), ('COMPLIANCE', 'deposits.read'),
  ('SUPER_ADMIN', 'deposits.read'), ('AUDITOR', 'deposits.read'), ('SUPPORT', 'deposits.read');
INSERT INTO approval_kinds VALUES ('DEPOSIT_RELEASE', 'deposits.review', 1), ('DEPOSIT_REJECT', 'deposits.review', 1);

ALTER FUNCTION approval_apply(approval_requests) RENAME TO approval_apply_assets;
CREATE FUNCTION approval_apply(r approval_requests) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE p jsonb := r.payload; d deposits;
BEGIN
  IF r.kind NOT IN ('DEPOSIT_RELEASE', 'DEPOSIT_REJECT') THEN PERFORM approval_apply_assets(r); RETURN; END IF;
  SELECT * INTO d FROM deposits WHERE id = (p->>'depositId')::uuid FOR UPDATE;
  -- People may overrule policy reasons. They may never overrule the blockchain.
  IF d.status IS DISTINCT FROM 'UNDER_REVIEW' OR d.chain_event_id IS NOT NULL OR d.reason IS DISTINCT FROM p->>'reason' THEN RAISE EXCEPTION 'STALE'; END IF;
  IF r.kind = 'DEPOSIT_RELEASE' THEN
    IF d.reason NOT IN ('BELOW_MINIMUM', 'SCREENING_FLAGGED') AND d.reason NOT LIKE 'NOT\_ELIGIBLE\_%' THEN RAISE EXCEPTION 'INVALID_INPUT: reason'; END IF;
    -- Crediting a customer in production is never possible before the launch gate is complete.
    IF d.reason = 'NOT_ELIGIBLE_LAUNCH' THEN RAISE EXCEPTION 'INVALID_INPUT: reason'; END IF;
    UPDATE deposits SET released = true WHERE id = d.id;
    PERFORM deposit_advance(d.id);
  ELSE
    IF length(trim(coalesce(p->>'message', ''))) < 10 THEN RAISE EXCEPTION 'INVALID_INPUT: message'; END IF;
    UPDATE deposits SET status = 'FAILED', reason = 'REJECTED', updated_at = clock_timestamp() WHERE id = d.id;
    PERFORM deposit_notify(d, 'Deposit not credited', p->>'message');
  END IF;
END $$;

-- ---------- reconciliation ----------
CREATE TABLE reconciliation_runs (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  asset_network_id uuid NOT NULL REFERENCES asset_networks,
  at timestamptz NOT NULL DEFAULT clock_timestamp(),
  custody numeric(78,0) CHECK (custody >= 0 AND custody <> 'NaN'), -- null: the provider could not be asked
  ledger numeric(78,0) NOT NULL, -- what the books say custody holds
  liabilities numeric(78,0) NOT NULL, -- what customers are owed
  uncredited numeric(78,0) NOT NULL, -- received but not yet credited
  status text NOT NULL CHECK (status IN ('OK', 'SURPLUS', 'SHORTFALL', 'UNAVAILABLE'))
);
CREATE INDEX ON reconciliation_runs (asset_network_id, id DESC);
CREATE TRIGGER append_only BEFORE UPDATE OR DELETE ON reconciliation_runs FOR EACH ROW EXECUTE FUNCTION append_only();

CREATE FUNCTION reconcile(p_unit uuid, p_custody numeric) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE l numeric; o numeric; u numeric; s text;
BEGIN
  SELECT coalesce(sum(a.balance) FILTER (WHERE k.normal = 1), 0), coalesce(sum(a.balance) FILTER (WHERE k.customer), 0) INTO l, o
    FROM ledger_accounts a JOIN ledger_account_kinds k USING (kind) WHERE a.asset_network_id = p_unit;
  SELECT coalesce(sum(amount), 0) INTO u FROM deposits WHERE asset_network_id = p_unit AND chain_event_id IS NULL
    AND (status IN ('CONFIRMING', 'CONFIRMED') OR (status = 'UNDER_REVIEW' AND confirmations > 0) OR (status = 'FAILED' AND reason = 'REJECTED'));
  s := CASE WHEN p_custody IS NULL THEN 'UNAVAILABLE' WHEN p_custody < greatest(l, o) THEN 'SHORTFALL'
            WHEN p_custody > l + u THEN 'SURPLUS' ELSE 'OK' END;
  INSERT INTO reconciliation_runs (asset_network_id, custody, ledger, liabilities, uncredited, status) VALUES (p_unit, p_custody, l, o, u, s);
  IF s = 'SHORTFALL' THEN
    PERFORM audit_write('SYSTEM', NULL, 'reconciliation.shortfall', p_unit::text, jsonb_build_object('custody', p_custody::text, 'owed', o::text));
    INSERT INTO email_outbox (recipient, subject, body, created_at, next_attempt_at)
      SELECT x.email, 'URGENT: custody shortfall', 'Custody holds less than customers are owed. See Deposits, Reconciliation.', clock_timestamp(), clock_timestamp()
      FROM admin_users x WHERE admin_can(x.id, 'admins.manage')
        AND NOT EXISTS (SELECT 1 FROM email_outbox m WHERE m.recipient = x.email AND m.subject = 'URGENT: custody shortfall'
                        AND m.created_at > clock_timestamp() - interval '6 hours');
  END IF;
  RETURN s;
END $$;
-- For Phases 6 and 7: no new investment or withdrawal of a unit that is not fully backed right now.
CREATE FUNCTION unit_backed(p_unit uuid) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT coalesce((SELECT status IN ('OK', 'SURPLUS') AND at > clock_timestamp() - interval '1 hour'
    FROM reconciliation_runs WHERE asset_network_id = p_unit ORDER BY id DESC LIMIT 1), false)
$$;

-- ---------- grants ----------
DO $$ DECLARE f regprocedure; BEGIN
  FOR f IN SELECT oid::regprocedure FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND prokind = 'f' LOOP
    EXECUTE format('REVOKE EXECUTE ON FUNCTION %s FROM PUBLIC', f);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION chain_observe(uuid, text, bigint, text, text, bigint, jsonb), chain_tip(uuid, text, bigint),
  chain_undo_block(uuid) TO cp_worker, cp_verifier;
GRANT SELECT ON chain_cursors, chain_blocks TO cp_worker, cp_verifier, cp_admin;
GRANT SELECT ON address_owners TO cp_worker, cp_verifier;
GRANT SELECT ON deposits, chain_observations, deposit_screenings, reconciliation_runs TO cp_worker, cp_admin;
GRANT SELECT ON deposit_claims TO cp_admin;
GRANT EXECUTE ON FUNCTION deposits_collect(), deposit_advance(uuid), deposit_screened(uuid, text, text[]), reconcile(uuid, numeric) TO cp_worker;
GRANT SELECT (id, user_id, network_id, txid, output_index, asset_network_id, amount, status, confirmations, created_at, updated_at) ON deposits TO cp_web;
GRANT SELECT ON deposit_claims TO cp_web;
GRANT EXECUTE ON FUNCTION deposit_claim(uuid, uuid, text) TO cp_web;
GRANT EXECUTE ON FUNCTION unit_backed(uuid) TO cp_web, cp_admin, cp_worker;
GRANT SELECT, INSERT, UPDATE ON worker_jobs TO cp_verifier;
