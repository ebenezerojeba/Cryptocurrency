-- Withdrawal requests, saved addresses, screening, review and approval. Nothing here can send coins.

-- ---------- close earlier grants ----------
-- The customer service could hold funds for any customer by ID, and the worker could release any hold.
REVOKE EXECUTE ON FUNCTION ledger_hold_withdrawal(text, uuid, uuid, numeric) FROM cp_web;
REVOKE EXECUTE ON FUNCTION ledger_release_hold(uuid) FROM cp_worker;

-- The customer, taken from a live session token. Idle 30 minutes; sensitive actions need a confirmation within 10.
CREATE FUNCTION user_require(p_session bytea, p_fresh boolean) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE s record; t timestamptz := clock_timestamp();
BEGIN
  SELECT x.user_id, x.reauth_at, k.totp_enabled_at INTO s FROM user_sessions x JOIN users u ON u.id = x.user_id
    JOIN user_credentials k ON k.user_id = x.user_id
    WHERE x.token_hash = p_session AND x.revoked_at IS NULL AND x.expires_at > t AND x.last_seen_at > t - interval '30 minutes' AND u.status = 'ACTIVE';
  IF NOT FOUND THEN RAISE EXCEPTION 'UNAUTHENTICATED'; END IF;
  IF p_fresh AND s.reauth_at <= t - interval '10 minutes' THEN RAISE EXCEPTION 'REAUTH_REQUIRED'; END IF;
  -- A confirmation made before 2FA was turned on was not a two-factor confirmation.
  IF p_fresh AND (s.totp_enabled_at IS NULL OR s.reauth_at < s.totp_enabled_at) THEN RAISE EXCEPTION 'TWO_FACTOR_REQUIRED'; END IF;
  RETURN s.user_id;
END $$;

-- ---------- policy per pair ----------
ALTER TABLE asset_networks
  ADD COLUMN high_value numeric(78,0) CHECK (high_value >= 0 AND high_value <> 'NaN'), -- null: every withdrawal needs two approvers
  ADD COLUMN daily_limit numeric(78,0) CHECK (daily_limit > 0 AND daily_limit <> 'NaN'); -- per customer; null: no limit

-- ---------- saved addresses ----------
CREATE TABLE withdrawal_addresses (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users,
  network_id uuid NOT NULL REFERENCES networks,
  address text NOT NULL CHECK (length(address) BETWEEN 14 AND 120),
  address_key text NOT NULL,
  label text NOT NULL CHECK (length(label) BETWEEN 1 AND 60),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  usable_at timestamptz NOT NULL DEFAULT clock_timestamp() + interval '24 hours',
  removed_at timestamptz
);
CREATE UNIQUE INDEX withdrawal_addresses_active ON withdrawal_addresses (user_id, network_id, address_key) WHERE removed_at IS NULL;
CREATE FUNCTION withdrawal_address_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' OR OLD.removed_at IS NOT NULL OR (to_jsonb(NEW) - 'removed_at') IS DISTINCT FROM (to_jsonb(OLD) - 'removed_at') THEN
    RAISE EXCEPTION 'saved addresses cannot be edited';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER withdrawal_address_guard BEFORE UPDATE OR DELETE ON withdrawal_addresses FOR EACH ROW EXECUTE FUNCTION withdrawal_address_guard();

CREATE FUNCTION withdrawal_address_add(p_session bytea, p_network uuid, p_address text, p_label text) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE u uuid := user_require(p_session, true); n networks; k text; v uuid;
BEGIN
  PERFORM pg_advisory_xact_lock(7400, hashtext(u::text));
  SELECT * INTO n FROM networks WHERE id = p_network;
  IF NOT FOUND THEN RAISE EXCEPTION 'NOT_FOUND'; END IF;
  k := CASE n.family WHEN 'EVM' THEN lower(p_address) ELSE p_address END;
  -- Sending to our own deposit address would only move coins in a circle, at the customer's expense.
  IF EXISTS (SELECT 1 FROM address_owners WHERE address_key = k) THEN RAISE EXCEPTION 'OWN_DEPOSIT_ADDRESS'; END IF;
  IF (SELECT count(*) FROM withdrawal_addresses WHERE user_id = u AND removed_at IS NULL) >= 20 THEN RAISE EXCEPTION 'LIMIT'; END IF;
  INSERT INTO withdrawal_addresses (user_id, network_id, address, address_key, label) VALUES (u, p_network, p_address, k, p_label)
    ON CONFLICT DO NOTHING RETURNING id INTO v;
  IF v IS NULL THEN RAISE EXCEPTION 'ALREADY_SAVED'; END IF;
  INSERT INTO email_outbox (recipient, subject, body, created_at, next_attempt_at)
    SELECT email, 'Withdrawal address added', 'The address ' || p_address || ' on ' || n.name || ' was added to your account. It can be used after 24 hours. If this was not you, remove it and change your password now.',
      clock_timestamp(), clock_timestamp() FROM users WHERE id = u;
  PERFORM audit_write('CUSTOMER', u, 'withdrawal_address.added', v::text, jsonb_build_object('address', p_address));
  RETURN v;
