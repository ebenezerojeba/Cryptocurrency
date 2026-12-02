-- Transparency reports that anyone can check, and membership levels that promise nothing about returns.

-- ---------- transparency reports ----------
-- A report is shown only after the platform itself downloaded the document and its fingerprint matched what two
-- people approved. It is checked again every day, and hidden for good if the document changes.
CREATE TABLE transparency_reports (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind text NOT NULL CHECK (kind IN ('PROOF_OF_RESERVES', 'AUDIT', 'SECURITY_ASSESSMENT')),
  title text NOT NULL CHECK (length(title) BETWEEN 5 AND 160 AND title = trim(title) AND title !~ '[[:cntrl:]]'),
  issuer text NOT NULL CHECK (length(issuer) BETWEEN 2 AND 120 AND issuer = trim(issuer) AND issuer !~ '[[:cntrl:]]'),
  summary text NOT NULL CHECK (length(summary) BETWEEN 10 AND 1000 AND summary = trim(summary)),
  period_end date NOT NULL,
  document_url text NOT NULL CHECK (length(document_url) <= 500 AND document_url ~ '^https://[A-Za-z0-9.-]+\.[A-Za-z]{2,}(:[0-9]+)?(/[^[:space:]]*)?$'),
  document_sha256 bytea NOT NULL CHECK (length(document_sha256) = 32),
  request_id uuid NOT NULL UNIQUE REFERENCES approval_requests,
  published_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  checked_at timestamptz,  -- the last download, whatever its result
  verified_at timestamptz, -- the first time the document matched
  failed_at timestamptz,   -- the document did not match, or could not be fetched for 7 days
  failure text,
  retracted_at timestamptz,
  retracted_by uuid REFERENCES admin_users,
  CHECK (period_end <= (published_at AT TIME ZONE 'UTC')::date),
  CHECK ((retracted_at IS NULL) = (retracted_by IS NULL)),
  CHECK ((failed_at IS NULL) = (failure IS NULL))
);
CREATE FUNCTION transparency_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE free text[] := '{checked_at,verified_at,failed_at,failure,retracted_at,retracted_by}';
BEGIN
  IF TG_OP = 'DELETE' OR (to_jsonb(NEW) - free) IS DISTINCT FROM (to_jsonb(OLD) - free)
     OR (OLD.verified_at IS NOT NULL AND NEW.verified_at IS DISTINCT FROM OLD.verified_at)
     OR (OLD.failed_at IS NOT NULL AND (NEW.failed_at IS DISTINCT FROM OLD.failed_at OR NEW.failure IS DISTINCT FROM OLD.failure))
     OR (OLD.retracted_at IS NOT NULL AND NEW.retracted_at IS DISTINCT FROM OLD.retracted_at) THEN
    RAISE EXCEPTION 'transparency reports are permanent';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER transparency_guard BEFORE UPDATE OR DELETE ON transparency_reports FOR EACH ROW EXECUTE FUNCTION transparency_guard();
CREATE TRIGGER no_truncate BEFORE TRUNCATE ON transparency_reports FOR EACH STATEMENT EXECUTE FUNCTION append_only();
CREATE VIEW public_transparency_reports AS
  SELECT id, kind, title, issuer, summary, period_end, document_url, encode(document_sha256, 'hex') AS document_sha256,
         published_at, verified_at, checked_at
  FROM transparency_reports WHERE verified_at IS NOT NULL AND failed_at IS NULL AND retracted_at IS NULL;

INSERT INTO admin_role_permissions VALUES
  ('SUPER_ADMIN', 'transparency.manage'), ('COMPLIANCE', 'transparency.manage'),
  ('SUPER_ADMIN', 'loyalty.manage'), ('COMPLIANCE', 'loyalty.manage');
INSERT INTO approval_kinds VALUES ('TRANSPARENCY_PUBLISH', 'transparency.manage', 1), ('LOYALTY_LEVELS', 'loyalty.manage', 1);

