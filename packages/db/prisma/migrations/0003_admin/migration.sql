-- Administrators, RBAC, dual approval, customer restrictions, KYC.
-- Privileged actions are functions that take a session token hash. The database derives the
-- administrator, permissions and 2FA freshness from it; callers cannot name who is acting.

-- ---------- tighten 0001 ----------
REVOKE INSERT ON ledger_reversal_requests, ledger_reversal_approvals FROM cp_admin;
REVOKE EXECUTE ON FUNCTION ledger_reverse_deposit(uuid) FROM cp_admin;
REVOKE INSERT, UPDATE ON asset_networks FROM cp_admin;
REVOKE UPDATE (required_confirmations, min_deposit, min_withdrawal, withdrawal_fee, deposits_enabled, withdrawals_enabled)
  ON asset_networks FROM cp_admin;
REVOKE INSERT, UPDATE ON assets, networks FROM cp_admin;
-- Asset administration returns in Phase 4 as approval-gated functions.

ALTER FUNCTION audit_append(text, uuid, text, text, jsonb) RENAME TO audit_write;
REVOKE EXECUTE ON FUNCTION audit_write(text, uuid, text, text, jsonb) FROM cp_web, cp_admin, cp_worker, cp_signer;
CREATE FUNCTION audit_append(p_type text, p_actor uuid, p_action text, p_target text, p_detail jsonb)
RETURNS bigint LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF p_type = 'ADMIN' THEN RAISE EXCEPTION 'administrator actions are audited only from a live session'; END IF;
  RETURN audit_write(p_type, p_actor, p_action, p_target, p_detail);
END $$;

-- ---------- administrators ----------
ALTER TABLE admin_users
  ADD COLUMN name text NOT NULL DEFAULT '',
  ADD COLUMN status text NOT NULL DEFAULT 'INVITED' CHECK (status IN ('INVITED', 'ACTIVE', 'DISABLED'));

CREATE TABLE admin_roles (role text PRIMARY KEY);
INSERT INTO admin_roles VALUES ('SUPER_ADMIN'), ('COMPLIANCE'), ('SUPPORT'), ('FINANCE'), ('TREASURY'),
  ('WITHDRAWAL_APPROVER'), ('CONTENT'), ('AUDITOR');

CREATE TABLE admin_role_permissions (
  role text NOT NULL REFERENCES admin_roles,
  permission text NOT NULL,
  PRIMARY KEY (role, permission)
);
INSERT INTO admin_role_permissions VALUES
  ('SUPER_ADMIN', 'admins.manage'), ('SUPER_ADMIN', 'jurisdictions.manage'), ('SUPER_ADMIN', 'ledger.reverse'),
  ('SUPER_ADMIN', 'users.read'), ('SUPER_ADMIN', 'audit.read'), ('SUPER_ADMIN', 'approvals.read'),
  ('COMPLIANCE', 'users.read'), ('COMPLIANCE', 'users.restrict'), ('COMPLIANCE', 'kyc.review'),
  ('COMPLIANCE', 'jurisdictions.manage'), ('COMPLIANCE', 'legal.manage'), ('COMPLIANCE', 'approvals.read'),
  ('SUPPORT', 'users.read'),
  ('FINANCE', 'users.read'), ('FINANCE', 'ledger.reverse'), ('FINANCE', 'approvals.read'),
  ('AUDITOR', 'users.read'), ('AUDITOR', 'audit.read'), ('AUDITOR', 'approvals.read');

-- Roles one person may never hold together.
CREATE TABLE admin_role_conflicts (
  a text NOT NULL REFERENCES admin_roles,
  b text NOT NULL REFERENCES admin_roles,
  PRIMARY KEY (a, b)
);
INSERT INTO admin_role_conflicts VALUES
  ('TREASURY', 'WITHDRAWAL_APPROVER'), ('TREASURY', 'FINANCE'), ('TREASURY', 'SUPER_ADMIN'), ('WITHDRAWAL_APPROVER', 'SUPER_ADMIN');
INSERT INTO admin_role_conflicts SELECT 'AUDITOR', role FROM admin_roles WHERE role <> 'AUDITOR';

CREATE TABLE admin_user_roles (
  admin_id uuid NOT NULL REFERENCES admin_users,
  role text NOT NULL REFERENCES admin_roles,
  PRIMARY KEY (admin_id, role)
);
CREATE FUNCTION admin_role_conflict_check() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  PERFORM 1 FROM admin_users WHERE id = NEW.admin_id FOR UPDATE;
  IF EXISTS (SELECT 1 FROM admin_user_roles x JOIN admin_role_conflicts c
               ON (c.a, c.b) IN ((x.role, NEW.role), (NEW.role, x.role)) WHERE x.admin_id = NEW.admin_id) THEN
    RAISE EXCEPTION 'CONFLICTING_ROLES';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER admin_role_conflict_check BEFORE INSERT OR UPDATE ON admin_user_roles
  FOR EACH ROW EXECUTE FUNCTION admin_role_conflict_check();