END $$;
CREATE FUNCTION withdrawal_address_remove(p_session bytea, p_address uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE u uuid := user_require(p_session, false);
BEGIN
  UPDATE withdrawal_addresses SET removed_at = clock_timestamp() WHERE id = p_address AND user_id = u AND removed_at IS NULL;
  IF NOT FOUND THEN RAISE EXCEPTION 'NOT_FOUND'; END IF;
  PERFORM audit_write('CUSTOMER', u, 'withdrawal_address.removed', p_address::text, '{}');
END $$;

-- ---------- withdrawals ----------
CREATE TABLE withdrawals (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users,
  asset_network_id uuid NOT NULL REFERENCES asset_networks,
  address_id uuid NOT NULL REFERENCES withdrawal_addresses,
  address text NOT NULL,
  amount numeric(78,0) NOT NULL CHECK (amount > 0 AND amount <> 'NaN'), -- taken from the balance
  fee numeric(78,0) NOT NULL CHECK (fee >= 0 AND fee <> 'NaN'),
  net numeric(78,0) NOT NULL CHECK (net > 0 AND net <> 'NaN'), -- received by the customer
  request_key text NOT NULL CHECK (length(request_key) BETWEEN 8 AND 64),
  hold_id uuid NOT NULL UNIQUE REFERENCES ledger_transactions,
  status text NOT NULL DEFAULT 'REQUESTED',
  round int NOT NULL DEFAULT 1, -- approvals from an earlier round never count
  risks text[] NOT NULL,
  approvals_needed int NOT NULL CHECK (approvals_needed IN (1, 2)),
  customer_message text,
  review_at timestamptz,
  reviewer uuid REFERENCES admin_users,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (user_id, request_key),
  CHECK (amount = fee + net), -- the fee comes out of the withdrawal; nothing is ever paid on top (I10)
  CHECK (status <> 'FROZEN' OR (customer_message IS NOT NULL AND review_at IS NOT NULL))
);
CREATE INDEX ON withdrawals (user_id, created_at DESC);
CREATE INDEX ON withdrawals (status);

CREATE TABLE withdrawal_transitions (a text NOT NULL, b text NOT NULL, PRIMARY KEY (a, b));
-- APPROVED to PROCESSING is absent on purpose: no signer exists yet (Phase 9).
INSERT INTO withdrawal_transitions VALUES
  ('REQUESTED', 'PENDING_REVIEW'), ('REQUESTED', 'FROZEN'), ('REQUESTED', 'CANCELLED'),
  ('PENDING_REVIEW', 'UNDER_REVIEW'), ('PENDING_REVIEW', 'FROZEN'), ('PENDING_REVIEW', 'CANCELLED'),
  ('UNDER_REVIEW', 'PENDING_REVIEW'), ('UNDER_REVIEW', 'APPROVED'), ('UNDER_REVIEW', 'REJECTED'), ('UNDER_REVIEW', 'FROZEN'), ('UNDER_REVIEW', 'CANCELLED'),
  ('APPROVED', 'PENDING_REVIEW'), ('APPROVED', 'FROZEN'),
  ('FROZEN', 'PENDING_REVIEW'), ('FROZEN', 'REJECTED');

CREATE FUNCTION withdrawal_guard() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE free text[] := '{status,round,customer_message,review_at,reviewer,risks,approvals_needed,updated_at}';
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'REQUESTED' OR NEW.round <> 1 THEN RAISE EXCEPTION 'withdrawals start as requested'; END IF;
    IF NOT EXISTS (SELECT 1 FROM ledger_transactions t JOIN ledger_entries e ON e.transaction_id = t.id JOIN ledger_accounts a ON a.id = e.account_id
                   WHERE t.id = NEW.hold_id AND t.kind = 'WITHDRAWAL_HOLD' AND e.amount = -NEW.amount AND a.user_id = NEW.user_id
                     AND a.asset_network_id = NEW.asset_network_id AND a.kind = 'CUSTOMER_WITHDRAWAL_HOLD') THEN
      RAISE EXCEPTION 'withdrawal is not backed by its hold';
    END IF;
    RETURN NEW;
  END IF;
  IF TG_OP = 'DELETE' OR (to_jsonb(NEW) - free) IS DISTINCT FROM (to_jsonb(OLD) - free) THEN RAISE EXCEPTION 'withdrawal terms are permanent'; END IF;
  IF NEW.status <> OLD.status AND NOT EXISTS (SELECT 1 FROM withdrawal_transitions WHERE a = OLD.status AND b = NEW.status) THEN
    RAISE EXCEPTION 'withdrawal cannot move from % to %', OLD.status, NEW.status;
  END IF;
  IF NEW.round < OLD.round OR NEW.approvals_needed < OLD.approvals_needed OR NOT NEW.risks @> OLD.risks THEN
    RAISE EXCEPTION 'withdrawal safeguards cannot be lowered';
  END IF;
  NEW.updated_at := clock_timestamp();
  RETURN NEW;
END $$;
CREATE TRIGGER withdrawal_guard BEFORE INSERT OR UPDATE OR DELETE ON withdrawals FOR EACH ROW EXECUTE FUNCTION withdrawal_guard();
CREATE TRIGGER no_truncate BEFORE TRUNCATE ON withdrawals FOR EACH STATEMENT EXECUTE FUNCTION append_only();

CREATE TABLE withdrawal_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  withdrawal_id uuid NOT NULL REFERENCES withdrawals,
  status text NOT NULL,
  actor_type text NOT NULL CHECK (actor_type IN ('CUSTOMER', 'ADMIN', 'SYSTEM')),
  actor_id uuid,
  note text, -- internal
  at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX ON withdrawal_events (withdrawal_id, id);
CREATE TABLE withdrawal_votes (
  withdrawal_id uuid NOT NULL REFERENCES withdrawals,
  round int NOT NULL,
  admin_id uuid NOT NULL REFERENCES admin_users,
  terms bytea NOT NULL,
  note text NOT NULL,
  at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (withdrawal_id, round, admin_id)
);
CREATE TABLE withdrawal_screenings (
  withdrawal_id uuid PRIMARY KEY REFERENCES withdrawals,
  provider text NOT NULL,
  flags text[] NOT NULL,
  at timestamptz NOT NULL DEFAULT clock_timestamp()
);
DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['withdrawal_events', 'withdrawal_votes', 'withdrawal_screenings'] LOOP
    EXECUTE format('CREATE TRIGGER append_only BEFORE UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION append_only()', t);
    EXECUTE format('CREATE TRIGGER no_truncate BEFORE TRUNCATE ON %I FOR EACH STATEMENT EXECUTE FUNCTION append_only()', t);
  END LOOP;
END $$;

-- A hold may be released only when its withdrawal has ended without sending anything, and then it must be.
CREATE FUNCTION withdrawal_hold_check() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE w withdrawals; r boolean;
BEGIN
  IF TG_TABLE_NAME = 'ledger_transactions' THEN
    IF to_jsonb(NEW)->>'kind' <> 'WITHDRAWAL_RELEASE' THEN RETURN NULL; END IF;
    SELECT * INTO w FROM withdrawals WHERE hold_id = (to_jsonb(NEW)->>'reverses_id')::uuid;
  ELSE
    SELECT * INTO w FROM withdrawals WHERE id = (to_jsonb(NEW)->>'id')::uuid;
  END IF;
  IF w.id IS NULL THEN RETURN NULL; END IF;
  r := EXISTS (SELECT 1 FROM ledger_transactions WHERE reverses_id = w.hold_id);
  IF r <> (w.status IN ('REJECTED', 'CANCELLED', 'FAILED')) THEN RAISE EXCEPTION 'hold does not match the withdrawal status %', w.status; END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER withdrawal_hold_check AFTER INSERT ON ledger_transactions DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION withdrawal_hold_check();
CREATE CONSTRAINT TRIGGER withdrawal_hold_check AFTER INSERT OR UPDATE ON withdrawals DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION withdrawal_hold_check();

-- An approved withdrawal must really have its approvals, whoever set the status.
CREATE FUNCTION withdrawal_terms(w withdrawals) RETURNS bytea LANGUAGE sql IMMUTABLE SET search_path = public, pg_temp AS $$
  SELECT sha256(convert_to(jsonb_build_array(w.id, w.user_id, w.asset_network_id, w.address, w.amount::text, w.fee::text, w.net::text, w.round)::text, 'UTF8'))
$$;
CREATE FUNCTION withdrawal_approval_count(w withdrawals) RETURNS int LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT count(*)::int FROM withdrawal_votes v WHERE v.withdrawal_id = w.id AND v.round = w.round AND v.terms = withdrawal_terms(w)
    AND admin_can(v.admin_id, 'withdrawals.approve')
$$;
CREATE FUNCTION withdrawal_approved_check() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE w withdrawals;
BEGIN
  SELECT * INTO w FROM withdrawals WHERE id = NEW.id;
  IF w.status = 'APPROVED' AND withdrawal_approval_count(w) < w.approvals_needed THEN RAISE EXCEPTION 'withdrawal lacks its approvals'; END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER withdrawal_approved_check AFTER UPDATE ON withdrawals DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW WHEN (NEW.status = 'APPROVED' AND OLD.status <> 'APPROVED') EXECUTE FUNCTION withdrawal_approved_check();

CREATE FUNCTION withdrawal_mail(w withdrawals, p_subject text, p_body text) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = public, pg_temp AS $$
  INSERT INTO email_outbox (recipient, subject, body, created_at, next_attempt_at)
    SELECT email, p_subject, p_body || E'\n\nWithdrawal reference: ' || w.id, clock_timestamp(), clock_timestamp() FROM users WHERE id = w.user_id
$$;
CREATE FUNCTION withdrawal_alert(w withdrawals, p_permission text, p_subject text) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = public, pg_temp AS $$
  INSERT INTO email_outbox (recipient, subject, body, created_at, next_attempt_at)
    SELECT a.email, p_subject, 'Withdrawal reference: ' || w.id || E'\nOpen the administrator site to review it.', clock_timestamp(), clock_timestamp()
    FROM admin_users a WHERE admin_can(a.id, p_permission)
$$;
CREATE FUNCTION withdrawal_move(w withdrawals, p_status text, p_type text, p_actor uuid, p_note text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  UPDATE withdrawals SET status = p_status WHERE id = w.id;
  INSERT INTO withdrawal_events (withdrawal_id, status, actor_type, actor_id, note) VALUES (w.id, p_status, p_type, p_actor, p_note);
  PERFORM audit_write(p_type, p_actor, 'withdrawal.' || lower(p_status), w.id::text, jsonb_build_object('note', p_note));
  IF p_status IN ('REJECTED', 'CANCELLED') THEN PERFORM ledger_release_hold(w.hold_id); END IF;
END $$;

-- Why this customer cannot withdraw this pair right now, or null. Checked when requesting and again when approving.
-- The country is deliberately absent: closing a country never traps the balances already there.
CREATE FUNCTION withdrawal_block_reason(p_user uuid, p_unit uuid) RETURNS text
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE a record;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM users WHERE id = p_user AND status = 'ACTIVE') THEN RETURN 'ACCOUNT'; END IF;
  IF NOT EXISTS (SELECT 1 FROM user_credentials WHERE user_id = p_user AND totp_enabled_at IS NOT NULL) THEN RETURN 'TWO_FACTOR'; END IF;
  SELECT n.withdrawals_enabled AND w.active AND s.active AS open INTO a FROM asset_networks n JOIN networks w ON w.id = n.network_id
    JOIN assets s ON s.id = n.asset_id WHERE n.id = p_unit;
  IF a.open IS NOT TRUE THEN RETURN 'ASSET'; END IF;
  IF EXISTS (SELECT 1 FROM user_security_holds WHERE user_id = p_user AND withdrawals_held_until > clock_timestamp()) THEN RETURN 'SECURITY_HOLD'; END IF;
  IF user_kyc_approved(p_user) IS NOT TRUE THEN RETURN 'IDENTITY'; END IF;
  RETURN NULL;
END $$;

CREATE FUNCTION withdrawal_request(p_session bytea, p_unit uuid, p_address uuid, p_amount numeric, p_key text) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE u uuid := user_require(p_session, true); n asset_networks; d withdrawal_addresses; w withdrawals; b text; v uuid := gen_random_uuid();
        h uuid; r text[] := '{}'; available numeric; spent numeric; t timestamptz := clock_timestamp();
BEGIN
  PERFORM pg_advisory_xact_lock(7401, hashtext(u::text)); -- one request at a time per customer
  SELECT * INTO w FROM withdrawals WHERE user_id = u AND request_key = p_key;
  IF FOUND THEN
    IF (w.asset_network_id, w.address_id, w.amount) IS DISTINCT FROM (p_unit, p_address, p_amount) THEN RAISE EXCEPTION 'KEY_REUSED'; END IF;
    RETURN w.id;
  END IF;
  b := withdrawal_block_reason(u, p_unit);
  IF b IS NOT NULL THEN RAISE EXCEPTION 'BLOCKED_%', b; END IF;
  SELECT * INTO n FROM asset_networks WHERE id = p_unit;
  SELECT * INTO d FROM withdrawal_addresses WHERE id = p_address AND user_id = u AND removed_at IS NULL AND network_id = n.network_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'ADDRESS_NOT_FOUND'; END IF;
  IF d.usable_at > t THEN RAISE EXCEPTION 'ADDRESS_TOO_NEW'; END IF;
  IF p_amount IS NULL OR p_amount = 'NaN' OR p_amount <= 0 OR p_amount <> trunc(p_amount) OR p_amount >= 1e78 THEN RAISE EXCEPTION 'INVALID_AMOUNT'; END IF;
  IF p_amount <= n.withdrawal_fee OR p_amount - n.withdrawal_fee < n.min_withdrawal THEN RAISE EXCEPTION 'BELOW_MINIMUM'; END IF;
  SELECT coalesce(sum(amount), 0) INTO spent FROM withdrawals WHERE user_id = u AND asset_network_id = p_unit
    AND created_at > t - interval '24 hours' AND status NOT IN ('REJECTED', 'CANCELLED', 'FAILED');
  IF spent + p_amount > n.daily_limit THEN RAISE EXCEPTION 'DAILY_LIMIT'; END IF;
  SELECT balance INTO available FROM ledger_accounts WHERE user_id = u AND asset_network_id = p_unit AND kind = 'CUSTOMER_AVAILABLE';
  IF available IS NULL OR available < p_amount THEN RAISE EXCEPTION 'INSUFFICIENT_BALANCE'; END IF;

  IF d.created_at > t - interval '7 days' THEN r := r || 'NEW_ADDRESS'::text; END IF;
  IF EXISTS (SELECT 1 FROM withdrawal_addresses x WHERE x.address_key = d.address_key AND x.user_id <> u) THEN r := r || 'ADDRESS_USED_BY_ANOTHER_CUSTOMER'::text; END IF;
  IF NOT EXISTS (SELECT 1 FROM withdrawals WHERE user_id = u AND status = 'COMPLETED') THEN r := r || 'FIRST_WITHDRAWAL'::text; END IF;
  IF p_amount * 10 >= available * 8 THEN r := r || 'MOST_OF_BALANCE'::text; END IF;
  IF EXISTS (SELECT 1 FROM deposits WHERE user_id = u AND asset_network_id = p_unit AND created_at > t - interval '24 hours') THEN r := r || 'RECENT_DEPOSIT'::text; END IF;
  IF EXISTS (SELECT 1 FROM deposits WHERE user_id = u AND status = 'UNDER_REVIEW') THEN r := r || 'DEPOSIT_UNDER_REVIEW'::text; END IF;
  IF EXISTS (SELECT 1 FROM user_security_holds WHERE user_id = u AND withdrawals_held_until > t - interval '7 days') THEN r := r || 'RECENT_SECURITY_CHANGE'::text; END IF;
  IF EXISTS (SELECT 1 FROM user_sessions x JOIN devices y ON y.id = x.device_id WHERE x.token_hash = p_session AND y.first_seen_at > t - interval '24 hours') THEN r := r || 'NEW_DEVICE'::text; END IF;

  h := ledger_hold_withdrawal('wd:' || v, u, p_unit, p_amount);
  INSERT INTO withdrawals (id, user_id, asset_network_id, address_id, address, amount, fee, net, request_key, hold_id, risks, approvals_needed)
    VALUES (v, u, p_unit, d.id, d.address, p_amount, n.withdrawal_fee, p_amount - n.withdrawal_fee, p_key, h, r,
            CASE WHEN n.high_value IS NULL OR p_amount >= n.high_value OR 'ADDRESS_USED_BY_ANOTHER_CUSTOMER' = ANY (r) THEN 2 ELSE 1 END)
    RETURNING * INTO w;
  INSERT INTO withdrawal_events (withdrawal_id, status, actor_type, actor_id) VALUES (v, 'REQUESTED', 'CUSTOMER', u);
  PERFORM audit_write('CUSTOMER', u, 'withdrawal.requested', v::text, jsonb_build_object('amount', p_amount::text, 'address', d.address));
  PERFORM withdrawal_mail(w, 'Withdrawal requested', 'We received your withdrawal request. The amount is reserved while our team reviews it. If this was not you, cancel it and change your password now.');
  PERFORM withdrawal_alert(w, 'withdrawals.approve', CASE WHEN w.approvals_needed = 2 THEN 'Withdrawal needs two approvals' ELSE 'New withdrawal request' END);
  RETURN v;
END $$;

-- Screening comes before review. A flag always requires two approvers.
CREATE FUNCTION withdrawal_screened(p_withdrawal uuid, p_provider text, p_flags text[]) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE w withdrawals;
BEGIN
  SELECT * INTO w FROM withdrawals WHERE id = p_withdrawal FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'NOT_FOUND'; END IF;
  INSERT INTO withdrawal_screenings (withdrawal_id, provider, flags) VALUES (p_withdrawal, p_provider, p_flags) ON CONFLICT DO NOTHING;
  IF NOT FOUND THEN RETURN; END IF;
  IF p_flags <> '{}' THEN
    UPDATE withdrawals SET risks = risks || 'SCREENING_FLAGGED'::text, approvals_needed = 2 WHERE id = w.id;
    PERFORM withdrawal_alert(w, 'withdrawals.freeze', 'Suspicious withdrawal: screening flag');
  END IF;
  IF w.status = 'REQUESTED' THEN PERFORM withdrawal_move(w, 'PENDING_REVIEW', 'SYSTEM', NULL, NULL); END IF;
END $$;

CREATE FUNCTION withdrawal_cancel(p_session bytea, p_withdrawal uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE u uuid := user_require(p_session, false); w withdrawals;
BEGIN
  SELECT * INTO w FROM withdrawals WHERE id = p_withdrawal AND user_id = u FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'NOT_FOUND'; END IF;
  IF w.status NOT IN ('REQUESTED', 'PENDING_REVIEW', 'UNDER_REVIEW') THEN RAISE EXCEPTION 'NOT_CANCELLABLE'; END IF;
  PERFORM withdrawal_move(w, 'CANCELLED', 'CUSTOMER', u, NULL);
  PERFORM withdrawal_mail(w, 'Withdrawal cancelled', 'Your withdrawal was cancelled and the full amount is available again.');
END $$;

-- ---------- administration ----------
INSERT INTO admin_role_permissions VALUES
  ('WITHDRAWAL_APPROVER', 'withdrawals.approve'), ('WITHDRAWAL_APPROVER', 'withdrawals.read'), ('WITHDRAWAL_APPROVER', 'withdrawals.freeze'),
  ('WITHDRAWAL_APPROVER', 'users.read'), ('COMPLIANCE', 'withdrawals.read'), ('COMPLIANCE', 'withdrawals.freeze'),
  ('SUPER_ADMIN', 'withdrawals.read'), ('SUPER_ADMIN', 'withdrawals.freeze'), ('FINANCE', 'withdrawals.read'),
  ('SUPPORT', 'withdrawals.read'), ('AUDITOR', 'withdrawals.read');
-- Those who decide on withdrawals may not also change the records those decisions rest on.
INSERT INTO admin_role_conflicts VALUES ('WITHDRAWAL_APPROVER', 'COMPLIANCE'), ('WITHDRAWAL_APPROVER', 'FINANCE');

CREATE FUNCTION withdrawal_take(p_session bytea, p_withdrawal uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE v uuid := admin_require(p_session, 'withdrawals.approve', false); w withdrawals;
BEGIN
  SELECT * INTO w FROM withdrawals WHERE id = p_withdrawal FOR UPDATE;
  IF w.status IS DISTINCT FROM 'PENDING_REVIEW' THEN RAISE EXCEPTION 'STALE'; END IF;
  UPDATE withdrawals SET reviewer = v WHERE id = w.id;
  PERFORM withdrawal_move(w, 'UNDER_REVIEW', 'ADMIN', v, NULL);
  PERFORM withdrawal_mail(w, 'Withdrawal under review', 'Our team has started reviewing your withdrawal.');
END $$;

CREATE FUNCTION withdrawal_approve(p_session bytea, p_withdrawal uuid, p_terms bytea, p_note text) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE v uuid := admin_require(p_session, 'withdrawals.approve', true); w withdrawals; b text;
BEGIN
  SELECT * INTO w FROM withdrawals WHERE id = p_withdrawal FOR UPDATE;
  IF w.status IS DISTINCT FROM 'UNDER_REVIEW' OR withdrawal_terms(w) IS DISTINCT FROM p_terms THEN RAISE EXCEPTION 'STALE'; END IF;
  IF length(trim(coalesce(p_note, ''))) < 10 THEN RAISE EXCEPTION 'INVALID_INPUT: note'; END IF;
  -- Nobody approves their own money, even through a separate customer account with the same email.
  IF EXISTS (SELECT 1 FROM users u JOIN admin_users a ON lower(a.email) = lower(u.email) WHERE u.id = w.user_id AND a.id = v) THEN RAISE EXCEPTION 'SELF_APPROVAL'; END IF;
  IF NOT EXISTS (SELECT 1 FROM withdrawal_screenings WHERE withdrawal_id = w.id) THEN RAISE EXCEPTION 'BLOCKED_SCREENING'; END IF;
  IF NOT EXISTS (SELECT 1 FROM withdrawal_addresses WHERE id = w.address_id AND removed_at IS NULL) THEN RAISE EXCEPTION 'BLOCKED_ADDRESS_REMOVED'; END IF;
  b := withdrawal_block_reason(w.user_id, w.asset_network_id);
  IF b IS NOT NULL THEN RAISE EXCEPTION 'BLOCKED_%', b; END IF;
  IF unit_backed(w.asset_network_id) IS NOT TRUE THEN RAISE EXCEPTION 'BLOCKED_UNBACKED'; END IF;
  INSERT INTO withdrawal_votes (withdrawal_id, round, admin_id, terms, note) VALUES (w.id, w.round, v, p_terms, p_note);
  INSERT INTO withdrawal_events (withdrawal_id, status, actor_type, actor_id, note) VALUES (w.id, 'UNDER_REVIEW', 'ADMIN', v, 'Approved: ' || p_note);
  PERFORM audit_write('ADMIN', v, 'withdrawal.vote', w.id::text, jsonb_build_object('note', p_note, 'round', w.round));
  IF withdrawal_approval_count(w) < w.approvals_needed THEN RETURN 'UNDER_REVIEW'; END IF;
  PERFORM withdrawal_move(w, 'APPROVED', 'ADMIN', v, NULL);
  PERFORM withdrawal_mail(w, 'Withdrawal approved', 'Your withdrawal was approved and is waiting to be sent.');
  RETURN 'APPROVED';
END $$;

CREATE FUNCTION withdrawal_reject(p_session bytea, p_withdrawal uuid, p_terms bytea, p_message text, p_note text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE v uuid := admin_require(p_session, 'withdrawals.approve', true); w withdrawals;
BEGIN
  IF length(trim(coalesce(p_message, ''))) < 10 OR length(trim(coalesce(p_note, ''))) < 10 THEN RAISE EXCEPTION 'INVALID_INPUT: reason'; END IF;
  SELECT * INTO w FROM withdrawals WHERE id = p_withdrawal FOR UPDATE;
  IF w.id IS NULL OR w.status NOT IN ('UNDER_REVIEW', 'FROZEN') OR withdrawal_terms(w) IS DISTINCT FROM p_terms THEN RAISE EXCEPTION 'STALE'; END IF;
  UPDATE withdrawals SET customer_message = p_message, review_at = NULL WHERE id = w.id AND status <> 'FROZEN';
  UPDATE withdrawals SET customer_message = p_message WHERE id = w.id AND status = 'FROZEN';
  PERFORM withdrawal_move(w, 'REJECTED', 'ADMIN', v, p_note);
  PERFORM withdrawal_mail(w, 'Withdrawal not approved', p_message || E'\n\nThe full amount is available in your balance again.');
END $$;

CREATE FUNCTION withdrawal_freeze(p_session bytea, p_withdrawal uuid, p_message text, p_note text, p_review timestamptz) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE v uuid := admin_require(p_session, 'withdrawals.freeze', true); w withdrawals;
BEGIN
  IF length(trim(coalesce(p_message, ''))) < 10 OR length(trim(coalesce(p_note, ''))) < 10 THEN RAISE EXCEPTION 'INVALID_INPUT: reason'; END IF;
  PERFORM check_review_date(p_review);
  SELECT * INTO w FROM withdrawals WHERE id = p_withdrawal FOR UPDATE;
  IF w.id IS NULL OR w.status NOT IN ('REQUESTED', 'PENDING_REVIEW', 'UNDER_REVIEW', 'APPROVED') THEN RAISE EXCEPTION 'STALE'; END IF;
  UPDATE withdrawals SET customer_message = p_message, review_at = p_review, round = round + 1 WHERE id = w.id;
  PERFORM withdrawal_move(w, 'FROZEN', 'ADMIN', v, p_note);
  PERFORM withdrawal_mail(w, 'Withdrawal on hold', p_message || E'\n\nThe amount stays reserved for you. We will review this by ' || to_char(p_review AT TIME ZONE 'UTC', 'YYYY-MM-DD') || ' (UTC).');
  PERFORM withdrawal_alert(w, 'withdrawals.read', 'A withdrawal was frozen');
END $$;

CREATE FUNCTION withdrawal_unfreeze(p_session bytea, p_withdrawal uuid, p_note text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE v uuid := admin_require(p_session, 'withdrawals.freeze', true); w withdrawals;
BEGIN
  IF length(trim(coalesce(p_note, ''))) < 10 THEN RAISE EXCEPTION 'INVALID_INPUT: note'; END IF;
  SELECT * INTO w FROM withdrawals WHERE id = p_withdrawal FOR UPDATE;
  IF w.status IS DISTINCT FROM 'FROZEN' THEN RAISE EXCEPTION 'STALE'; END IF;
  -- Whoever froze it cannot be the one who lets it continue.
  IF v = (SELECT actor_id FROM withdrawal_events WHERE withdrawal_id = w.id AND status = 'FROZEN' ORDER BY id DESC LIMIT 1) THEN RAISE EXCEPTION 'SELF_APPROVAL'; END IF;
  PERFORM withdrawal_move(w, 'PENDING_REVIEW', 'ADMIN', v, p_note);
  UPDATE withdrawals SET customer_message = NULL, review_at = NULL WHERE id = w.id;
  PERFORM withdrawal_mail(w, 'Withdrawal review resumed', 'The hold on your withdrawal was lifted and its review continues.');
END $$;

CREATE FUNCTION withdrawal_extend(p_session bytea, p_withdrawal uuid, p_note text, p_review timestamptz) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE v uuid := admin_require(p_session, 'withdrawals.freeze', true); w withdrawals;
BEGIN
  IF length(trim(coalesce(p_note, ''))) < 10 THEN RAISE EXCEPTION 'INVALID_INPUT: note'; END IF;
  PERFORM check_review_date(p_review);
  SELECT * INTO w FROM withdrawals WHERE id = p_withdrawal AND status = 'FROZEN' FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'STALE'; END IF;
  UPDATE withdrawals SET review_at = p_review WHERE id = w.id;
  INSERT INTO withdrawal_events (withdrawal_id, status, actor_type, actor_id, note) VALUES (w.id, 'REVIEW_EXTENDED', 'ADMIN', v, p_note);
  PERFORM audit_write('ADMIN', v, 'withdrawal.review_extended', w.id::text, jsonb_build_object('note', p_note));
  PERFORM withdrawal_mail(w, 'Withdrawal review extended', 'The review of your withdrawal now ends by ' || to_char(p_review AT TIME ZONE 'UTC', 'YYYY-MM-DD') || ' (UTC). The amount stays reserved for you.');
END $$;

INSERT INTO approval_kinds VALUES ('WITHDRAWAL_POLICY', 'assets.manage', 1);
ALTER FUNCTION approval_apply(approval_requests) RENAME TO approval_apply_deposits;
CREATE FUNCTION approval_apply(r approval_requests) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE p jsonb := r.payload;
BEGIN
  IF r.kind <> 'WITHDRAWAL_POLICY' THEN PERFORM approval_apply_deposits(r); RETURN; END IF;
  IF (p->>'highValue' ~ '^[0-9]{1,78}$' AND (coalesce(p->>'dailyLimit', '') = '' OR p->>'dailyLimit' ~ '^[0-9]{1,78}$')) IS NOT TRUE THEN
    RAISE EXCEPTION 'INVALID_INPUT: amount';
  END IF;
  UPDATE asset_networks SET high_value = (p->>'highValue')::numeric, daily_limit = nullif(p->>'dailyLimit', '')::numeric, version = version + 1
    WHERE id = (p->>'pairId')::uuid AND version = (p->>'version')::int;
  IF NOT FOUND THEN RAISE EXCEPTION 'STALE'; END IF;
END $$;

-- ---------- grants ----------
DO $$ DECLARE f regprocedure; BEGIN
  FOR f IN SELECT oid::regprocedure FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND prokind = 'f' LOOP
    EXECUTE format('REVOKE EXECUTE ON FUNCTION %s FROM PUBLIC', f);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION withdrawal_address_add(bytea, uuid, text, text), withdrawal_address_remove(bytea, uuid),
  withdrawal_request(bytea, uuid, uuid, numeric, text), withdrawal_cancel(bytea, uuid), withdrawal_block_reason(uuid, uuid) TO cp_web;
GRANT SELECT ON withdrawal_addresses TO cp_web;
GRANT SELECT (id, user_id, asset_network_id, address, amount, fee, net, status, customer_message, review_at, created_at, updated_at) ON withdrawals TO cp_web;
GRANT EXECUTE ON FUNCTION withdrawal_screened(uuid, text, text[]) TO cp_worker;
GRANT SELECT ON withdrawals, withdrawal_screenings TO cp_worker;
GRANT SELECT ON withdrawals, withdrawal_addresses, withdrawal_events, withdrawal_votes, withdrawal_screenings TO cp_admin;
GRANT EXECUTE ON FUNCTION withdrawal_take(bytea, uuid), withdrawal_approve(bytea, uuid, bytea, text),
  withdrawal_reject(bytea, uuid, bytea, text, text), withdrawal_freeze(bytea, uuid, text, text, timestamptz),
  withdrawal_unfreeze(bytea, uuid, text), withdrawal_extend(bytea, uuid, text, timestamptz),
  withdrawal_terms(withdrawals), withdrawal_block_reason(uuid, uuid) TO cp_admin;
