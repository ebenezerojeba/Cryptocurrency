-- Referrals. Rewards come only from a fund that the company set aside out of its own fee revenue, by two people:
-- never from customer deposits, and never more than the fund holds.

-- ---------- ledger ----------
INSERT INTO ledger_account_kinds VALUES ('REWARD_FUND', -1, false);
INSERT INTO ledger_flow_rules VALUES
  ('REWARD_FUNDING', 'FEE_REVENUE', 1), ('REWARD_FUNDING', 'REWARD_FUND', -1),
  ('REFERRAL_REWARD', 'REWARD_FUND', 1), ('REFERRAL_REWARD', 'CUSTOMER_AVAILABLE', -1);

-- As in 0010, except that setting money aside for rewards involves no customer either.
CREATE OR REPLACE FUNCTION ledger_check() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE v_id uuid; t ledger_transactions; o ledger_transactions;
BEGIN
  IF TG_TABLE_NAME = 'ledger_transactions' THEN v_id := (to_jsonb(NEW)->>'id')::uuid;
  ELSE v_id := (to_jsonb(NEW)->>'transaction_id')::uuid; END IF;
  SELECT * INTO t FROM ledger_transactions WHERE id = v_id;
  IF (SELECT count(*) FROM ledger_entries WHERE transaction_id = v_id) <> 2
     OR (SELECT sum(amount) FROM ledger_entries WHERE transaction_id = v_id) <> 0 THEN
    RAISE EXCEPTION 'ledger transaction is unbalanced';
  END IF;
  IF (SELECT count(DISTINCT a.asset_network_id) > 1 OR count(DISTINCT a.user_id) <> CASE WHEN t.kind IN ('NETWORK_FEE', 'REWARD_FUNDING') THEN 0 ELSE 1 END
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

-- ---------- codes and links ----------
CREATE TABLE referral_codes (
  user_id uuid PRIMARY KEY REFERENCES users,
  code text NOT NULL UNIQUE CHECK (code ~ '^[A-HJ-NP-Z2-9]{8}$'),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE TRIGGER append_only BEFORE UPDATE OR DELETE ON referral_codes FOR EACH ROW EXECUTE FUNCTION append_only();

CREATE TABLE referrals (
  referred_id uuid PRIMARY KEY REFERENCES users,
  referrer_id uuid NOT NULL REFERENCES users,
  ip text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  status text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'QUALIFIED', 'REWARDED', 'REJECTED', 'EXPIRED')),
  reason text CHECK (reason IN ('SAME_PERSON', 'SAME_PHONE', 'SAME_NETWORK', 'REFERRER_INELIGIBLE', 'REFERRED_INELIGIBLE', 'STAFF')),
  -- The terms fixed when it qualified: later changes to the programme do not alter a promise already made.
  asset_network_id uuid REFERENCES asset_networks,
  reward numeric(78,0) CHECK (reward > 0 AND reward <> 'NaN'),
  available_at timestamptz,
  decided_at timestamptz,
  transaction_id uuid UNIQUE REFERENCES ledger_transactions,
  CHECK (referred_id <> referrer_id),
  CHECK ((status = 'REJECTED') = (reason IS NOT NULL)),
  CHECK (status NOT IN ('QUALIFIED', 'REWARDED') OR (reward IS NOT NULL AND asset_network_id IS NOT NULL AND available_at IS NOT NULL)),
  CHECK ((status = 'REWARDED') = (transaction_id IS NOT NULL))
);
CREATE INDEX ON referrals (referrer_id, created_at DESC);
CREATE INDEX ON referrals (status);
-- Who referred whom, and when, never changes; a decided referral stays decided.
CREATE FUNCTION referral_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' OR NEW.referred_id <> OLD.referred_id OR NEW.referrer_id <> OLD.referrer_id OR NEW.ip <> OLD.ip
     OR NEW.created_at <> OLD.created_at OR OLD.status IN ('REWARDED', 'REJECTED', 'EXPIRED')
     OR (OLD.status = 'QUALIFIED' AND NEW.status NOT IN ('QUALIFIED', 'REWARDED', 'REJECTED'))
     OR (OLD.status = 'QUALIFIED' AND (NEW.reward IS DISTINCT FROM OLD.reward OR NEW.asset_network_id IS DISTINCT FROM OLD.asset_network_id)) THEN
    RAISE EXCEPTION 'referrals are permanent';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER referral_guard BEFORE UPDATE OR DELETE ON referrals FOR EACH ROW EXECUTE FUNCTION referral_guard();
