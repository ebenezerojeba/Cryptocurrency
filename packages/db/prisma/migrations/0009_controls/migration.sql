-- Withdrawal Control Center: global, emergency, asset, network, pair, country and customer controls.

CREATE TABLE withdrawal_pauses (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  scope text NOT NULL CHECK (scope IN ('EMERGENCY', 'GLOBAL', 'ASSET', 'NETWORK', 'PAIR', 'JURISDICTION', 'USER')),
  target text NOT NULL, -- empty for EMERGENCY and GLOBAL
  category text NOT NULL CHECK (category IN ('SECURITY', 'COMPLIANCE', 'LEGAL', 'TECHNICAL')),
  customer_message text NOT NULL CHECK (length(trim(customer_message)) >= 10),
  reason text NOT NULL CHECK (length(trim(reason)) >= 10), -- internal
  review_at timestamptz NOT NULL,
  started_by uuid NOT NULL REFERENCES admin_users,
  started_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  ended_at timestamptz,
  end_request uuid REFERENCES approval_requests,
  CHECK ((scope IN ('EMERGENCY', 'GLOBAL')) = (target = '')),
  CHECK ((ended_at IS NULL) = (end_request IS NULL)) -- a pause ends only through an approval
);
CREATE UNIQUE INDEX withdrawal_pauses_open ON withdrawal_pauses (scope, target) WHERE ended_at IS NULL;

CREATE FUNCTION withdrawal_pause_guard() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF TG_OP = 'DELETE' OR OLD.ended_at IS NOT NULL
     OR (to_jsonb(NEW) - '{review_at,ended_at,end_request}'::text[]) IS DISTINCT FROM (to_jsonb(OLD) - '{review_at,ended_at,end_request}'::text[]) THEN
    RAISE EXCEPTION 'pause records are permanent';
  END IF;
  IF NEW.end_request IS NOT NULL AND NOT EXISTS (
       SELECT 1 FROM approval_requests r WHERE r.id = NEW.end_request AND r.status = 'EXECUTED'
         AND r.kind = CASE WHEN NEW.scope IN ('EMERGENCY', 'GLOBAL') THEN 'WITHDRAWALS_RESUME_ALL' ELSE 'WITHDRAWALS_RESUME' END
         AND r.payload->>'pauseId' = NEW.id::text) THEN
    RAISE EXCEPTION 'a pause ends only through its approval';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER withdrawal_pause_guard BEFORE UPDATE OR DELETE ON withdrawal_pauses FOR EACH ROW EXECUTE FUNCTION withdrawal_pause_guard();
CREATE TRIGGER no_truncate BEFORE TRUNCATE ON withdrawal_pauses FOR EACH STATEMENT EXECUTE FUNCTION append_only();

-- One lock for everything: checks hold it shared, changes hold it exclusively. Once a pause commits,
-- every later check sees it, and no earlier check is still in progress.
CREATE FUNCTION withdrawal_gate(p_exclusive boolean) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  IF p_exclusive THEN PERFORM pg_advisory_xact_lock(7500); ELSE PERFORM pg_advisory_xact_lock_shared(7500); END IF;
END $$;

CREATE FUNCTION withdrawal_pauses_for(p_user uuid, p_unit uuid) RETURNS SETOF withdrawal_pauses
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT p.* FROM withdrawal_pauses p WHERE p.ended_at IS NULL AND (
       p.scope IN ('EMERGENCY', 'GLOBAL')
    OR (p.scope = 'PAIR' AND p.target = p_unit::text)
    OR (p.scope = 'ASSET' AND p.target = (SELECT asset_id::text FROM asset_networks WHERE id = p_unit))
    OR (p.scope = 'NETWORK' AND p.target = (SELECT network_id::text FROM asset_networks WHERE id = p_unit))
    OR (p.scope = 'USER' AND p.target = p_user::text)
    OR (p.scope = 'JURISDICTION' AND p.target = (SELECT country FROM user_profiles WHERE user_id = p_user)))
  ORDER BY array_position(ARRAY['EMERGENCY', 'GLOBAL', 'ASSET', 'NETWORK', 'PAIR', 'JURISDICTION', 'USER'], p.scope)
$$;

-- Every place that asks "may this customer withdraw this now?" goes through here.
ALTER FUNCTION withdrawal_block_reason(uuid, uuid) RENAME TO withdrawal_block_reason_core;
CREATE FUNCTION withdrawal_block_reason(p_user uuid, p_unit uuid) RETURNS text
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM withdrawal_pauses_for(p_user, p_unit)) THEN RETURN 'PAUSED'; END IF;
  RETURN withdrawal_block_reason_core(p_user, p_unit);
