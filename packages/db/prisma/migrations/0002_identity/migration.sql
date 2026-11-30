-- Customer identity: countries, legal documents, credentials, sessions, devices, email queue.

-- ---------- jurisdictions (every country starts disabled, I12) ----------
-- No service role can change these yet. Enabling needs the dual-approval engine (2c).
CREATE TABLE jurisdictions (
  code text PRIMARY KEY CHECK (code ~ '^[A-Z]{2}$'), -- ISO 3166-1 alpha-2; names come from Intl
  registration_enabled boolean NOT NULL DEFAULT false,
  min_age int NOT NULL DEFAULT 18 CHECK (min_age >= 18)
);
INSERT INTO jurisdictions (code) SELECT unnest(string_to_array(
  'AD AE AF AG AI AL AM AO AQ AR AS AT AU AW AX AZ BA BB BD BE BF BG BH BI BJ BL BM BN BO BQ BR BS BT BV BW BY BZ '
  'CA CC CD CF CG CH CI CK CL CM CN CO CR CU CV CW CX CY CZ DE DJ DK DM DO DZ EC EE EG EH ER ES ET FI FJ FK FM FO FR '
  'GA GB GD GE GF GG GH GI GL GM GN GP GQ GR GS GT GU GW GY HK HM HN HR HT HU ID IE IL IM IN IO IQ IR IS IT JE JM JO JP '
  'KE KG KH KI KM KN KP KR KW KY KZ LA LB LC LI LK LR LS LT LU LV LY MA MC MD ME MF MG MH MK ML MM MN MO MP MQ MR MS MT '
  'MU MV MW MX MY MZ NA NC NE NF NG NI NL NO NP NR NU NZ OM PA PE PF PG PH PK PL PM PN PR PS PT PW PY QA RE RO RS RU RW '
  'SA SB SC SD SE SG SH SI SJ SK SL SM SN SO SR SS ST SV SX SY SZ TC TD TF TG TH TJ TK TL TM TN TO TR TT TV TW TZ UA UG '
  'UM US UY UZ VA VC VE VG VI VN VU WF WS YE YT ZA ZM ZW', ' '));

CREATE TABLE legal_documents (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind text NOT NULL CHECK (kind IN ('TERMS', 'RISK', 'PRIVACY')),
  jurisdiction text NOT NULL REFERENCES jurisdictions,
  version int NOT NULL CHECK (version > 0),
  body text NOT NULL CHECK (body <> ''),
  published_at timestamptz,
  UNIQUE (kind, jurisdiction, version)
);
CREATE FUNCTION legal_document_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.published_at IS NOT NULL THEN RAISE EXCEPTION 'published legal documents are immutable'; END IF;
  RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END $$;
CREATE TRIGGER legal_document_guard BEFORE UPDATE OR DELETE ON legal_documents
  FOR EACH ROW EXECUTE FUNCTION legal_document_guard();

-- ---------- customers ----------
ALTER TABLE users
  ADD COLUMN status text NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'SUSPENDED')),
  ADD COLUMN email_verified_at timestamptz;

CREATE TABLE user_profiles (
  user_id uuid PRIMARY KEY REFERENCES users,
  first_name text NOT NULL,
  last_name text NOT NULL,
  date_of_birth date NOT NULL,
  phone text NOT NULL CHECK (phone ~ '^\+[0-9]{6,15}$'),
  country text NOT NULL REFERENCES jurisdictions,
  time_zone text NOT NULL,
  locale text NOT NULL DEFAULT 'en',
  fiat text NOT NULL DEFAULT 'USD'
);
CREATE FUNCTION profile_country_open() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM jurisdictions WHERE code = NEW.country AND registration_enabled) THEN
    RAISE EXCEPTION 'registration is not enabled for this country';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER profile_country_open BEFORE INSERT ON user_profiles
  FOR EACH ROW EXECUTE FUNCTION profile_country_open();

CREATE TABLE consents (
  user_id uuid NOT NULL REFERENCES users,
  document_id uuid NOT NULL REFERENCES legal_documents,
  accepted_at timestamptz NOT NULL,
  ip text NOT NULL,
  PRIMARY KEY (user_id, document_id)
);
CREATE TRIGGER append_only BEFORE UPDATE OR DELETE ON consents FOR EACH ROW EXECUTE FUNCTION append_only();
CREATE TRIGGER no_truncate BEFORE TRUNCATE ON consents FOR EACH STATEMENT EXECUTE FUNCTION append_only();