CREATE TABLE admin_credentials (
  admin_id uuid PRIMARY KEY REFERENCES admin_users,
  password_hash text NOT NULL,
  totp_secret bytea NOT NULL, -- encrypted; an administrator without 2FA cannot exist
  totp_last_step bigint NOT NULL
);
CREATE TABLE admin_invites (
  admin_id uuid PRIMARY KEY REFERENCES admin_users,
  token_hash bytea NOT NULL UNIQUE,
  totp_secret bytea,
  expires_at timestamptz NOT NULL
);
CREATE TABLE admin_sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  admin_id uuid NOT NULL REFERENCES admin_users,
  token_hash bytea NOT NULL UNIQUE,
  ip text NOT NULL,
  user_agent text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  last_seen_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  reauth_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  revoked_at timestamptz
);
CREATE INDEX ON admin_sessions (admin_id);
CREATE TABLE admin_login_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  admin_id uuid REFERENCES admin_users,
  outcome text NOT NULL,
  ip text NOT NULL,
  at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE TABLE admin_rate_limits (
  key text PRIMARY KEY,
  window_ends_at timestamptz NOT NULL,
  hits int NOT NULL
);

-- Idle 15 minutes, absolute 8 hours, sensitive actions need 2FA within 5 minutes.
CREATE FUNCTION admin_require(p_session bytea, p_permission text, p_fresh boolean)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE s record; t timestamptz := clock_timestamp();
BEGIN
  UPDATE admin_sessions x SET last_seen_at = t FROM admin_users u
    WHERE x.token_hash = p_session AND x.revoked_at IS NULL AND x.created_at > t - interval '8 hours'
      AND x.last_seen_at > t - interval '15 minutes' AND u.id = x.admin_id AND u.status = 'ACTIVE'
    RETURNING x.admin_id, x.reauth_at INTO s;
  IF NOT FOUND THEN RAISE EXCEPTION 'UNAUTHENTICATED'; END IF;
  IF p_permission IS NOT NULL AND NOT admin_can(s.admin_id, p_permission) THEN RAISE EXCEPTION 'FORBIDDEN'; END IF;
  IF p_fresh AND s.reauth_at <= t - interval '5 minutes' THEN RAISE EXCEPTION 'REAUTH_REQUIRED'; END IF;
  RETURN s.admin_id;
END $$;

