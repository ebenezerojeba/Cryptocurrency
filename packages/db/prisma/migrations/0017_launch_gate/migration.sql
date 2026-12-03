-- Phase 12: what must be in place to operate safely joins the launch gate, and the gate names what it needs.

INSERT INTO launch_items (item) VALUES
  ('RESTORE_DRILL'),       -- a backup restored and verified with npm run db:drill, report attached
  ('OFFSITE_BACKUPS'),     -- encrypted backups in another region or provider, on a schedule
  ('MONITORING'),          -- alerts reach a person: worker jobs, verification, reconciliation, uptime from outside
  ('INCIDENT_RESPONSE'),   -- named people, contact routes and the runbooks in docs/RUNBOOKS.md agreed
  ('WRITE_ONCE_ANCHORS'),  -- ledger anchors stored where nobody can alter them, such as object storage with a retention lock
  ('PRODUCTION_SECRETS'),  -- every key generated for production, held in a secret manager, never reused from elsewhere
  ('ON_CALL_ROTA');        -- someone can act on an alert at any hour, with two-person cover for approvals

-- Every required item, by name: a row that is missing, deleted or never added keeps the gate closed.
CREATE OR REPLACE FUNCTION launch_ready() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT NOT EXISTS (
    SELECT 1 FROM unnest(ARRAY['LICENCE_OR_LEGAL_OPINION', 'CUSTODY_AGREEMENT', 'KYC_AML_PROVIDER', 'PUBLISHED_TERMS',
      'EXTERNAL_SECURITY_REVIEW', 'CLEAN_RECONCILIATION', 'RESTORE_DRILL', 'OFFSITE_BACKUPS', 'MONITORING',
      'INCIDENT_RESPONSE', 'WRITE_ONCE_ANCHORS', 'PRODUCTION_SECRETS', 'ON_CALL_ROTA']) need(item)
    WHERE NOT EXISTS (SELECT 1 FROM launch_items l WHERE l.item = need.item AND l.approved_at IS NOT NULL)
  )
$$;

-- Evidence, once recorded, can be replaced by newer evidence (a later drill, a renewed contract) but never removed.
CREATE FUNCTION launch_item_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' OR NEW.item <> OLD.item
     OR (OLD.approved_at IS NOT NULL AND (NEW.approved_at IS NULL OR NEW.approved_at < OLD.approved_at)) THEN
    RAISE EXCEPTION 'launch evidence cannot be removed';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER launch_item_guard BEFORE UPDATE OR DELETE ON launch_items FOR EACH ROW EXECUTE FUNCTION launch_item_guard();
CREATE TRIGGER no_truncate BEFORE TRUNCATE ON launch_items FOR EACH STATEMENT EXECUTE FUNCTION append_only();

DO $$ DECLARE f regprocedure; BEGIN
  FOR f IN SELECT oid::regprocedure FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND prokind = 'f' LOOP
    EXECUTE format('REVOKE EXECUTE ON FUNCTION %s FROM PUBLIC', f);
  END LOOP;
END $$;
