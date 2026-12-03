import { createHash } from "node:crypto";
import { audit } from "@platform/ledger";
import * as OTPAuth from "otpauth";
import type pg from "pg";
import * as crypto from "./crypto.ts";
import { AuthError } from "./errors.ts";
import * as check from "./validate.ts";

export { AuthError, type AuthErrorCode } from "./errors.ts";
export type { Registration } from "./validate.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const IDLE = 30 * MINUTE;
const ABSOLUTE = 12 * HOUR;
const FRESH = 10 * MINUTE;
const HOLD = 24 * HOUR;

export interface Request {
  ip: string;
  userAgent: string;
  deviceToken?: string | undefined;
}
export interface Session {
  id: string;
  userId: string;
  deviceId: string;
  fresh: boolean;
}
export interface SignedIn {
  status: "SIGNED_IN";
  sessionToken: string;
  deviceToken: string;
}
export type LoginResult = SignedIn | { status: "TWO_FACTOR_REQUIRED"; challenge: string };

type Db = pg.Pool | pg.PoolClient;
type Kind = "EMAIL_VERIFY" | "PASSWORD_RESET" | "TWO_FACTOR";

export interface Options {
  pool: pg.Pool; // connected as cp_web
  encryptionKey: Buffer;
  origin: string;
  issuer: string;
  now?: () => Date;
}

