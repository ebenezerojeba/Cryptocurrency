-- Support tickets, help centre and academy articles, and announcements for chosen countries.

-- ---------- support tickets ----------
CREATE TABLE support_tickets (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  number bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
  user_id uuid NOT NULL REFERENCES users,
  category text NOT NULL CHECK (category IN ('ACCOUNT', 'IDENTITY', 'DEPOSIT', 'WITHDRAWAL', 'SECURITY', 'DOCUMENTS', 'OTHER')),
  subject text NOT NULL CHECK (length(subject) BETWEEN 5 AND 120 AND subject = trim(subject) AND subject !~ '[[:cntrl:]]'),
  status text NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN', 'ANSWERED', 'CLOSED')),
  assigned_to uuid REFERENCES admin_users,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  closed_at timestamptz,
  CHECK ((status = 'CLOSED') = (closed_at IS NOT NULL))
);
CREATE INDEX ON support_tickets (user_id, updated_at DESC);
CREATE INDEX ON support_tickets (status, updated_at);
-- Who asked, what was asked and when never change. Tickets are never deleted.
CREATE FUNCTION ticket_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' OR NEW.id IS DISTINCT FROM OLD.id OR NEW.number IS DISTINCT FROM OLD.number OR NEW.user_id IS DISTINCT FROM OLD.user_id
     OR NEW.category IS DISTINCT FROM OLD.category OR NEW.subject IS DISTINCT FROM OLD.subject OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'support tickets are permanent';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER ticket_guard BEFORE UPDATE OR DELETE ON support_tickets FOR EACH ROW EXECUTE FUNCTION ticket_guard();
CREATE TRIGGER no_truncate BEFORE TRUNCATE ON support_tickets FOR EACH STATEMENT EXECUTE FUNCTION append_only();

CREATE TABLE support_messages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  ticket_id uuid NOT NULL REFERENCES support_tickets,
  admin_id uuid REFERENCES admin_users, -- null: written by the customer
  internal boolean NOT NULL DEFAULT false, -- a note between staff, never shown to the customer
  body text NOT NULL CHECK (length(body) BETWEEN 2 AND 5000 AND body = trim(body)),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK (admin_id IS NOT NULL OR NOT internal)
);
CREATE INDEX ON support_messages (ticket_id, created_at);
CREATE TRIGGER append_only BEFORE UPDATE OR DELETE ON support_messages FOR EACH ROW EXECUTE FUNCTION append_only();
CREATE TRIGGER no_truncate BEFORE TRUNCATE ON support_messages FOR EACH STATEMENT EXECUTE FUNCTION append_only();

INSERT INTO notification_topics VALUES
  ('Support replied to your request', 'ACCOUNT', false), ('Your support request was closed', 'ACCOUNT', false);

-- ---------- the customer's side: only their own tickets, only through these functions ----------
CREATE FUNCTION ticket_open(p_session bytea, p_category text, p_subject text, p_body text) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE u uuid := user_require(p_session, false); t uuid;
BEGIN
  PERFORM pg_advisory_xact_lock(7800, hashtext(u::text)); -- so two requests at once cannot both pass the limits
  IF (SELECT count(*) FROM support_tickets WHERE user_id = u AND status <> 'CLOSED') >= 5
     OR (SELECT count(*) FROM support_tickets WHERE user_id = u AND created_at > clock_timestamp() - interval '1 day') >= 10 THEN
    RAISE EXCEPTION 'TOO_MANY_TICKETS';
  END IF;
  INSERT INTO support_tickets (user_id, category, subject) VALUES (u, p_category, trim(p_subject)) RETURNING id INTO t;
  INSERT INTO support_messages (ticket_id, body) VALUES (t, trim(p_body));
  PERFORM audit_write('CUSTOMER', u, 'ticket.opened', t::text, jsonb_build_object('category', p_category));
  RETURN t;
END $$;

