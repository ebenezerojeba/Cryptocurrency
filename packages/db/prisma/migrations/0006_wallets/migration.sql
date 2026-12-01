-- Approval-gated asset administration, custody vaults, deposit addresses, launch gate, external wallets.

-- ---------- environment and launch gate ----------
-- Set once per database by its owner. Services refuse to start when APP_ENV disagrees.
CREATE TABLE platform_environment (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  name text NOT NULL CHECK (name IN ('development', 'staging', 'production'))
);
INSERT INTO platform_environment VALUES (true, 'development');

CREATE TABLE launch_items (
  item text PRIMARY KEY,
  evidence text,
  approved_at timestamptz,
  CHECK ((evidence IS NULL) = (approved_at IS NULL)),
  CHECK (evidence IS NULL OR length(trim(evidence)) >= 10)
);
INSERT INTO launch_items (item) VALUES ('LICENCE_OR_LEGAL_OPINION'), ('CUSTODY_AGREEMENT'), ('KYC_AML_PROVIDER'),
  ('PUBLISHED_TERMS'), ('EXTERNAL_SECURITY_REVIEW'), ('CLEAN_RECONCILIATION');

CREATE FUNCTION is_production() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  -- A missing row counts as production: the strictest rules apply when in doubt.
  SELECT coalesce((SELECT name = 'production' FROM platform_environment), true)
$$;
CREATE FUNCTION launch_ready() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT count(*) = 6 AND bool_and(approved_at IS NOT NULL) FROM launch_items
$$;

-- ---------- networks, vaults, pairs ----------
ALTER TABLE networks
  ADD COLUMN family text NOT NULL DEFAULT 'EVM' CHECK (family IN ('BITCOIN', 'EVM', 'TRON')),
  ADD COLUMN chain_id bigint CHECK (chain_id > 0),
  ADD COLUMN is_test boolean NOT NULL DEFAULT false;
CREATE UNIQUE INDEX networks_chain_id_key ON networks (chain_id) WHERE chain_id IS NOT NULL;

CREATE TABLE custody_vaults (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  provider text NOT NULL CHECK (provider <> ''),
  external_ref text NOT NULL CHECK (external_ref <> ''),
  kind text NOT NULL CHECK (kind IN ('CUSTOMER', 'OPERATING')), -- customer and company coins never share a vault
  label text NOT NULL,
  UNIQUE (provider, external_ref)
);
CREATE TRIGGER append_only BEFORE UPDATE OR DELETE ON custody_vaults FOR EACH ROW EXECUTE FUNCTION append_only();

ALTER TABLE asset_networks
  ADD COLUMN vault_id uuid REFERENCES custody_vaults,
  ADD COLUMN version int NOT NULL DEFAULT 1;

-- PostgreSQL sorts NaN above every number, so "amount > 0" alone accepts it.
ALTER TABLE asset_networks ADD CHECK (min_deposit <> 'NaN' AND min_withdrawal <> 'NaN' AND withdrawal_fee <> 'NaN');
ALTER TABLE chain_events ADD CHECK (amount <> 'NaN');
ALTER TABLE ledger_entries ADD CHECK (amount <> 'NaN');
ALTER TABLE ledger_accounts ADD CHECK (balance <> 'NaN');
ALTER TABLE portfolio_snapshots ADD CHECK (usd <> 'NaN');

-- Protects against impossible or dangerous combinations, whoever writes them.
CREATE FUNCTION asset_network_guard() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE n networks; v custody_vaults;
BEGIN
  SELECT * INTO n FROM networks WHERE id = NEW.network_id;
  IF NEW.contract_address IS NOT NULL AND NOT (
       (n.family = 'EVM' AND NEW.contract_address ~ '^0x[0-9a-f]{40}$')
    OR (n.family = 'TRON' AND NEW.contract_address ~ '^T[1-9A-HJ-NP-Za-km-z]{33}$')) THEN
    RAISE EXCEPTION 'INVALID_INPUT: contract';
  END IF;
  IF TG_OP = 'UPDATE' AND (NEW.asset_id, NEW.network_id, NEW.decimals) IS DISTINCT FROM (OLD.asset_id, OLD.network_id, OLD.decimals) THEN
    RAISE EXCEPTION 'asset-network identity is fixed';
  END IF;
  IF TG_OP = 'UPDATE' AND NEW.contract_address IS DISTINCT FROM OLD.contract_address THEN RAISE EXCEPTION 'asset-network identity is fixed'; END IF;
  -- Moving customers' coins to another vault is a treasury operation, not a setting.
  IF TG_OP = 'UPDATE' AND OLD.vault_id IS NOT NULL AND NEW.vault_id IS DISTINCT FROM OLD.vault_id THEN RAISE EXCEPTION 'INVALID_INPUT: vault'; END IF;
  IF NEW.vault_id IS NOT NULL THEN
    SELECT * INTO v FROM custody_vaults WHERE id = NEW.vault_id;
    IF v.kind <> 'CUSTOMER' THEN RAISE EXCEPTION 'INVALID_INPUT: vault'; END IF;
    -- A sandbox address looks real. Coins sent to it on a real network would be lost.
    IF v.provider = 'SANDBOX' AND NOT n.is_test THEN RAISE EXCEPTION 'SANDBOX_ON_REAL_NETWORK'; END IF;
  END IF;
  IF NEW.deposits_enabled AND NEW.vault_id IS NULL THEN RAISE EXCEPTION 'INVALID_INPUT: vault'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER asset_network_guard BEFORE INSERT OR UPDATE ON asset_networks FOR EACH ROW EXECUTE FUNCTION asset_network_guard();

