-- Phase 11 review, finding L-4: some tables refused UPDATE and DELETE but not TRUNCATE, which empties a table in one
-- statement. Only the owner login may truncate, but the guard should not depend on that. Every table that guards its
-- rows now guards against TRUNCATE too.
DO $$ DECLARE t regclass; BEGIN
  FOR t IN
    SELECT DISTINCT c.oid::regclass FROM pg_trigger g JOIN pg_class c ON c.oid = g.tgrelid JOIN pg_proc p ON p.oid = g.tgfoid
    WHERE c.relnamespace = 'public'::regnamespace AND NOT g.tgisinternal
      AND (g.tgtype & 8 <> 0 OR g.tgtype & 16 <> 0) -- on DELETE or UPDATE
      AND (p.proname = 'append_only' OR p.proname LIKE '%\_guard' OR p.proname LIKE '%\_check')
      AND NOT EXISTS (SELECT 1 FROM pg_trigger x WHERE x.tgrelid = c.oid AND NOT x.tgisinternal AND x.tgtype & 32 <> 0)
  LOOP
    EXECUTE format('CREATE TRIGGER no_truncate BEFORE TRUNCATE ON %s FOR EACH STATEMENT EXECUTE FUNCTION append_only()', t);
  END LOOP;
END $$;
