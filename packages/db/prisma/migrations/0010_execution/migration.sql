-- Sending approved withdrawals: the signer's narrow interface, verified completion, settlement.

-- ---------- ledger ----------
INSERT INTO ledger_account_kinds VALUES ('FEE_REVENUE', -1, false);
INSERT INTO ledger_flow_rules VALUES
  ('WITHDRAWAL_SETTLE', 'CUSTOMER_WITHDRAWAL_HOLD', 1), ('WITHDRAWAL_SETTLE', 'CUSTODY', -1),
  ('WITHDRAWAL_FEE', 'CUSTOMER_WITHDRAWAL_HOLD', 1), ('WITHDRAWAL_FEE', 'FEE_REVENUE', -1),
  ('NETWORK_FEE', 'FEE_REVENUE', 1), ('NETWORK_FEE', 'CUSTODY', -1);

-- As in 0001, except that a network fee involves no customer.
CREATE OR REPLACE FUNCTION ledger_check() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE v_id uuid; t ledger_transactions; o ledger_transactions;
BEGIN
  IF TG_TABLE_NAME = 'ledger_transactions' THEN v_id := (to_jsonb(NEW)->>'id')::uuid;
  ELSE v_id := (to_jsonb(NEW)->>'transaction_id')::uuid; END IF;
  SELECT * INTO t FROM ledger_transactions WHERE id = v_id;
  IF (SELECT count(*) FROM ledger_entries WHERE transaction_id = v_id) <> 2
     OR (SELECT sum(amount) FROM ledger_entries WHERE transaction_id = v_id) <> 0 THEN
    RAISE EXCEPTION 'ledger transaction is unbalanced';
  END IF;
  IF (SELECT count(DISTINCT a.asset_network_id) > 1 OR count(DISTINCT a.user_id) <> CASE t.kind WHEN 'NETWORK_FEE' THEN 0 ELSE 1 END
        FROM ledger_entries e JOIN ledger_accounts a ON a.id = e.account_id WHERE e.transaction_id = v_id) THEN
    RAISE EXCEPTION 'ledger transaction mixes assets or owners';
  END IF;
  IF t.kind = 'DEPOSIT' AND NOT EXISTS (
       SELECT 1 FROM chain_events c
         JOIN deposit_addresses d ON d.id = c.deposit_address_id
         JOIN asset_networks n ON n.id = c.asset_network_id
         JOIN ledger_entries e ON e.transaction_id = v_id AND e.amount = -c.amount
         JOIN ledger_accounts a ON a.id = e.account_id AND a.kind = 'CUSTOMER_AVAILABLE'
              AND a.user_id = d.user_id AND a.asset_network_id = c.asset_network_id
        WHERE c.id = t.chain_event_id AND NOT c.orphaned AND c.confirmations >= n.required_confirmations) THEN
    RAISE EXCEPTION 'deposit is not backed by a confirmed chain event';
  END IF;
  IF t.reverses_id IS NOT NULL THEN
    SELECT * INTO o FROM ledger_transactions WHERE id = t.reverses_id;
    IF (t.kind, o.kind) NOT IN (('DEPOSIT_REVERSAL', 'DEPOSIT'), ('WITHDRAWAL_RELEASE', 'WITHDRAWAL_HOLD')) THEN
      RAISE EXCEPTION '% cannot reverse %', t.kind, o.kind;
    END IF;
    IF EXISTS (SELECT account_id, amount FROM ledger_entries WHERE transaction_id = v_id
               EXCEPT SELECT account_id, -amount FROM ledger_entries WHERE transaction_id = o.id) THEN
      RAISE EXCEPTION 'reversal does not mirror the original';
    END IF;
    IF t.kind = 'DEPOSIT_REVERSAL' AND NOT EXISTS (
         SELECT 1 FROM ledger_reversal_requests r WHERE r.transaction_id = o.id
           AND (SELECT count(*) FROM ledger_reversal_approvals p WHERE p.request_id = r.id) >= 2) THEN
      RAISE EXCEPTION 'reversal needs two approvals';
    END IF;
  END IF;
  IF t.hash IS DISTINCT FROM ledger_hash(v_id) THEN RAISE EXCEPTION 'ledger hash mismatch'; END IF;
  RETURN NULL;
END $$;

-- ---------- limits ----------
ALTER TABLE asset_networks ADD COLUMN hourly_limit numeric(78,0) CHECK (hourly_limit > 0 AND hourly_limit <> 'NaN'); -- null: nothing is sent

