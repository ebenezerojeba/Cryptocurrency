import { createHash } from "node:crypto";
import { checkPassword, decrypt, encrypt, hashPassword, hashToken, newToken } from "@platform/auth/crypto";
import * as validate from "@platform/auth/validate";
import { EXPORTS, type ExportKind, exportCsv, financialReport, type Period, ReportError } from "@platform/reports";
import * as OTPAuth from "otpauth";
import type pg from "pg";

export type AdminErrorCode =
  | "UNAUTHENTICATED"
  | "FORBIDDEN"
  | "REAUTH_REQUIRED"
  | "INVALID_CREDENTIALS"
  | "TOO_MANY_ATTEMPTS"
  | "INVALID_TOKEN"
  | "INVALID_CODE"
  | "INVALID_INPUT"
  | "NOT_FOUND"
  | "NOT_PENDING"
  | "SELF_APPROVAL"
  | "ALREADY_VOTED"
  | "REQUESTER_INELIGIBLE"
  | "APPROVAL_REQUIRED"
  | "STALE"
  | "KYC_INCOMPLETE"
  | "CONFLICTING_ROLES"
  | "LAST_SUPER_ADMINS"
  | "SANDBOX_ON_REAL_NETWORK"
  | "BLOCKED"
  | "ALREADY_PAUSED"
  | "TOO_EARLY"
  | "SEEN_ON_CHAIN"
  | "OBSERVERS_BEHIND";

export class AdminError extends Error {
  readonly code: AdminErrorCode;
  constructor(code: AdminErrorCode, message: string = code) {
    super(message);
    this.code = code;
  }
}

export type ApprovalKind =
  | "ADMIN_INVITE"
  | "ADMIN_ROLES"
  | "ADMIN_RESET"
  | "JURISDICTION_OPEN"
  | "LEGAL_PUBLISH"
  | "KYC_APPROVE_FLAGGED"
  | "LEDGER_REVERSAL"
  | "ASSET_CREATE"
  | "ASSET_SET"
  | "NETWORK_CREATE"
  | "NETWORK_SET"
  | "VAULT_REGISTER"
  | "PAIR_CREATE"
  | "PAIR_SET"
  | "JURISDICTION_DEPOSITS"
  | "LAUNCH_ITEM"
  | "DEPOSIT_RELEASE"
  | "DEPOSIT_REJECT"
  | "WITHDRAWAL_POLICY"
  | "WITHDRAWALS_RESUME"
  | "WITHDRAWALS_RESUME_ALL"
  | "EXECUTION_NOT_SENT"
  | "EXECUTION_LIMIT"
  | "ANNOUNCEMENT"
  | "ARTICLE_PUBLISH"
  | "TRANSPARENCY_PUBLISH"
  | "LOYALTY_LEVELS"
  | "REFERRAL_PROGRAMME"
  | "REWARD_FUNDING";

const CODES =
  /^(UNAUTHENTICATED|FORBIDDEN|REAUTH_REQUIRED|INVALID_TOKEN|INVALID_INPUT|NOT_FOUND|NOT_PENDING|SELF_APPROVAL|REQUESTER_INELIGIBLE|APPROVAL_REQUIRED|STALE|KYC_INCOMPLETE|CONFLICTING_ROLES|LAST_SUPER_ADMINS|SANDBOX_ON_REAL_NETWORK|ALREADY_PAUSED|TOO_EARLY|SEEN_ON_CHAIN|OBSERVERS_BEHIND)\b/;

function translate(e: unknown): unknown {
  const { message = "", code = "", constraint = "" } = e as { message?: string; code?: string; constraint?: string };
  const known = CODES.exec(message);
  if (/^BLOCKED_[A-Z_]+$/.test(message)) return new AdminError("BLOCKED", message);
  if (known) return new AdminError(known[1] as AdminErrorCode, message);
  if (constraint === "approval_votes_pkey" || constraint === "withdrawal_votes_pkey")
    return new AdminError("ALREADY_VOTED");
  // Class 23: constraint violations. Class 22: malformed values, such as a bad UUID.
  if (/^2[23]/.test(code)) return new AdminError("INVALID_INPUT", `INVALID_INPUT: ${constraint || message}`);
  return e;
}

export interface AdminOptions {
  pool: pg.Pool; // connected as cp_admin
  encryptionKey: Buffer;
  origin: string;
  issuer: string;
  now?: () => number;
}