CREATE TRIGGER no_truncate BEFORE TRUNCATE ON referrals FOR EACH STATEMENT EXECUTE FUNCTION append_only();

-- ---------- the programme: off until two people set it ----------
CREATE TABLE referral_programme (
  id int PRIMARY KEY CHECK (id = 1),
  active boolean NOT NULL,
  asset_network_id uuid REFERENCES asset_networks,
  reward numeric(78,0) CHECK (reward > 0 AND reward <> 'NaN'),
  min_deposit numeric(78,0) CHECK (min_deposit > 0 AND min_deposit <> 'NaN'),
  within_days int CHECK (within_days BETWEEN 1 AND 365),
  hold_days int CHECK (hold_days BETWEEN 0 AND 365),
  monthly_cap int CHECK (monthly_cap BETWEEN 1 AND 1000),
  request_id uuid NOT NULL REFERENCES approval_requests,
  CHECK (NOT active OR (asset_network_id IS NOT NULL AND reward IS NOT NULL AND min_deposit IS NOT NULL
    AND within_days IS NOT NULL AND hold_days IS NOT NULL AND monthly_cap IS NOT NULL))
);

INSERT INTO admin_role_permissions VALUES
  ('SUPER_ADMIN', 'rewards.manage'), ('FINANCE', 'rewards.manage'),
  ('SUPER_ADMIN', 'referrals.read'), ('FINANCE', 'referrals.read'), ('COMPLIANCE', 'referrals.read'), ('AUDITOR', 'referrals.read');
INSERT INTO approval_kinds VALUES ('REFERRAL_PROGRAMME', 'rewards.manage', 1), ('REWARD_FUNDING', 'rewards.manage', 1);
INSERT INTO notification_topics VALUES ('Referral reward credited', 'ACCOUNT', false);

