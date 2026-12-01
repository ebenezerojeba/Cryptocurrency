-- Notifications, preferences, announcements, and security monitoring.
-- Every message to a customer passes through email_outbox. A trigger there keeps the in-app copy, in the same
-- transaction as the event, so an event that rolls back notifies nobody and one that commits notifies once.

CREATE TABLE notification_topics (
  subject text PRIMARY KEY,
  category text NOT NULL CHECK (category IN ('SECURITY', 'ACCOUNT', 'DEPOSIT', 'WITHDRAWAL')),
  optional boolean NOT NULL DEFAULT false -- may the customer turn its email off?
);
INSERT INTO notification_topics VALUES
  ('A recovery code was used', 'SECURITY', false), ('New device signed in', 'SECURITY', false),
  ('Your password was changed', 'SECURITY', false), ('Your password was reset', 'SECURITY', false),
  ('Two-factor authentication is on', 'SECURITY', false), ('Two-factor authentication is off', 'SECURITY', false),
  ('Your recovery codes were replaced', 'SECURITY', false), ('A device was removed', 'SECURITY', false),
  ('Withdrawal address added', 'SECURITY', false), ('Withdrawal address removed', 'SECURITY', false),
  ('Your withdrawals are locked', 'SECURITY', false), ('Unusual sign-in attempts', 'SECURITY', false),
  ('Your contact details were changed', 'SECURITY', false),
  ('Email verified', 'ACCOUNT', false), ('Your account is restricted', 'ACCOUNT', false),
  ('Your account review was extended', 'ACCOUNT', false), ('Your account is restored', 'ACCOUNT', false),
  ('Identity verified', 'ACCOUNT', false), ('Identity verification unsuccessful', 'ACCOUNT', false),
  ('Deposit detected', 'DEPOSIT', true), ('Deposit credited', 'DEPOSIT', true),
  ('Deposit under review', 'DEPOSIT', false), ('Deposit not credited', 'DEPOSIT', false),
  ('Withdrawal under review', 'WITHDRAWAL', true), ('Withdrawal review resumed', 'WITHDRAWAL', true),
  ('Withdrawals have resumed', 'WITHDRAWAL', true),
  ('Withdrawal requested', 'WITHDRAWAL', false), ('Withdrawal cancelled', 'WITHDRAWAL', false),
  ('Withdrawal approved', 'WITHDRAWAL', false), ('Withdrawal not approved', 'WITHDRAWAL', false),
  ('Withdrawal on hold', 'WITHDRAWAL', false), ('Withdrawal review extended', 'WITHDRAWAL', false),
  ('Withdrawals are paused', 'WITHDRAWAL', false), ('Withdrawal sent', 'WITHDRAWAL', false),
  ('Withdrawal could not be sent', 'WITHDRAWAL', false), ('Withdrawal completed', 'WITHDRAWAL', false);

-- ---------- announcements ----------
CREATE TABLE announcements (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind text NOT NULL CHECK (kind IN ('ANNOUNCEMENT', 'MAINTENANCE')),
  title text NOT NULL CHECK (length(trim(title)) BETWEEN 5 AND 120 AND title !~ '[[:cntrl:]]'),
  body text NOT NULL CHECK (length(trim(body)) BETWEEN 10 AND 4000),
  request_id uuid NOT NULL UNIQUE REFERENCES approval_requests,
  published_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  delivered_at timestamptz,
  retracted_at timestamptz,
  retracted_by uuid REFERENCES admin_users,
  CHECK ((retracted_at IS NULL) = (retracted_by IS NULL))
);
CREATE FUNCTION announcement_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE free text[] := '{delivered_at,retracted_at,retracted_by}';
BEGIN
  IF TG_OP = 'DELETE' OR (to_jsonb(NEW) - free) IS DISTINCT FROM (to_jsonb(OLD) - free)
     OR (OLD.delivered_at IS NOT NULL AND NEW.delivered_at IS DISTINCT FROM OLD.delivered_at)
     OR (OLD.retracted_at IS NOT NULL AND NEW.retracted_at IS DISTINCT FROM OLD.retracted_at) THEN
    RAISE EXCEPTION 'announcements are permanent';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER announcement_guard BEFORE UPDATE OR DELETE ON announcements FOR EACH ROW EXECUTE FUNCTION announcement_guard();