CREATE FUNCTION network_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.family, NEW.is_test, NEW.code) IS DISTINCT FROM (OLD.family, OLD.is_test, OLD.code)
     OR NEW.chain_id IS DISTINCT FROM OLD.chain_id THEN
    RAISE EXCEPTION 'network identity is fixed';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER network_guard BEFORE UPDATE ON networks FOR EACH ROW EXECUTE FUNCTION network_guard();

ALTER TABLE jurisdictions
  ADD COLUMN deposits_enabled boolean NOT NULL DEFAULT false,
  ADD COLUMN deposits_evidence text,
  ADD CHECK (NOT deposits_enabled OR (deposits_evidence IS NOT NULL AND length(trim(deposits_evidence)) >= 10));

-- ---------- deposit addresses ----------
CREATE TABLE address_owners (
  network_id uuid NOT NULL REFERENCES networks,
  address_key text NOT NULL,
  user_id uuid NOT NULL REFERENCES users,
  PRIMARY KEY (network_id, address_key)
);
-- One address on one network belongs to one customer, forever, even across different assets.
CREATE FUNCTION deposit_address_guard() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE n networks; k text; o uuid;
BEGIN
  SELECT w.* INTO n FROM networks w JOIN asset_networks a ON a.network_id = w.id WHERE a.id = NEW.asset_network_id;
  k := CASE n.family WHEN 'EVM' THEN lower(NEW.address) ELSE NEW.address END;
  INSERT INTO address_owners VALUES (n.id, k, NEW.user_id) ON CONFLICT DO NOTHING;
  SELECT user_id INTO o FROM address_owners WHERE network_id = n.id AND address_key = k;
  IF o IS DISTINCT FROM NEW.user_id THEN RAISE EXCEPTION 'address already belongs to another customer'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER deposit_address_guard BEFORE INSERT ON deposit_addresses FOR EACH ROW EXECUTE FUNCTION deposit_address_guard();
CREATE TRIGGER append_only BEFORE UPDATE OR DELETE ON deposit_addresses FOR EACH ROW EXECUTE FUNCTION append_only();
CREATE TRIGGER no_truncate BEFORE TRUNCATE ON deposit_addresses FOR EACH STATEMENT EXECUTE FUNCTION append_only();
CREATE TRIGGER append_only BEFORE UPDATE OR DELETE ON address_owners FOR EACH ROW EXECUTE FUNCTION append_only();
CREATE TRIGGER no_truncate BEFORE TRUNCATE ON address_owners FOR EACH STATEMENT EXECUTE FUNCTION append_only();
REVOKE INSERT ON deposit_addresses FROM cp_worker;

CREATE TABLE deposit_address_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users,
  asset_network_id uuid NOT NULL REFERENCES asset_networks,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  status text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'DONE')),
  provider_ref text,
  last_error text,
  UNIQUE (user_id, asset_network_id)
);