CREATE FUNCTION ticket_reply(p_session bytea, p_id uuid, p_body text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE u uuid := user_require(p_session, false); k support_tickets;
BEGIN
  PERFORM pg_advisory_xact_lock(7800, hashtext(u::text));
  SELECT * INTO k FROM support_tickets WHERE id = p_id AND user_id = u FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'NOT_FOUND'; END IF;
  IF k.status = 'CLOSED' AND k.closed_at < clock_timestamp() - interval '30 days' THEN RAISE EXCEPTION 'TICKET_CLOSED'; END IF;
  IF (SELECT count(*) FROM support_messages m JOIN support_tickets x ON x.id = m.ticket_id
      WHERE x.user_id = u AND m.admin_id IS NULL AND m.created_at > clock_timestamp() - interval '1 hour') >= 20 THEN
    RAISE EXCEPTION 'TOO_MANY_TICKETS';
  END IF;
  INSERT INTO support_messages (ticket_id, body) VALUES (p_id, trim(p_body));
  UPDATE support_tickets SET status = 'OPEN', closed_at = NULL, updated_at = clock_timestamp() WHERE id = p_id;
  PERFORM audit_write('CUSTOMER', u, 'ticket.replied', p_id::text, jsonb_build_object('reopened', k.status = 'CLOSED'));
END $$;

CREATE FUNCTION ticket_close(p_session bytea, p_id uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE u uuid := user_require(p_session, false);
BEGIN
  UPDATE support_tickets SET status = 'CLOSED', closed_at = clock_timestamp(), updated_at = clock_timestamp()
    WHERE id = p_id AND user_id = u AND status <> 'CLOSED';
  IF NOT FOUND THEN RAISE EXCEPTION 'NOT_FOUND'; END IF;
  PERFORM audit_write('CUSTOMER', u, 'ticket.closed', p_id::text, '{}');
END $$;

-- p_id null: the newest 100. Never another customer's.
CREATE FUNCTION tickets_mine(p_session bytea, p_id uuid)
RETURNS TABLE (id uuid, number bigint, category text, subject text, status text, created_at timestamptz, updated_at timestamptz, closed_at timestamptz, can_reply boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT t.id, t.number, t.category, t.subject, t.status, t.created_at, t.updated_at, t.closed_at,
         t.status <> 'CLOSED' OR t.closed_at >= clock_timestamp() - interval '30 days'
  FROM support_tickets t WHERE t.user_id = user_require(p_session, false) AND (p_id IS NULL OR t.id = p_id)
  ORDER BY t.updated_at DESC LIMIT 100
$$;
-- Staff are shown as "Support", without names: a customer should never be asked to trust a named person.
CREATE FUNCTION ticket_messages(p_session bytea, p_id uuid) RETURNS TABLE (id uuid, at timestamptz, from_support boolean, body text)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE u uuid := user_require(p_session, false);
BEGIN
  IF NOT EXISTS (SELECT 1 FROM support_tickets t WHERE t.id = p_id AND t.user_id = u) THEN RAISE EXCEPTION 'NOT_FOUND'; END IF;
  RETURN QUERY SELECT m.id, m.created_at, m.admin_id IS NOT NULL, m.body FROM support_messages m
    WHERE m.ticket_id = p_id AND NOT m.internal ORDER BY m.created_at, m.id;
END $$;

-- ---------- the support desk ----------
INSERT INTO admin_role_permissions VALUES
  ('SUPER_ADMIN', 'support.read'), ('SUPPORT', 'support.read'), ('COMPLIANCE', 'support.read'),
  ('SUPER_ADMIN', 'support.reply'), ('SUPPORT', 'support.reply'),
  ('SUPER_ADMIN', 'content.manage'), ('CONTENT', 'content.manage'), ('COMPLIANCE', 'content.manage');

CREATE FUNCTION ticket_take(p_session bytea, p_id uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE a uuid := admin_require(p_session, 'support.reply', false); was uuid;
BEGIN
  SELECT assigned_to INTO was FROM support_tickets WHERE id = p_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'NOT_FOUND'; END IF;
  UPDATE support_tickets SET assigned_to = a WHERE id = p_id;
  PERFORM audit_write('ADMIN', a, 'ticket.taken', p_id::text, jsonb_build_object('from', was));
END $$;

CREATE FUNCTION ticket_answer(p_session bytea, p_id uuid, p_body text, p_internal boolean) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
-- What the customer will see needs a fresh two-factor confirmation. A note between staff does not.
DECLARE a uuid := admin_require(p_session, 'support.reply', NOT coalesce(p_internal, false)); k support_tickets;
BEGIN
  IF p_internal IS NULL THEN RAISE EXCEPTION 'INVALID_INPUT: internal'; END IF;
  SELECT * INTO k FROM support_tickets WHERE id = p_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'NOT_FOUND'; END IF;
  INSERT INTO support_messages (ticket_id, admin_id, internal, body) VALUES (p_id, a, p_internal, trim(p_body));
  IF NOT p_internal THEN
    UPDATE support_tickets SET status = 'ANSWERED', closed_at = NULL, updated_at = clock_timestamp(), assigned_to = coalesce(assigned_to, a) WHERE id = p_id;
    -- The reply itself stays in the account. An email that carried it could be imitated, or read by someone else.
    PERFORM mail_user(k.user_id, 'Support replied to your request', 'There is a reply to your request #' || k.number || ', "' || k.subject
      || '". Sign in and open Support to read it. We never ask for your password, two-factor codes or recovery codes.');
  END IF;
  PERFORM audit_write('ADMIN', a, CASE WHEN p_internal THEN 'ticket.noted' ELSE 'ticket.answered' END, p_id::text, jsonb_build_object('length', length(trim(p_body))));
END $$;

CREATE FUNCTION ticket_set_status(p_session bytea, p_id uuid, p_status text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE a uuid := admin_require(p_session, 'support.reply', true); was text;
BEGIN
  IF p_status IS NULL OR p_status NOT IN ('OPEN', 'CLOSED') THEN RAISE EXCEPTION 'INVALID_INPUT: status'; END IF;
  SELECT status INTO was FROM support_tickets WHERE id = p_id FOR UPDATE;
  IF NOT FOUND OR (was = 'CLOSED') = (p_status = 'CLOSED') THEN RAISE EXCEPTION 'NOT_FOUND'; END IF;
  UPDATE support_tickets SET status = p_status, updated_at = clock_timestamp(),
    closed_at = CASE WHEN p_status = 'CLOSED' THEN clock_timestamp() END WHERE id = p_id;
  PERFORM audit_write('ADMIN', a, CASE WHEN p_status = 'CLOSED' THEN 'ticket.closed' ELSE 'ticket.reopened' END, p_id::text, '{}');
END $$;

-- Answered and then silent for 14 days: closed, and the customer is told. They can still reply for 30 days.
CREATE FUNCTION support_housekeeping() RETURNS int LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE k record; n int := 0;
BEGIN
  FOR k IN UPDATE support_tickets SET status = 'CLOSED', closed_at = clock_timestamp()
      WHERE status = 'ANSWERED' AND updated_at < clock_timestamp() - interval '14 days' RETURNING id, user_id, number, subject LOOP
    PERFORM mail_user(k.user_id, 'Your support request was closed', 'Your request #' || k.number || ', "' || k.subject
      || '", was closed because there was no reply for 14 days. You can reply to it within 30 days to open it again.');
    PERFORM audit_write('SYSTEM', NULL, 'ticket.closed', k.id::text, '{"reason":"no reply for 14 days"}');
    n := n + 1;
  END LOOP;
  RETURN n;
END $$;

-- ---------- help centre and academy: two people to publish, one to take back ----------
CREATE TABLE articles (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  section text NOT NULL CHECK (section IN ('HELP', 'ACADEMY')),
  topic text NOT NULL,
  slug text NOT NULL CHECK (slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$' AND length(slug) <= 80),
  locale text NOT NULL DEFAULT 'en' CHECK (locale ~ '^[a-z]{2}$'),
  title text NOT NULL CHECK (length(title) BETWEEN 5 AND 120 AND title = trim(title) AND title !~ '[[:cntrl:]]'),
  summary text NOT NULL CHECK (length(summary) BETWEEN 10 AND 300 AND summary = trim(summary) AND summary !~ '[[:cntrl:]]'),
  body text NOT NULL CHECK (length(body) BETWEEN 50 AND 20000 AND body = trim(body)),
  request_id uuid NOT NULL UNIQUE REFERENCES approval_requests,
  published_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  superseded_at timestamptz,
  retracted_at timestamptz,
  retracted_by uuid REFERENCES admin_users,
  CHECK ((retracted_at IS NULL) = (retracted_by IS NULL)),
  CHECK (CASE section WHEN 'HELP' THEN topic IN ('ACCOUNT', 'IDENTITY', 'DEPOSITS', 'WITHDRAWALS', 'SECURITY', 'DOCUMENTS')
    ELSE topic IN ('BEGINNER', 'BITCOIN', 'ETHEREUM', 'WALLETS', 'BLOCKCHAIN', 'RISK', 'SECURITY') END)
);
CREATE UNIQUE INDEX articles_live ON articles (section, slug, locale) WHERE superseded_at IS NULL AND retracted_at IS NULL;
CREATE FUNCTION article_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE free text[] := '{superseded_at,retracted_at,retracted_by}';
BEGIN
  IF TG_OP = 'DELETE' OR (to_jsonb(NEW) - free) IS DISTINCT FROM (to_jsonb(OLD) - free)
     OR (OLD.superseded_at IS NOT NULL AND NEW.superseded_at IS DISTINCT FROM OLD.superseded_at)
     OR (OLD.retracted_at IS NOT NULL AND NEW.retracted_at IS DISTINCT FROM OLD.retracted_at) THEN
    RAISE EXCEPTION 'articles are permanent';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER article_guard BEFORE UPDATE OR DELETE ON articles FOR EACH ROW EXECUTE FUNCTION article_guard();
CREATE TRIGGER no_truncate BEFORE TRUNCATE ON articles FOR EACH STATEMENT EXECUTE FUNCTION append_only();
-- What the public sees: the current version of each article, nothing withdrawn.
CREATE VIEW published_articles AS
  SELECT id, section, topic, slug, locale, title, summary, body, published_at FROM articles
  WHERE superseded_at IS NULL AND retracted_at IS NULL;

INSERT INTO approval_kinds VALUES ('ARTICLE_PUBLISH', 'content.manage', 1);
ALTER FUNCTION approval_apply(approval_requests) RENAME TO approval_apply_announcements;
CREATE FUNCTION approval_apply(r approval_requests) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE p jsonb := r.payload; t timestamptz := clock_timestamp();
BEGIN
  IF r.kind <> 'ARTICLE_PUBLISH' THEN PERFORM approval_apply_announcements(r); RETURN; END IF;
  -- A new version replaces the one people see now, in the same moment.
  UPDATE articles SET superseded_at = t WHERE section = p->>'section' AND slug = p->>'slug' AND locale = coalesce(p->>'locale', 'en')
    AND superseded_at IS NULL AND retracted_at IS NULL;
  INSERT INTO articles (section, topic, slug, locale, title, summary, body, request_id, published_at)
    VALUES (p->>'section', p->>'topic', p->>'slug', coalesce(p->>'locale', 'en'), trim(p->>'title'), trim(p->>'summary'), trim(p->>'body'), r.id, t);
END $$;
CREATE FUNCTION article_retract(p_session bytea, p_id uuid, p_reason text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE a uuid := admin_require(p_session, 'content.manage', true);
BEGIN
  IF length(trim(coalesce(p_reason, ''))) < 10 THEN RAISE EXCEPTION 'INVALID_INPUT: reason'; END IF;
  UPDATE articles SET retracted_at = clock_timestamp(), retracted_by = a WHERE id = p_id AND retracted_at IS NULL AND superseded_at IS NULL;
  IF NOT FOUND THEN RAISE EXCEPTION 'NOT_FOUND'; END IF;
  PERFORM audit_write('ADMIN', a, 'article.retracted', p_id::text, jsonb_build_object('reason', trim(p_reason)));
END $$;

-- ---------- announcements for chosen countries ----------
ALTER TABLE announcements ADD COLUMN countries text[] CHECK (countries IS NULL OR cardinality(countries) BETWEEN 1 AND 250);
-- Taken from the approved request itself, so what was approved is exactly who receives it.
CREATE FUNCTION announcement_countries() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE c jsonb;
BEGIN
  SELECT payload->'countries' INTO c FROM approval_requests WHERE id = NEW.request_id;
  IF c IS NULL OR c = 'null'::jsonb OR c = '[]'::jsonb THEN NEW.countries := NULL; RETURN NEW; END IF;
  IF jsonb_typeof(c) <> 'array' OR EXISTS (SELECT 1 FROM jsonb_array_elements(c) e
      WHERE jsonb_typeof(e) <> 'string' OR NOT EXISTS (SELECT 1 FROM jurisdictions j WHERE j.code = e #>> '{}')) THEN
    RAISE EXCEPTION 'INVALID_INPUT: countries';
  END IF;
  NEW.countries := ARRAY(SELECT DISTINCT e FROM jsonb_array_elements_text(c) e ORDER BY 1);
  RETURN NEW;
END $$;
CREATE TRIGGER announcement_countries BEFORE INSERT ON announcements FOR EACH ROW EXECUTE FUNCTION announcement_countries();

CREATE OR REPLACE FUNCTION notifications_fanout() RETURNS int LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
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
      SELECT u.id, a.kind, a.title, a.body, a.id FROM users u
      WHERE u.email_verified_at IS NOT NULL AND (a.countries IS NULL OR (SELECT country FROM user_profiles WHERE user_id = u.id) = ANY (a.countries));
    INSERT INTO email_outbox (recipient, subject, body, created_at, next_attempt_at)
      SELECT u.email, a.title, a.body, clock_timestamp(), clock_timestamp() FROM users u
      WHERE u.email_verified_at IS NOT NULL AND (a.kind = 'MAINTENANCE' OR wants_email(u.id, 'ANNOUNCEMENT'))
        AND (a.countries IS NULL OR (SELECT country FROM user_profiles WHERE user_id = u.id) = ANY (a.countries));
    UPDATE announcements SET delivered_at = clock_timestamp() WHERE id = a.id;
    n := n + 1;
  END LOOP;
  RETURN n;
END $$;

-- ---------- grants ----------
DO $$ DECLARE f regprocedure; BEGIN
  FOR f IN SELECT oid::regprocedure FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND prokind = 'f' LOOP
    EXECUTE format('REVOKE EXECUTE ON FUNCTION %s FROM PUBLIC', f);
  END LOOP;
END $$;
REVOKE ALL ON published_articles FROM PUBLIC;
GRANT SELECT ON published_articles TO cp_web;
GRANT EXECUTE ON FUNCTION ticket_open(bytea, text, text, text), ticket_reply(bytea, uuid, text), ticket_close(bytea, uuid),
  tickets_mine(bytea, uuid), ticket_messages(bytea, uuid) TO cp_web;
GRANT SELECT ON support_tickets, support_messages, articles TO cp_admin;
GRANT EXECUTE ON FUNCTION ticket_take(bytea, uuid), ticket_answer(bytea, uuid, text, boolean), ticket_set_status(bytea, uuid, text),
  article_retract(bytea, uuid, text) TO cp_admin;
GRANT EXECUTE ON FUNCTION support_housekeeping() TO cp_worker;
