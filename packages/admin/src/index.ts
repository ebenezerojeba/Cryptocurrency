import { createHash } from "node:crypto";
import { checkPassword, decrypt, encrypt, hashPassword, hashToken, newToken } from "@platform/auth/crypto";
import * as validate from "@platform/auth/validate";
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
  | "LAST_SUPER_ADMINS";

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
  | "LEDGER_REVERSAL";

const CODES =
  /^(UNAUTHENTICATED|FORBIDDEN|REAUTH_REQUIRED|INVALID_TOKEN|INVALID_INPUT|NOT_FOUND|NOT_PENDING|SELF_APPROVAL|REQUESTER_INELIGIBLE|APPROVAL_REQUIRED|STALE|KYC_INCOMPLETE|CONFLICTING_ROLES|LAST_SUPER_ADMINS)\b/;

function translate(e: unknown): unknown {
  const { message = "", code = "", constraint = "" } = e as { message?: string; code?: string; constraint?: string };
  const known = CODES.exec(message);
  if (known) return new AdminError(known[1] as AdminErrorCode, message);
  if (constraint === "approval_votes_pkey") return new AdminError("ALREADY_VOTED");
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
        "select asset_network_id, kind, balance::text from ledger_accounts where user_id = $1 order by 1, 2",
      ),
      kyc: await q("select * from kyc_records where user_id = $1 order by created_at desc"),
      restrictions: await q("select * from user_restrictions where user_id = $1 order by created_at desc"),
      logins: await q("select outcome, ip, at from login_events where user_id = $1 order by at desc limit 50"),
    };
  }

  const kycQueue = (token: string) =>
    read(token, "kyc.review", "select * from kyc_records where status = 'IN_REVIEW' order by created_at");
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
      `select r.*, k.approvals as needed, r.status = 'PENDING' and r.expires_at <= clock_timestamp() as expired,
              (select count(*)::int from approval_votes v where v.request_id = r.id and v.approve) as approved
       from approval_requests r join approval_kinds k using (kind) order by r.created_at desc limit 200`,
    );
  const auditLog = (token: string, limit = 100) =>
    read(
      token,
      "audit.read",
      "select seq, at, actor_type, actor_id, action, target, detail from audit_logs order by seq desc limit $1",
      [Math.min(Math.max(limit, 1), 500)],
    );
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
    listAdmins,
  };
}

export type Admin = ReturnType<typeof createAdmin>;