END $$;

-- The gate is taken before any row lock, so a pause and an approval can never wait for each other.
ALTER FUNCTION withdrawal_request(bytea, uuid, uuid, numeric, text) RENAME TO withdrawal_request_core;
CREATE FUNCTION withdrawal_request(p_session bytea, p_unit uuid, p_address uuid, p_amount numeric, p_key text) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  PERFORM withdrawal_gate(false);
  RETURN withdrawal_request_core(p_session, p_unit, p_address, p_amount, p_key);
END $$;
ALTER FUNCTION withdrawal_approve(bytea, uuid, bytea, text) RENAME TO withdrawal_approve_core;
CREATE FUNCTION withdrawal_approve(p_session bytea, p_withdrawal uuid, p_terms bytea, p_note text) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  PERFORM withdrawal_gate(false);
  RETURN withdrawal_approve_core(p_session, p_withdrawal, p_terms, p_note);
END $$;

-- Last line of defense: no new request and no step toward sending while paused, whoever writes it.
CREATE FUNCTION withdrawal_pause_check() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND (NEW.status = OLD.status OR NEW.status NOT IN ('APPROVED', 'PROCESSING')) THEN RETURN NEW; END IF;
  PERFORM withdrawal_gate(false);
  IF EXISTS (SELECT 1 FROM withdrawal_pauses_for(NEW.user_id, NEW.asset_network_id)) THEN RAISE EXCEPTION 'withdrawals are paused'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER withdrawal_pause_check BEFORE INSERT OR UPDATE ON withdrawals FOR EACH ROW EXECUTE FUNCTION withdrawal_pause_check();

-- ---------- pausing: immediate, one person ----------
INSERT INTO admin_role_permissions VALUES
  ('SUPER_ADMIN', 'controls.read'), ('COMPLIANCE', 'controls.read'), ('WITHDRAWAL_APPROVER', 'controls.read'),
  ('TREASURY', 'controls.read'), ('AUDITOR', 'controls.read'), ('SUPPORT', 'controls.read'), ('FINANCE', 'controls.read'),
  ('SUPER_ADMIN', 'controls.pause'), ('COMPLIANCE', 'controls.pause'), ('SUPER_ADMIN', 'controls.global');

CREATE FUNCTION withdrawals_pause(p_session bytea, p_scope text, p_target text, p_category text, p_message text, p_reason text, p_review timestamptz)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE a uuid := admin_require(p_session, CASE WHEN p_scope IN ('EMERGENCY', 'GLOBAL') THEN 'controls.global' ELSE 'controls.pause' END, true);
        v uuid; w withdrawals; t text := coalesce(p_target, '');
BEGIN
  PERFORM check_review_date(p_review);
  IF p_scope NOT IN ('EMERGENCY', 'GLOBAL') AND NOT (CASE p_scope
       WHEN 'ASSET' THEN EXISTS (SELECT 1 FROM assets WHERE id::text = t)
       WHEN 'NETWORK' THEN EXISTS (SELECT 1 FROM networks WHERE id::text = t)
       WHEN 'PAIR' THEN EXISTS (SELECT 1 FROM asset_networks WHERE id::text = t)
       WHEN 'JURISDICTION' THEN EXISTS (SELECT 1 FROM jurisdictions WHERE code = t)
       WHEN 'USER' THEN EXISTS (SELECT 1 FROM users WHERE id::text = t) ELSE false END) THEN
    RAISE EXCEPTION 'NOT_FOUND';
  END IF;
  PERFORM withdrawal_gate(true);
  -- Lock every open request first, and only then the audit chain: the same order as cancelling and reviewing.
  -- The other order could deadlock, and PostgreSQL might abort the emergency stop to resolve it.
  PERFORM 1 FROM withdrawals WHERE status IN ('REQUESTED', 'PENDING_REVIEW', 'UNDER_REVIEW', 'APPROVED') ORDER BY id FOR UPDATE;
  INSERT INTO withdrawal_pauses (scope, target, category, customer_message, reason, review_at, started_by)
    VALUES (p_scope, t, p_category, p_message, p_reason, p_review, a) ON CONFLICT DO NOTHING RETURNING id INTO v;
  IF v IS NULL THEN RAISE EXCEPTION 'ALREADY_PAUSED'; END IF;
  PERFORM audit_write('ADMIN', a, 'withdrawals.paused', v::text, jsonb_build_object('scope', p_scope, 'target', t, 'reason', p_reason));
  -- Nothing stays approved, and no vote survives. Money stays reserved; customers may still cancel.
  FOR w IN SELECT x.* FROM withdrawals x WHERE x.status IN ('REQUESTED', 'PENDING_REVIEW', 'UNDER_REVIEW', 'APPROVED')
             AND EXISTS (SELECT 1 FROM withdrawal_pauses_for(x.user_id, x.asset_network_id) p WHERE p.id = v) ORDER BY x.id FOR UPDATE LOOP
    UPDATE withdrawals SET round = round + 1 WHERE id = w.id;
    IF w.status IN ('UNDER_REVIEW', 'APPROVED') THEN PERFORM withdrawal_move(w, 'PENDING_REVIEW', 'SYSTEM', NULL, 'Withdrawals were paused: earlier approvals are void'); END IF;
    PERFORM withdrawal_mail(w, 'Withdrawals are paused', p_message || E'\n\nYour request and your balance are safe. The amount stays reserved for you, and you can still cancel. We will review the pause by '
      || to_char(p_review AT TIME ZONE 'UTC', 'YYYY-MM-DD') || ' (UTC).');
  END LOOP;
  INSERT INTO email_outbox (recipient, subject, body, created_at, next_attempt_at)
    SELECT x.email, CASE p_scope WHEN 'EMERGENCY' THEN 'EMERGENCY: all withdrawals stopped' ELSE 'Withdrawals paused: ' || lower(p_scope) END,
      p_reason, clock_timestamp(), clock_timestamp() FROM admin_users x WHERE admin_can(x.id, 'controls.read');
  RETURN v;