-- Separate from users so that only the customer service can read it.
CREATE TABLE user_credentials (
  user_id uuid PRIMARY KEY REFERENCES users,
  password_hash text NOT NULL,
  version int NOT NULL DEFAULT 1, -- bumped on every credential change; invalidates work in flight
  totp_secret bytea, -- encrypted
  totp_enabled_at timestamptz,
  totp_last_step bigint NOT NULL DEFAULT 0,
  CHECK (totp_enabled_at IS NULL OR totp_secret IS NOT NULL)
);
CREATE TABLE recovery_codes (
  user_id uuid NOT NULL REFERENCES users,
  code_hash bytea NOT NULL,
  used_at timestamptz,
  PRIMARY KEY (user_id, code_hash)
);

-- A temporary, disclosed pause on withdrawals after a credential change. It can only be extended.
CREATE TABLE user_security_holds (
  user_id uuid PRIMARY KEY REFERENCES users,
  withdrawals_held_until timestamptz NOT NULL,
  reason text NOT NULL
);
CREATE FUNCTION security_hold_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' OR NEW.user_id <> OLD.user_id OR NEW.withdrawals_held_until < OLD.withdrawals_held_until THEN
    RAISE EXCEPTION 'a security hold cannot be shortened';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER security_hold_guard BEFORE UPDATE OR DELETE ON user_security_holds
  FOR EACH ROW EXECUTE FUNCTION security_hold_guard();

CREATE TABLE devices (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users,
  token_hash bytea NOT NULL UNIQUE,
  user_agent text NOT NULL,
  trusted boolean NOT NULL DEFAULT false, -- display only: never skips 2FA
  first_seen_at timestamptz NOT NULL,
  last_seen_at timestamptz NOT NULL,
  removed_at timestamptz,
  UNIQUE (id, user_id)
);
CREATE INDEX ON devices (user_id);

CREATE TABLE user_sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users,
  device_id uuid NOT NULL,
  token_hash bytea NOT NULL UNIQUE,
  ip text NOT NULL,
  created_at timestamptz NOT NULL,
  last_seen_at timestamptz NOT NULL,
  reauth_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  FOREIGN KEY (device_id, user_id) REFERENCES devices (id, user_id)
);
CREATE INDEX ON user_sessions (user_id);

CREATE TABLE auth_tokens (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users,
  kind text NOT NULL CHECK (kind IN ('EMAIL_VERIFY', 'PASSWORD_RESET', 'TWO_FACTOR')),
  token_hash bytea NOT NULL UNIQUE,
  credential_version int NOT NULL,
  expires_at timestamptz NOT NULL,
  attempts int NOT NULL DEFAULT 0,
  used_at timestamptz
);
CREATE INDEX ON auth_tokens (user_id, kind);

CREATE TABLE login_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users,
  outcome text NOT NULL,
  ip text NOT NULL,
  user_agent text NOT NULL,
  at timestamptz NOT NULL
);
CREATE INDEX ON login_events (user_id, at DESC);

CREATE TABLE rate_limits (
  key text PRIMARY KEY,
  window_ends_at timestamptz NOT NULL,
  hits int NOT NULL
);

CREATE TABLE email_outbox (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  recipient text NOT NULL,
  subject text NOT NULL,
  body text NOT NULL, -- may hold a one-time link; erased once sent
  created_at timestamptz NOT NULL,
  next_attempt_at timestamptz NOT NULL,
  attempts int NOT NULL DEFAULT 0,
  last_error text,
  sent_at timestamptz,
  failed_at timestamptz
);
CREATE INDEX ON email_outbox (next_attempt_at) WHERE sent_at IS NULL AND failed_at IS NULL;

-- ---------- grants ----------
REVOKE EXECUTE ON FUNCTION legal_document_guard(), profile_country_open(), security_hold_guard() FROM PUBLIC;

REVOKE INSERT ON users FROM cp_web;
GRANT INSERT (id, email, created_at), UPDATE (email_verified_at) ON users TO cp_web;

GRANT SELECT ON jurisdictions, legal_documents TO cp_web, cp_admin, cp_worker;
GRANT SELECT, INSERT ON user_profiles, consents, login_events TO cp_web;
GRANT UPDATE (phone, time_zone, locale, fiat) ON user_profiles TO cp_web;
GRANT SELECT, INSERT, UPDATE ON user_credentials, user_security_holds, devices, user_sessions, auth_tokens TO cp_web;
GRANT SELECT, INSERT, UPDATE, DELETE ON recovery_codes, rate_limits TO cp_web;
GRANT INSERT ON email_outbox TO cp_web; -- queue mail, never read it back
GRANT SELECT, UPDATE ON email_outbox TO cp_worker;
GRANT SELECT ON user_profiles, consents, login_events, user_security_holds TO cp_admin;