-- ---------- executions ----------
CREATE TABLE withdrawal_executions (
  key uuid PRIMARY KEY DEFAULT gen_random_uuid(), -- the provider's idempotency key
  withdrawal_id uuid NOT NULL REFERENCES withdrawals,
  round int NOT NULL,
  terms bytea NOT NULL,
  status text NOT NULL DEFAULT 'CLAIMED' CHECK (status IN ('CLAIMED', 'ABORTED', 'SUBMITTING', 'SUBMITTED', 'BROADCAST', 'COMPLETED', 'FAILED')),
  provider text,
  provider_ref text,
  txid text CHECK (txid ~ '^[0-9a-f]{64}$'),
  network_fee numeric(78,0) NOT NULL DEFAULT 0 CHECK (network_fee >= 0 AND network_fee <> 'NaN'),
  last_error text,
  claimed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (withdrawal_id, round)
);
-- Whatever happens, one withdrawal never has two executions that could both send.
CREATE UNIQUE INDEX withdrawal_executions_one ON withdrawal_executions (withdrawal_id) WHERE status <> 'ABORTED';
CREATE UNIQUE INDEX withdrawal_executions_txid ON withdrawal_executions (txid) WHERE txid IS NOT NULL;

CREATE FUNCTION execution_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE free text[] := '{status,provider,provider_ref,txid,network_fee,last_error,updated_at}';
BEGIN
  IF TG_OP = 'DELETE' OR (to_jsonb(NEW) - free) IS DISTINCT FROM (to_jsonb(OLD) - free) THEN RAISE EXCEPTION 'executions are permanent'; END IF;
  IF (OLD.txid IS NOT NULL AND NEW.txid IS DISTINCT FROM OLD.txid) OR (OLD.provider_ref IS NOT NULL AND NEW.provider_ref IS DISTINCT FROM OLD.provider_ref) THEN
    RAISE EXCEPTION 'executions are permanent';
  END IF;
  IF NEW.status <> OLD.status AND (OLD.status, NEW.status) NOT IN (('CLAIMED', 'ABORTED'), ('CLAIMED', 'SUBMITTING'), ('SUBMITTING', 'SUBMITTED'),
       ('SUBMITTING', 'BROADCAST'), ('SUBMITTED', 'BROADCAST'), ('SUBMITTING', 'FAILED'), ('SUBMITTED', 'FAILED'), ('BROADCAST', 'COMPLETED'), ('BROADCAST', 'FAILED')) THEN
    RAISE EXCEPTION 'execution cannot move from % to %', OLD.status, NEW.status;
  END IF;
  NEW.updated_at := clock_timestamp();
  RETURN NEW;
END $$;
CREATE TRIGGER execution_guard BEFORE UPDATE OR DELETE ON withdrawal_executions FOR EACH ROW EXECUTE FUNCTION execution_guard();
CREATE TRIGGER no_truncate BEFORE TRUNCATE ON withdrawal_executions FOR EACH STATEMENT EXECUTE FUNCTION append_only();

INSERT INTO withdrawal_transitions VALUES ('APPROVED', 'PROCESSING'), ('PROCESSING', 'BROADCAST'), ('PROCESSING', 'FAILED'),
  ('PROCESSING', 'PENDING_REVIEW'), ('BROADCAST', 'COMPLETED'), ('BROADCAST', 'FAILED');

-- ---------- what the observers saw leave ----------
CREATE TABLE outgoing_observations (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  source text NOT NULL,
  network_id uuid NOT NULL REFERENCES networks,
  txid text NOT NULL CHECK (txid ~ '^[0-9a-f]{64}$'),
  output_index int NOT NULL CHECK (output_index >= 0),
  asset_network_id uuid NOT NULL REFERENCES asset_networks,
  address_key text NOT NULL,
  amount numeric(78,0) NOT NULL CHECK (amount > 0 AND amount <> 'NaN'),
  height bigint NOT NULL,
  block_hash text NOT NULL,
  removed_at timestamptz
);
CREATE UNIQUE INDEX outgoing_observations_live ON outgoing_observations (source, network_id, txid, output_index) WHERE removed_at IS NULL;
CREATE TRIGGER observation_guard BEFORE UPDATE OR DELETE ON outgoing_observations FOR EACH ROW EXECUTE FUNCTION observation_guard();

CREATE FUNCTION withdrawal_key(w withdrawals) RETURNS text LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT CASE k.family WHEN 'EVM' THEN lower(w.address) ELSE w.address END
  FROM asset_networks n JOIN networks k ON k.id = n.network_id WHERE n.id = w.asset_network_id
$$;
-- Every address an observer must look for: customers' deposit addresses, and destinations of withdrawals being sent.
CREATE FUNCTION chain_watched(p_network uuid) RETURNS SETOF text LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT address_key FROM address_owners WHERE network_id = p_network
  UNION SELECT withdrawal_key(w) FROM withdrawals w JOIN asset_networks n ON n.id = w.asset_network_id
    WHERE n.network_id = p_network AND w.status IN ('PROCESSING', 'BROADCAST')
$$;