END $$;

CREATE FUNCTION withdrawals_pause_extend(p_session bytea, p_pause uuid, p_reason text, p_review timestamptz) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE a uuid := admin_require(p_session, 'controls.pause', true); p withdrawal_pauses;
BEGIN
  IF length(trim(coalesce(p_reason, ''))) < 10 THEN RAISE EXCEPTION 'INVALID_INPUT: reason'; END IF;
  PERFORM check_review_date(p_review);
  SELECT * INTO p FROM withdrawal_pauses WHERE id = p_pause AND ended_at IS NULL FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'NOT_FOUND'; END IF;
  -- Nobody keeps their own pause going alone: someone else has to look at it.
  IF p.started_by = a THEN RAISE EXCEPTION 'SELF_APPROVAL'; END IF;
  IF p.scope IN ('EMERGENCY', 'GLOBAL') THEN PERFORM admin_require(p_session, 'controls.global', true); END IF;
  UPDATE withdrawal_pauses SET review_at = p_review WHERE id = p_pause;
  PERFORM audit_write('ADMIN', a, 'withdrawals.pause_extended', p_pause::text, jsonb_build_object('reason', p_reason, 'review_at', p_review));
END $$;

-- ---------- resuming: two people ----------
INSERT INTO approval_kinds VALUES ('WITHDRAWALS_RESUME', 'controls.pause', 1), ('WITHDRAWALS_RESUME_ALL', 'controls.global', 1);
ALTER FUNCTION approval_apply(approval_requests) RENAME TO approval_apply_withdrawals;
CREATE FUNCTION approval_apply(r approval_requests) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE p withdrawal_pauses; w withdrawals;
BEGIN
  IF r.kind NOT IN ('WITHDRAWALS_RESUME', 'WITHDRAWALS_RESUME_ALL') THEN PERFORM approval_apply_withdrawals(r); RETURN; END IF;
  PERFORM withdrawal_gate(true);
  SELECT * INTO p FROM withdrawal_pauses WHERE id::text = r.payload->>'pauseId' AND ended_at IS NULL FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'STALE'; END IF;
  IF (p.scope IN ('EMERGENCY', 'GLOBAL')) <> (r.kind = 'WITHDRAWALS_RESUME_ALL') THEN RAISE EXCEPTION 'INVALID_INPUT: scope'; END IF;
  UPDATE withdrawal_pauses SET ended_at = clock_timestamp(), end_request = r.id WHERE id = p.id;
  -- Requests do not continue where they were. Each is checked and approved afresh (nothing was left approved).
  FOR w IN SELECT x.* FROM withdrawals x WHERE x.status IN ('REQUESTED', 'PENDING_REVIEW')
             AND (p.scope IN ('EMERGENCY', 'GLOBAL') OR (p.scope = 'PAIR' AND x.asset_network_id::text = p.target) OR (p.scope = 'USER' AND x.user_id::text = p.target)
               OR (p.scope = 'ASSET' AND EXISTS (SELECT 1 FROM asset_networks n WHERE n.id = x.asset_network_id AND n.asset_id::text = p.target))
               OR (p.scope = 'NETWORK' AND EXISTS (SELECT 1 FROM asset_networks n WHERE n.id = x.asset_network_id AND n.network_id::text = p.target))
               OR (p.scope = 'JURISDICTION' AND EXISTS (SELECT 1 FROM user_profiles f WHERE f.user_id = x.user_id AND f.country = p.target)))
             AND NOT EXISTS (SELECT 1 FROM withdrawal_pauses_for(x.user_id, x.asset_network_id)) LOOP
    PERFORM withdrawal_mail(w, 'Withdrawals have resumed', 'The pause has ended and your request is being reviewed again.');
  END LOOP;