export function createAdmin({ pool, encryptionKey, origin, issuer, now = Date.now }: AdminOptions) {
  if (encryptionKey.length !== 32) throw new Error("Encryption key must be 32 bytes");

  // ---------- authentication ----------

  async function limit(key: string, max: number, minutes: number): Promise<void> {
    const { rows } = await pool.query(
      `insert into admin_rate_limits as r values ($1, clock_timestamp() + make_interval(mins => $2), 1)
       on conflict (key) do update set
         hits = case when r.window_ends_at <= clock_timestamp() then 1 else r.hits + 1 end,
         window_ends_at = case when r.window_ends_at <= clock_timestamp() then excluded.window_ends_at else r.window_ends_at end
       returning hits`,
      [key, minutes],
    );
    if (rows[0].hits > max) throw new AdminError("TOO_MANY_ATTEMPTS");
  }

  const totp = (secret: string) =>
    new OTPAuth.TOTP({ issuer, label: issuer, secret: OTPAuth.Secret.fromBase32(secret), digits: 6, period: 30 });

  function totpStep(context: string, encrypted: Buffer, code: string): number | null {
    if (!/^\d{6}$/.test(code)) return null;
    const timestamp = now();
    const delta = totp(decrypt(encryptionKey, context, encrypted)).validate({ token: code, timestamp, window: 1 });
    return delta === null ? null : Math.floor(timestamp / 30_000) + delta;
  }

  /** Uses up the code's time step, so a code works once even in parallel. */
  async function useTotp(adminId: string, secret: Buffer, code: string): Promise<boolean> {
    const step = totpStep(`admin-totp:${adminId}`, secret, code);
    if (step === null) return false;
    const r = await pool.query(
      "update admin_credentials set totp_last_step = $2 where admin_id = $1 and totp_last_step < $2",
      [adminId, step],
    );
    return r.rowCount === 1;
  }

  const loginEvent = (adminId: string | null, outcome: string, ip: string) =>
    pool.query("insert into admin_login_events(admin_id, outcome, ip) values ($1,$2,$3)", [adminId, outcome, ip]);

  /** Password and code are judged together, so a failure never says which one was wrong. */
  async function login(
    input: { email: string; password: string; code: string },
    r: { ip: string; userAgent: string },
  ): Promise<string> {
    const email = validate.email(input.email);
    if (input.password.length > 128) throw new AdminError("INVALID_CREDENTIALS");
    await limit(`ip:${r.ip}`, 30, 15);
    await limit(`account:${createHash("sha256").update(email).digest("hex")}`, 5, 15);
    const { rows } = await pool.query(
      `select a.id, a.status, c.password_hash, c.totp_secret
       from admin_users a join admin_credentials c on c.admin_id = a.id where lower(a.email) = $1`,
      [email],
    );
    const a = rows[0];
    const passwordOk = await checkPassword(a?.password_hash, input.password);
    const ok = passwordOk && a.status === "ACTIVE" && (await useTotp(a.id, a.totp_secret, input.code));
    if (!ok) {
      await loginEvent(a?.id ?? null, "FAILED", r.ip);
      throw new AdminError("INVALID_CREDENTIALS");
    }
    const token = newToken();
    await pool.query("insert into admin_sessions(admin_id, token_hash, ip, user_agent) values ($1,$2,$3,$4)", [
      a.id,
      hashToken(token),
      r.ip,
      r.userAgent.slice(0, 400),
    ]);
    await loginEvent(a.id, "SUCCESS", r.ip);
    return token;
  }

  async function reauthenticate(token: string, input: { password: string; code: string }): Promise<string> {
    const adminId = await call<string>("admin_require($1, null, false)", [hashToken(token)], token, "reauthenticate");
    await limit(`reauth:${adminId}`, 5, 15);
    const { rows } = await pool.query("select password_hash, totp_secret from admin_credentials where admin_id = $1", [
      adminId,
    ]);
    const passwordOk = input.password.length <= 128 && (await checkPassword(rows[0]?.password_hash, input.password));
    if (!passwordOk || !(await useTotp(adminId, rows[0].totp_secret, input.code))) {
      throw new AdminError("INVALID_CREDENTIALS");
    }
    const next = newToken();
    const r = await pool.query(
      "update admin_sessions set token_hash = $2, reauth_at = clock_timestamp() where token_hash = $1 and revoked_at is null",
      [hashToken(token), hashToken(next)],
    );
    if (!r.rowCount) throw new AdminError("UNAUTHENTICATED");
    return next;
  }

  const logout = async (token: string): Promise<void> => {
    await pool.query(
      "update admin_sessions set revoked_at = clock_timestamp() where token_hash = $1 and revoked_at is null",
      [hashToken(token)],
    );
  };

  // ---------- enrollment ----------

  async function beginEnrollment(invite: string): Promise<{ secret: string; uri: string }> {
    const secret = new OTPAuth.Secret({ size: 20 }).base32;
    const { rows } = await pool.query(
      "select admin_id from admin_invites where token_hash = $1 and expires_at > clock_timestamp()",
      [hashToken(invite)],
    );
    if (!rows[0]) throw new AdminError("INVALID_TOKEN");
    await pool.query("update admin_invites set totp_secret = $2 where token_hash = $1", [
      hashToken(invite),
      encrypt(encryptionKey, `admin-totp:${rows[0].admin_id}`, secret),
    ]);
    return { secret, uri: totp(secret).toString() };
  }

  async function completeEnrollment(invite: string, input: { password: string; code: string }): Promise<void> {
    await limit(`enroll:${hashToken(invite).toString("hex")}`, 10, 15);
    const { rows } = await pool.query(
      `select i.admin_id, i.totp_secret, a.email, a.name from admin_invites i join admin_users a on a.id = i.admin_id
       where i.token_hash = $1 and i.expires_at > clock_timestamp()`,
      [hashToken(invite)],
    );
    const i = rows[0];
    if (!i?.totp_secret) throw new AdminError("INVALID_TOKEN");
    if (input.password.length < 14) throw new AdminError("INVALID_INPUT", "INVALID_INPUT: password");
    validate.password(input.password, [i.email.split("@")[0], ...i.name.split(/\s+/)]);
    const step = totpStep(`admin-totp:${i.admin_id}`, i.totp_secret, input.code);
    if (step === null) throw new AdminError("INVALID_CODE");
    try {
      // The secret is passed back so a parallel restart of enrollment cannot swap it.
      await pool.query("select admin_complete_enrollment($1, $2, $3, $4)", [
        hashToken(invite),
        await hashPassword(input.password),
        i.totp_secret,
        step,
      ]);
    } catch (e) {
      throw translate(e);
    }
  }

  // ---------- calls into the database ----------

  /** The database decides. Denials are audited after the failed transaction has rolled back. */
  async function call<T>(expression: string, params: unknown[], token: string, action: string): Promise<T> {
    try {
      const { rows } = await pool.query(`select ${expression} as v`, params);
      return rows[0].v as T;
    } catch (e) {
      const error = translate(e);
      if (error instanceof AdminError && (error.code === "FORBIDDEN" || error.code === "SELF_APPROVAL")) {
        await pool.query("select admin_log_denied($1, $2, $3)", [hashToken(token), action, error.code]);
      }
      throw error;
    }
  }

  function action<A extends unknown[], T>(fn: string, argCount: number) {
    const placeholders = Array.from({ length: argCount + 1 }, (_, i) => `$${i + 1}`).join(", ");
    return (token: string, ...args: A): Promise<T> =>
      call<T>(`${fn}(${placeholders})`, [hashToken(token), ...args], token, fn);
  }

  async function read(token: string, permission: string, text: string, params: unknown[] = []) {
    await call("admin_require($1, $2, false)", [hashToken(token), permission], token, permission);
    try {
      return (await pool.query(text, params)).rows;
    } catch (e) {
      throw translate(e);
    }
  }

  const requestApproval = (token: string, kind: ApprovalKind, payload: Record<string, unknown>, reason: string) =>
    call<string>(
      "approval_request($1, $2, $3, $4)",
      [hashToken(token), kind, JSON.stringify(payload), reason],
      token,
      `request:${kind}`,
    );

  async function issueInvite(token: string, adminId: string): Promise<void> {
    const invite = newToken();
    await call(
      "admin_issue_invite($1, $2, $3, $4)",
      [hashToken(token), adminId, hashToken(invite), `${origin}/enroll#token=${invite}`],
      token,
      "admin_issue_invite",
    );
  }

  async function me(token: string): Promise<{ adminId: string; permissions: string[] }> {
    const adminId = await call<string>("admin_require($1, null, false)", [hashToken(token)], token, "me");
    const { rows } = await pool.query(
      `select distinct permission from admin_user_roles join admin_role_permissions using (role)
       where admin_id = $1 order by 1`,
      [adminId],
    );
    return { adminId, permissions: rows.map((r) => r.permission) };
  }

  // ---------- reads ----------

  const searchUsers = (token: string, q: { text?: string; status?: string; limit?: number } = {}) =>
    read(
      token,
      "users.read",
      `select u.id, u.email, u.status, u.created_at, u.email_verified_at, p.first_name, p.last_name, p.country,
              user_kyc_approved(u.id) as kyc_approved
       from users u left join user_profiles p on p.user_id = u.id
       where ($1::text is null or position(lower($1) in lower(u.email || ' ' || coalesce(p.first_name || ' ' || p.last_name, ''))) > 0)
         and ($2::text is null or u.status = $2)
       order by u.created_at desc, u.id limit $3`,
      [q.text ?? null, q.status ?? null, Math.min(Math.max(q.limit ?? 50, 1), 200)],
    );

  async function getUser(token: string, id: string) {
    const [user] = await read(
      token,
      "users.read",
      `select u.id, u.email, u.status, u.email_verified_at, p.first_name, p.last_name, p.date_of_birth::text, p.phone,
              p.country, user_kyc_approved(u.id) as kyc_approved
       from users u left join user_profiles p on p.user_id = u.id where u.id = $1`,
      [id],
    );
    if (!user) throw new AdminError("NOT_FOUND");
    const q = async (text: string) => (await pool.query(text, [id])).rows;
    return {
      user,
      balances: await q(
        `select l.asset_network_id, l.kind, l.balance::text, s.symbol, w.name as network, n.decimals
       from ledger_accounts l join asset_networks n on n.id = l.asset_network_id join assets s on s.id = n.asset_id
       join networks w on w.id = n.network_id where l.user_id = $1 order by s.symbol, w.name, l.kind`,
      ),
      kyc: await q("select * from kyc_records where user_id = $1 order by created_at desc"),
      restrictions: await q("select * from user_restrictions where user_id = $1 order by created_at desc"),
      logins: await q("select outcome, ip, at from login_events where user_id = $1 order by at desc limit 50"),
    };
  }

  const kycQueue = (token: string) =>
    read(
      token,
      "kyc.review",
      "select k.*, u.email from kyc_records k join users u on u.id = k.user_id where k.status = 'IN_REVIEW' order by k.created_at",
    );
  const overdueReviews = (token: string) =>
    read(
      token,
      "users.read",
      "select * from user_restrictions where lifted_at is null and review_at <= clock_timestamp() order by review_at",
    );
  const listApprovals = (token: string) =>
    read(
      token,
      "approvals.read",
      `select r.*, k.approvals as needed, k.permission, a.email as requester,
              (select json_build_object('symbol', s.symbol, 'network', w.name, 'decimals', n.decimals) from asset_networks n
                 join assets s on s.id = n.asset_id join networks w on w.id = n.network_id
                 where n.id::text = r.payload->>'pairId') as pair,
              (select json_build_object('scope', p.scope, 'message', p.customer_message, 'reason', p.reason,
                 'target', case p.scope when 'ASSET' then (select symbol from assets where id::text = p.target)
                   when 'NETWORK' then (select name from networks where id::text = p.target)
                   when 'PAIR' then (select s.symbol || ' on ' || w.name from asset_networks n join assets s on s.id = n.asset_id join networks w on w.id = n.network_id where n.id::text = p.target)
                   when 'USER' then (select email from users where id::text = p.target) else p.target end)
                 from withdrawal_pauses p where p.id::text = r.payload->>'pauseId') as pause,
              (select symbol from assets s where s.id::text = r.payload->>'assetId') as asset,
              (select name || case when is_test then ' (test)' else '' end from networks w where w.id::text = r.payload->>'networkId') as network,
              coalesce((select u.email || ', ' || (w.net / power(10::numeric, n.decimals))::numeric(60, 18)::text || ' ' || s.symbol || ' to ' || w.address || ', execution ' || x.status
                          from withdrawal_executions x join withdrawals w on w.id = x.withdrawal_id join users u on u.id = w.user_id
                          join asset_networks n on n.id = w.asset_network_id join assets s on s.id = n.asset_id where x.key::text = r.payload->>'executionKey'),
                       (select u.email || ', ' || (d.amount / power(10::numeric, n.decimals))::numeric(60, 18)::text || ' ' || s.symbol || ' on ' || w.name
                          from deposits d join users u on u.id = d.user_id join asset_networks n on n.id = d.asset_network_id
                          join assets s on s.id = n.asset_id join networks w on w.id = d.network_id where d.id::text = r.payload->>'depositId'),
                       (select email from admin_users x where x.id::text = r.payload->>'adminId'),
                       (select d.kind || ', ' || d.jurisdiction || ', version ' || d.version || E':\\n' || d.body
                          from legal_documents d where d.id::text = r.payload->>'documentId'),
                       (select u.email || ', flags: ' || array_to_string(q.flags, ', ') from kyc_records q
                          join users u on u.id = q.user_id where q.id::text = r.payload->>'recordId')) as subject,
              r.status = 'PENDING' and r.expires_at <= clock_timestamp() as expired,
              (select coalesce(json_agg(json_build_object('adminId', v.admin_id, 'email', b.email, 'approve', v.approve, 'note', v.note)
                 order by v.at), '[]') from approval_votes v join admin_users b on b.id = v.admin_id where v.request_id = r.id) as votes
       from approval_requests r join approval_kinds k using (kind) join admin_users a on a.id = r.requested_by
       order by (r.status = 'PENDING' and r.expires_at > clock_timestamp()) desc, r.created_at desc limit 200`,
    );
  const auditLog = (token: string, limit = 100) =>
    read(
      token,
      "audit.read",
      `select l.seq, l.at, l.actor_type, l.actor_id, l.action, l.target, l.detail, coalesce(a.email, u.email) as actor_email
       from audit_logs l left join admin_users a on l.actor_type = 'ADMIN' and a.id = l.actor_id
       left join users u on l.actor_type = 'CUSTOMER' and u.id = l.actor_id order by l.seq desc limit $1`,
      [Math.min(Math.max(limit, 1), 500)],
    );
  const listJurisdictions = (token: string) =>
    read(token, "jurisdictions.manage", "select * from jurisdictions order by registration_enabled desc, code");
  const listLegal = (token: string) =>
    read(
      token,
      "legal.manage",
      "select id, kind, jurisdiction, version, body, published_at from legal_documents order by jurisdiction, kind, version desc",
    );
  async function assets(token: string) {
    const list = (text: string) => read(token, "assets.manage", text);
    return {
      assets: await list("select * from assets order by symbol"),
      networks: await list("select * from networks order by code"),
      vaults: await list("select * from custody_vaults order by label"),
      pairs: await list(
        `select n.id, n.asset_id, n.network_id, n.contract_address, n.decimals, n.required_confirmations, n.min_deposit::text,
                n.min_withdrawal::text, n.withdrawal_fee::text, n.high_value::text, n.daily_limit::text, n.hourly_limit::text, n.deposits_enabled, n.withdrawals_enabled, n.vault_id, n.version,
                s.symbol, s.active and w.active as live, w.name as network, w.is_test, v.provider,
                (select count(*)::int from deposit_address_requests q where q.asset_network_id = n.id and q.status = 'PENDING') as waiting,
                (select max(q.last_error) from deposit_address_requests q where q.asset_network_id = n.id and q.status = 'PENDING') as last_error
         from asset_networks n join assets s on s.id = n.asset_id join networks w on w.id = n.network_id
         left join custody_vaults v on v.id = n.vault_id order by s.symbol, w.name`,
      ),
    };
  }
  async function deposits(token: string) {
    const rows = await read(
      token,
      "deposits.read",
      `select d.id, d.user_id, d.txid, d.amount::text, d.status, d.reason, d.confirmations, d.created_at, u.email, s.symbol, w.name as network,
              n.decimals, n.required_confirmations, c.flags,
              (select t.id from ledger_transactions t where t.chain_event_id = d.chain_event_id) as ledger_id
       from deposits d join users u on u.id = d.user_id join asset_networks n on n.id = d.asset_network_id
       join assets s on s.id = n.asset_id join networks w on w.id = d.network_id left join deposit_screenings c on c.deposit_id = d.id
       order by (d.status = 'UNDER_REVIEW') desc, d.created_at desc limit 200`,
    );
    const observers = await read(
      token,
      "deposits.read",
      "select c.source, w.name as network, c.host, c.height, c.tip, c.updated_at from chain_cursors c join networks w on w.id = c.network_id order by w.name, c.source",
    );
    const books = await read(
      token,
      "deposits.read",
      `select distinct on (r.asset_network_id) r.at, r.custody::text, r.ledger::text, r.liabilities::text, r.uncredited::text, r.status,
              s.symbol, w.name as network, n.decimals
       from reconciliation_runs r join asset_networks n on n.id = r.asset_network_id join assets s on s.id = n.asset_id
       join networks w on w.id = n.network_id order by r.asset_network_id, r.id desc`,
    );
    return { deposits: rows, observers, books };
  }
  const withdrawals = (
    token: string,
    q: { text?: string; asset?: string; network?: string; status?: string; minimum?: string } = {},
  ) =>
    read(
      token,
      "withdrawals.read",
      `select w.id, w.user_id, w.address, w.amount::text, w.net::text, w.status, w.risks, w.approvals_needed, w.review_at, w.created_at,
              u.email, s.symbol, n.name as network, a.decimals
       from withdrawals w join users u on u.id = w.user_id join asset_networks a on a.id = w.asset_network_id
       join assets s on s.id = a.asset_id join networks n on n.id = a.network_id
       where ($1::text is null or position(lower($1) in lower(u.email || ' ' || w.address || ' ' || w.id)) > 0)
         and ($2::text is null or s.symbol = $2) and ($3::text is null or n.name = $3) and ($4::text is null or w.status = $4)
         and ($5::numeric is null or w.amount / power(10::numeric, a.decimals) >= $5)
       order by (w.status in ('REQUESTED', 'PENDING_REVIEW', 'UNDER_REVIEW', 'FROZEN')) desc, w.created_at desc limit 200`,
      [q.text ?? null, q.asset ?? null, q.network ?? null, q.status ?? null, q.minimum ?? null],
    );
  async function withdrawal(token: string, id: string) {
    const [w] = await read(
      token,
      "withdrawals.read",
      `select w.*, w.amount::text as amount, w.fee::text as fee, w.net::text as net, encode(withdrawal_terms(w), 'hex') as terms,
              u.email, u.created_at as customer_since, s.symbol, n.name as network, a.decimals, d.created_at as address_added, d.label,
              withdrawal_block_reason(w.user_id, w.asset_network_id) as blocked, unit_backed(w.asset_network_id) as backed,
              user_kyc_approved(w.user_id) as kyc, c.flags, c.provider
       from withdrawals w join users u on u.id = w.user_id join asset_networks a on a.id = w.asset_network_id
       join assets s on s.id = a.asset_id join networks n on n.id = a.network_id
       join withdrawal_addresses d on d.id = w.address_id left join withdrawal_screenings c on c.withdrawal_id = w.id where w.id = $1`,
      [id],
    );
    if (!w) throw new AdminError("NOT_FOUND");
    const q = async (text: string, p: unknown[]) => (await pool.query(text, p)).rows;
    return {
      withdrawal: w,
      executions: await q(
        "select key, status, provider, provider_ref, txid, network_fee::text, last_error, claimed_at, updated_at from withdrawal_executions where withdrawal_id = $1 order by claimed_at",
        [id],
      ),
      votes: await q(
        "select v.admin_id, v.round, v.note, v.at, a.email from withdrawal_votes v join admin_users a on a.id = v.admin_id where withdrawal_id = $1 order by v.at",
        [id],
      ),
      events: await q(
        "select e.id, e.status, e.note, e.at, e.actor_type, coalesce(a.email, '') as email from withdrawal_events e left join admin_users a on a.id = e.actor_id where withdrawal_id = $1 order by e.id",
        [id],
      ),
      balances: await q(
        "select kind, balance::text from ledger_accounts where user_id = $1 and asset_network_id = $2 order by 1",
        [w.user_id, w.asset_network_id],
      ),
      history: await q(
        "select id, amount::text, status, created_at, address from withdrawals where user_id = $1 and asset_network_id = $2 and id <> $3 order by created_at desc limit 20",
        [w.user_id, w.asset_network_id, id],
      ),
      deposits: await q(
        "select amount::text, status, created_at from deposits where user_id = $1 and asset_network_id = $2 order by created_at desc limit 20",
        [w.user_id, w.asset_network_id],
      ),
    };
  }
  async function controls(token: string) {
    const list = (text: string) => read(token, "controls.read", text);
    const name = `case p.scope when 'ASSET' then (select symbol from assets where id::text = p.target)
      when 'NETWORK' then (select name from networks where id::text = p.target)
      when 'PAIR' then (select s.symbol || ' on ' || w.name from asset_networks n join assets s on s.id = n.asset_id join networks w on w.id = n.network_id where n.id::text = p.target)
      when 'USER' then (select email from users where id::text = p.target) else p.target end as name`;
    return {
      open: await list(
        `select p.*, a.email as started_by_email, p.review_at <= clock_timestamp() as overdue, ${name}
         from withdrawal_pauses p join admin_users a on a.id = p.started_by where p.ended_at is null
         order by p.scope = 'EMERGENCY' desc, p.scope = 'GLOBAL' desc, p.started_at`,
      ),
      past: await list(
        `select p.*, a.email as started_by_email, ${name} from withdrawal_pauses p join admin_users a on a.id = p.started_by
         where p.ended_at is not null order by p.ended_at desc limit 50`,
      ),
      assets: await list("select id, symbol from assets order by symbol"),
      networks: await list("select id, name from networks order by name"),
      pairs: await list(
        "select n.id, s.symbol || ' on ' || w.name as name from asset_networks n join assets s on s.id = n.asset_id join networks w on w.id = n.network_id order by 2",
      ),
      countries: await list("select code from jurisdictions order by code"),
      waiting: (
        await list(
          "select count(*)::int as n from withdrawals where status in ('REQUESTED','PENDING_REVIEW','UNDER_REVIEW','APPROVED')",
        )
      )[0]?.n as number,
    };
  }
  async function launch(token: string) {
    const items = await read(token, "launch.manage", "select * from launch_items order by item");
    const [state] = await read(token, "launch.manage", "select launch_ready() as ready, is_production() as production");
    return { items, ready: state.ready as boolean, production: state.production as boolean };
  }
  async function overview(token: string) {
    const [counts] = await read(
      token,
      "users.read",
      `select (select count(*)::int from users) as users,
              (select count(*)::int from users u where user_kyc_approved(u.id)) as verified,
              (select count(*)::int from users where status = 'SUSPENDED') as suspended,
              (select count(*)::int from kyc_records where status = 'IN_REVIEW') as kyc_waiting,
              (select count(*)::int from user_restrictions where lifted_at is null and review_at <= clock_timestamp()) as overdue,
              (select count(*)::int from approval_requests where status = 'PENDING' and expires_at > clock_timestamp()) as approvals`,
    );
    const jobs = await read(token, "users.read", "select * from worker_jobs order by name");
    const custody = await read(
      token,
      "users.read",
      `select s.symbol, w.name as network, n.decimals, l.kind, sum(l.balance)::text as amount
       from ledger_accounts l join asset_networks n on n.id = l.asset_network_id join assets s on s.id = n.asset_id
       join networks w on w.id = n.network_id group by 1, 2, 3, 4 order by 1, 2, 4`,
    );
    return { counts, jobs, custody };
  }
  async function security(token: string) {
    const list = (text: string) => read(token, "security.read", text);
    const columns = `s.*, u.email as user_email, a.email as admin_email, r.email as resolver
      from security_alerts s left join users u on u.id = s.user_id left join admin_users a on a.id = s.admin_id
      left join admin_users r on r.id = s.resolved_by`;
    return {
      open: await list(`select ${columns} where s.resolved_at is null order by s.last_at desc limit 200`),
      past: await list(`select ${columns} where s.resolved_at is not null order by s.resolved_at desc limit 50`),
      incidents: await list(
        "select * from service_incidents where ended_at is null or started_at > now() - interval '7 days' order by ended_at is null desc, started_at desc limit 100",
      ),
    };
  }
  const announcements = (token: string) =>
    read(
      token,
      "announcements.manage",
      `select n.*, r.email as retracted_by_email from announcements n left join admin_users r on r.id = n.retracted_by
       order by n.published_at desc limit 100`,
    );
  /** null: the ledger was not verified recently, so there is nothing that may be shown. */
  async function report(token: string, p: Period) {
    const [check] = await read(token, "reports.read", "select * from ledger_checks order by id desc limit 1");
    try {
      return { check, report: await financialReport(pool, p) };
    } catch (e) {
      if (e instanceof ReportError && e.code === "UNVERIFIED") return { check, report: null };
      throw e;
    }
  }
  async function exportReport(token: string, kind: string, p: Period): Promise<Buffer> {
    if (!(EXPORTS as readonly string[]).includes(kind)) throw new AdminError("INVALID_INPUT");
    await call("report_export_begin($1, $2, $3, $4)", [hashToken(token), kind, p.from, p.to], token, "report_export");
    return exportCsv(pool, kind as ExportKind, p);
  }
  // ---------- support desk ----------
  const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
  const like = (q: string) => `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
  /** Security requests first, then whoever has waited longest. Closed ones newest first. */
  async function tickets(token: string, view: string, q = "") {
    const me = await call<string>(
      "admin_require($1, 'support.read', false)",
      [hashToken(token)],
      token,
      "support.read",
    );
    const v = ["OPEN", "ANSWERED", "CLOSED", "MINE"].includes(view) ? view : "OPEN";
    const text = q.trim().slice(0, 100);
    const { rows } = await pool.query(
      `select t.id, t.number, t.category, t.subject, t.status, t.created_at, t.updated_at, u.email, a.email as assigned_email
       from support_tickets t join users u on u.id = t.user_id left join admin_users a on a.id = t.assigned_to
       where case when $1 = 'MINE' then t.assigned_to = $2 and t.status <> 'CLOSED' else t.status = $1 end
         and ($3 = '' or u.email ilike $4 or t.subject ilike $4 or t.number::text = $3)
       order by case when $1 = 'CLOSED' then 0 else (t.category = 'SECURITY')::int end desc,
         case when $1 = 'CLOSED' then false else coalesce((select l.priority_support from loyalty_levels l
           where l.level = loyalty_level(t.user_id)), false) end desc,
         case when $1 = 'CLOSED' then -extract(epoch from t.updated_at) else extract(epoch from t.updated_at) end
       limit 200`,
      [v, me, text, like(text)],
    );
    return rows;
  }
  /** null when there is no such request. */
  async function ticket(token: string, id: string) {
    await call("admin_require($1, 'support.read', false)", [hashToken(token)], token, "support.read");
    if (!UUID.test(id)) return null;
    const [t] = (
      await pool.query(
        `select t.*, u.email, u.status as user_status, p.first_name, p.last_name, p.country, a.email as assigned_email
         from support_tickets t join users u on u.id = t.user_id left join user_profiles p on p.user_id = u.id
         left join admin_users a on a.id = t.assigned_to where t.id = $1`,
        [id],
      )
    ).rows;
    if (!t) return null;
    const { rows: messages } = await pool.query(
      `select m.id, m.created_at, m.internal, m.body, a.email as admin_email from support_messages m
       left join admin_users a on a.id = m.admin_id where m.ticket_id = $1 order by m.created_at, m.id`,
      [id],
    );
    return { ...t, messages };
  }
  /** Whether the administrator confirmed with 2FA recently enough to act without being asked again. */
  async function fresh(token: string): Promise<boolean> {
    try {
      await pool.query("select admin_require($1, null, true)", [hashToken(token)]);
      return true;
    } catch (e) {
      const error = translate(e);
      if (error instanceof AdminError && error.code === "REAUTH_REQUIRED") return false;
      throw error;
    }
  }
  const articles = (token: string) =>
    read(
      token,
      "content.manage",
      `select a.id, a.section, a.topic, a.slug, a.locale, a.title, a.summary, a.published_at, a.superseded_at,
              a.retracted_at, r.email as retracted_by_email
       from articles a left join admin_users r on r.id = a.retracted_by order by a.published_at desc limit 300`,
    );
  const transparencyReports = (token: string) =>
    read(
      token,
      "transparency.manage",
      `select id, kind, title, issuer, period_end::text, document_url, encode(document_sha256, 'hex') as document_sha256,
              published_at, checked_at, verified_at, failed_at, failure, retracted_at
       from transparency_reports order by published_at desc limit 100`,
    );
  const loyaltyLevels = (token: string) =>
    read(
      token,
      "loyalty.manage",
      "select level, min_days, min_deposits, priority_support, benefits from loyalty_levels order by rank",
    );
  /** The programme, what can be paid from on each pair, and recent referrals with both customers named. */
  async function referrals(token: string) {
    const list = (text: string) => read(token, "referrals.read", text);
    const [programme] = await list(
      `select p.active, p.asset_network_id as pair, a.symbol, w.name as network, n.decimals, p.reward::text,
              p.min_deposit::text, p.within_days, p.hold_days, p.monthly_cap
       from referral_programme p left join asset_networks n on n.id = p.asset_network_id
       left join assets a on a.id = n.asset_id left join networks w on w.id = n.network_id where p.id = 1`,
    );
    const funds = await list(
      `select n.id as pair, a.symbol, w.name as network, n.decimals,
              coalesce(sum(l.balance) filter (where l.kind = 'FEE_REVENUE'), 0)::text as fees,
              coalesce(sum(l.balance) filter (where l.kind = 'REWARD_FUND'), 0)::text as fund
       from asset_networks n join assets a on a.id = n.asset_id join networks w on w.id = n.network_id
       left join ledger_accounts l on l.asset_network_id = n.id and l.kind in ('FEE_REVENUE', 'REWARD_FUND')
       where a.active and w.active group by n.id, a.symbol, w.name, n.decimals order by a.symbol, w.name`,
    );
    const recent = await list(
      `select f.referred_id, f.status, f.reason, f.created_at, f.available_at, f.decided_at, f.reward::text, a.symbol,
              n.decimals, r.email as referrer_email, d.email as referred_email
       from referrals f join users r on r.id = f.referrer_id join users d on d.id = f.referred_id
       left join asset_networks n on n.id = f.asset_network_id left join assets a on a.id = n.asset_id
       order by f.created_at desc limit 200`,
    );
    return { programme: programme ?? null, funds, recent };
  }
  const listAdmins = (token: string) =>
    read(
      token,
      "admins.manage",
      `select a.id, a.email, a.name, a.status,
              array(select role from admin_user_roles r where r.admin_id = a.id order by 1) as roles
       from admin_users a order by a.created_at`,
    );

  return {
    login,
    logout,
    reauthenticate,
    beginEnrollment,
    completeEnrollment,
    me,
    requestApproval,
    vote: action<[requestId: string, approve: boolean, note: string], string>("approval_vote", 3),
    cancelApproval: action<[requestId: string], void>("approval_cancel", 1),
    issueInvite,
    disableAdmin: action<[adminId: string, reason: string], void>("admin_disable", 2),
    closeJurisdiction: action<[code: string, reason: string], void>("jurisdiction_close", 2),
    draftLegal: action<[kind: string, jurisdiction: string, body: string], string>("legal_draft", 3),
    suspendUser: action<[userId: string, category: string, message: string, note: string, reviewAt: Date], string>(
      "user_suspend",
      5,
    ),
    extendReview: action<[userId: string, note: string, reviewAt: Date], void>("user_extend_review", 3),
    reinstateUser: action<[userId: string, note: string], void>("user_reinstate", 2),
    approveKyc: action<[recordId: string, version: number], void>("kyc_approve", 2),
    rejectKyc: action<[recordId: string, version: number, message: string, note: string], void>("kyc_reject", 4),
    searchUsers,
    getUser,
    kycQueue,
    overdueReviews,
    listApprovals,
    auditLog,
    controls,
    pauseWithdrawals: action<
      [scope: string, target: string, category: string, message: string, reason: string, reviewAt: Date],
      string
    >("withdrawals_pause", 6),
    extendPause: action<[pauseId: string, reason: string, reviewAt: Date], void>("withdrawals_pause_extend", 3),
    withdrawals,
    withdrawal,
    takeWithdrawal: action<[id: string], void>("withdrawal_take", 1),
    approveWithdrawal: (token: string, id: string, terms: string, note: string) =>
      action<[string, Buffer, string], string>("withdrawal_approve", 3)(token, id, Buffer.from(terms, "hex"), note),
    rejectWithdrawal: (token: string, id: string, terms: string, message: string, note: string) =>
      action<[string, Buffer, string, string], void>("withdrawal_reject", 4)(
        token,
        id,
        Buffer.from(terms, "hex"),
        message,
        note,
      ),
    freezeWithdrawal: action<[id: string, message: string, note: string, reviewAt: Date], void>("withdrawal_freeze", 4),
    unfreezeWithdrawal: action<[id: string, note: string], void>("withdrawal_unfreeze", 2),
    extendWithdrawal: action<[id: string, note: string, reviewAt: Date], void>("withdrawal_extend", 3),
    assets,
    deposits,
    launch,
    pauseDeposits: action<[pairId: string, reason: string], void>("pause_deposits", 2),
    deactivateAsset: action<[assetId: string, reason: string], void>("deactivate_asset", 2),
    deactivateNetwork: action<[networkId: string, reason: string], void>("deactivate_network", 2),
    closeDeposits: action<[code: string, reason: string], void>("jurisdiction_close_deposits", 2),
    listJurisdictions,
    listLegal,
    overview,
    listAdmins,
    security,
    announcements,
    report,
    exportReport,
    resolveAlert: action<[alertId: string, note: string], void>("security_alert_resolve", 2),
    retractAnnouncement: action<[id: string, reason: string], void>("announcement_retract", 2),
    tickets,
    ticket,
    fresh,
    takeTicket: action<[id: string], void>("ticket_take", 1),
    answerTicket: action<[id: string, body: string, internal: boolean], void>("ticket_answer", 3),
    setTicketStatus: action<[id: string, status: string], void>("ticket_set_status", 2),
    articles,
    retractArticle: action<[id: string, reason: string], void>("article_retract", 2),
    transparencyReports,
    retractTransparency: action<[id: string, reason: string], void>("transparency_retract", 2),
    loyaltyLevels,
    referrals,
    rejectReferral: action<[referredId: string, note: string], void>("referral_reject", 2),
  };
}

export type Admin = ReturnType<typeof createAdmin>;