ALTER FUNCTION approval_apply(approval_requests) RENAME TO approval_apply_transparency;
CREATE FUNCTION approval_apply(r approval_requests) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE p jsonb := r.payload; u uuid; amt numeric;
BEGIN
  IF r.kind = 'REWARD_FUNDING' THEN
    -- Company fee revenue set aside for rewards. The ledger refuses more than the fee revenue holds.
    u := (p->>'pairId')::uuid;
    IF coalesce(p->>'amount', '') !~ '^[1-9][0-9]{0,70}$' THEN RAISE EXCEPTION 'INVALID_INPUT: amount'; END IF;
    amt := (p->>'amount')::numeric;
    IF u IS NULL OR NOT EXISTS (SELECT 1 FROM asset_networks WHERE id = u) THEN RAISE EXCEPTION 'INVALID_INPUT: pair'; END IF;
    PERFORM ledger_post('reward-funding:' || r.id, 'REWARD_FUNDING', ledger_account('FEE_REVENUE', u, NULL),
      ledger_account('REWARD_FUND', u, NULL), amt, NULL, NULL);
  ELSIF r.kind = 'REFERRAL_PROGRAMME' THEN
    IF jsonb_typeof(p->'active') IS DISTINCT FROM 'boolean' THEN RAISE EXCEPTION 'INVALID_INPUT: active'; END IF;
    -- Amounts are whole numbers of the asset's smallest unit, written out: nothing is rounded.
    IF (p->>'active')::boolean AND (coalesce(p->>'reward', '') !~ '^[1-9][0-9]{0,70}$' OR coalesce(p->>'minDeposit', '') !~ '^[1-9][0-9]{0,70}$') THEN
      RAISE EXCEPTION 'INVALID_INPUT: amount';
    END IF;
    IF (p->>'active')::boolean AND NOT EXISTS (SELECT 1 FROM asset_networks n JOIN assets a ON a.id = n.asset_id
        JOIN networks w ON w.id = n.network_id WHERE n.id = (p->>'pairId')::uuid AND a.active AND w.active) THEN
      RAISE EXCEPTION 'INVALID_INPUT: pair';
    END IF;
    INSERT INTO referral_programme VALUES (1, (p->>'active')::boolean,
      CASE WHEN (p->>'active')::boolean THEN (p->>'pairId')::uuid END,
      CASE WHEN (p->>'active')::boolean THEN (p->>'reward')::numeric END,
      CASE WHEN (p->>'active')::boolean THEN (p->>'minDeposit')::numeric END,
      CASE WHEN (p->>'active')::boolean THEN (p->>'withinDays')::int END,
      CASE WHEN (p->>'active')::boolean THEN (p->>'holdDays')::int END,
      CASE WHEN (p->>'active')::boolean THEN (p->>'monthlyCap')::int END, r.id)
    ON CONFLICT (id) DO UPDATE SET active = excluded.active, asset_network_id = excluded.asset_network_id, reward = excluded.reward,
      min_deposit = excluded.min_deposit, within_days = excluded.within_days, hold_days = excluded.hold_days,
      monthly_cap = excluded.monthly_cap, request_id = excluded.request_id;
  ELSE
    PERFORM approval_apply_transparency(r);
  END IF;
END $$;

-- ---------- the customer's side ----------
-- The customer's own code, made on first use. 32 letters and digits without look-alikes, 8 long.
CREATE FUNCTION referral_code(p_session bytea) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE u uuid := user_require(p_session, false); c text; alphabet text := 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; b bytea;
BEGIN
  SELECT code INTO c FROM referral_codes WHERE user_id = u;
  IF FOUND THEN RETURN c; END IF;
  LOOP
    b := decode(replace(gen_random_uuid()::text, '-', ''), 'hex');
    SELECT string_agg(substr(alphabet, get_byte(b, i) % 32 + 1, 1), '') INTO c FROM generate_series(0, 7) i;
    BEGIN
      INSERT INTO referral_codes (user_id, code) VALUES (u, c);
      RETURN c;
    EXCEPTION WHEN unique_violation THEN
      SELECT code INTO c FROM referral_codes WHERE user_id = u; -- made by a parallel call
      IF FOUND THEN RETURN c; END IF;
    END;
  END LOOP;
END $$;