ALTER FUNCTION chain_observe(uuid, text, bigint, text, text, bigint, jsonb) RENAME TO chain_observe_core;
CREATE FUNCTION chain_observe(p_network uuid, p_host text, p_height bigint, p_hash text, p_parent text, p_tip bigint, p_transfers jsonb)
RETURNS int LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE v int; f text;
BEGIN
  v := chain_observe_core(p_network, p_host, p_height, p_hash, p_parent, p_tip, p_transfers);
  SELECT family INTO f FROM networks WHERE id = p_network;
  INSERT INTO outgoing_observations (source, network_id, txid, output_index, asset_network_id, address_key, amount, height, block_hash)
    SELECT chain_source(), p_network, lower(x->>'txid'), (x->>'index')::int, n.id, q.k, (x->>'amount')::numeric, p_height, p_hash
    FROM jsonb_array_elements(p_transfers) x
    CROSS JOIN LATERAL (SELECT CASE f WHEN 'EVM' THEN lower(x->>'to') ELSE x->>'to' END AS k) q
    JOIN asset_networks n ON n.network_id = p_network
      AND coalesce(CASE f WHEN 'EVM' THEN lower(n.contract_address) ELSE n.contract_address END, '') = coalesce(CASE f WHEN 'EVM' THEN lower(x->>'contract') ELSE x->>'contract' END, '')
    WHERE EXISTS (SELECT 1 FROM withdrawals w WHERE w.asset_network_id = n.id AND w.status IN ('PROCESSING', 'BROADCAST') AND withdrawal_key(w) = q.k);
  RETURN v;
END $$;
ALTER FUNCTION chain_undo_block(uuid) RENAME TO chain_undo_block_core;
CREATE FUNCTION chain_undo_block(p_network uuid) RETURNS bigint
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE h bigint := chain_undo_block_core(p_network);
BEGIN
  UPDATE outgoing_observations SET removed_at = clock_timestamp()
    WHERE source = chain_source() AND network_id = p_network AND height = h + 1 AND removed_at IS NULL;
  RETURN h;
END $$;

-- Confirmations on which both observers agree that this exact payment arrived. Zero otherwise.
CREATE FUNCTION withdrawal_seen(w withdrawals, p_txid text) RETURNS bigint LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT coalesce(max(least(ca.height, cb.height) - a.height + 1), 0) FROM outgoing_observations a
    JOIN outgoing_observations b ON b.source = 'cp_verifier' AND b.removed_at IS NULL
      AND (b.network_id, b.txid, b.output_index, b.asset_network_id, b.address_key, b.amount, b.height, b.block_hash)
        = (a.network_id, a.txid, a.output_index, a.asset_network_id, a.address_key, a.amount, a.height, a.block_hash)
    JOIN chain_cursors ca ON ca.source = 'cp_worker' AND ca.network_id = a.network_id
    JOIN chain_cursors cb ON cb.source = 'cp_verifier' AND cb.network_id = a.network_id
  WHERE a.source = 'cp_worker' AND a.removed_at IS NULL AND a.txid = p_txid AND a.asset_network_id = w.asset_network_id
    AND a.address_key = withdrawal_key(w) AND a.amount = w.net AND NOT (is_production() AND ca.host = cb.host)
$$;