END $$;

-- ---------- lock order ----------
-- Everywhere: the gate (7500), then rows, then the ledger (7001), then the audit chain (7002), always last.
-- Two earlier functions wrote to the audit chain first, and could deadlock with requests, deposits,
-- identity results and administrator changes. PostgreSQL would then abort one of the two.
CREATE OR REPLACE FUNCTION withdrawal_move(w withdrawals, p_status text, p_type text, p_actor uuid, p_note text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  UPDATE withdrawals SET status = p_status WHERE id = w.id;
  INSERT INTO withdrawal_events (withdrawal_id, status, actor_type, actor_id, note) VALUES (w.id, p_status, p_type, p_actor, p_note);
  IF p_status IN ('REJECTED', 'CANCELLED') THEN PERFORM ledger_release_hold(w.hold_id); END IF;
  PERFORM audit_write(p_type, p_actor, 'withdrawal.' || lower(p_status), w.id::text, jsonb_build_object('note', p_note));
END $$;

ALTER FUNCTION approval_vote(bytea, uuid, boolean, text) RENAME TO approval_vote_core;
CREATE OR REPLACE FUNCTION approval_vote_core(p_session bytea, p_request uuid, p_approve boolean, p_note text) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE r approval_requests; k approval_kinds; v uuid; v_result text;
BEGIN
  SELECT * INTO r FROM approval_requests WHERE id = p_request FOR UPDATE;
  IF NOT FOUND THEN PERFORM admin_require(p_session, NULL, true); RAISE EXCEPTION 'NOT_FOUND'; END IF;
  SELECT * INTO k FROM approval_kinds WHERE kind = r.kind;
  v := admin_require(p_session, k.permission, true);
  IF v = r.requested_by THEN RAISE EXCEPTION 'SELF_APPROVAL'; END IF;
  IF v::text = r.payload->>'adminId' THEN RAISE EXCEPTION 'SELF_APPROVAL'; END IF;
  IF r.status <> 'PENDING' OR r.expires_at <= clock_timestamp() THEN RAISE EXCEPTION 'NOT_PENDING'; END IF;
  IF p_approve IS NULL THEN RAISE EXCEPTION 'INVALID_INPUT: approve'; END IF;
  INSERT INTO approval_votes (request_id, admin_id, approve, note) VALUES (p_request, v, p_approve, p_note);
  IF NOT p_approve THEN
    UPDATE approval_requests SET status = 'REJECTED' WHERE id = p_request;
    v_result := 'REJECTED';
  ELSE
    -- Everyone counted must still be active and still hold the permission.
    IF NOT admin_can(r.requested_by, k.permission) THEN RAISE EXCEPTION 'REQUESTER_INELIGIBLE'; END IF;
    IF (SELECT count(*) FROM approval_votes a WHERE a.request_id = p_request AND a.approve AND admin_can(a.admin_id, k.permission)) < k.approvals THEN
      v_result := 'PENDING';
    ELSE
      UPDATE approval_requests SET status = 'EXECUTED' WHERE id = p_request;
      PERFORM approval_apply(r);
      v_result := 'EXECUTED';
    END IF;
  END IF;
  PERFORM audit_write('ADMIN', v, CASE WHEN p_approve THEN 'approval.approved' ELSE 'approval.rejected' END,
                      p_request::text, jsonb_build_object('note', p_note));
  IF v_result = 'EXECUTED' THEN PERFORM audit_write('ADMIN', v, 'approval.executed', p_request::text, jsonb_build_object('kind', r.kind)); END IF;
  RETURN v_result;
END $$;
CREATE FUNCTION approval_vote(p_session bytea, p_request uuid, p_approve boolean, p_note text) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM approval_requests WHERE id = p_request AND kind IN ('WITHDRAWALS_RESUME', 'WITHDRAWALS_RESUME_ALL')) THEN
    PERFORM withdrawal_gate(true);
  END IF;
  RETURN approval_vote_core(p_session, p_request, p_approve, p_note);