-- Called once, as the account is created. An unknown code is ignored: registration never fails because of it.
CREATE FUNCTION referral_attach(p_user uuid, p_code text, p_ip text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE r uuid;
BEGIN
  SELECT c.user_id INTO r FROM referral_codes c JOIN users x ON x.id = c.user_id
    WHERE c.code = upper(trim(coalesce(p_code, ''))) AND x.status = 'ACTIVE';
  IF r IS NULL OR r = p_user OR EXISTS (SELECT 1 FROM referrals WHERE referred_id = p_user)
     OR (SELECT created_at FROM users WHERE id = p_user) < clock_timestamp() - interval '1 hour' THEN
    RETURN false;
  END IF;
  INSERT INTO referrals (referred_id, referrer_id, ip) VALUES (p_user, r, coalesce(p_ip, ''));
  PERFORM audit_write('CUSTOMER', p_user, 'referral.attached', r::text, '{}');
  RETURN true;
END $$;

-- What a referrer may see: their invitations by date and outcome, never who was invited.
CREATE FUNCTION referrals_mine(p_session bytea)
RETURNS TABLE (created_at timestamptz, status text, reason text, symbol text, decimals int, reward numeric, available_at timestamptz, decided_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT f.created_at, f.status, f.reason, a.symbol, n.decimals, f.reward, f.available_at, f.decided_at
  FROM referrals f LEFT JOIN asset_networks n ON n.id = f.asset_network_id LEFT JOIN assets a ON a.id = n.asset_id
  WHERE f.referrer_id = user_require(p_session, false) ORDER BY f.created_at DESC LIMIT 200
$$;

-- ---------- deciding and paying ----------
-- Signs that two accounts are one person or one household acting alone.
CREATE FUNCTION referral_suspicion(p_referrer uuid, p_referred uuid, p_ip text) RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT CASE
    WHEN (SELECT (first_name, last_name, date_of_birth) FROM user_profiles WHERE user_id = p_referrer)
       = (SELECT (first_name, last_name, date_of_birth) FROM user_profiles WHERE user_id = p_referred) THEN 'SAME_PERSON'
    WHEN (SELECT phone FROM user_profiles WHERE user_id = p_referrer) = (SELECT phone FROM user_profiles WHERE user_id = p_referred) THEN 'SAME_PHONE'
    WHEN p_ip <> '' AND EXISTS (SELECT 1 FROM consents WHERE user_id = p_referrer AND ip = p_ip) THEN 'SAME_NETWORK'
  END
$$;

-- The worker's job. Locks: 7900, rows, then the ledger (7001) and the audit log (7002).
CREATE FUNCTION referrals_process() RETURNS int LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE g referral_programme; f referrals; why text; n int := 0; tx uuid; t timestamptz := clock_timestamp(); fund uuid;
BEGIN
  PERFORM pg_advisory_xact_lock(7900);
  SELECT * INTO g FROM referral_programme WHERE id = 1;
  -- Waiting ones: expired, rejected, or qualified under the terms in force now.
  FOR f IN SELECT * FROM referrals WHERE status = 'PENDING' ORDER BY created_at FOR UPDATE LOOP
    IF g.active IS NOT TRUE THEN CONTINUE; END IF;
    IF f.created_at < t - make_interval(days => g.within_days) THEN
      UPDATE referrals SET status = 'EXPIRED', decided_at = t WHERE referred_id = f.referred_id;
      CONTINUE;
    END IF;
    IF NOT user_kyc_approved(f.referred_id) OR coalesce((SELECT sum(d.amount) FROM deposits d WHERE d.user_id = f.referred_id
         AND d.asset_network_id = g.asset_network_id AND d.status = 'CREDITED' AND d.created_at >= f.created_at), 0) < g.min_deposit THEN
      CONTINUE;
    END IF;
    why := referral_suspicion(f.referrer_id, f.referred_id, f.ip);
    IF why IS NOT NULL THEN
      UPDATE referrals SET status = 'REJECTED', reason = why, decided_at = t WHERE referred_id = f.referred_id;
    ELSE
      UPDATE referrals SET status = 'QUALIFIED', asset_network_id = g.asset_network_id, reward = g.reward,
        available_at = t + make_interval(days => g.hold_days) WHERE referred_id = f.referred_id;
    END IF;
    PERFORM audit_write('SYSTEM', NULL, 'referral.' || CASE WHEN why IS NULL THEN 'qualified' ELSE 'rejected' END, f.referred_id::text,
      jsonb_build_object('reason', why));
    n := n + 1;
  END LOOP;
  -- Qualified and past the hold: checked again, then paid from the fund, within the monthly cap.
  FOR f IN SELECT * FROM referrals WHERE status = 'QUALIFIED' AND available_at <= t ORDER BY available_at FOR UPDATE LOOP
    why := CASE
      WHEN (SELECT status FROM users WHERE id = f.referred_id) <> 'ACTIVE' OR NOT user_kyc_approved(f.referred_id) THEN 'REFERRED_INELIGIBLE'
      WHEN (SELECT status FROM users WHERE id = f.referrer_id) <> 'ACTIVE' OR NOT user_kyc_approved(f.referrer_id) THEN 'REFERRER_INELIGIBLE'
      ELSE referral_suspicion(f.referrer_id, f.referred_id, f.ip) END;
    IF why IS NOT NULL THEN
      UPDATE referrals SET status = 'REJECTED', reason = why, decided_at = t WHERE referred_id = f.referred_id;
      PERFORM audit_write('SYSTEM', NULL, 'referral.rejected', f.referred_id::text, jsonb_build_object('reason', why));
      n := n + 1;
      CONTINUE;
    END IF;
    IF g.active IS TRUE AND (SELECT count(*) FROM referrals WHERE referrer_id = f.referrer_id AND status = 'REWARDED'
        AND decided_at > t - interval '30 days') >= g.monthly_cap THEN
      CONTINUE; -- paid later, when the cap allows
    END IF;
    fund := ledger_account('REWARD_FUND', f.asset_network_id, NULL);
    IF (SELECT balance FROM ledger_accounts WHERE id = fund) < f.reward THEN
      INSERT INTO email_outbox (recipient, subject, body, created_at, next_attempt_at)
        SELECT a.email, 'Reward fund is empty', 'A qualified referral is waiting for its reward, and the reward fund does not hold enough. Add to it under Referrals.', t, t
        FROM admin_users a WHERE admin_can(a.id, 'rewards.manage')
          AND NOT EXISTS (SELECT 1 FROM email_outbox m WHERE m.recipient = a.email AND m.subject = 'Reward fund is empty' AND m.created_at > t - interval '1 day');
      CONTINUE;
    END IF;
    tx := ledger_post('referral:' || f.referred_id, 'REFERRAL_REWARD', fund,
      ledger_account('CUSTOMER_AVAILABLE', f.asset_network_id, f.referrer_id), f.reward, NULL, NULL);
    UPDATE referrals SET status = 'REWARDED', transaction_id = tx, decided_at = t WHERE referred_id = f.referred_id;
    PERFORM mail_user(f.referrer_id, 'Referral reward credited', 'A reward for a customer you invited has been added to your available balance. See Referrals in your account.');
    PERFORM audit_write('SYSTEM', NULL, 'referral.rewarded', f.referred_id::text, jsonb_build_object('transaction', tx));
    n := n + 1;
  END LOOP;
  RETURN n;
END $$;

-- Staff may stop a referral that looks wrong, before it is paid.
CREATE FUNCTION referral_reject(p_session bytea, p_referred uuid, p_note text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE a uuid := admin_require(p_session, 'rewards.manage', true);
BEGIN
  IF length(trim(coalesce(p_note, ''))) < 10 THEN RAISE EXCEPTION 'INVALID_INPUT: note'; END IF;
  PERFORM pg_advisory_xact_lock(7900);
  UPDATE referrals SET status = 'REJECTED', reason = 'STAFF', decided_at = clock_timestamp()
    WHERE referred_id = p_referred AND status IN ('PENDING', 'QUALIFIED');
  IF NOT FOUND THEN RAISE EXCEPTION 'NOT_FOUND'; END IF;
  PERFORM audit_write('ADMIN', a, 'referral.rejected', p_referred::text, jsonb_build_object('reason', 'STAFF', 'note', trim(p_note)));
END $$;

-- ---------- grants ----------
DO $$ DECLARE f regprocedure; BEGIN
  FOR f IN SELECT oid::regprocedure FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND prokind = 'f' LOOP
    EXECUTE format('REVOKE EXECUTE ON FUNCTION %s FROM PUBLIC', f);
  END LOOP;
END $$;
GRANT SELECT ON referral_programme TO cp_web, cp_admin;
GRANT SELECT ON referrals, referral_codes TO cp_admin;
GRANT EXECUTE ON FUNCTION referral_code(bytea), referrals_mine(bytea), referral_attach(uuid, text, text) TO cp_web;
GRANT EXECUTE ON FUNCTION referrals_process() TO cp_worker;
GRANT EXECUTE ON FUNCTION referral_reject(bytea, uuid, text) TO cp_admin;