-- ---------- the customer's own list ----------
CREATE TABLE user_notifications (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  -- No foreign key to users, on purpose: it would lock the customer's row after the audit lock, and deadlock.
  user_id uuid NOT NULL,
  category text NOT NULL CHECK (category IN ('SECURITY', 'ACCOUNT', 'DEPOSIT', 'WITHDRAWAL', 'ANNOUNCEMENT', 'MAINTENANCE')),
  subject text NOT NULL,
  body text NOT NULL CHECK (body !~ '#token='), -- one-time links never stay in the database
  announcement_id uuid REFERENCES announcements,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  read_at timestamptz,
  UNIQUE (user_id, announcement_id)
);
CREATE INDEX ON user_notifications (user_id, created_at DESC);
CREATE FUNCTION notification_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' OR (to_jsonb(NEW) - 'read_at') IS DISTINCT FROM (to_jsonb(OLD) - 'read_at') OR OLD.read_at IS NOT NULL THEN
    RAISE EXCEPTION 'notifications are permanent';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER notification_guard BEFORE UPDATE OR DELETE ON user_notifications FOR EACH ROW EXECUTE FUNCTION notification_guard();

CREATE TABLE user_notification_preferences (
  user_id uuid NOT NULL REFERENCES users,
  category text NOT NULL CHECK (category IN ('DEPOSIT', 'WITHDRAWAL', 'ANNOUNCEMENT')),
  email boolean NOT NULL,
  PRIMARY KEY (user_id, category)
);
-- Announcements are emailed only to customers who asked for them.
CREATE FUNCTION wants_email(p_user uuid, p_category text) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT coalesce((SELECT email FROM user_notification_preferences WHERE user_id = p_user AND category = p_category), p_category <> 'ANNOUNCEMENT')
$$;

CREATE FUNCTION outbox_notify() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE t notification_topics; u uuid;
BEGIN
  SELECT * INTO t FROM notification_topics WHERE subject = NEW.subject;
  IF NOT FOUND OR NEW.body ~ '#token=' THEN RETURN NEW; END IF;
  SELECT id INTO u FROM users WHERE lower(email) = lower(NEW.recipient);
  IF u IS NULL THEN RETURN NEW; END IF;
  INSERT INTO user_notifications (user_id, category, subject, body, created_at) VALUES (u, t.category, NEW.subject, NEW.body, NEW.created_at);
  IF t.optional AND NOT wants_email(u, t.category) THEN RETURN NULL; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER outbox_notify BEFORE INSERT ON email_outbox FOR EACH ROW EXECUTE FUNCTION outbox_notify();

CREATE FUNCTION mail_user(p_user uuid, p_subject text, p_body text) RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path = public, pg_temp AS $$
  INSERT INTO email_outbox (recipient, subject, body, created_at, next_attempt_at)
    SELECT email, p_subject, p_body, clock_timestamp(), clock_timestamp() FROM users WHERE id = p_user
$$;

-- Events that had no message yet.
CREATE FUNCTION account_created_notify() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  INSERT INTO user_notifications (user_id, category, subject, body) VALUES (NEW.user_id, 'ACCOUNT', 'Account created',
    'Your account was created. Turn on two-factor authentication and verify your identity before you deposit or withdraw.');
  RETURN NULL;
END $$;
CREATE TRIGGER account_created_notify AFTER INSERT ON user_profiles FOR EACH ROW EXECUTE FUNCTION account_created_notify();
CREATE FUNCTION contact_changed_notify() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  PERFORM mail_user(NEW.user_id, 'Your contact details were changed', 'The phone number on your account was changed. If this was not you, change your password now and contact support.');
  RETURN NULL;