CREATE FUNCTION admin_can(p_admin uuid, p_permission text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT EXISTS (SELECT 1 FROM admin_users u JOIN admin_user_roles r ON r.admin_id = u.id
    JOIN admin_role_permissions p USING (role) WHERE u.id = p_admin AND u.status = 'ACTIVE' AND p.permission = p_permission)
$$;

CREATE FUNCTION admin_log_denied(p_session bytea, p_action text, p_code text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE v uuid;
BEGIN
  SELECT admin_id INTO v FROM admin_sessions WHERE token_hash = p_session;
  IF v IS NOT NULL THEN PERFORM audit_write('ADMIN', v, 'security.denied', p_action, jsonb_build_object('code', p_code)); END IF;
END $$;

-- Protects against locking everyone out: at least two super administrators must stay active.
CREATE FUNCTION admin_check_quorum() RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF (SELECT count(*) FROM admin_users u JOIN admin_user_roles r ON r.admin_id = u.id
      WHERE u.status = 'ACTIVE' AND r.role = 'SUPER_ADMIN') < 2 THEN
    RAISE EXCEPTION 'LAST_SUPER_ADMINS';
  END IF;
END $$;

CREATE FUNCTION admin_set_roles(p_admin uuid, p_roles jsonb) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF p_roles IS NULL OR jsonb_typeof(p_roles) <> 'array' OR p_roles = '[]' THEN RAISE EXCEPTION 'INVALID_INPUT: roles'; END IF;
  DELETE FROM admin_user_roles WHERE admin_id = p_admin;
  INSERT INTO admin_user_roles SELECT p_admin, r FROM (SELECT DISTINCT jsonb_array_elements_text(p_roles) r) x;
END $$;

-- Owner-only, for first installation. Two people, because one could approve nothing.
CREATE FUNCTION admin_bootstrap(p_first text, p_second text) RETURNS SETOF uuid
LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
DECLARE e text; v uuid;
BEGIN
  LOCK TABLE admin_users IN EXCLUSIVE MODE;
  IF EXISTS (SELECT 1 FROM admin_users) THEN RAISE EXCEPTION 'administrators already exist'; END IF;
  IF lower(p_first) = lower(p_second) THEN RAISE EXCEPTION 'two different people are required'; END IF;
  FOREACH e IN ARRAY ARRAY[p_first, p_second] LOOP
    INSERT INTO admin_users (email, name) VALUES (lower(e), e) RETURNING id INTO v;
    INSERT INTO admin_user_roles VALUES (v, 'SUPER_ADMIN');
    PERFORM audit_write('SYSTEM', NULL, 'admin.bootstrapped', v::text, '{}');
    RETURN NEXT v;
  END LOOP;
END $$;

-- Disabling is immediate (safety); restoring needs approval.
CREATE FUNCTION admin_disable(p_session bytea, p_target uuid, p_reason text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE v uuid := admin_require(p_session, 'admins.manage', true);
BEGIN
  PERFORM pg_advisory_xact_lock(7003); -- serialize quorum checks
  IF length(trim(coalesce(p_reason, ''))) < 10 THEN RAISE EXCEPTION 'INVALID_INPUT: reason'; END IF;
  UPDATE admin_users SET status = 'DISABLED' WHERE id = p_target AND status <> 'DISABLED';
  IF NOT FOUND THEN RAISE EXCEPTION 'NOT_FOUND'; END IF;
  PERFORM admin_check_quorum();
  UPDATE admin_sessions SET revoked_at = clock_timestamp() WHERE admin_id = p_target AND revoked_at IS NULL;
  DELETE FROM admin_invites WHERE admin_id = p_target;
  PERFORM audit_write('ADMIN', v, 'admin.disabled', p_target::text, jsonb_build_object('reason', p_reason));
END $$;

CREATE FUNCTION admin_issue_invite(p_session bytea, p_target uuid, p_token_hash bytea, p_link text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE v uuid := admin_require(p_session, 'admins.manage', true); e text;
BEGIN
  SELECT email INTO e FROM admin_users WHERE id = p_target AND status = 'INVITED' FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'NOT_FOUND'; END IF;
  INSERT INTO admin_invites VALUES (p_target, p_token_hash, NULL, clock_timestamp() + interval '24 hours')
    ON CONFLICT (admin_id) DO UPDATE SET token_hash = excluded.token_hash, totp_secret = NULL, expires_at = excluded.expires_at;
  INSERT INTO email_outbox (recipient, subject, body, created_at, next_attempt_at) VALUES (e, 'Administrator invitation',
    'Set up your administrator account:' || E'\n' || p_link || E'\n\nThis link expires in 24 hours.', clock_timestamp(), clock_timestamp());
  PERFORM audit_write('ADMIN', v, 'admin.invited', p_target::text, '{}');
END $$;

-- ---------- jurisdictions ----------
ALTER TABLE jurisdictions
  ADD COLUMN kyc_documents text[] NOT NULL DEFAULT '{PASSPORT,PROOF_OF_ADDRESS}'
    CHECK (cardinality(kyc_documents) > 0 AND kyc_documents <@ '{PASSPORT,NATIONAL_ID,PROOF_OF_ADDRESS}'),
  ADD COLUMN legal_evidence text,
  -- IS NOT NULL matters: a CHECK passes when its result is unknown.
  ADD CHECK (NOT registration_enabled OR (legal_evidence IS NOT NULL AND length(trim(legal_evidence)) >= 10));

CREATE FUNCTION jurisdiction_close(p_session bytea, p_code text, p_reason text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE v uuid := admin_require(p_session, 'jurisdictions.manage', true);
BEGIN
  IF length(trim(coalesce(p_reason, ''))) < 10 THEN RAISE EXCEPTION 'INVALID_INPUT: reason'; END IF;
  UPDATE jurisdictions SET registration_enabled = false WHERE code = p_code;
  IF NOT FOUND THEN RAISE EXCEPTION 'NOT_FOUND'; END IF;
  PERFORM audit_write('ADMIN', v, 'jurisdiction.closed', p_code, jsonb_build_object('reason', p_reason));
END $$;

CREATE FUNCTION legal_draft(p_session bytea, p_kind text, p_code text, p_body text) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE v uuid := admin_require(p_session, 'legal.manage', true); d uuid;
BEGIN
  INSERT INTO legal_documents (kind, jurisdiction, version, body)
    SELECT p_kind, p_code, coalesce(max(version), 0) + 1, p_body FROM legal_documents WHERE kind = p_kind AND jurisdiction = p_code
    RETURNING id INTO d;
  PERFORM audit_write('ADMIN', v, 'legal.drafted', d::text, '{}');
  RETURN d;
END $$;

-- ---------- customer restrictions ----------
CREATE TABLE user_restrictions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users,
  category text NOT NULL CHECK (category IN ('SECURITY', 'COMPLIANCE', 'LEGAL')),
  customer_message text NOT NULL CHECK (length(trim(customer_message)) >= 10),
  internal_note text NOT NULL CHECK (length(trim(internal_note)) >= 10),
  review_at timestamptz NOT NULL,
  created_by uuid NOT NULL REFERENCES admin_users,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  lifted_by uuid REFERENCES admin_users,
  lifted_at timestamptz,
  lift_note text
);
CREATE UNIQUE INDEX user_restrictions_open ON user_restrictions (user_id) WHERE lifted_at IS NULL;
CREATE FUNCTION restriction_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' OR OLD.lifted_at IS NOT NULL
     OR (to_jsonb(NEW) - '{review_at,lifted_by,lifted_at,lift_note}'::text[])
        IS DISTINCT FROM (to_jsonb(OLD) - '{review_at,lifted_by,lifted_at,lift_note}'::text[]) THEN
    RAISE EXCEPTION 'restriction records are permanent';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER restriction_guard BEFORE UPDATE OR DELETE ON user_restrictions
  FOR EACH ROW EXECUTE FUNCTION restriction_guard();

-- A review date is mandatory and at most 30 days away: no indefinite silent freeze.
CREATE FUNCTION check_review_date(p timestamptz) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  IF p IS NULL OR p <= clock_timestamp() OR p > clock_timestamp() + interval '30 days' THEN
    RAISE EXCEPTION 'INVALID_INPUT: reviewAt';
  END IF;
END $$;

CREATE FUNCTION user_suspend(p_session bytea, p_user uuid, p_category text, p_message text, p_note text, p_review timestamptz)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE v uuid := admin_require(p_session, 'users.restrict', true); r uuid; e text;
BEGIN
  PERFORM check_review_date(p_review);
  UPDATE users SET status = 'SUSPENDED' WHERE id = p_user AND status = 'ACTIVE' RETURNING email INTO e;
  IF NOT FOUND THEN RAISE EXCEPTION 'NOT_FOUND'; END IF;
  INSERT INTO user_restrictions (user_id, category, customer_message, internal_note, review_at, created_by)
    VALUES (p_user, p_category, p_message, p_note, p_review, v) RETURNING id INTO r;
  UPDATE user_sessions SET revoked_at = clock_timestamp() WHERE user_id = p_user AND revoked_at IS NULL;
  INSERT INTO email_outbox (recipient, subject, body, created_at, next_attempt_at) VALUES (e, 'Your account is restricted',
    p_message || E'\n\nYour balances are unchanged. We will review this by ' || to_char(p_review AT TIME ZONE 'UTC', 'YYYY-MM-DD') || ' (UTC).',
    clock_timestamp(), clock_timestamp());
  PERFORM audit_write('ADMIN', v, 'user.suspended', p_user::text, jsonb_build_object('restriction', r, 'category', p_category));
  RETURN r;
END $$;

CREATE FUNCTION user_extend_review(p_session bytea, p_user uuid, p_note text, p_review timestamptz)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE v uuid := admin_require(p_session, 'users.restrict', true);
BEGIN
  PERFORM check_review_date(p_review);
  IF length(trim(coalesce(p_note, ''))) < 10 THEN RAISE EXCEPTION 'INVALID_INPUT: note'; END IF;
  UPDATE user_restrictions SET review_at = p_review WHERE user_id = p_user AND lifted_at IS NULL;
  IF NOT FOUND THEN RAISE EXCEPTION 'NOT_FOUND'; END IF;
  INSERT INTO email_outbox (recipient, subject, body, created_at, next_attempt_at)
    SELECT email, 'Your account review was extended', 'The review of your account restriction now ends by '
      || to_char(p_review AT TIME ZONE 'UTC', 'YYYY-MM-DD') || ' (UTC). Your balances are unchanged.', clock_timestamp(), clock_timestamp()
    FROM users WHERE id = p_user;
  PERFORM audit_write('ADMIN', v, 'user.review_extended', p_user::text, jsonb_build_object('note', p_note, 'review_at', p_review));
END $$;

CREATE FUNCTION user_reinstate(p_session bytea, p_user uuid, p_note text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE v uuid := admin_require(p_session, 'users.restrict', true); e text;
BEGIN
  IF length(trim(coalesce(p_note, ''))) < 10 THEN RAISE EXCEPTION 'INVALID_INPUT: note'; END IF;
  UPDATE users SET status = 'ACTIVE' WHERE id = p_user AND status = 'SUSPENDED' RETURNING email INTO e;
  IF NOT FOUND THEN RAISE EXCEPTION 'NOT_FOUND'; END IF;
  UPDATE user_restrictions SET lifted_at = clock_timestamp(), lifted_by = v, lift_note = p_note WHERE user_id = p_user AND lifted_at IS NULL;
  INSERT INTO email_outbox (recipient, subject, body, created_at, next_attempt_at) VALUES
    (e, 'Your account is restored', 'The restriction on your account was lifted. You can sign in again.', clock_timestamp(), clock_timestamp());
  PERFORM audit_write('ADMIN', v, 'user.reinstated', p_user::text, jsonb_build_object('note', p_note));
END $$;

-- ---------- KYC ----------
CREATE TABLE kyc_records (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users,
  provider text NOT NULL,
  provider_ref text NOT NULL,
  status text NOT NULL DEFAULT 'STARTED' CHECK (status IN ('STARTED', 'IN_REVIEW', 'APPROVED', 'REJECTED')),
  result_version int NOT NULL DEFAULT 0, -- reviewers decide on one exact result
  documents text[] NOT NULL DEFAULT '{}',
  flags text[] NOT NULL DEFAULT '{}', -- e.g. SANCTIONS, PEP, NAME_MISMATCH; any flag needs two people
  expires_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  decided_at timestamptz,
  UNIQUE (provider, provider_ref),
  CHECK (status <> 'APPROVED' OR expires_at IS NOT NULL)
);
CREATE UNIQUE INDEX kyc_one_open ON kyc_records (user_id) WHERE status = 'STARTED';

CREATE TABLE webhook_events (
  provider text NOT NULL,
  event_id text NOT NULL,
  payload jsonb NOT NULL,
  received_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  processed_at timestamptz,
  PRIMARY KEY (provider, event_id)
);

CREATE FUNCTION kyc_start(p_user uuid, p_provider text, p_ref text) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE r uuid;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM users WHERE id = p_user AND status = 'ACTIVE' AND email_verified_at IS NOT NULL) THEN
    RAISE EXCEPTION 'NOT_FOUND';
  END IF;
  INSERT INTO kyc_records (user_id, provider, provider_ref) VALUES (p_user, p_provider, p_ref) RETURNING id INTO r;
  PERFORM audit_write('CUSTOMER', p_user, 'kyc.started', r::text, jsonb_build_object('provider', p_provider));
  RETURN r;
END $$;

-- A new result always returns the record to review, even after approval (ongoing screening).
CREATE FUNCTION kyc_record_result(p_provider text, p_ref text, p_documents text[], p_flags text[], p_expires timestamptz)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE r kyc_records;
BEGIN
  SELECT * INTO r FROM kyc_records WHERE provider = p_provider AND provider_ref = p_ref FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'NOT_FOUND'; END IF;
  IF r.status = 'REJECTED' THEN RETURN; END IF;
  IF r.result_version > 0 AND r.documents = p_documents AND r.flags = p_flags AND r.expires_at IS NOT DISTINCT FROM p_expires THEN RETURN; END IF;
  UPDATE kyc_records SET status = 'IN_REVIEW', result_version = result_version + 1, documents = p_documents,
    flags = p_flags, expires_at = p_expires WHERE id = r.id;
  PERFORM audit_write('SYSTEM', NULL, 'kyc.result', r.id::text, jsonb_build_object('documents', p_documents, 'flags', p_flags));
END $$;

CREATE FUNCTION kyc_apply_approval(p_record uuid, p_version int) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE r kyc_records; e text;
BEGIN
  SELECT * INTO r FROM kyc_records WHERE id = p_record FOR UPDATE;
  IF NOT FOUND OR r.status <> 'IN_REVIEW' THEN RAISE EXCEPTION 'NOT_FOUND'; END IF;
  IF r.result_version IS DISTINCT FROM p_version THEN RAISE EXCEPTION 'STALE'; END IF;
  IF r.expires_at IS NULL OR r.expires_at <= clock_timestamp() OR (r.documents @>
      (SELECT j.kyc_documents FROM user_profiles p JOIN jurisdictions j ON j.code = p.country WHERE p.user_id = r.user_id)) IS NOT TRUE THEN
    RAISE EXCEPTION 'KYC_INCOMPLETE';
  END IF;
  UPDATE kyc_records SET status = 'APPROVED', decided_at = clock_timestamp() WHERE id = p_record;
  INSERT INTO email_outbox (recipient, subject, body, created_at, next_attempt_at)
    SELECT email, 'Identity verified', 'Your identity verification is complete.', clock_timestamp(), clock_timestamp() FROM users WHERE id = r.user_id;
  RETURN r.user_id;
END $$;

-- Unflagged results need one reviewer. Flagged ones go through the KYC_APPROVE_FLAGGED approval.
CREATE FUNCTION kyc_approve(p_session bytea, p_record uuid, p_version int) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE v uuid := admin_require(p_session, 'kyc.review', true);
BEGIN
  PERFORM 1 FROM kyc_records WHERE id = p_record FOR UPDATE;
  IF EXISTS (SELECT 1 FROM kyc_records WHERE id = p_record AND flags <> '{}') THEN RAISE EXCEPTION 'APPROVAL_REQUIRED'; END IF;
  PERFORM kyc_apply_approval(p_record, p_version);
  PERFORM audit_write('ADMIN', v, 'kyc.approved', p_record::text, jsonb_build_object('version', p_version));
END $$;

CREATE FUNCTION kyc_reject(p_session bytea, p_record uuid, p_version int, p_message text, p_note text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE v uuid := admin_require(p_session, 'kyc.review', true); r kyc_records;
BEGIN
  IF length(trim(coalesce(p_message, ''))) < 10 OR length(trim(coalesce(p_note, ''))) < 10 THEN RAISE EXCEPTION 'INVALID_INPUT: reason'; END IF;
  SELECT * INTO r FROM kyc_records WHERE id = p_record AND status = 'IN_REVIEW' FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'NOT_FOUND'; END IF;
  IF r.result_version IS DISTINCT FROM p_version THEN RAISE EXCEPTION 'STALE'; END IF;
  UPDATE kyc_records SET status = 'REJECTED', decided_at = clock_timestamp() WHERE id = p_record;
  INSERT INTO email_outbox (recipient, subject, body, created_at, next_attempt_at)
    SELECT email, 'Identity verification unsuccessful', p_message, clock_timestamp(), clock_timestamp() FROM users WHERE id = r.user_id;
  PERFORM audit_write('ADMIN', v, 'kyc.rejected', p_record::text, jsonb_build_object('note', p_note));
END $$;

-- Evaluated live, so a raised country requirement or an expired document takes effect at once.
CREATE FUNCTION user_kyc_approved(p_user uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT EXISTS (SELECT 1 FROM kyc_records k JOIN user_profiles p ON p.user_id = k.user_id
    JOIN jurisdictions j ON j.code = p.country
    WHERE k.user_id = p_user AND k.status = 'APPROVED' AND k.expires_at > clock_timestamp() AND k.documents @> j.kyc_documents)
  AND NOT EXISTS (SELECT 1 FROM kyc_records WHERE user_id = p_user AND status = 'IN_REVIEW' AND flags <> '{}')
$$;

-- ---------- dual approval ----------
CREATE TABLE approval_kinds (
  kind text PRIMARY KEY,
  permission text NOT NULL,
  approvals int NOT NULL CHECK (approvals >= 1) -- in addition to the requester
);
INSERT INTO approval_kinds VALUES
  ('ADMIN_INVITE', 'admins.manage', 1), ('ADMIN_ROLES', 'admins.manage', 1), ('ADMIN_RESET', 'admins.manage', 1),
  ('JURISDICTION_OPEN', 'jurisdictions.manage', 1), ('LEGAL_PUBLISH', 'legal.manage', 1),
  ('KYC_APPROVE_FLAGGED', 'kyc.review', 1), ('LEDGER_REVERSAL', 'ledger.reverse', 2);

CREATE TABLE approval_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind text NOT NULL REFERENCES approval_kinds,
  payload jsonb NOT NULL,
  reason text NOT NULL CHECK (length(trim(reason)) >= 10),
  requested_by uuid NOT NULL REFERENCES admin_users,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at timestamptz NOT NULL DEFAULT clock_timestamp() + interval '72 hours',
  status text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'EXECUTED', 'REJECTED', 'CANCELLED'))
);
CREATE TABLE approval_votes (
  request_id uuid NOT NULL REFERENCES approval_requests,
  admin_id uuid NOT NULL REFERENCES admin_users,
  approve boolean NOT NULL,
  note text,
  at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (request_id, admin_id)
);
CREATE FUNCTION approval_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' OR OLD.status <> 'PENDING' OR (to_jsonb(NEW) - 'status') IS DISTINCT FROM (to_jsonb(OLD) - 'status') THEN
    RAISE EXCEPTION 'approval requests are immutable';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER approval_guard BEFORE UPDATE OR DELETE ON approval_requests FOR EACH ROW EXECUTE FUNCTION approval_guard();
CREATE TRIGGER append_only BEFORE UPDATE OR DELETE ON approval_votes FOR EACH ROW EXECUTE FUNCTION append_only();

CREATE FUNCTION approval_request(p_session bytea, p_kind text, p_payload jsonb, p_reason text) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE k approval_kinds; v uuid; r uuid;
BEGIN
  SELECT * INTO k FROM approval_kinds WHERE kind = p_kind;
  IF NOT FOUND THEN RAISE EXCEPTION 'INVALID_INPUT: kind'; END IF;
  v := admin_require(p_session, k.permission, true);
  INSERT INTO approval_requests (kind, payload, reason, requested_by) VALUES (p_kind, p_payload, p_reason, v) RETURNING id INTO r;
  PERFORM audit_write('ADMIN', v, 'approval.requested', r::text, jsonb_build_object('kind', p_kind, 'payload', p_payload, 'reason', p_reason));
  RETURN r;
END $$;

-- Executes exactly the stored payload, in the transaction of the deciding vote.
CREATE FUNCTION approval_apply(r approval_requests) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE p jsonb := r.payload; v uuid; q uuid;
BEGIN
  CASE r.kind
  WHEN 'ADMIN_INVITE' THEN
    IF coalesce(p->>'email', '') !~ '^[^@\s]+@[^@\s]+$' THEN RAISE EXCEPTION 'INVALID_INPUT: email'; END IF;
    INSERT INTO admin_users (email, name) VALUES (lower(p->>'email'), coalesce(p->>'name', '')) RETURNING id INTO v;
    PERFORM admin_set_roles(v, p->'roles');
  WHEN 'ADMIN_ROLES' THEN
    PERFORM pg_advisory_xact_lock(7003);
    v := (p->>'adminId')::uuid;
    PERFORM admin_set_roles(v, p->'roles');
    UPDATE admin_sessions SET revoked_at = clock_timestamp() WHERE admin_id = v AND revoked_at IS NULL;
    PERFORM admin_check_quorum();
  WHEN 'ADMIN_RESET' THEN
    -- Lost 2FA, or restoring a disabled administrator: they enroll again from a new invitation.
    PERFORM pg_advisory_xact_lock(7003);
    v := (p->>'adminId')::uuid;
    UPDATE admin_users SET status = 'INVITED' WHERE id = v;
    IF NOT FOUND THEN RAISE EXCEPTION 'NOT_FOUND'; END IF;
    DELETE FROM admin_credentials WHERE admin_id = v;
    PERFORM admin_check_quorum();
    UPDATE admin_sessions SET revoked_at = clock_timestamp() WHERE admin_id = v AND revoked_at IS NULL;
  WHEN 'JURISDICTION_OPEN' THEN
    UPDATE jurisdictions SET registration_enabled = true, legal_evidence = p->>'evidence', min_age = (p->>'minAge')::int,
      kyc_documents = ARRAY(SELECT jsonb_array_elements_text(p->'kycDocuments')) WHERE code = p->>'code';
    IF NOT FOUND THEN RAISE EXCEPTION 'NOT_FOUND'; END IF;
  WHEN 'LEGAL_PUBLISH' THEN
    UPDATE legal_documents SET published_at = clock_timestamp() WHERE id = (p->>'documentId')::uuid AND published_at IS NULL;
    IF NOT FOUND THEN RAISE EXCEPTION 'NOT_FOUND'; END IF;
  WHEN 'KYC_APPROVE_FLAGGED' THEN
    PERFORM kyc_apply_approval((p->>'recordId')::uuid, (p->>'version')::int);
  WHEN 'LEDGER_REVERSAL' THEN
    INSERT INTO ledger_reversal_requests (transaction_id, requested_by, reason)
      VALUES ((p->>'transactionId')::uuid, r.requested_by, r.reason) RETURNING id INTO q;
    INSERT INTO ledger_reversal_approvals (request_id, admin_id)
      SELECT q, admin_id FROM approval_votes WHERE request_id = r.id AND approve AND admin_can(admin_id, 'ledger.reverse');
    PERFORM ledger_reverse_deposit(q);
  END CASE;
END $$;

CREATE FUNCTION approval_vote(p_session bytea, p_request uuid, p_approve boolean, p_note text) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE r approval_requests; k approval_kinds; v uuid;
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
  PERFORM audit_write('ADMIN', v, CASE WHEN p_approve THEN 'approval.approved' ELSE 'approval.rejected' END,
                      p_request::text, jsonb_build_object('note', p_note));
  IF NOT p_approve THEN
    UPDATE approval_requests SET status = 'REJECTED' WHERE id = p_request;
    RETURN 'REJECTED';
  END IF;
  -- Everyone counted must still be active and still hold the permission.
  IF NOT admin_can(r.requested_by, k.permission) THEN RAISE EXCEPTION 'REQUESTER_INELIGIBLE'; END IF;
  IF (SELECT count(*) FROM approval_votes a WHERE a.request_id = p_request AND a.approve AND admin_can(a.admin_id, k.permission)) < k.approvals THEN
    RETURN 'PENDING';
  END IF;
  UPDATE approval_requests SET status = 'EXECUTED' WHERE id = p_request;
  PERFORM approval_apply(r);
  PERFORM audit_write('ADMIN', v, 'approval.executed', p_request::text, jsonb_build_object('kind', r.kind));
  RETURN 'EXECUTED';
END $$;

CREATE FUNCTION approval_cancel(p_session bytea, p_request uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE v uuid := admin_require(p_session, NULL, true);
BEGIN
  UPDATE approval_requests SET status = 'CANCELLED' WHERE id = p_request AND requested_by = v AND status = 'PENDING';
  IF NOT FOUND THEN RAISE EXCEPTION 'NOT_FOUND'; END IF;
  PERFORM audit_write('ADMIN', v, 'approval.cancelled', p_request::text, '{}');
END $$;

-- ---------- grants ----------
DO $$ DECLARE f regprocedure; BEGIN
  FOR f IN SELECT oid::regprocedure FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND prokind = 'f' LOOP
    EXECUTE format('REVOKE EXECUTE ON FUNCTION %s FROM PUBLIC', f);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION audit_append(text, uuid, text, text, jsonb) TO cp_web, cp_worker, cp_signer;
GRANT EXECUTE ON FUNCTION admin_require(bytea, text, boolean), admin_log_denied(bytea, text, text),
  admin_disable(bytea, uuid, text), admin_issue_invite(bytea, uuid, bytea, text),
  jurisdiction_close(bytea, text, text), legal_draft(bytea, text, text, text),
  user_suspend(bytea, uuid, text, text, text, timestamptz), user_extend_review(bytea, uuid, text, timestamptz),
  user_reinstate(bytea, uuid, text), kyc_approve(bytea, uuid, int), kyc_reject(bytea, uuid, int, text, text),
  approval_request(bytea, text, jsonb, text), approval_vote(bytea, uuid, boolean, text), approval_cancel(bytea, uuid) TO cp_admin;
GRANT EXECUTE ON FUNCTION user_kyc_approved(uuid) TO cp_web, cp_admin, cp_worker;
GRANT EXECUTE ON FUNCTION kyc_start(uuid, text, text) TO cp_web;
GRANT EXECUTE ON FUNCTION kyc_record_result(text, text, text[], text[], timestamptz) TO cp_worker;
-- A released hold will go back through the withdrawal workflow (Phase 7), never a direct admin call.
REVOKE EXECUTE ON FUNCTION ledger_release_hold(uuid) FROM cp_admin;

GRANT SELECT ON admin_roles, admin_role_permissions, admin_user_roles, user_restrictions, kyc_records,
  approval_kinds, approval_requests, approval_votes, admin_login_events TO cp_admin;
GRANT SELECT, UPDATE (totp_last_step) ON admin_credentials TO cp_admin;
GRANT SELECT, UPDATE (totp_secret) ON admin_invites TO cp_admin;
GRANT SELECT, INSERT, UPDATE (token_hash, reauth_at, revoked_at) ON admin_sessions TO cp_admin;
GRANT INSERT ON admin_login_events TO cp_admin;
GRANT SELECT, INSERT, UPDATE, DELETE ON admin_rate_limits TO cp_admin;
GRANT SELECT (id, user_id, status, expires_at, created_at, decided_at) ON kyc_records TO cp_web;
GRANT SELECT (user_id, customer_message, review_at, lifted_at) ON user_restrictions TO cp_web;
GRANT SELECT, INSERT, UPDATE (processed_at) ON webhook_events TO cp_worker;
GRANT SELECT (id, user_id, provider, provider_ref, status) ON kyc_records TO cp_worker;

-- The only way to gain credentials: a live invitation, used once, with the secret it was started with.
CREATE FUNCTION admin_complete_enrollment(p_invite bytea, p_password_hash text, p_secret bytea, p_step bigint) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE v uuid;
BEGIN
  DELETE FROM admin_invites WHERE token_hash = p_invite AND expires_at > clock_timestamp() AND totp_secret = p_secret
    RETURNING admin_id INTO v;
  IF NOT FOUND THEN RAISE EXCEPTION 'INVALID_TOKEN'; END IF;
  UPDATE admin_users SET status = 'ACTIVE' WHERE id = v AND status = 'INVITED';
  IF NOT FOUND THEN RAISE EXCEPTION 'INVALID_TOKEN'; END IF;
  INSERT INTO admin_credentials VALUES (v, p_password_hash, p_secret, p_step);
  PERFORM audit_write('ADMIN', v, 'admin.enrolled', v::text, '{}');
END $$;
REVOKE EXECUTE ON FUNCTION admin_complete_enrollment(bytea, text, bytea, bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION admin_complete_enrollment(bytea, text, bytea, bigint) TO cp_admin;