END $$;

-- ---------- overdue reviews ----------
-- Alerts every super administrator, once a day while anything is overdue.
CREATE FUNCTION overdue_alerts() RETURNS int LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE t timestamptz := clock_timestamp(); n int;
BEGIN
  SELECT (SELECT count(*) FROM withdrawal_pauses WHERE ended_at IS NULL AND review_at <= t)
       + (SELECT count(*) FROM withdrawals WHERE status = 'FROZEN' AND review_at <= t)
       + (SELECT count(*) FROM user_restrictions WHERE lifted_at IS NULL AND review_at <= t) INTO n;
  IF n > 0 THEN
    INSERT INTO email_outbox (recipient, subject, body, created_at, next_attempt_at)
      SELECT a.email, 'Overdue reviews: customers are waiting', n || ' pauses, frozen withdrawals or account restrictions are past their review date. Open the administrator site.', t, t
      FROM admin_users a WHERE admin_can(a.id, 'controls.global')
        AND NOT EXISTS (SELECT 1 FROM email_outbox m WHERE m.recipient = a.email AND m.subject = 'Overdue reviews: customers are waiting' AND m.created_at > t - interval '24 hours');
  END IF;
  RETURN n;
END $$;

-- What a customer is told. Only the public message: never the reason, category or who decided.
CREATE FUNCTION withdrawal_notices(p_user uuid) RETURNS TABLE (message text, review_at timestamptz, scope text, subject text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT p.customer_message, p.review_at, p.scope,
         CASE p.scope WHEN 'ASSET' THEN (SELECT symbol FROM assets WHERE id::text = p.target)
           WHEN 'NETWORK' THEN (SELECT name FROM networks WHERE id::text = p.target)
           WHEN 'PAIR' THEN (SELECT s.symbol || ', ' || w.name FROM asset_networks n JOIN assets s ON s.id = n.asset_id JOIN networks w ON w.id = n.network_id WHERE n.id::text = p.target)
           ELSE '' END
  FROM withdrawal_pauses p WHERE p.ended_at IS NULL AND (p.scope IN ('EMERGENCY', 'GLOBAL')
    OR (p.scope = 'USER' AND p.target = p_user::text)
    OR (p.scope = 'JURISDICTION' AND p.target = (SELECT country FROM user_profiles WHERE user_id = p_user))
    OR (p.scope IN ('ASSET', 'NETWORK', 'PAIR') AND EXISTS (SELECT 1 FROM ledger_accounts l JOIN asset_networks n ON n.id = l.asset_network_id
         WHERE l.user_id = p_user AND l.balance > 0 AND p.target IN (n.id::text, n.asset_id::text, n.network_id::text))))
  ORDER BY p.started_at
$$;

-- ---------- grants ----------
DO $$ DECLARE f regprocedure; BEGIN
  FOR f IN SELECT oid::regprocedure FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND prokind = 'f' LOOP
    EXECUTE format('REVOKE EXECUTE ON FUNCTION %s FROM PUBLIC', f);
  END LOOP;
END $$;
-- The renamed originals kept their grants. They must not stay reachable around the gate.
REVOKE EXECUTE ON FUNCTION withdrawal_request_core(bytea, uuid, uuid, numeric, text), withdrawal_block_reason_core(uuid, uuid) FROM cp_web, cp_admin;
REVOKE EXECUTE ON FUNCTION withdrawal_approve_core(bytea, uuid, bytea, text), approval_vote_core(bytea, uuid, boolean, text) FROM cp_admin;
GRANT EXECUTE ON FUNCTION approval_vote(bytea, uuid, boolean, text) TO cp_admin;
GRANT EXECUTE ON FUNCTION withdrawal_request(bytea, uuid, uuid, numeric, text) TO cp_web;
GRANT EXECUTE ON FUNCTION withdrawal_block_reason(uuid, uuid) TO cp_web, cp_admin;
GRANT EXECUTE ON FUNCTION withdrawal_notices(uuid) TO cp_web;
GRANT EXECUTE ON FUNCTION withdrawal_approve(bytea, uuid, bytea, text), withdrawals_pause_extend(bytea, uuid, text, timestamptz),
  withdrawals_pause(bytea, text, text, text, text, text, timestamptz) TO cp_admin;
GRANT SELECT ON withdrawal_pauses TO cp_admin;
GRANT EXECUTE ON FUNCTION overdue_alerts() TO cp_worker;