END $$;
CREATE TRIGGER contact_changed_notify AFTER UPDATE ON user_profiles FOR EACH ROW WHEN (NEW.phone IS DISTINCT FROM OLD.phone) EXECUTE FUNCTION contact_changed_notify();
CREATE FUNCTION address_removed_notify() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  PERFORM mail_user(NEW.user_id, 'Withdrawal address removed', 'The address ' || NEW.address || ' was removed from your account. If this was not you, change your password now.');
  RETURN NULL;
END $$;
CREATE TRIGGER address_removed_notify AFTER UPDATE ON withdrawal_addresses FOR EACH ROW
  WHEN (NEW.removed_at IS NOT NULL AND OLD.removed_at IS NULL) EXECUTE FUNCTION address_removed_notify();

-- ---------- what a customer may do ----------
CREATE FUNCTION notification_read(p_session bytea, p_id uuid) RETURNS int
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE u uuid := user_require(p_session, false); n int;
BEGIN
  UPDATE user_notifications SET read_at = clock_timestamp() WHERE user_id = u AND read_at IS NULL AND (p_id IS NULL OR id = p_id);
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n;
END $$;
CREATE FUNCTION notification_preference(p_session bytea, p_category text, p_email boolean) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE u uuid := user_require(p_session, false);
BEGIN
  INSERT INTO user_notification_preferences VALUES (u, p_category, p_email) ON CONFLICT (user_id, category) DO UPDATE SET email = excluded.email;
  PERFORM audit_write('CUSTOMER', u, 'notifications.preference', u::text, jsonb_build_object('category', p_category, 'email', p_email));