-- ---------- the signer's interface ----------
-- Takes one approved withdrawal and rechecks everything that was true when it was approved.
CREATE FUNCTION withdrawal_claim() RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE w withdrawals; n asset_networks; k networks; v custody_vaults; e withdrawal_executions; b text; sent numeric;
BEGIN
  PERFORM withdrawal_gate(false);
  PERFORM pg_advisory_xact_lock(7600); -- one claim at a time, so the hourly limit cannot be raced
  FOR w IN SELECT * FROM withdrawals WHERE status = 'APPROVED' ORDER BY updated_at FOR UPDATE SKIP LOCKED LOOP
    SELECT * INTO n FROM asset_networks WHERE id = w.asset_network_id;
    SELECT * INTO k FROM networks WHERE id = n.network_id;
    SELECT * INTO v FROM custody_vaults WHERE id = n.vault_id;
    b := withdrawal_block_reason(w.user_id, w.asset_network_id);
    IF b = 'PAUSED' THEN CONTINUE; END IF;
    IF b IS NULL AND NOT EXISTS (SELECT 1 FROM withdrawal_addresses WHERE id = w.address_id AND removed_at IS NULL) THEN b := 'ADDRESS_REMOVED'; END IF;
    IF b IS NULL AND NOT EXISTS (SELECT 1 FROM withdrawal_screenings WHERE withdrawal_id = w.id) THEN b := 'SCREENING'; END IF;
    IF b IS NULL AND withdrawal_approval_count(w) < w.approvals_needed THEN b := 'APPROVALS'; END IF;
    IF b IS NOT NULL THEN -- no longer as approved: people must look again
      UPDATE withdrawals SET round = round + 1 WHERE id = w.id;
      PERFORM withdrawal_move(w, 'PENDING_REVIEW', 'SYSTEM', NULL, 'Not sent: ' || b);
      CONTINUE;
    END IF;
    IF unit_backed(w.asset_network_id) IS NOT TRUE OR v.id IS NULL OR v.kind <> 'CUSTOMER' THEN CONTINUE; END IF;
    IF is_production() AND (v.provider = 'SANDBOX' OR k.is_test OR launch_ready() IS NOT TRUE) THEN CONTINUE; END IF;
    SELECT coalesce(sum(x.amount), 0) INTO sent FROM withdrawal_executions y JOIN withdrawals x ON x.id = y.withdrawal_id
      WHERE x.asset_network_id = w.asset_network_id AND y.status <> 'ABORTED' AND y.claimed_at > clock_timestamp() - interval '1 hour';
    IF (sent + w.amount <= n.hourly_limit) IS NOT TRUE THEN CONTINUE; END IF;
    INSERT INTO withdrawal_executions (withdrawal_id, round, terms) VALUES (w.id, w.round, withdrawal_terms(w)) RETURNING * INTO e;
    PERFORM withdrawal_move(w, 'PROCESSING', 'SYSTEM', NULL, NULL);
    RETURN jsonb_build_object('key', e.key, 'id', w.id, 'userId', w.user_id, 'pairId', w.asset_network_id, 'round', w.round,
      'address', w.address, 'amount', w.amount::text, 'fee', w.fee::text, 'net', w.net::text, 'terms', encode(e.terms, 'hex'),
      'approvedTerms', (SELECT jsonb_agg(DISTINCT encode(x.terms, 'hex')) FROM withdrawal_votes x WHERE x.withdrawal_id = w.id AND x.round = w.round),
      'approvals', withdrawal_approval_count(w), 'approvalsNeeded', w.approvals_needed, 'provider', v.provider, 'vault', v.external_ref,
      'network', k.code, 'family', k.family, 'isTest', k.is_test, 'contract', n.contract_address,
      -- Only the network's own coin may pay for its network. For tokens the company's vault pays.
      'maxNetworkFee', CASE WHEN n.contract_address IS NULL THEN w.fee ELSE 0 END::text);
  END LOOP;
  RETURN NULL;
END $$;