-- Why this customer cannot deposit this pair right now, or null when they can.
CREATE FUNCTION deposit_block_reason(p_user uuid, p_unit uuid) RETURNS text
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE u users; a asset_networks; n networks; v custody_vaults; s assets; j jurisdictions;
BEGIN
  SELECT * INTO u FROM users WHERE id = p_user;
  IF u.status IS DISTINCT FROM 'ACTIVE' OR u.email_verified_at IS NULL THEN RETURN 'ACCOUNT'; END IF;
  SELECT * INTO a FROM asset_networks WHERE id = p_unit;
  SELECT * INTO n FROM networks WHERE id = a.network_id;
  SELECT * INTO s FROM assets WHERE id = a.asset_id;
  SELECT * INTO v FROM custody_vaults WHERE id = a.vault_id;
  IF (a.deposits_enabled AND n.active AND s.active AND v.id IS NOT NULL) IS NOT TRUE THEN RETURN 'ASSET'; END IF;
  IF is_production() AND (n.is_test OR v.provider = 'SANDBOX') THEN RETURN 'ASSET'; END IF;
  IF is_production() AND launch_ready() IS NOT TRUE THEN RETURN 'LAUNCH'; END IF;
  SELECT x.* INTO j FROM jurisdictions x JOIN user_profiles p ON p.country = x.code WHERE p.user_id = p_user;
  IF j.deposits_enabled IS NOT TRUE THEN RETURN 'COUNTRY'; END IF;
  IF user_kyc_approved(p_user) IS NOT TRUE THEN RETURN 'IDENTITY'; END IF;
  RETURN NULL;
END $$;

CREATE FUNCTION deposit_address_request(p_user uuid, p_unit uuid) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE b text := deposit_block_reason(p_user, p_unit); r uuid;
BEGIN
  IF b IS NOT NULL THEN RETURN b; END IF;
  INSERT INTO deposit_address_requests (user_id, asset_network_id) VALUES (p_user, p_unit) ON CONFLICT DO NOTHING RETURNING id INTO r;
  IF r IS NOT NULL THEN
    PERFORM audit_write('CUSTOMER', p_user, 'deposit_address.requested', p_unit::text, '{}');
  END IF;
  RETURN NULL;
END $$;

CREATE FUNCTION deposit_address_record(p_request uuid, p_address text, p_ref text) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE r deposit_address_requests; v uuid;
BEGIN
  SELECT * INTO r FROM deposit_address_requests WHERE id = p_request FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'NOT_FOUND'; END IF;
  IF r.status = 'DONE' THEN
    SELECT id INTO v FROM deposit_addresses WHERE user_id = r.user_id AND asset_network_id = r.asset_network_id AND address = p_address;
    IF v IS NULL THEN RAISE EXCEPTION 'a different address was already recorded'; END IF;
    RETURN v;
  END IF;
  INSERT INTO deposit_addresses (user_id, asset_network_id, address) VALUES (r.user_id, r.asset_network_id, p_address) RETURNING id INTO v;
  UPDATE deposit_address_requests SET status = 'DONE', provider_ref = p_ref, last_error = NULL WHERE id = p_request;
  PERFORM audit_write('SYSTEM', NULL, 'deposit_address.recorded', v::text, jsonb_build_object('user', r.user_id, 'address', p_address));
  RETURN v;
END $$;

-- ---------- external wallets: proof of ownership only, never a balance ----------
CREATE TABLE wallet_challenges (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users,
  address text NOT NULL CHECK (address ~ '^0x[0-9a-f]{40}$'),
  chain_id bigint NOT NULL,
  message text NOT NULL,
  expires_at timestamptz NOT NULL,
  used_at timestamptz
);
CREATE TABLE wallet_connections (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users,
  address text NOT NULL CHECK (address ~ '^0x[0-9a-f]{40}$'),
  chain_id bigint NOT NULL,
  verified_at timestamptz NOT NULL,
  removed_at timestamptz
);
CREATE UNIQUE INDEX wallet_connections_active ON wallet_connections (address) WHERE removed_at IS NULL;
CREATE INDEX ON wallet_connections (user_id);

-- ---------- administration ----------
INSERT INTO admin_role_permissions VALUES ('SUPER_ADMIN', 'assets.manage'), ('FINANCE', 'assets.manage'), ('SUPER_ADMIN', 'launch.manage');
INSERT INTO approval_kinds VALUES
  ('ASSET_CREATE', 'assets.manage', 1), ('ASSET_SET', 'assets.manage', 1),
  ('NETWORK_CREATE', 'assets.manage', 1), ('NETWORK_SET', 'assets.manage', 1),
  ('VAULT_REGISTER', 'assets.manage', 1),
  ('PAIR_CREATE', 'assets.manage', 1), ('PAIR_SET', 'assets.manage', 1),
  ('JURISDICTION_DEPOSITS', 'jurisdictions.manage', 1), ('LAUNCH_ITEM', 'launch.manage', 2);