export function createAuth({ pool, encryptionKey, origin, issuer, now = () => new Date() }: Options) {
  if (encryptionKey.length !== 32) throw new Error("Encryption key must be 32 bytes");
  const after = (ms: number) => new Date(now().getTime() + ms);

  async function tx<T>(fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
    const c = await pool.connect();
    try {
      await c.query("begin");
      const result = await fn(c);
      await c.query("commit");
      return result;
    } catch (e) {
      await c.query("rollback").catch(() => {});
      throw e;
    } finally {
      c.release();
    }
  }

  // ---------- helpers ----------

  /** Counts an attempt before it is judged, so parallel guesses cannot slip past the limit. */
  async function limit(key: string, max: number, windowMs: number): Promise<void> {
    const { rows } = await pool.query(
      `insert into rate_limits values ($1, $2, 1) on conflict (key) do update set
         hits = case when rate_limits.window_ends_at <= $3 then 1 else rate_limits.hits + 1 end,
         window_ends_at = case when rate_limits.window_ends_at <= $3 then $2 else rate_limits.window_ends_at end
       returning hits`,
      [key, after(windowMs), now()],
    );
    if (rows[0].hits > max) throw new AuthError("TOO_MANY_ATTEMPTS");
  }
  const accountKey = (email: string) => `login:account:${createHash("sha256").update(email).digest("hex")}`;

  const mail = (db: Db, to: string, subject: string, body: string) =>
    db.query(
      "insert into email_outbox(recipient, subject, body, created_at, next_attempt_at) values ($1,$2,$3,$4,$4)",
      [to, subject, body, now()],
    );
  const mailUser = async (db: Db, userId: string, subject: string, body: string) => {
    const { rows } = await db.query("select email from users where id = $1", [userId]);
    await mail(db, rows[0].email, subject, body);
  };

  const log = (db: Db, userId: string, action: string, detail: Record<string, unknown> = {}) =>
    audit(db, { actor: { type: "CUSTOMER", id: userId }, action, target: userId, detail });

  const loginEvent = (db: Db, userId: string, outcome: string, r: Request) =>
    db.query("insert into login_events(user_id, outcome, ip, user_agent, at) values ($1,$2,$3,$4,$5)", [
      userId,
      outcome,
      r.ip,
      r.userAgent.slice(0, 400),
      now(),
    ]);

  async function issue(db: Db, userId: string, kind: Kind, ttl: number): Promise<string> {
    const token = crypto.newToken();
    await db.query(
      `insert into auth_tokens(user_id, kind, token_hash, credential_version, expires_at)
       select $1, $2, $3, version, $4 from user_credentials where user_id = $1`,
      [userId, kind, crypto.hashToken(token), after(ttl)],
    );
    return token;
  }

  /** Single use: the update wins or loses atomically. A credential change voids older tokens. */
  async function consume(c: pg.PoolClient, kind: Kind, token: string): Promise<string> {
    const { rows } = await c.query(
      `update auth_tokens t set used_at = $3 from user_credentials k
       where t.token_hash = $1 and t.kind = $2 and t.used_at is null and t.expires_at > $3
         and k.user_id = t.user_id and (t.kind = 'EMAIL_VERIFY' or k.version = t.credential_version)
       returning t.user_id`,
      [crypto.hashToken(token), kind, now()],
    );
    if (!rows[0]) throw new AuthError("INVALID_TOKEN");
    return rows[0].user_id;
  }

  const holdWithdrawals = (c: Db, userId: string, reason: string) =>
    c.query(
      `insert into user_security_holds values ($1,$2,$3) on conflict (user_id) do update set
         withdrawals_held_until = greatest(user_security_holds.withdrawals_held_until, excluded.withdrawals_held_until),
         reason = excluded.reason`,
      [userId, after(HOLD), reason],
    );

  const HOLD_NOTICE =
    "For your protection, withdrawals from your account are paused for 24 hours. Your balances are unaffected.";

  async function bumpCredentials(c: pg.PoolClient, userId: string, keepSession: string | null): Promise<void> {
    await c.query("update user_credentials set version = version + 1 where user_id = $1", [userId]);
    await c.query(
      "update user_sessions set revoked_at = $2 where user_id = $1 and revoked_at is null and id is distinct from $3",
      [userId, now(), keepSession],
    );
  }

  /** Accepts a TOTP code (each time step once) or an unused recovery code. */
  async function secondFactor(c: pg.PoolClient, userId: string, code: string): Promise<"TOTP" | "RECOVERY"> {
    const { rows } = await c.query(
      "select totp_secret from user_credentials where user_id = $1 and totp_enabled_at is not null for update",
      [userId],
    );
    if (!rows[0]) throw new AuthError("TWO_FACTOR_NOT_ENABLED");
    const step = totpStep(userId, rows[0].totp_secret, code);
    if (step !== null) {
      const used = await c.query(
        "update user_credentials set totp_last_step = $2 where user_id = $1 and totp_last_step < $2",
        [userId, step],
      );
      if (used.rowCount) return "TOTP";
      throw new AuthError("INVALID_CODE");
    }
    const recovery = await c.query(
      "update recovery_codes set used_at = $3 where user_id = $1 and code_hash = $2 and used_at is null",
      [userId, crypto.hashToken(crypto.normalizeRecoveryCode(code)), now()],
    );
    if (!recovery.rowCount) throw new AuthError("INVALID_CODE");
    await log(c, userId, "auth.recovery_code_used");
    await holdWithdrawals(c, userId, "Recovery code used");
    await mailUser(c, userId, "A recovery code was used", `A recovery code was used on your account. ${HOLD_NOTICE}`);
    return "RECOVERY";
  }

  const totp = (secret: string) =>
    new OTPAuth.TOTP({ issuer, label: issuer, secret: OTPAuth.Secret.fromBase32(secret), digits: 6, period: 30 });

  function totpStep(userId: string, encrypted: Buffer, code: string): number | null {
    if (!/^\d{6}$/.test(code)) return null;
    const timestamp = now().getTime();
    const secret = crypto.decrypt(encryptionKey, `totp:${userId}`, encrypted);
    const delta = totp(secret).validate({ token: code, timestamp, window: 1 });
    return delta === null ? null : Math.floor(timestamp / 30_000) + delta;
  }

  async function startSession(c: pg.PoolClient, userId: string, version: number, r: Request): Promise<SignedIn> {
    // Shared lock: a password change running now either finishes first (and we fail) or revokes this session.
    const current = await c.query(
      `select 1 from user_credentials k join users u on u.id = k.user_id
       where k.user_id = $1 and k.version = $2 and u.status = 'ACTIVE' for share of k`,
      [userId, version],
    );
    if (!current.rowCount) throw new AuthError("INVALID_CREDENTIALS");

    let deviceToken = r.deviceToken;
    const known = deviceToken
      ? await c.query(
          "update devices set last_seen_at = $3 where token_hash = $1 and user_id = $2 and removed_at is null returning id",
          [crypto.hashToken(deviceToken), userId, now()],
        )
      : undefined;
    let deviceId = known?.rows[0]?.id as string | undefined;
    if (!deviceId || !deviceToken) {
      const before = await c.query("select 1 from devices where user_id = $1 limit 1", [userId]);
      deviceToken = crypto.newToken();
      const added = await c.query(
        "insert into devices(user_id, token_hash, user_agent, first_seen_at, last_seen_at) values ($1,$2,$3,$4,$4) returning id",
        [userId, crypto.hashToken(deviceToken), r.userAgent.slice(0, 400), now()],
      );
      deviceId = added.rows[0].id as string;
      if (before.rowCount) {
        await mailUser(
          c,
          userId,
          "New device signed in",
          `A new device signed in to your account.\nTime: ${now().toISOString()}\nIP address: ${r.ip}\n\nIf this was not you, reset your password now.`,
        );
      }
    }
    const sessionToken = crypto.newToken();
    await c.query(
      `insert into user_sessions(user_id, device_id, token_hash, ip, created_at, last_seen_at, reauth_at, expires_at)
       values ($1,$2,$3,$4,$5,$5,$5,$6)`,
      [userId, deviceId, crypto.hashToken(sessionToken), r.ip, now(), after(ABSOLUTE)],
    );
    await loginEvent(c, userId, "SUCCESS", r);
    await log(c, userId, "auth.login", { ip: r.ip, deviceId });
    return { status: "SIGNED_IN", sessionToken, deviceToken };
  }

  // ---------- registration ----------

  async function availableCountries(): Promise<string[]> {
    const { rows } = await pool.query("select code from jurisdictions where registration_enabled order by code");
    return rows.map((r) => r.code);
  }

  async function requiredDocuments(
    country: string,
  ): Promise<{ id: string; kind: string; version: number; body: string }[]> {
    const { rows } = await pool.query(
      `select distinct on (kind) id, kind, version, body from legal_documents
       where jurisdiction = $1 and published_at <= $2 order by kind, version desc`,
      [country, now()],
    );
    return rows;
  }

  const sendVerification = async (db: Db, userId: string, to: string) => {
    const token = await issue(db, userId, "EMAIL_VERIFY", 24 * HOUR);
    await mail(
      db,
      to,
      "Verify your email address",
      // The token sits in the URL fragment, which browsers never send to servers or in referrers.
      `Confirm your email address:\n${origin}/verify-email#token=${token}\n\nThis link works once and expires in 24 hours.`,
    );
  };

  /** The response never reveals whether the address already has an account. */
  async function register(input: check.Registration, r: Request): Promise<{ status: "CHECK_EMAIL" }> {
    await limit(`register:ip:${r.ip}`, 10, HOUR);
    const email = check.email(input.email);
    const firstName = check.personName(input.firstName, "firstName");
    const lastName = check.personName(input.lastName, "lastName");
    const password = check.password(input.password, [firstName, lastName, email.split("@")[0] ?? ""]);
    const phone = check.phone(input.phone);
    const timeZone = check.timeZone(input.timeZone);
    const { date, age } = check.birthDate(input.dateOfBirth, now());

    const { rows } = await pool.query("select min_age from jurisdictions where code = $1 and registration_enabled", [
      input.country,
    ]);
    if (!rows[0]) throw new AuthError("COUNTRY_NOT_AVAILABLE");
    if (age < rows[0].min_age) throw new AuthError("UNDER_AGE");
    const documents = await requiredDocuments(input.country);
    if (documents.length < 3) throw new AuthError("REGISTRATION_CLOSED");
    if (!documents.every((d) => input.acceptedDocumentIds.includes(d.id))) throw new AuthError("TERMS_NOT_ACCEPTED");

    const hash = await crypto.hashPassword(password);
    await tx(async (c) => {
      const added = await c.query("insert into users(email) values ($1) on conflict do nothing returning id", [email]);
      const userId = added.rows[0]?.id as string | undefined;
      if (!userId) {
        await mail(
          c,
          email,
          "You already have an account",
          `Someone tried to register with this address. If it was you, sign in or reset your password at ${origin}. Otherwise you can ignore this message.`,
        );
        return;
      }
      await c.query("insert into user_credentials(user_id, password_hash) values ($1,$2)", [userId, hash]);
      await c.query(
        `insert into user_profiles(user_id, first_name, last_name, date_of_birth, phone, country, time_zone)
         values ($1,$2,$3,$4,$5,$6,$7)`,
        [userId, firstName, lastName, date, phone, input.country, timeZone],
      );
      for (const d of documents) {
        await c.query("insert into consents values ($1,$2,$3,$4)", [userId, d.id, now(), r.ip]);
      }
      if (input.referralCode) {
        await c.query("select referral_attach($1, $2, $3)", [userId, input.referralCode.slice(0, 20), r.ip]);
      }
      await sendVerification(c, userId, email);
      await log(c, userId, "auth.registered", { country: input.country, ip: r.ip });
    });
    return { status: "CHECK_EMAIL" };
  }

  async function verifyEmail(token: string): Promise<void> {
    await tx(async (c) => {
      const userId = await consume(c, "EMAIL_VERIFY", token);
      await c.query("update users set email_verified_at = coalesce(email_verified_at, $2) where id = $1", [
        userId,
        now(),
      ]);
      await log(c, userId, "auth.email_verified");
      await mailUser(c, userId, "Email verified", "Your email address is verified. You can now sign in.");
    });
  }

  async function resendVerification(address: string, r: Request): Promise<void> {
    const email = check.email(address);
    await limit(`verify:ip:${r.ip}`, 20, HOUR);
    await limit(`verify:${accountKey(email)}`, 3, HOUR);
    const { rows } = await pool.query("select id from users where lower(email) = $1 and email_verified_at is null", [
      email,
    ]);
    if (rows[0]) await sendVerification(pool, rows[0].id, email);
  }

  // ---------- sign in ----------

  async function login(input: { email: string; password: string }, r: Request): Promise<LoginResult> {
    const email = check.email(input.email);
    if (input.password.length > 128) throw new AuthError("INVALID_CREDENTIALS");
    await limit(`login:ip:${r.ip}`, 50, 15 * MINUTE);
    await limit(accountKey(email), 10, 15 * MINUTE);
    const { rows } = await pool.query(
      `select u.id, u.status, u.email_verified_at, k.password_hash, k.version, k.totp_enabled_at
       from users u join user_credentials k on k.user_id = u.id where lower(u.email) = $1`,
      [email],
    );
    const user = rows[0];
    if (!(await crypto.checkPassword(user?.password_hash, input.password))) {
      if (user) await loginEvent(pool, user.id, "WRONG_PASSWORD", r);
      throw new AuthError("INVALID_CREDENTIALS");
    }
    // Only someone who knows the password learns anything about the account's state.
    if (user.status !== "ACTIVE") {
      await loginEvent(pool, user.id, "SUSPENDED", r);
      const notice = await pool.query(
        "select customer_message, review_at from user_restrictions where user_id = $1 and lifted_at is null",
        [user.id],
      );
      const n = notice.rows[0];
      throw new AuthError(
        "ACCOUNT_SUSPENDED",
        n &&
          `${n.customer_message} Your balances are unchanged. Review due by ${n.review_at.toISOString().slice(0, 10)} (UTC).`,
      );
    }
    if (!user.email_verified_at) throw new AuthError("EMAIL_NOT_VERIFIED");
    await pool.query("delete from rate_limits where key = $1", [accountKey(email)]);
    if (user.totp_enabled_at) {
      return { status: "TWO_FACTOR_REQUIRED", challenge: await issue(pool, user.id, "TWO_FACTOR", 5 * MINUTE) };
    }
    return tx((c) => startSession(c, user.id, user.version, r));
  }

  async function completeTwoFactor(input: { challenge: string; code: string }, r: Request): Promise<SignedIn> {
    const { rows } = await pool.query(
      `update auth_tokens set attempts = attempts + 1
       where token_hash = $1 and kind = 'TWO_FACTOR' and used_at is null and expires_at > $2 and attempts < 5
       returning user_id, credential_version`,
      [crypto.hashToken(input.challenge), now()],
    );
    const found = rows[0];
    if (!found) throw new AuthError("INVALID_TOKEN");
    await limit(`2fa:${found.user_id}`, 10, 15 * MINUTE);
    try {
      return await tx(async (c) => {
        await consume(c, "TWO_FACTOR", input.challenge);
        await secondFactor(c, found.user_id, input.code);
        return startSession(c, found.user_id, found.credential_version, r);
      });
    } catch (e) {
      if (e instanceof AuthError && e.code === "INVALID_CODE") await loginEvent(pool, found.user_id, "WRONG_CODE", r);
      throw e;
    }
  }

  // ---------- sessions ----------

  async function authenticate(sessionToken: string): Promise<Session> {
    const { rows } = await pool.query(
      `update user_sessions s set last_seen_at = $2 from users u
       where s.token_hash = $1 and s.revoked_at is null and s.expires_at > $2 and s.last_seen_at > $3
         and u.id = s.user_id and u.status = 'ACTIVE'
       returning s.id, s.user_id, s.device_id, s.reauth_at`,
      [crypto.hashToken(sessionToken), now(), after(-IDLE)],
    );
    const s = rows[0];
    if (!s) throw new AuthError("UNAUTHENTICATED");
    return { id: s.id, userId: s.user_id, deviceId: s.device_id, fresh: s.reauth_at > after(-FRESH) };
  }

  async function requireFresh(sessionToken: string): Promise<Session> {
    const s = await authenticate(sessionToken);
    if (!s.fresh) throw new AuthError("REAUTH_REQUIRED");
    return s;
  }

  /** Confirms the customer again before sensitive actions, and replaces the session token. */
  async function reauthenticate(sessionToken: string, input: { password: string; code?: string }): Promise<string> {
    const s = await authenticate(sessionToken);
    await limit(`reauth:${s.userId}`, 10, 15 * MINUTE);
    const { rows } = await pool.query(
      "select password_hash, totp_enabled_at from user_credentials where user_id = $1",
      [s.userId],
    );
    if (input.password.length > 128 || !(await crypto.checkPassword(rows[0].password_hash, input.password))) {
      throw new AuthError("INVALID_CREDENTIALS");
    }
    return tx(async (c) => {
      if (rows[0].totp_enabled_at) await secondFactor(c, s.userId, input.code ?? "");
      const token = crypto.newToken();
      const updated = await c.query(
        "update user_sessions set token_hash = $2, reauth_at = $3 where id = $1 and token_hash = $4 and revoked_at is null",
        [s.id, crypto.hashToken(token), now(), crypto.hashToken(sessionToken)],
      );
      if (!updated.rowCount) throw new AuthError("UNAUTHENTICATED");
      return token;
    });
  }

  async function logout(sessionToken: string): Promise<void> {
    await pool.query("update user_sessions set revoked_at = $2 where token_hash = $1 and revoked_at is null", [
      crypto.hashToken(sessionToken),
      now(),
    ]);
  }

  async function listSessions(s: Session) {
    const { rows } = await pool.query(
      `select s.id, s.ip, s.created_at, s.last_seen_at, d.user_agent, s.id = $2 as current
       from user_sessions s join devices d on d.id = s.device_id
       where s.user_id = $1 and s.revoked_at is null and s.expires_at > $3 and s.last_seen_at > $4
       order by s.last_seen_at desc`,
      [s.userId, s.id, now(), after(-IDLE)],
    );
    return rows;
  }

  async function revokeSession(s: Session, sessionId: string): Promise<void> {
    await tx(async (c) => {
      await c.query("update user_sessions set revoked_at = $3 where id = $1 and user_id = $2 and revoked_at is null", [
        sessionId,
        s.userId,
        now(),
      ]);
      await log(c, s.userId, "auth.session_revoked", { sessionId });
    });
  }

  async function revokeOtherSessions(s: Session): Promise<void> {
    await tx(async (c) => {
      await c.query("update user_sessions set revoked_at = $3 where user_id = $1 and id <> $2 and revoked_at is null", [
        s.userId,
        s.id,
        now(),
      ]);
      await log(c, s.userId, "auth.other_sessions_revoked");
    });
  }

  // ---------- devices and history ----------

  async function listDevices(s: Session) {
    const { rows } = await pool.query(
      `select id, user_agent, trusted, first_seen_at, last_seen_at, id = $2 as current
       from devices where user_id = $1 and removed_at is null order by last_seen_at desc`,
      [s.userId, s.deviceId],
    );
    return rows;
  }

  async function trustDevice(s: Session, deviceId: string, trusted: boolean): Promise<void> {
    await pool.query("update devices set trusted = $3 where id = $1 and user_id = $2 and removed_at is null", [
      deviceId,
      s.userId,
      trusted,
    ]);
  }

  async function removeDevice(s: Session, deviceId: string): Promise<void> {
    await tx(async (c) => {
      const removed = await c.query(
        "update devices set removed_at = $3, trusted = false where id = $1 and user_id = $2 and removed_at is null",
        [deviceId, s.userId, now()],
      );
      if (!removed.rowCount) return;
      await c.query(
        "update user_sessions set revoked_at = $3 where device_id = $1 and user_id = $2 and revoked_at is null",
        [deviceId, s.userId, now()],
      );
      await mailUser(
        c,
        s.userId,
        "A device was removed",
        "A device was removed from your account and signed out. If this was not you, change your password now.",
      );
      await log(c, s.userId, "auth.device_removed", { deviceId });
    });
  }

  async function loginHistory(s: Session) {
    const { rows } = await pool.query(
      "select outcome, ip, user_agent, at from login_events where user_id = $1 order by at desc, id desc limit 100",
      [s.userId],
    );
    return rows;
  }

  // ---------- passwords ----------

  async function personalTerms(db: Db, userId: string): Promise<string[]> {
    const { rows } = await db.query(
      `select p.first_name, p.last_name, split_part(u.email, '@', 1) as local
       from users u join user_profiles p on p.user_id = u.id where u.id = $1`,
      [userId],
    );
    return rows[0] ? [rows[0].first_name, rows[0].last_name, rows[0].local] : [];
  }

  async function setPassword(c: pg.PoolClient, userId: string, hash: string, keep: string | null, how: string) {
    await c.query("update user_credentials set password_hash = $2 where user_id = $1", [userId, hash]);
    await bumpCredentials(c, userId, keep);
    await holdWithdrawals(c, userId, `Password ${how}`);
    await log(c, userId, `auth.password_${how}`);
    await mailUser(
      c,
      userId,
      `Your password was ${how}`,
      `Your password was ${how} and your other sessions were signed out. ${HOLD_NOTICE}\n\nIf this was not you, contact support at once.`,
    );
  }

  async function changePassword(sessionToken: string, newPassword: string): Promise<void> {
    const s = await requireFresh(sessionToken);
    const hash = await crypto.hashPassword(check.password(newPassword, await personalTerms(pool, s.userId)));
    await tx((c) => setPassword(c, s.userId, hash, s.id, "changed"));
  }

  async function requestPasswordReset(address: string, r: Request): Promise<void> {
    const email = check.email(address);
    await limit(`reset:ip:${r.ip}`, 20, HOUR);
    await limit(`reset:${accountKey(email)}`, 3, HOUR);
    const { rows } = await pool.query("select id from users where lower(email) = $1", [email]);
    if (!rows[0]) return;
    const token = await issue(pool, rows[0].id, "PASSWORD_RESET", 30 * MINUTE);
    await mail(
      pool,
      email,
      "Reset your password",
      `Choose a new password:\n${origin}/reset-password#token=${token}\n\nThis link works once and expires in 30 minutes. If you did not ask for it, ignore this message.`,
    );
  }

  /** Never disables 2FA and never signs in, so a stolen mailbox alone cannot reach the account. */
  async function resetPassword(token: string, newPassword: string): Promise<void> {
    check.password(newPassword);
    const hash = await crypto.hashPassword(newPassword);
    await tx(async (c) => {
      const userId = await consume(c, "PASSWORD_RESET", token);
      check.password(newPassword, await personalTerms(c, userId));
      await setPassword(c, userId, hash, null, "reset");
    });
  }

  // ---------- two-factor ----------

  async function beginTwoFactor(sessionToken: string): Promise<{ secret: string; uri: string }> {
    const s = await requireFresh(sessionToken);
    const secret = new OTPAuth.Secret({ size: 20 }).base32;
    const saved = await pool.query(
      "update user_credentials set totp_secret = $2 where user_id = $1 and totp_enabled_at is null",
      [s.userId, crypto.encrypt(encryptionKey, `totp:${s.userId}`, secret)],
    );
    if (!saved.rowCount) throw new AuthError("TWO_FACTOR_ALREADY_ENABLED");
    return { secret, uri: totp(secret).toString() };
  }

  async function newRecoveryCodes(c: pg.PoolClient, userId: string): Promise<string[]> {
    const codes = Array.from({ length: 10 }, crypto.newRecoveryCode);
    await c.query("delete from recovery_codes where user_id = $1", [userId]);
    for (const rc of codes) {
      await c.query("insert into recovery_codes(user_id, code_hash) values ($1,$2)", [
        userId,
        crypto.hashToken(crypto.normalizeRecoveryCode(rc)),
      ]);
    }
    return codes;
  }

  /** The old codes stop working. Needs a current second factor, not only a recent sign-in. */
  async function replaceRecoveryCodes(sessionToken: string, code: string): Promise<{ recoveryCodes: string[] }> {
    const s = await requireFresh(sessionToken);
    await limit(`2fa:${s.userId}`, 10, 15 * MINUTE);
    return tx(async (c) => {
      await secondFactor(c, s.userId, code);
      const recoveryCodes = await newRecoveryCodes(c, s.userId);
      await mailUser(
        c,
        s.userId,
        "Your recovery codes were replaced",
        "New recovery codes were made for your account and the old ones no longer work. If this was not you, change your password now.",
      );
      await log(c, s.userId, "auth.recovery_codes_replaced");
      return { recoveryCodes };
    });
  }

  async function confirmTwoFactor(sessionToken: string, code: string): Promise<{ recoveryCodes: string[] }> {
    const s = await requireFresh(sessionToken);
    await limit(`2fa-setup:${s.userId}`, 10, 15 * MINUTE);
    return tx(async (c) => {
      const { rows } = await c.query(
        "select totp_secret, totp_enabled_at from user_credentials where user_id = $1 for update",
        [s.userId],
      );
      if (rows[0].totp_enabled_at) throw new AuthError("TWO_FACTOR_ALREADY_ENABLED");
      if (!rows[0].totp_secret) throw new AuthError("TWO_FACTOR_NOT_ENABLED");
      const step = totpStep(s.userId, rows[0].totp_secret, code);
      if (step === null) throw new AuthError("INVALID_CODE");
      await c.query("update user_credentials set totp_enabled_at = $2, totp_last_step = $3 where user_id = $1", [
        s.userId,
        now(),
        step,
      ]);
      const recoveryCodes = await newRecoveryCodes(c, s.userId);
      await bumpCredentials(c, s.userId, s.id);
      await log(c, s.userId, "auth.two_factor_enabled");
      await mailUser(
        c,
        s.userId,
        "Two-factor authentication is on",
        "Two-factor authentication was turned on for your account.",
      );
      return { recoveryCodes };
    });
  }

  async function disableTwoFactor(sessionToken: string, code: string): Promise<void> {
    const s = await requireFresh(sessionToken);
    await limit(`2fa:${s.userId}`, 10, 15 * MINUTE);
    await tx(async (c) => {
      await secondFactor(c, s.userId, code);
      await c.query("update user_credentials set totp_secret = null, totp_enabled_at = null where user_id = $1", [
        s.userId,
      ]);
      await c.query("delete from recovery_codes where user_id = $1", [s.userId]);
      await bumpCredentials(c, s.userId, s.id);
      await holdWithdrawals(c, s.userId, "Two-factor authentication disabled");
      await log(c, s.userId, "auth.two_factor_disabled");
      await mailUser(
        c,
        s.userId,
        "Two-factor authentication is off",
        `Two-factor authentication was turned off for your account. ${HOLD_NOTICE}\n\nIf this was not you, contact support at once.`,
      );
    });
  }

  // ---------- profile ----------

  async function getProfile(s: Session) {
    const { rows } = await pool.query(
      `select u.email, p.first_name, p.last_name, p.date_of_birth::text, p.phone, p.country, p.time_zone, p.locale, p.fiat,
              k.totp_enabled_at is not null as two_factor,
              (select count(*)::int from recovery_codes c where c.user_id = u.id and c.used_at is null) as recovery_codes,
              (select withdrawals_held_until from user_security_holds h where h.user_id = u.id and withdrawals_held_until > $2)
                as withdrawals_held_until,
              (select reason from user_security_holds h where h.user_id = u.id and withdrawals_held_until > $2) as hold_reason
       from users u join user_profiles p on p.user_id = u.id join user_credentials k on k.user_id = u.id where u.id = $1`,
      [s.userId, now()],
    );
    return rows[0];
  }

  /** Name, birth date and country are identity facts: they change only through KYC review (2c). */
  async function updateProfile(
    s: Session,
    input: { phone: string; timeZone: string; locale: string; fiat: string },
  ): Promise<void> {
    const values = [
      check.phone(input.phone),
      check.timeZone(input.timeZone),
      check.oneOf(check.LOCALES, input.locale, "locale"),
      check.oneOf(check.FIAT, input.fiat, "fiat"),
    ];
    await tx(async (c) => {
      await c.query("update user_profiles set phone = $2, time_zone = $3, locale = $4, fiat = $5 where user_id = $1", [
        s.userId,
        ...values,
      ]);
      await log(c, s.userId, "profile.updated");
    });
  }

  return {
    availableCountries,
    requiredDocuments,
    register,
    verifyEmail,
    resendVerification,
    login,
    completeTwoFactor,
    authenticate,
    requireFresh,
    reauthenticate,
    logout,
    listSessions,
    revokeSession,
    revokeOtherSessions,
    listDevices,
    trustDevice,
    removeDevice,
    loginHistory,
    changePassword,
    requestPasswordReset,
    resetPassword,
    beginTwoFactor,
    confirmTwoFactor,
    replaceRecoveryCodes,
    disableTwoFactor,
    getProfile,
    updateProfile,
  };
}

export type Auth = ReturnType<typeof createAuth>;