-- The point of no return, recorded before the provider is contacted. False: it must not be sent.
CREATE FUNCTION withdrawal_presubmit(p_key uuid, p_provider text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE e withdrawal_executions; w withdrawals; b text;
BEGIN
  PERFORM withdrawal_gate(false);
  SELECT * INTO e FROM withdrawal_executions WHERE key = p_key FOR UPDATE;
  IF e.status IS DISTINCT FROM 'CLAIMED' THEN RETURN false; END IF;
  SELECT * INTO w FROM withdrawals WHERE id = e.withdrawal_id FOR UPDATE;
  b := withdrawal_block_reason(w.user_id, w.asset_network_id);
  IF b IS NULL AND NOT EXISTS (SELECT 1 FROM withdrawal_addresses WHERE id = w.address_id AND removed_at IS NULL) THEN b := 'ADDRESS_REMOVED'; END IF;
  IF b IS NULL AND withdrawal_approval_count(w) < w.approvals_needed THEN b := 'APPROVALS'; END IF;
  IF b IS NOT NULL OR w.status <> 'PROCESSING' OR e.claimed_at < clock_timestamp() - interval '5 minutes' THEN
    UPDATE withdrawal_executions SET status = 'ABORTED', last_error = coalesce(b, 'EXPIRED') WHERE key = p_key;
    IF w.status = 'PROCESSING' THEN
      UPDATE withdrawals SET round = round + 1 WHERE id = w.id;
      PERFORM withdrawal_move(w, 'PENDING_REVIEW', 'SYSTEM', NULL, 'Stopped before sending: ' || coalesce(b, 'EXPIRED'));
    END IF;
    RETURN false;
  END IF;
  UPDATE withdrawal_executions SET status = 'SUBMITTING', provider = p_provider WHERE key = p_key;
  RETURN true;
END $$;

-- The signer found something wrong with the instruction itself, before sending.
CREATE FUNCTION withdrawal_refuse(p_key uuid, p_why text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE e withdrawal_executions; w withdrawals;
BEGIN
  SELECT * INTO e FROM withdrawal_executions WHERE key = p_key FOR UPDATE;
  IF e.status IS DISTINCT FROM 'CLAIMED' THEN RAISE EXCEPTION 'STALE'; END IF;
  SELECT * INTO w FROM withdrawals WHERE id = e.withdrawal_id FOR UPDATE;
  UPDATE withdrawal_executions SET status = 'ABORTED', last_error = left(p_why, 300) WHERE key = p_key;
  UPDATE withdrawals SET round = round + 1 WHERE id = w.id;
  PERFORM withdrawal_move(w, 'PENDING_REVIEW', 'SYSTEM', NULL, 'The signer refused: ' || left(p_why, 300));
  PERFORM withdrawal_alert(w, 'withdrawals.freeze', 'URGENT: the signer refused a withdrawal');
END $$;

-- A signer that died between claiming and submitting. After five minutes presubmit refuses the instruction,
-- so it certainly was not and cannot be sent.
CREATE FUNCTION withdrawal_abandon() RETURNS int LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE e withdrawal_executions; w withdrawals; n int := 0;
BEGIN
  FOR e IN SELECT * FROM withdrawal_executions WHERE status = 'CLAIMED' AND claimed_at < clock_timestamp() - interval '5 minutes' LIMIT 1 FOR UPDATE SKIP LOCKED LOOP -- one: after the audit lock no other row may be waited for
    SELECT * INTO w FROM withdrawals WHERE id = e.withdrawal_id FOR UPDATE;
    UPDATE withdrawal_executions SET status = 'ABORTED', last_error = 'ABANDONED' WHERE key = e.key;
    UPDATE withdrawals SET round = round + 1 WHERE id = w.id;
    PERFORM withdrawal_move(w, 'PENDING_REVIEW', 'SYSTEM', NULL, 'Stopped before sending: the signer was interrupted');
    n := n + 1;
  END LOOP;
  RETURN n;
END $$;

-- What the provider reports. REJECTED means it guarantees that nothing was sent.
CREATE FUNCTION withdrawal_report(p_key uuid, p_state text, p_ref text, p_txid text, p_network_fee numeric, p_error text) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE e withdrawal_executions; w withdrawals; t text := lower(regexp_replace(p_txid, '^0x', ''));
BEGIN
  SELECT * INTO e FROM withdrawal_executions WHERE key = p_key FOR UPDATE;
  IF NOT FOUND OR e.status NOT IN ('SUBMITTING', 'SUBMITTED', 'BROADCAST') THEN RETURN e.status; END IF;
  SELECT * INTO w FROM withdrawals WHERE id = e.withdrawal_id FOR UPDATE;
  IF p_state = 'PENDING' AND e.status = 'SUBMITTING' THEN
    UPDATE withdrawal_executions SET status = 'SUBMITTED', provider_ref = coalesce(provider_ref, p_ref) WHERE key = p_key;
  ELSIF p_state = 'BROADCAST' AND e.status IN ('SUBMITTING', 'SUBMITTED') THEN
    IF t IS NULL OR t !~ '^[0-9a-f]{64}$' THEN RAISE EXCEPTION 'INVALID_INPUT: txid'; END IF;
    UPDATE withdrawal_executions SET status = 'BROADCAST', provider_ref = coalesce(provider_ref, p_ref), txid = t,
      network_fee = CASE WHEN coalesce(p_network_fee, 0) BETWEEN 0 AND w.fee THEN coalesce(p_network_fee, 0) ELSE 0 END,
      last_error = CASE WHEN p_network_fee > w.fee THEN 'NETWORK_FEE_ABOVE_LIMIT' END WHERE key = p_key;
    PERFORM withdrawal_move(w, 'BROADCAST', 'SYSTEM', NULL, t);
    PERFORM withdrawal_mail(w, 'Withdrawal sent', 'Your withdrawal was sent and is waiting for confirmation. Transaction: ' || t);
  ELSIF p_state = 'REJECTED' AND e.status IN ('SUBMITTING', 'SUBMITTED')
        -- A provider that says "not sent" is believed only while nobody has seen it arrive.
        AND NOT EXISTS (SELECT 1 FROM outgoing_observations o WHERE o.asset_network_id = w.asset_network_id AND o.address_key = withdrawal_key(w) AND o.amount = w.net AND o.removed_at IS NULL AND NOT EXISTS (SELECT 1 FROM withdrawal_executions x WHERE x.txid = o.txid AND x.key <> e.key)) THEN
    UPDATE withdrawal_executions SET status = 'FAILED', provider_ref = coalesce(provider_ref, p_ref), last_error = left(p_error, 300) WHERE key = p_key;
    PERFORM withdrawal_move(w, 'FAILED', 'SYSTEM', NULL, 'Provider: nothing was sent. ' || coalesce(left(p_error, 200), ''));
    PERFORM withdrawal_mail(w, 'Withdrawal could not be sent', 'Your withdrawal could not be sent. The full amount is available in your balance again.');
  ELSE -- unknown, or a change that must not happen by itself
    UPDATE withdrawal_executions SET last_error = left(coalesce(p_error, p_state), 300) WHERE key = p_key AND last_error IS DISTINCT FROM left(coalesce(p_error, p_state), 300);
  END IF;
  RETURN (SELECT status FROM withdrawal_executions WHERE key = p_key);
END $$;

-- What the signer still has to follow. Returned by function, so the signer reads no table.
CREATE FUNCTION withdrawal_followups() RETURNS TABLE (key uuid, provider text, vault text, status text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT e.key, v.provider, v.external_ref, e.status FROM withdrawal_executions e JOIN withdrawals w ON w.id = e.withdrawal_id
    JOIN asset_networks n ON n.id = w.asset_network_id JOIN custody_vaults v ON v.id = n.vault_id -- a pair's vault never changes (0006)
  WHERE e.status IN ('SUBMITTING', 'SUBMITTED') ORDER BY e.claimed_at
$$;

-- A hold ends in exactly one way: returned in full, or spent on a completed withdrawal.
CREATE OR REPLACE FUNCTION withdrawal_move(w withdrawals, p_status text, p_type text, p_actor uuid, p_note text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  UPDATE withdrawals SET status = p_status WHERE id = w.id;
  INSERT INTO withdrawal_events (withdrawal_id, status, actor_type, actor_id, note) VALUES (w.id, p_status, p_type, p_actor, p_note);
  IF p_status IN ('REJECTED', 'CANCELLED', 'FAILED') THEN PERFORM ledger_release_hold(w.hold_id); END IF;
  PERFORM audit_write(p_type, p_actor, 'withdrawal.' || lower(p_status), w.id::text, jsonb_build_object('note', p_note));
END $$;

-- ---------- completion, by the worker, from what both observers saw ----------
CREATE FUNCTION withdrawal_complete(p_withdrawal uuid) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE w withdrawals; e withdrawal_executions; n asset_networks; h uuid; c uuid; r uuid;
BEGIN
  SELECT * INTO e FROM withdrawal_executions WHERE withdrawal_id = p_withdrawal AND status = 'BROADCAST' FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT * INTO w FROM withdrawals WHERE id = p_withdrawal FOR UPDATE;
  SELECT * INTO n FROM asset_networks WHERE id = w.asset_network_id;
  IF withdrawal_seen(w, e.txid) < n.required_confirmations THEN RETURN 'WAITING'; END IF;
  UPDATE withdrawal_executions SET status = 'COMPLETED' WHERE key = e.key;
  h := ledger_account('CUSTOMER_WITHDRAWAL_HOLD', w.asset_network_id, w.user_id);
  c := ledger_account('CUSTODY', w.asset_network_id, NULL);
  PERFORM ledger_post('settle:' || w.id, 'WITHDRAWAL_SETTLE', h, c, w.net, NULL, NULL);
  IF w.fee > 0 THEN
    r := ledger_account('FEE_REVENUE', w.asset_network_id, NULL);
    PERFORM ledger_post('fee:' || w.id, 'WITHDRAWAL_FEE', h, r, w.fee, NULL, NULL);
    IF e.network_fee > 0 AND n.contract_address IS NULL THEN
      PERFORM ledger_post('network:' || w.id, 'NETWORK_FEE', r, c, e.network_fee, NULL, NULL);
    END IF;
  END IF;
  PERFORM withdrawal_move(w, 'COMPLETED', 'SYSTEM', NULL, e.txid);
  PERFORM withdrawal_mail(w, 'Withdrawal completed', 'Your withdrawal is confirmed on the blockchain. Transaction: ' || e.txid);
  RETURN 'COMPLETED';
END $$;

-- The last word on spending a hold, whoever posts it and however.
CREATE FUNCTION withdrawal_settle_check() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE w withdrawals; e withdrawal_executions; a numeric;
BEGIN
  IF NEW.kind NOT IN ('WITHDRAWAL_SETTLE', 'WITHDRAWAL_FEE', 'NETWORK_FEE') THEN RETURN NULL; END IF;
  SELECT * INTO w FROM withdrawals WHERE id::text = split_part(NEW.idempotency_key, ':', 2);
  SELECT * INTO e FROM withdrawal_executions WHERE withdrawal_id = w.id AND status = 'COMPLETED';
  SELECT amount INTO a FROM ledger_entries WHERE transaction_id = NEW.id AND amount > 0;
  IF (w.status = 'COMPLETED' AND e.key IS NOT NULL
      AND NEW.idempotency_key = CASE NEW.kind WHEN 'WITHDRAWAL_SETTLE' THEN 'settle:' WHEN 'WITHDRAWAL_FEE' THEN 'fee:' ELSE 'network:' END || w.id
      AND a = CASE NEW.kind WHEN 'WITHDRAWAL_SETTLE' THEN w.net WHEN 'WITHDRAWAL_FEE' THEN w.fee ELSE e.network_fee END
      AND EXISTS (SELECT 1 FROM ledger_entries x JOIN ledger_accounts y ON y.id = x.account_id WHERE x.transaction_id = NEW.id
                  AND y.asset_network_id = w.asset_network_id AND (NEW.kind = 'NETWORK_FEE' OR y.user_id = w.user_id))
      AND withdrawal_seen(w, e.txid) >= (SELECT required_confirmations FROM asset_networks WHERE id = w.asset_network_id)) IS NOT TRUE THEN
    RAISE EXCEPTION 'settlement is not backed by a confirmed withdrawal';
  END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER withdrawal_settle_check AFTER INSERT ON ledger_transactions DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION withdrawal_settle_check();

-- Statuses past approval must be backed by their execution, whoever wrote them.
CREATE FUNCTION withdrawal_execution_check() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE w withdrawals; s text;
BEGIN
  SELECT * INTO w FROM withdrawals WHERE id = NEW.id;
  SELECT status INTO s FROM withdrawal_executions WHERE withdrawal_id = w.id AND status <> 'ABORTED';
  IF (CASE w.status WHEN 'PROCESSING' THEN s IN ('CLAIMED', 'SUBMITTING', 'SUBMITTED') AND withdrawal_approval_count(w) >= w.approvals_needed
        WHEN 'BROADCAST' THEN s = 'BROADCAST'
        WHEN 'COMPLETED' THEN s = 'COMPLETED' AND EXISTS (SELECT 1 FROM ledger_transactions WHERE idempotency_key = 'settle:' || w.id)
        WHEN 'FAILED' THEN s = 'FAILED' ELSE s IS NULL END) IS NOT TRUE THEN
    RAISE EXCEPTION 'withdrawal status % is not backed by its execution', w.status;
  END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER withdrawal_execution_check AFTER UPDATE ON withdrawals DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW WHEN (NEW.status IS DISTINCT FROM OLD.status) EXECUTE FUNCTION withdrawal_execution_check();

-- ---------- when the outcome is unknown ----------
-- Two treasury people, after checking with the provider, may record that nothing was sent.
-- Nobody can record that something was sent: only the observers establish that.
INSERT INTO admin_role_permissions VALUES ('TREASURY', 'treasury.resolve'), ('TREASURY', 'withdrawals.read'), ('TREASURY', 'approvals.read');
INSERT INTO approval_kinds VALUES ('EXECUTION_NOT_SENT', 'treasury.resolve', 1), ('EXECUTION_LIMIT', 'assets.manage', 1);
ALTER FUNCTION approval_apply(approval_requests) RENAME TO approval_apply_controls;
CREATE FUNCTION approval_apply(r approval_requests) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE p jsonb := r.payload; e withdrawal_executions; w withdrawals;
BEGIN
  IF r.kind = 'EXECUTION_LIMIT' THEN
    IF coalesce(p->>'hourlyLimit', '') <> '' AND p->>'hourlyLimit' !~ '^[0-9]{1,78}$' THEN RAISE EXCEPTION 'INVALID_INPUT: amount'; END IF;
    UPDATE asset_networks SET hourly_limit = nullif(p->>'hourlyLimit', '')::numeric, version = version + 1
      WHERE id = (p->>'pairId')::uuid AND version = (p->>'version')::int;
    IF NOT FOUND THEN RAISE EXCEPTION 'STALE'; END IF;
  ELSIF r.kind = 'EXECUTION_NOT_SENT' THEN
    SELECT * INTO e FROM withdrawal_executions WHERE key::text = p->>'executionKey' FOR UPDATE;
    IF e.key IS NULL OR e.status NOT IN ('SUBMITTING', 'SUBMITTED', 'BROADCAST') THEN RAISE EXCEPTION 'STALE'; END IF;
    IF e.updated_at > clock_timestamp() - interval '24 hours' THEN RAISE EXCEPTION 'TOO_EARLY'; END IF;
    SELECT * INTO w FROM withdrawals WHERE id = e.withdrawal_id FOR UPDATE;
    IF EXISTS (SELECT 1 FROM outgoing_observations o WHERE o.asset_network_id = w.asset_network_id AND o.address_key = withdrawal_key(w)
               AND o.amount = w.net AND o.removed_at IS NULL AND NOT EXISTS (SELECT 1 FROM withdrawal_executions x WHERE x.txid = o.txid AND x.key <> e.key)) THEN
      RAISE EXCEPTION 'SEEN_ON_CHAIN';
    END IF;
    -- An observer that is behind has seen nothing, which proves nothing.
    IF (SELECT count(*) FROM chain_cursors c JOIN asset_networks n ON n.network_id = c.network_id WHERE n.id = w.asset_network_id
          AND c.height >= c.tip AND c.updated_at > clock_timestamp() - interval '10 minutes') <> 2 THEN
      RAISE EXCEPTION 'OBSERVERS_BEHIND';
    END IF;
    UPDATE withdrawal_executions SET status = 'FAILED', last_error = 'Resolved by two people: not sent' WHERE key = e.key;
    PERFORM withdrawal_move(w, 'FAILED', 'SYSTEM', NULL, 'Resolved by two people: not sent');
    PERFORM withdrawal_mail(w, 'Withdrawal could not be sent', 'Your withdrawal could not be sent. The full amount is available in your balance again.');
  ELSE PERFORM approval_apply_controls(r);
  END IF;
END $$;

CREATE FUNCTION executions_stuck() RETURNS int LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE n int; t timestamptz := clock_timestamp();
BEGIN
  SELECT count(*) INTO n FROM withdrawal_executions WHERE (status IN ('CLAIMED', 'SUBMITTING') AND updated_at < t - interval '15 minutes')
    OR (status IN ('SUBMITTED', 'BROADCAST') AND updated_at < t - interval '3 hours') OR (status NOT IN ('ABORTED', 'FAILED') AND last_error = 'NETWORK_FEE_ABOVE_LIMIT' AND updated_at > t - interval '1 day');
  IF n > 0 THEN
    INSERT INTO email_outbox (recipient, subject, body, created_at, next_attempt_at)
      SELECT a.email, 'URGENT: withdrawals need attention', n || ' withdrawals are stuck or unusual while being sent. Open the administrator site.', t, t
      FROM admin_users a WHERE (admin_can(a.id, 'treasury.resolve') OR admin_can(a.id, 'controls.global'))
        AND NOT EXISTS (SELECT 1 FROM email_outbox m WHERE m.recipient = a.email AND m.subject = 'URGENT: withdrawals need attention' AND m.created_at > t - interval '6 hours');
  END IF;
  RETURN n;
END $$;

-- Coins on their way out are expected to be missing from custody until the withdrawal is settled.
CREATE OR REPLACE FUNCTION reconcile(p_unit uuid, p_custody numeric) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE l numeric; o numeric; u numeric; f numeric; s text;
BEGIN
  SELECT coalesce(sum(a.balance) FILTER (WHERE k.normal = 1), 0), coalesce(sum(a.balance) FILTER (WHERE k.customer), 0) INTO l, o
    FROM ledger_accounts a JOIN ledger_account_kinds k USING (kind) WHERE a.asset_network_id = p_unit;
  SELECT coalesce(sum(amount), 0) INTO u FROM deposits WHERE asset_network_id = p_unit AND chain_event_id IS NULL
    AND (status IN ('CONFIRMING', 'CONFIRMED') OR (status = 'UNDER_REVIEW' AND confirmations > 0) OR (status = 'FAILED' AND reason = 'REJECTED'));
  SELECT coalesce(sum(w.amount), 0) INTO f FROM withdrawals w JOIN withdrawal_executions e ON e.withdrawal_id = w.id
    WHERE w.asset_network_id = p_unit AND e.status IN ('SUBMITTING', 'SUBMITTED', 'BROADCAST');
  s := CASE WHEN p_custody IS NULL THEN 'UNAVAILABLE' WHEN p_custody < greatest(l, o) - f THEN 'SHORTFALL'
            WHEN p_custody > l + u THEN 'SURPLUS' ELSE 'OK' END;
  INSERT INTO reconciliation_runs (asset_network_id, custody, ledger, liabilities, uncredited, status) VALUES (p_unit, p_custody, l, o, u, s);
  IF s = 'SHORTFALL' THEN
    PERFORM audit_write('SYSTEM', NULL, 'reconciliation.shortfall', p_unit::text, jsonb_build_object('custody', p_custody::text, 'owed', o::text));
    INSERT INTO email_outbox (recipient, subject, body, created_at, next_attempt_at)
      SELECT x.email, 'URGENT: custody shortfall', 'Custody holds less than customers are owed. See Deposits, Reconciliation.', clock_timestamp(), clock_timestamp()
      FROM admin_users x WHERE admin_can(x.id, 'admins.manage')
        AND NOT EXISTS (SELECT 1 FROM email_outbox m WHERE m.recipient = x.email AND m.subject = 'URGENT: custody shortfall'
                        AND m.created_at > clock_timestamp() - interval '6 hours');
  END IF;
  RETURN s;
END $$;

-- ---------- grants ----------
DO $$ DECLARE f regprocedure; BEGIN
  FOR f IN SELECT oid::regprocedure FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND prokind = 'f' LOOP
    EXECUTE format('REVOKE EXECUTE ON FUNCTION %s FROM PUBLIC', f);
  END LOOP;
END $$;
REVOKE EXECUTE ON FUNCTION chain_observe_core(uuid, text, bigint, text, text, bigint, jsonb), chain_undo_block_core(uuid) FROM cp_worker, cp_verifier;
GRANT EXECUTE ON FUNCTION chain_observe(uuid, text, bigint, text, text, bigint, jsonb), chain_undo_block(uuid), chain_watched(uuid) TO cp_worker, cp_verifier;
REVOKE EXECUTE ON FUNCTION audit_append(text, uuid, text, text, jsonb) FROM cp_signer;
GRANT EXECUTE ON FUNCTION withdrawal_claim(), withdrawal_presubmit(uuid, text), withdrawal_refuse(uuid, text),
  withdrawal_report(uuid, text, text, text, numeric, text), withdrawal_followups(), withdrawal_abandon() TO cp_signer;
GRANT EXECUTE ON FUNCTION withdrawal_complete(uuid), executions_stuck() TO cp_worker;
GRANT SELECT ON withdrawal_executions TO cp_worker, cp_admin;
GRANT SELECT (withdrawal_id, status, txid) ON withdrawal_executions TO cp_web;