END $$;
-- A customer who fears their account is at risk can lock their own withdrawals at once. It can be extended, never shortened.
CREATE FUNCTION withdrawals_lock_self(p_session bytea, p_hours int) RETURNS timestamptz
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE u uuid := user_require(p_session, false); v timestamptz;
BEGIN
  IF p_hours IS NULL OR p_hours NOT IN (24, 72, 168) THEN RAISE EXCEPTION 'INVALID_INPUT: hours'; END IF;
  INSERT INTO user_security_holds AS h VALUES (u, clock_timestamp() + make_interval(hours => p_hours), 'Locked by the customer')
    ON CONFLICT (user_id) DO UPDATE SET reason = CASE WHEN excluded.withdrawals_held_until > h.withdrawals_held_until THEN excluded.reason ELSE h.reason END,
      withdrawals_held_until = greatest(h.withdrawals_held_until, excluded.withdrawals_held_until)
    RETURNING withdrawals_held_until INTO v;
  PERFORM mail_user(u, 'Your withdrawals are locked', 'Withdrawals from your account are locked until ' || to_char(v AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI')
    || ' (UTC), as asked from your account. Your balance is safe. Anything already sent cannot be recalled. If this was not you, change your password now.');
  PERFORM audit_write('CUSTOMER', u, 'withdrawals.locked', u::text, jsonb_build_object('until', v));
  RETURN v;
END $$;

-- ---------- delivery to many customers, by the worker ----------
CREATE TABLE pause_notices (
  pause_id uuid NOT NULL REFERENCES withdrawal_pauses,
  event text NOT NULL CHECK (event IN ('STARTED', 'ENDED')),
  PRIMARY KEY (pause_id, event)
);
CREATE FUNCTION pause_covers(p withdrawal_pauses, p_user uuid, p_unit uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT CASE p.scope WHEN 'PAIR' THEN p.target = p_unit::text
    WHEN 'ASSET' THEN p.target = (SELECT asset_id::text FROM asset_networks WHERE id = p_unit)
    WHEN 'NETWORK' THEN p.target = (SELECT network_id::text FROM asset_networks WHERE id = p_unit)
    WHEN 'USER' THEN p.target = p_user::text
    WHEN 'JURISDICTION' THEN p.target = (SELECT country FROM user_profiles WHERE user_id = p_user) ELSE true END
$$;
-- Customers with an open request are told in the pause itself. This tells everyone else who holds something it covers.
CREATE FUNCTION notifications_fanout() RETURNS int LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE p withdrawal_pauses; a announcements; x record; n int := 0;
BEGIN
  PERFORM pg_advisory_xact_lock(7701);
  FOR p IN SELECT * FROM withdrawal_pauses w WHERE ended_at IS NULL AND NOT EXISTS (SELECT 1 FROM pause_notices WHERE pause_id = w.id) ORDER BY started_at LOOP
    INSERT INTO pause_notices VALUES (p.id, 'STARTED');
    FOR x IN SELECT DISTINCT l.user_id FROM ledger_accounts l WHERE l.user_id IS NOT NULL AND l.balance <> 0 AND pause_covers(p, l.user_id, l.asset_network_id)
        AND NOT EXISTS (SELECT 1 FROM user_notifications m WHERE m.user_id = l.user_id AND m.subject = 'Withdrawals are paused' AND m.created_at >= p.started_at) LOOP
      PERFORM mail_user(x.user_id, 'Withdrawals are paused', p.customer_message || E'\n\nYour balance is safe. We will review the pause by '
        || to_char(p.review_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') || ' (UTC).');
      n := n + 1;
    END LOOP;
  END LOOP;
  FOR p IN SELECT * FROM withdrawal_pauses w WHERE ended_at IS NOT NULL AND EXISTS (SELECT 1 FROM pause_notices WHERE pause_id = w.id)
      AND NOT EXISTS (SELECT 1 FROM pause_notices WHERE pause_id = w.id AND event = 'ENDED') ORDER BY ended_at LOOP
    INSERT INTO pause_notices VALUES (p.id, 'ENDED');
    FOR x IN SELECT DISTINCT l.user_id FROM ledger_accounts l WHERE l.user_id IS NOT NULL AND l.balance <> 0 AND pause_covers(p, l.user_id, l.asset_network_id)
        AND NOT EXISTS (SELECT 1 FROM withdrawal_pauses_for(l.user_id, l.asset_network_id))
        AND NOT EXISTS (SELECT 1 FROM user_notifications m WHERE m.user_id = l.user_id AND m.subject = 'Withdrawals have resumed' AND m.created_at >= p.ended_at) LOOP
      PERFORM mail_user(x.user_id, 'Withdrawals have resumed', 'The pause has ended. You can request withdrawals again.');
      n := n + 1;
    END LOOP;
  END LOOP;
  FOR a IN SELECT * FROM announcements WHERE delivered_at IS NULL AND retracted_at IS NULL ORDER BY published_at FOR UPDATE LOOP
    INSERT INTO user_notifications (user_id, category, subject, body, announcement_id)
      SELECT id, a.kind, a.title, a.body, a.id FROM users WHERE email_verified_at IS NOT NULL;
    INSERT INTO email_outbox (recipient, subject, body, created_at, next_attempt_at)
      SELECT email, a.title, a.body, clock_timestamp(), clock_timestamp() FROM users
      WHERE email_verified_at IS NOT NULL AND (a.kind = 'MAINTENANCE' OR wants_email(id, 'ANNOUNCEMENT'));
    UPDATE announcements SET delivered_at = clock_timestamp() WHERE id = a.id;
    n := n + 1;
  END LOOP;
  RETURN n;
END $$;

-- ---------- security monitoring ----------
CREATE TABLE security_alerts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind text NOT NULL CHECK (kind IN ('PASSWORD_GUESSING', 'CODE_GUESSING', 'GUESSING_THEN_SIGN_IN', 'ACCOUNT_SWEEP', 'ADMIN_GUESSING', 'ADMIN_SWEEP', 'ADMIN_DENIED')),
  subject text NOT NULL, -- a customer, an administrator, or an IP address
  user_id uuid,
  admin_id uuid,
  events int NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  last_at timestamptz NOT NULL,
  resolved_at timestamptz,
  resolved_by uuid REFERENCES admin_users,
  note text,
  CHECK ((resolved_at IS NULL) = (resolved_by IS NULL) AND (resolved_at IS NULL) = (note IS NULL)),
  CHECK (note IS NULL OR length(trim(note)) >= 10)
);
CREATE UNIQUE INDEX security_alerts_open ON security_alerts (kind, subject) WHERE resolved_at IS NULL;
CREATE FUNCTION security_alert_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE free text[] := '{events,last_at,resolved_at,resolved_by,note}';
BEGIN
  IF TG_OP = 'DELETE' OR OLD.resolved_at IS NOT NULL OR (to_jsonb(NEW) - free) IS DISTINCT FROM (to_jsonb(OLD) - free) THEN
    RAISE EXCEPTION 'security alerts are permanent';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER security_alert_guard BEFORE UPDATE OR DELETE ON security_alerts FOR EACH ROW EXECUTE FUNCTION security_alert_guard();
CREATE INDEX ON login_events (at);
CREATE INDEX ON admin_login_events (at);

INSERT INTO admin_role_permissions VALUES
  ('SUPER_ADMIN', 'security.read'), ('COMPLIANCE', 'security.read'), ('AUDITOR', 'security.read'),
  ('SUPER_ADMIN', 'security.resolve'), ('COMPLIANCE', 'security.resolve'),
  ('SUPER_ADMIN', 'announcements.manage'), ('COMPLIANCE', 'announcements.manage');

-- One open alert per incident. While it is open, new events update it instead of raising more.
CREATE FUNCTION security_scan() RETURNS int LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE t timestamptz := clock_timestamp(); c record; o security_alerts; n int := 0;
BEGIN
  PERFORM pg_advisory_xact_lock(7700);
  FOR c IN
    SELECT 'PASSWORD_GUESSING' AS kind, user_id::text AS subject, user_id, NULL::uuid AS admin_id, count(*)::int AS events, max(at) AS last_at
      FROM login_events WHERE at > t - interval '15 minutes' AND outcome = 'WRONG_PASSWORD' GROUP BY user_id HAVING count(*) >= 5
    -- A wrong code means the password was right.
    UNION ALL SELECT 'CODE_GUESSING', user_id::text, user_id, NULL, count(*)::int, max(at)
      FROM login_events WHERE at > t - interval '15 minutes' AND outcome = 'WRONG_CODE' GROUP BY user_id HAVING count(*) >= 3
    UNION ALL SELECT 'GUESSING_THEN_SIGN_IN', s.user_id::text, s.user_id, NULL, count(*)::int, max(s.at)
      FROM login_events s JOIN login_events f ON f.user_id = s.user_id AND f.outcome IN ('WRONG_PASSWORD', 'WRONG_CODE')
        AND f.at BETWEEN s.at - interval '15 minutes' AND s.at
      WHERE s.at > t - interval '15 minutes' AND s.outcome = 'SUCCESS' GROUP BY s.user_id HAVING count(DISTINCT f.id) >= 5
    UNION ALL SELECT 'ACCOUNT_SWEEP', ip, NULL, NULL, count(DISTINCT user_id)::int, max(at)
      FROM login_events WHERE at > t - interval '1 hour' AND outcome = 'WRONG_PASSWORD' GROUP BY ip HAVING count(DISTINCT user_id) >= 5
    UNION ALL SELECT 'ADMIN_GUESSING', admin_id::text, NULL, admin_id, count(*)::int, max(at)
      FROM admin_login_events WHERE at > t - interval '15 minutes' AND outcome = 'FAILED' AND admin_id IS NOT NULL GROUP BY admin_id HAVING count(*) >= 3
    UNION ALL SELECT 'ADMIN_SWEEP', ip, NULL, NULL, count(*)::int, max(at)
      FROM admin_login_events WHERE at > t - interval '1 hour' AND outcome = 'FAILED' GROUP BY ip HAVING count(*) >= 10
    UNION ALL SELECT 'ADMIN_DENIED', actor_id::text, NULL, actor_id, count(*)::int, max(at)
      FROM audit_logs WHERE seq > (SELECT coalesce(max(seq), 0) - 20000 FROM audit_logs) AND at > t - interval '1 hour'
        AND action = 'security.denied' AND actor_id IS NOT NULL GROUP BY actor_id HAVING count(*) >= 5
  LOOP
    SELECT * INTO o FROM security_alerts WHERE kind = c.kind AND subject = c.subject AND resolved_at IS NULL;
    IF FOUND THEN
      UPDATE security_alerts SET events = greatest(events, c.events), last_at = c.last_at WHERE id = o.id AND c.last_at > last_at;
      CONTINUE;
    END IF;
    -- What a person already looked at is not raised again, only what happened since.
    IF EXISTS (SELECT 1 FROM security_alerts WHERE kind = c.kind AND subject = c.subject AND resolved_at >= c.last_at) THEN CONTINUE; END IF;
    INSERT INTO security_alerts (kind, subject, user_id, admin_id, events, last_at) VALUES (c.kind, c.subject, c.user_id, c.admin_id, c.events, c.last_at);
    n := n + 1;
    IF c.kind IN ('PASSWORD_GUESSING', 'CODE_GUESSING') THEN
      PERFORM mail_user(c.user_id, 'Unusual sign-in attempts', CASE c.kind WHEN 'CODE_GUESSING'
        THEN 'Someone entered your password correctly and then several wrong two-factor codes. If this was not you, change your password now.'
        ELSE 'Someone tried to sign in to your account several times with a wrong password. If this was not you, check that your password is unique and that two-factor authentication is on.' END);
    END IF;
    IF c.kind = 'GUESSING_THEN_SIGN_IN' THEN
      PERFORM mail_user(c.user_id, 'Unusual sign-in attempts', 'Your account was signed in to after several failed attempts. If this was not you, lock your withdrawals on the Security page and change your password now.');
    END IF;
  END LOOP;
  IF n > 0 THEN
    INSERT INTO email_outbox (recipient, subject, body, created_at, next_attempt_at)
      SELECT email, 'Suspicious activity detected', n || ' new security alert(s). Open Security on the administrator site.', t, t
      FROM admin_users WHERE admin_can(id, 'security.read');
    PERFORM audit_write('SYSTEM', NULL, 'security.alerts', NULL, jsonb_build_object('new', n));
  END IF;
  RETURN n;
END $$;

CREATE FUNCTION security_alert_resolve(p_session bytea, p_alert uuid, p_note text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE a uuid := admin_require(p_session, 'security.resolve', true); s security_alerts;
BEGIN
  IF length(trim(coalesce(p_note, ''))) < 10 THEN RAISE EXCEPTION 'INVALID_INPUT: note'; END IF;
  SELECT * INTO s FROM security_alerts WHERE id = p_alert AND resolved_at IS NULL FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'NOT_FOUND'; END IF;
  IF s.admin_id = a THEN RAISE EXCEPTION 'SELF_APPROVAL'; END IF; -- nobody closes an alert about themselves
  UPDATE security_alerts SET resolved_at = clock_timestamp(), resolved_by = a, note = trim(p_note) WHERE id = p_alert;
  PERFORM audit_write('ADMIN', a, 'security.resolved', p_alert::text, jsonb_build_object('kind', s.kind, 'subject', s.subject, 'note', trim(p_note)));
END $$;

-- ---------- services ----------
CREATE TABLE service_incidents (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name text NOT NULL,
  detail text NOT NULL,
  started_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  ended_at timestamptz
);
CREATE UNIQUE INDEX service_incidents_open ON service_incidents (name) WHERE ended_at IS NULL;
CREATE FUNCTION services_broken() RETURNS TABLE (name text, detail text) LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  -- The jobs left out fail in order to report something that has its own alert.
  SELECT 'Background job ' || j.name, 'Failing: ' || coalesce(j.last_error, '') FROM worker_jobs j
    WHERE j.failures >= 3 AND j.name NOT IN ('overdue-reviews', 'withdrawal-monitor', 'services')
  UNION ALL SELECT 'Blockchain observer ' || CASE c.source WHEN 'cp_worker' THEN '1' ELSE '2' END || ' on ' || w.name || ' (' || w.code || ')', 'Nothing read for 10 minutes or more'
    FROM chain_cursors c JOIN networks w ON w.id = c.network_id WHERE w.active AND c.updated_at < clock_timestamp() - interval '10 minutes'
$$;
-- Told once when something breaks, and once when it works again.
CREATE FUNCTION services_check() RETURNS int LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE t timestamptz := clock_timestamp(); r record; n int := 0; b text := '';
BEGIN
  PERFORM pg_advisory_xact_lock(7702);
  FOR r IN SELECT i.* FROM service_incidents i WHERE ended_at IS NULL AND NOT EXISTS (SELECT 1 FROM services_broken() x WHERE x.name = i.name) LOOP
    UPDATE service_incidents SET ended_at = t WHERE id = r.id;
    b := b || 'Working again: ' || r.name || E'\n';
  END LOOP;
  FOR r IN SELECT * FROM services_broken() x WHERE NOT EXISTS (SELECT 1 FROM service_incidents i WHERE i.name = x.name AND ended_at IS NULL) LOOP
    INSERT INTO service_incidents (name, detail, started_at) VALUES (r.name, r.detail, t);
    b := b || r.name || ': ' || r.detail || E'\n';
    n := n + 1;
  END LOOP;
  IF b <> '' THEN
    INSERT INTO email_outbox (recipient, subject, body, created_at, next_attempt_at)
      SELECT email, CASE WHEN n > 0 THEN 'URGENT: service problem' ELSE 'Services are working again' END, b, t, t FROM admin_users WHERE admin_can(id, 'controls.global');
  END IF;
  RETURN n;
END $$;

-- ---------- announcements: two people to publish, one to take back ----------
INSERT INTO approval_kinds VALUES ('ANNOUNCEMENT', 'announcements.manage', 1);
ALTER FUNCTION approval_apply(approval_requests) RENAME TO approval_apply_execution;
CREATE FUNCTION approval_apply(r approval_requests) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF r.kind <> 'ANNOUNCEMENT' THEN PERFORM approval_apply_execution(r); RETURN; END IF;
  -- An announcement must not look like a security or withdrawal message.
  IF EXISTS (SELECT 1 FROM notification_topics WHERE lower(subject) = lower(trim(r.payload->>'title'))) OR r.payload->>'body' ~ '#token=' THEN
    RAISE EXCEPTION 'INVALID_INPUT: title';
  END IF;
  INSERT INTO announcements (kind, title, body, request_id) VALUES (r.payload->>'kind', trim(r.payload->>'title'), trim(r.payload->>'body'), r.id);
END $$;
CREATE FUNCTION announcement_retract(p_session bytea, p_id uuid, p_reason text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE a uuid := admin_require(p_session, 'announcements.manage', true);
BEGIN
  IF length(trim(coalesce(p_reason, ''))) < 10 THEN RAISE EXCEPTION 'INVALID_INPUT: reason'; END IF;
  UPDATE announcements SET retracted_at = clock_timestamp(), retracted_by = a WHERE id = p_id AND retracted_at IS NULL;
  IF NOT FOUND THEN RAISE EXCEPTION 'NOT_FOUND'; END IF;
  PERFORM audit_write('ADMIN', a, 'announcement.retracted', p_id::text, jsonb_build_object('reason', trim(p_reason)));
END $$;

-- ---------- grants ----------
DO $$ DECLARE f regprocedure; BEGIN
  FOR f IN SELECT oid::regprocedure FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND prokind = 'f' LOOP
    EXECUTE format('REVOKE EXECUTE ON FUNCTION %s FROM PUBLIC', f);
  END LOOP;
END $$;
GRANT SELECT ON user_notifications, user_notification_preferences TO cp_web;
GRANT SELECT (id, retracted_at) ON announcements TO cp_web;
GRANT EXECUTE ON FUNCTION notification_read(bytea, uuid), notification_preference(bytea, text, boolean), withdrawals_lock_self(bytea, int),
  wants_email(uuid, text) TO cp_web;
GRANT EXECUTE ON FUNCTION notifications_fanout(), security_scan(), services_check() TO cp_worker;
GRANT SELECT ON announcements, security_alerts, service_incidents TO cp_admin;
GRANT EXECUTE ON FUNCTION security_alert_resolve(bytea, uuid, text), announcement_retract(bytea, uuid, text) TO cp_admin;