-- What the worker must download now: new reports, and verified ones not checked for a day.
CREATE FUNCTION transparency_due() RETURNS TABLE (id uuid, document_url text, document_sha256 text, published_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT r.id, r.document_url, encode(r.document_sha256, 'hex'), r.published_at FROM transparency_reports r
  WHERE r.retracted_at IS NULL AND r.failed_at IS NULL
    AND (r.checked_at IS NULL OR r.checked_at < clock_timestamp() - CASE WHEN r.verified_at IS NULL THEN interval '10 minutes' ELSE interval '1 day' END)
  ORDER BY r.published_at LIMIT 20
$$;
-- p_matched: true, the fingerprint matched; false, it did not; null, the document could not be fetched.
CREATE FUNCTION transparency_checked(p_id uuid, p_matched boolean, p_detail text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE r transparency_reports; t timestamptz := clock_timestamp(); why text;
BEGIN
  SELECT * INTO r FROM transparency_reports WHERE id = p_id FOR UPDATE;
  IF NOT FOUND OR r.retracted_at IS NOT NULL OR r.failed_at IS NOT NULL THEN RETURN; END IF;
  IF p_matched THEN
    UPDATE transparency_reports SET checked_at = t, verified_at = coalesce(verified_at, t) WHERE id = p_id;
    IF r.verified_at IS NULL THEN
      PERFORM audit_write('SYSTEM', NULL, 'transparency.verified', p_id::text, '{}');
    END IF;
    RETURN;
  END IF;
  IF p_matched IS NULL AND coalesce(r.verified_at, r.published_at) > t - interval '7 days' THEN
    UPDATE transparency_reports SET checked_at = t WHERE id = p_id; -- try again later
    RETURN;
  END IF;
  why := CASE WHEN p_matched IS NULL THEN 'The document could not be downloaded for 7 days: ' ELSE 'The document does not match the approved fingerprint: ' END
    || left(coalesce(p_detail, ''), 300);
  UPDATE transparency_reports SET checked_at = t, failed_at = t, failure = why WHERE id = p_id;
  PERFORM audit_write('SYSTEM', NULL, 'transparency.failed', p_id::text, jsonb_build_object('failure', why));
  INSERT INTO email_outbox (recipient, subject, body, created_at, next_attempt_at)
    SELECT a.email, 'URGENT: a transparency report was withdrawn', '"' || r.title || '" is no longer shown. ' || why, t, t
    FROM admin_users a WHERE admin_can(a.id, 'transparency.manage');
END $$;
CREATE FUNCTION transparency_retract(p_session bytea, p_id uuid, p_reason text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE a uuid := admin_require(p_session, 'transparency.manage', true);
BEGIN
  IF length(trim(coalesce(p_reason, ''))) < 10 THEN RAISE EXCEPTION 'INVALID_INPUT: reason'; END IF;
  UPDATE transparency_reports SET retracted_at = clock_timestamp(), retracted_by = a WHERE id = p_id AND retracted_at IS NULL;
  IF NOT FOUND THEN RAISE EXCEPTION 'NOT_FOUND'; END IF;
  PERFORM audit_write('ADMIN', a, 'transparency.retracted', p_id::text, jsonb_build_object('reason', trim(p_reason)));
END $$;

-- What the public may see of custody and availability: facts from the records, without internal detail.
CREATE VIEW public_custody AS
  SELECT a.symbol, a.name AS asset, w.name AS network, w.is_test, v.provider
  FROM asset_networks n JOIN assets a ON a.id = n.asset_id JOIN networks w ON w.id = n.network_id
  LEFT JOIN custody_vaults v ON v.id = n.vault_id AND v.kind = 'CUSTOMER'
  WHERE a.active AND w.active;
CREATE VIEW public_incidents AS
  SELECT started_at, ended_at FROM service_incidents WHERE ended_at IS NULL OR ended_at > clock_timestamp() - interval '90 days';

-- ---------- membership levels ----------
-- Levels reward time as a verified customer and use of the service. They never change what an investment earns,
-- and their benefits may not say otherwise.
CREATE TABLE loyalty_levels (
  level text PRIMARY KEY CHECK (level IN ('BRONZE', 'SILVER', 'GOLD', 'PLATINUM')),
  rank int NOT NULL UNIQUE CHECK (rank BETWEEN 1 AND 4),
  min_days int NOT NULL CHECK (min_days BETWEEN 0 AND 3650),
  min_deposits int NOT NULL CHECK (min_deposits BETWEEN 0 AND 10000),
  priority_support boolean NOT NULL,
  benefits text[] NOT NULL CHECK (cardinality(benefits) <= 6),
  request_id uuid NOT NULL REFERENCES approval_requests
);
CREATE FUNCTION loyalty_benefit_ok(p text) RETURNS boolean LANGUAGE sql IMMUTABLE AS $$
  SELECT p IS NOT NULL AND length(p) BETWEEN 5 AND 200 AND p = trim(p) AND p !~ '[[:cntrl:]]'
    AND p !~* '\m(returns?|yield\w*|interest|profit\w*|earn\w*|gains?|guarantee\w*|apy|apr|bonus\w*|rewards?|cashback)\M' AND p !~ '%'
$$;
CREATE FUNCTION loyalty_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM unnest(NEW.benefits) b WHERE NOT loyalty_benefit_ok(b)) THEN RAISE EXCEPTION 'INVALID_INPUT: benefits'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER loyalty_guard BEFORE INSERT OR UPDATE ON loyalty_levels FOR EACH ROW EXECUTE FUNCTION loyalty_guard();

-- The highest level a customer meets now. None while unverified or restricted, or while no levels are set.
CREATE FUNCTION loyalty_level(p_user uuid) RETURNS text LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT l.level FROM loyalty_levels l, LATERAL (
    SELECT (SELECT min(k.decided_at) FROM kyc_records k WHERE k.user_id = p_user AND k.status = 'APPROVED') AS since,
           (SELECT count(*) FROM deposits d WHERE d.user_id = p_user AND d.status = 'CREDITED') AS deposits
  ) s
  WHERE user_kyc_approved(p_user) AND (SELECT status FROM users WHERE id = p_user) = 'ACTIVE'
    AND s.since <= clock_timestamp() - make_interval(days => l.min_days) AND s.deposits >= l.min_deposits
  ORDER BY l.rank DESC LIMIT 1
$$;
-- The customer's own view: where they are, and what the next level needs.
CREATE FUNCTION loyalty_status(p_session bytea)
RETURNS TABLE (level text, verified_since timestamptz, deposits bigint, next_level text, next_min_days int, next_min_deposits int)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE u uuid := user_require(p_session, false); cur text := loyalty_level(u); r int;
BEGIN
  SELECT l.rank INTO r FROM loyalty_levels l WHERE l.level = cur;
  RETURN QUERY SELECT cur,
    CASE WHEN user_kyc_approved(u) THEN (SELECT min(k.decided_at) FROM kyc_records k WHERE k.user_id = u AND k.status = 'APPROVED') END,
    (SELECT count(*) FROM deposits d WHERE d.user_id = u AND d.status = 'CREDITED'),
    n.level, n.min_days, n.min_deposits
  FROM (SELECT 1) one LEFT JOIN LATERAL (
    SELECT l.level, l.min_days, l.min_deposits FROM loyalty_levels l WHERE l.rank > coalesce(r, 0) ORDER BY l.rank LIMIT 1
  ) n ON true;
END $$;

ALTER FUNCTION approval_apply(approval_requests) RENAME TO approval_apply_articles;
CREATE FUNCTION approval_apply(r approval_requests) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE p jsonb := r.payload; x jsonb; i int := 0; prev loyalty_levels; d bytea;
BEGIN
  IF r.kind = 'TRANSPARENCY_PUBLISH' THEN
    IF coalesce(p->>'sha256', '') !~ '^[0-9a-fA-F]{64}$' THEN RAISE EXCEPTION 'INVALID_INPUT: sha256'; END IF;
    d := decode(p->>'sha256', 'hex');
    INSERT INTO transparency_reports (kind, title, issuer, summary, period_end, document_url, document_sha256, request_id)
      VALUES (p->>'kind', trim(p->>'title'), trim(p->>'issuer'), trim(p->>'summary'), (p->>'periodEnd')::date, p->>'url', d, r.id);
  ELSIF r.kind = 'LOYALTY_LEVELS' THEN
    -- The whole set is replaced at once. An empty set turns membership levels off.
    IF jsonb_typeof(p->'levels') IS DISTINCT FROM 'array' OR jsonb_array_length(p->'levels') > 4 THEN RAISE EXCEPTION 'INVALID_INPUT: levels'; END IF;
    DELETE FROM loyalty_levels;
    FOR x IN SELECT * FROM jsonb_array_elements(p->'levels') LOOP
      i := i + 1;
      IF x->>'level' IS DISTINCT FROM (ARRAY['BRONZE', 'SILVER', 'GOLD', 'PLATINUM'])[i] OR jsonb_typeof(x->'benefits') IS DISTINCT FROM 'array'
         OR jsonb_typeof(x->'prioritySupport') IS DISTINCT FROM 'boolean' THEN
        RAISE EXCEPTION 'INVALID_INPUT: levels';
      END IF;
      INSERT INTO loyalty_levels VALUES (x->>'level', i, (x->>'minDays')::int, (x->>'minDeposits')::int, (x->>'prioritySupport')::boolean,
        ARRAY(SELECT jsonb_array_elements_text(x->'benefits')), r.id);
      -- Each level asks for more than the one below it.
      SELECT * INTO prev FROM loyalty_levels WHERE rank = i - 1;
      IF FOUND AND ((x->>'minDays')::int < prev.min_days OR (x->>'minDeposits')::int < prev.min_deposits
                    OR ((x->>'minDays')::int = prev.min_days AND (x->>'minDeposits')::int = prev.min_deposits)) THEN
        RAISE EXCEPTION 'INVALID_INPUT: levels';
      END IF;
    END LOOP;
  ELSE
    PERFORM approval_apply_articles(r);
  END IF;
END $$;

-- ---------- grants ----------
DO $$ DECLARE f regprocedure; BEGIN
  FOR f IN SELECT oid::regprocedure FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND prokind = 'f' LOOP
    EXECUTE format('REVOKE EXECUTE ON FUNCTION %s FROM PUBLIC', f);
  END LOOP;
END $$;
REVOKE ALL ON public_transparency_reports, public_custody, public_incidents FROM PUBLIC;
GRANT SELECT ON public_transparency_reports, public_custody, public_incidents TO cp_web;
GRANT SELECT ON loyalty_levels TO cp_web, cp_admin;
GRANT EXECUTE ON FUNCTION loyalty_status(bytea) TO cp_web;
GRANT EXECUTE ON FUNCTION loyalty_level(uuid) TO cp_admin;
GRANT SELECT ON transparency_reports TO cp_admin;
GRANT EXECUTE ON FUNCTION transparency_retract(bytea, uuid, text) TO cp_admin;
GRANT EXECUTE ON FUNCTION transparency_due(), transparency_checked(uuid, boolean, text) TO cp_worker;
