-- Documents and reports are made only from a ledger that was verified recently.

CREATE TABLE ledger_checks (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  at timestamptz NOT NULL DEFAULT clock_timestamp(),
  ledger_seq bigint NOT NULL,
  problems int NOT NULL CHECK (problems >= 0),
  detail text
);
CREATE TRIGGER append_only BEFORE UPDATE OR DELETE ON ledger_checks FOR EACH ROW EXECUTE FUNCTION append_only();
CREATE TRIGGER no_truncate BEFORE TRUNCATE ON ledger_checks FOR EACH STATEMENT EXECUTE FUNCTION append_only();

CREATE FUNCTION ledger_check_run() RETURNS int LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE n int; d text; s bigint; t timestamptz;
BEGIN
  SELECT coalesce(max(seq), 0) INTO s FROM ledger_transactions;
  SELECT count(*), left(string_agg(problem || ' ' || ref, '; '), 500) INTO n, d
    FROM (SELECT * FROM ledger_verify() UNION ALL SELECT 'audit: ' || problem, ref FROM audit_verify()) x;
  -- Stamped with the moment it began, so a slow check is never counted as fresher than it is.
  t := statement_timestamp();
  INSERT INTO ledger_checks (at, ledger_seq, problems, detail) VALUES (t, s, n, d);
  IF n > 0 THEN
    INSERT INTO email_outbox (recipient, subject, body, created_at, next_attempt_at)
      SELECT a.email, 'URGENT: the ledger failed verification', n || ' problem(s) found. Documents and reports are stopped. Investigate at once: ' || d, t, t
      FROM admin_users a WHERE admin_can(a.id, 'controls.global')
        AND NOT EXISTS (SELECT 1 FROM email_outbox m WHERE m.recipient = a.email AND m.subject = 'URGENT: the ledger failed verification' AND m.created_at > t - interval '6 hours');
  END IF;
  RETURN n;
END $$;
CREATE FUNCTION ledger_verified() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT coalesce((SELECT problems = 0 AND at > clock_timestamp() - interval '2 hours' FROM ledger_checks ORDER BY id DESC LIMIT 1), false)
$$;

INSERT INTO admin_role_permissions VALUES
  ('SUPER_ADMIN', 'reports.read'), ('FINANCE', 'reports.read'), ('AUDITOR', 'reports.read'),
  ('SUPER_ADMIN', 'reports.export'), ('FINANCE', 'reports.export'), ('AUDITOR', 'reports.export');
-- Recorded before anything is read, so data never leaves without a trace.
CREATE FUNCTION report_export_begin(p_session bytea, p_kind text, p_from date, p_to date) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE a uuid := admin_require(p_session, 'reports.export', true);
BEGIN
  IF p_kind IS NULL OR p_kind NOT IN ('POSITION', 'MOVEMENTS', 'LEDGER') OR p_from IS NULL OR p_to IS NULL THEN RAISE EXCEPTION 'INVALID_INPUT: report'; END IF;
  PERFORM audit_write('ADMIN', a, 'report.exported', p_kind, jsonb_build_object('from', p_from, 'to', p_to));
END $$;

CREATE INDEX ON ledger_transactions (created_at);

DO $$ DECLARE f regprocedure; BEGIN
  FOR f IN SELECT oid::regprocedure FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND prokind = 'f' LOOP
    EXECUTE format('REVOKE EXECUTE ON FUNCTION %s FROM PUBLIC', f);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION ledger_verified() TO cp_web, cp_admin;
GRANT EXECUTE ON FUNCTION ledger_check_run() TO cp_worker;
GRANT EXECUTE ON FUNCTION report_export_begin(bytea, text, date, date) TO cp_admin;
GRANT SELECT ON ledger_checks TO cp_admin;