-- Stopping is immediate; starting again needs approval.
CREATE FUNCTION pause_deposits(p_session bytea, p_pair uuid, p_reason text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE v uuid := admin_require(p_session, 'assets.manage', true);
BEGIN
  IF length(trim(coalesce(p_reason, ''))) < 10 THEN RAISE EXCEPTION 'INVALID_INPUT: reason'; END IF;
  UPDATE asset_networks SET deposits_enabled = false, version = version + 1 WHERE id = p_pair;
  IF NOT FOUND THEN RAISE EXCEPTION 'NOT_FOUND'; END IF;
  PERFORM audit_write('ADMIN', v, 'pair.deposits_paused', p_pair::text, jsonb_build_object('reason', p_reason));
END $$;
CREATE FUNCTION deactivate_asset(p_session bytea, p_asset uuid, p_reason text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE v uuid := admin_require(p_session, 'assets.manage', true);
BEGIN
  IF length(trim(coalesce(p_reason, ''))) < 10 THEN RAISE EXCEPTION 'INVALID_INPUT: reason'; END IF;
  UPDATE assets SET active = false WHERE id = p_asset;
  IF NOT FOUND THEN RAISE EXCEPTION 'NOT_FOUND'; END IF;
  PERFORM audit_write('ADMIN', v, 'asset.deactivated', p_asset::text, jsonb_build_object('reason', p_reason));
END $$;
CREATE FUNCTION deactivate_network(p_session bytea, p_network uuid, p_reason text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE v uuid := admin_require(p_session, 'assets.manage', true);
BEGIN
  IF length(trim(coalesce(p_reason, ''))) < 10 THEN RAISE EXCEPTION 'INVALID_INPUT: reason'; END IF;
  UPDATE networks SET active = false WHERE id = p_network;
  IF NOT FOUND THEN RAISE EXCEPTION 'NOT_FOUND'; END IF;
  PERFORM audit_write('ADMIN', v, 'network.deactivated', p_network::text, jsonb_build_object('reason', p_reason));
END $$;
CREATE FUNCTION jurisdiction_close_deposits(p_session bytea, p_code text, p_reason text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE v uuid := admin_require(p_session, 'jurisdictions.manage', true);
BEGIN
  IF length(trim(coalesce(p_reason, ''))) < 10 THEN RAISE EXCEPTION 'INVALID_INPUT: reason'; END IF;
  UPDATE jurisdictions SET deposits_enabled = false WHERE code = p_code;
  IF NOT FOUND THEN RAISE EXCEPTION 'NOT_FOUND'; END IF;
  PERFORM audit_write('ADMIN', v, 'jurisdiction.deposits_closed', p_code, jsonb_build_object('reason', p_reason));
END $$;

ALTER FUNCTION approval_apply(approval_requests) RENAME TO approval_apply_core;
CREATE FUNCTION approval_apply(r approval_requests) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE p jsonb := r.payload; n networks;
BEGIN
  CASE r.kind
  WHEN 'ASSET_CREATE' THEN
    IF coalesce(p->>'symbol', '') !~ '^[A-Z0-9]{2,12}$' THEN RAISE EXCEPTION 'INVALID_INPUT: symbol'; END IF;
    INSERT INTO assets (symbol, name, price_id) VALUES (p->>'symbol', p->>'name', nullif(p->>'priceId', ''));
  WHEN 'ASSET_SET' THEN
    UPDATE assets SET name = p->>'name', price_id = nullif(p->>'priceId', ''), active = (p->>'active')::boolean WHERE id = (p->>'assetId')::uuid;
    IF NOT FOUND THEN RAISE EXCEPTION 'NOT_FOUND'; END IF;
  WHEN 'NETWORK_CREATE' THEN
    IF coalesce(p->>'code', '') !~ '^[A-Z0-9_]{2,30}$' THEN RAISE EXCEPTION 'INVALID_INPUT: code'; END IF;
    IF (p->>'family' = 'EVM') IS DISTINCT FROM (nullif(p->>'chainId', '') IS NOT NULL) THEN RAISE EXCEPTION 'INVALID_INPUT: chainId'; END IF;
    INSERT INTO networks (code, name, family, chain_id, is_test)
      VALUES (p->>'code', p->>'name', p->>'family', nullif(p->>'chainId', '')::bigint, (p->>'isTest')::boolean);
  WHEN 'NETWORK_SET' THEN
    UPDATE networks SET name = p->>'name', active = (p->>'active')::boolean WHERE id = (p->>'networkId')::uuid;
    IF NOT FOUND THEN RAISE EXCEPTION 'NOT_FOUND'; END IF;
  WHEN 'VAULT_REGISTER' THEN
    INSERT INTO custody_vaults (provider, external_ref, kind, label) VALUES (p->>'provider', p->>'reference', p->>'kind', p->>'label');
  WHEN 'PAIR_CREATE' THEN
    SELECT * INTO n FROM networks WHERE id = (p->>'networkId')::uuid;
    INSERT INTO asset_networks (asset_id, network_id, contract_address, decimals, required_confirmations, vault_id)
      VALUES ((p->>'assetId')::uuid, n.id,
              CASE WHEN n.family = 'EVM' THEN lower(nullif(p->>'contract', '')) ELSE nullif(p->>'contract', '') END,
              (p->>'decimals')::int, (p->>'confirmations')::int, nullif(p->>'vaultId', '')::uuid);
  WHEN 'PAIR_SET' THEN
    -- Whole smallest units only: anything else would be rounded silently.
    IF (p->>'minDeposit' ~ '^[0-9]{1,78}$' AND p->>'minWithdrawal' ~ '^[0-9]{1,78}$' AND p->>'withdrawalFee' ~ '^[0-9]{1,78}$') IS NOT TRUE THEN
      RAISE EXCEPTION 'INVALID_INPUT: amount';
    END IF;
    UPDATE asset_networks SET required_confirmations = (p->>'confirmations')::int, min_deposit = (p->>'minDeposit')::numeric,
        min_withdrawal = (p->>'minWithdrawal')::numeric, withdrawal_fee = (p->>'withdrawalFee')::numeric,
        deposits_enabled = (p->>'depositsEnabled')::boolean, withdrawals_enabled = (p->>'withdrawalsEnabled')::boolean,
        vault_id = coalesce(nullif(p->>'vaultId', '')::uuid, vault_id), version = version + 1
      WHERE id = (p->>'pairId')::uuid AND version = (p->>'version')::int;
    IF NOT FOUND THEN RAISE EXCEPTION 'STALE'; END IF; -- settings changed since this was requested
  WHEN 'JURISDICTION_DEPOSITS' THEN
    UPDATE jurisdictions SET deposits_enabled = true, deposits_evidence = p->>'evidence' WHERE code = p->>'code';
    IF NOT FOUND THEN RAISE EXCEPTION 'NOT_FOUND'; END IF;
  WHEN 'LAUNCH_ITEM' THEN
    UPDATE launch_items SET evidence = p->>'evidence', approved_at = clock_timestamp() WHERE item = p->>'item' AND p->>'evidence' IS NOT NULL;
    IF NOT FOUND THEN RAISE EXCEPTION 'INVALID_INPUT: item'; END IF;
  ELSE PERFORM approval_apply_core(r);
  END CASE;
END $$;

-- ---------- grants ----------
DO $$ DECLARE f regprocedure; BEGIN
  FOR f IN SELECT oid::regprocedure FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND prokind = 'f' LOOP
    EXECUTE format('REVOKE EXECUTE ON FUNCTION %s FROM PUBLIC', f);
  END LOOP;
END $$;
GRANT SELECT ON platform_environment TO cp_web, cp_admin, cp_worker, cp_signer;
GRANT SELECT ON launch_items, custody_vaults, deposit_address_requests TO cp_admin;
GRANT SELECT (id, provider, kind) ON custody_vaults TO cp_web;
GRANT SELECT (id, user_id, asset_network_id, status) ON deposit_address_requests TO cp_web;
GRANT SELECT ON custody_vaults, deposit_address_requests TO cp_worker;
GRANT UPDATE (last_error) ON deposit_address_requests TO cp_worker;
GRANT SELECT, INSERT, UPDATE (used_at) ON wallet_challenges TO cp_web;
GRANT SELECT, INSERT, UPDATE (removed_at) ON wallet_connections TO cp_web;
GRANT SELECT ON wallet_connections TO cp_admin;
GRANT EXECUTE ON FUNCTION deposit_block_reason(uuid, uuid), deposit_address_request(uuid, uuid) TO cp_web;
GRANT EXECUTE ON FUNCTION deposit_address_record(uuid, text, text) TO cp_worker;
GRANT EXECUTE ON FUNCTION pause_deposits(bytea, uuid, text), deactivate_asset(bytea, uuid, text),
  deactivate_network(bytea, uuid, text), jurisdiction_close_deposits(bytea, text, text), is_production(), launch_ready() TO cp_admin;
