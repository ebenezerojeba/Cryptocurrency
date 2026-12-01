import { randomBytes, randomUUID } from "node:crypto";
import { verify as verifyLedger } from "@platform/ledger";
import { captureToFolder, deliverPending, type Mail } from "@platform/notifications";
import * as OTPAuth from "otpauth";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, inject, it } from "vitest";
import { createAuth, type Registration, type Request, type SignedIn } from "../src/index.ts";

const urls = inject("urls");
const owner = new pg.Pool({ connectionString: urls.migrate });
const web = new pg.Pool({ connectionString: urls.web, max: 30 });
const admin = new pg.Pool({ connectionString: urls.admin });
const worker = new pg.Pool({ connectionString: urls.worker });
const superuser = new pg.Pool({ connectionString: urls.superuser });
afterAll(() => Promise.all([owner, web, admin, worker, superuser].map((p) => p.end())));

const START = Date.UTC(2031, 0, 15, 12);
let clock = START;
const wait = (ms: number) => {
  clock += ms;
};
const MIN = 60_000;
const key = randomBytes(32);
const auth = createAuth({
  pool: web,
  encryptionKey: key,
  origin: "https://app.test",
  issuer: "Test",
  now: () => new Date(clock),
});

const PASSWORD = "correct horse battery";
const NEW_PASSWORD = "another staple entirely";
let ip = 0;
const req = (extra: Partial<Request> = {}): Request => ({ ip: `10.0.0.${ip}`, userAgent: "Test browser", ...extra });

let documents: string[];
let email: string;
const form = (extra: Partial<Registration> = {}): Registration => ({
  email,
  password: PASSWORD,
  firstName: "Ada",
  lastName: "Obi",
  dateOfBirth: "1990-05-01",
  phone: "+44 20 7946 0018",
  country: "GB",
  timeZone: "Europe/London",
  acceptedDocumentIds: documents,
  ...extra,
});

async function mails(to = email): Promise<{ subject: string; body: string }[]> {
  const r = await owner.query("select subject, body from email_outbox where recipient = $1 order by created_at, ctid", [
    to,
  ]);
  return r.rows;
}
async function linkToken(subject: RegExp): Promise<string> {
  const m = (await mails()).filter((x) => subject.test(x.subject)).at(-1);
  return /#token=([\w-]+)/.exec(m?.body ?? "")?.[1] ?? "none";
}
async function verified(): Promise<void> {
  await auth.register(form(), req());
  await auth.verifyEmail(await linkToken(/verify/i));
}
async function signIn(extra: Partial<Request> = {}, password = PASSWORD): Promise<SignedIn> {
  const r = await auth.login({ email, password }, req(extra));
  if (r.status !== "SIGNED_IN") throw new Error("expected a session");
  return r;
}
async function enable2fa() {
  const s = await signIn();
  const { secret } = await auth.beginTwoFactor(s.sessionToken);
  const code = () => new OTPAuth.TOTP({ secret: OTPAuth.Secret.fromBase32(secret) }).generate({ timestamp: clock });
  const { recoveryCodes } = await auth.confirmTwoFactor(s.sessionToken, code());
  wait(31_000);
  return { ...s, secret, code, recoveryCodes };
}
async function challenge(password = PASSWORD): Promise<string> {
  const r = await auth.login({ email, password }, req());
  if (r.status !== "TWO_FACTOR_REQUIRED") throw new Error("expected a challenge");
  return r.challenge;
}
const userId = async () => String((await owner.query("select id from users where email = $1", [email])).rows[0]?.id);
const heldUntil = async () =>
  (await owner.query("select withdrawals_held_until t from user_security_holds where user_id = $1", [await userId()]))
    .rows[0]?.t;

beforeAll(async () => {
  await owner.query("update jurisdictions set registration_enabled = false");
  await owner.query(
    "update jurisdictions set registration_enabled = true, legal_evidence = 'TEST ONLY evidence' where code in ('GB', 'DE')",
  );
  for (const kind of ["TERMS", "RISK", "PRIVACY"]) {
    await owner.query(
      "insert into legal_documents(kind, jurisdiction, version, body, published_at) values ($1,'GB',1,'TEST DOCUMENT','2030-01-01')",
      [kind],
    );
  }
  documents = (await auth.requiredDocuments("GB")).map((d) => d.id);
});
beforeEach(() => {
  ip++;
  clock = START;
  email = `user-${randomUUID()}@test.invalid`;
});

describe("registration", () => {
  it("creates the account, profile and consents, and stores no plain password", async () => {
    expect(await auth.register(form({ email: ` ${email.toUpperCase()} ` }), req())).toEqual({ status: "CHECK_EMAIL" });
    const id = await userId();
    const r = await owner.query(
      "select p.phone, p.country, k.password_hash, (select count(*)::int from consents c where c.user_id = p.user_id) n from user_profiles p join user_credentials k using (user_id) where user_id = $1",
      [id],
    );
    expect(r.rows[0]).toMatchObject({ phone: "+442079460018", country: "GB", n: 3 });
    expect(r.rows[0].password_hash).toMatch(/^\$argon2id\$v=19\$m=19456,t=2,p=1\$/);
  });
  it("refuses a country that is not enabled, in the service and in the database", async () => {
    await expect(auth.register(form({ country: "FR" }), req())).rejects.toThrow("COUNTRY_NOT_AVAILABLE");
    await expect(auth.register(form({ country: "ZZ" }), req())).rejects.toThrow("COUNTRY_NOT_AVAILABLE");
    const u = await web.query("insert into users(email) values ($1) returning id", [email]);
    await expect(
      web.query("insert into user_profiles values ($1,'A','B','1990-01-01','+33123456789','FR','UTC')", [u.rows[0].id]),
    ).rejects.toThrow(/not enabled/);
  });
  it("lists only enabled countries, and no service role can enable one", async () => {
    expect(await auth.availableCountries()).toEqual(["DE", "GB"]);
    for (const pool of [web, admin, worker]) {
      await expect(pool.query("update jurisdictions set registration_enabled = true")).rejects.toThrow(
        /permission denied/,
      );
    }
    expect((await owner.query("select count(*)::int n from jurisdictions")).rows[0].n).toBe(249);
  });
  it("stays closed for a country without published documents", async () => {
    await expect(auth.register(form({ country: "DE" }), req())).rejects.toThrow("REGISTRATION_CLOSED");
  });
  it("needs every current document accepted, and published documents cannot change", async () => {
    await expect(auth.register(form({ acceptedDocumentIds: documents.slice(1) }), req())).rejects.toThrow(
      "TERMS_NOT_ACCEPTED",
    );
    await expect(owner.query("update legal_documents set body = 'x'")).rejects.toThrow(/immutable/);
    await auth.register(form(), req());
    await expect(owner.query("delete from consents")).rejects.toThrow(/append-only/);
    await expect(owner.query("update consents set ip = 'x'")).rejects.toThrow(/append-only/);
  });
  it("enforces age to the day", async () => {
    await expect(auth.register(form({ dateOfBirth: "2013-01-16" }), req())).rejects.toThrow("UNDER_AGE");
    await auth.register(form({ dateOfBirth: "2013-01-15" }), req());
  });
  const invalid: [string, Partial<Registration>][] = [
    ["email", { email: "nope" }],
    ["password", { password: "short" }],
    ["password", { password: "aaaaaaaaaaaaaaaa" }],
    ["password", { password: "x".repeat(129) }],
    ["password", { firstName: "Adaora", password: "adaora-2031-secret" }],
    ["firstName", { firstName: "<script>" }],
    ["lastName", { lastName: "a‮b" }],
    ["phone", { phone: "020 7946 0018" }],
    ["phone", { phone: "+1 555" }],
    ["timeZone", { timeZone: "Mars/Base" }],
    ["dateOfBirth", { dateOfBirth: "1990-02-30" }],
    ["dateOfBirth", { dateOfBirth: "2040-01-01" }],
  ];
  for (const [field, extra] of invalid) {
    it(`rejects ${JSON.stringify(extra).slice(0, 50)}`, async () => {
      await expect(auth.register(form(extra), req())).rejects.toThrow(`INVALID_INPUT: ${field}`);
    });
  }
  it("does not reveal or alter an existing account", async () => {
    await verified();
    const answer = await auth.register(form({ password: NEW_PASSWORD, firstName: "Eve" }), req());
    expect(answer).toEqual({ status: "CHECK_EMAIL" });
    expect((await mails()).at(-1)?.subject).toBe("You already have an account");
    await signIn();
    await expect(signIn({}, NEW_PASSWORD)).rejects.toThrow("INVALID_CREDENTIALS");
  });
  it("creates one account when submitted in parallel", async () => {
    await Promise.all([1, 2, 3, 4].map(() => auth.register(form(), req())));
    expect((await owner.query("select count(*)::int n from users where email = $1", [email])).rows[0].n).toBe(1);
  });
  it("limits registrations per address", async () => {
    for (let i = 0; i < 10; i++) await auth.register(form({ country: "FR" }), req()).catch(() => {});
    await expect(auth.register(form(), req())).rejects.toThrow("TOO_MANY_ATTEMPTS");
  });
});

describe("email verification", () => {
  it("blocks sign-in until verified, and the link works once", async () => {
    await auth.register(form(), req());
    await expect(signIn()).rejects.toThrow("EMAIL_NOT_VERIFIED");
    const t = await linkToken(/verify/i);
    await auth.verifyEmail(t);
    await expect(auth.verifyEmail(t)).rejects.toThrow("INVALID_TOKEN");
    await signIn();
  });
  it("expires, can be resent, and cannot be used as a different kind of token", async () => {
    await auth.register(form(), req());
    const old = await linkToken(/verify/i);
    await expect(auth.resetPassword(old, NEW_PASSWORD)).rejects.toThrow("INVALID_TOKEN");
    wait(24 * 60 * MIN);
    await expect(auth.verifyEmail(old)).rejects.toThrow("INVALID_TOKEN");
    await auth.resendVerification(email, req());
    await auth.verifyEmail(await linkToken(/verify/i));
    await signIn();
  });
  it("stores no usable token in the database", async () => {
    await auth.register(form(), req());
    const t = await linkToken(/verify/i);
    const r = await owner.query("select token_hash from auth_tokens where user_id = $1", [await userId()]);
    expect(r.rows[0].token_hash.includes(Buffer.from(t))).toBe(false);
    expect(r.rows[0].token_hash).toHaveLength(32);
  });
});

describe("login and lockout", () => {
  beforeEach(verified);

  it("gives the same error for a wrong password and an unknown account", async () => {
    await expect(auth.login({ email, password: "wrong password 1" }, req())).rejects.toThrow("INVALID_CREDENTIALS");
    await expect(auth.login({ email: "nobody@test.invalid", password: PASSWORD }, req())).rejects.toThrow(
      "INVALID_CREDENTIALS",
    );
  });
  it("locks after 10 failures even from different addresses, then recovers", async () => {
    for (let i = 0; i < 10; i++) {
      await expect(auth.login({ email, password: "wrong password 1" }, req({ ip: `10.9.${ip}.${i}` }))).rejects.toThrow(
        "INVALID_CREDENTIALS",
      );
    }
    await expect(signIn()).rejects.toThrow("TOO_MANY_ATTEMPTS");
    wait(15 * MIN);
    await signIn();
  });
  it("cannot be beaten with parallel guesses", async () => {
    const results = await Promise.allSettled(
      Array.from({ length: 25 }, (_, i) =>
        auth.login({ email, password: "wrong password 1" }, req({ ip: `10.8.${ip}.${i}` })),
      ),
    );
    const judged = results.filter((r) => r.status === "rejected" && r.reason.code === "INVALID_CREDENTIALS");
    expect(judged).toHaveLength(10);
  });
  it("locks unknown accounts the same way", async () => {
    const ghost = `${randomUUID()}@test.invalid`;
    for (let i = 0; i < 10; i++)
      await auth.login({ email: ghost, password: "wrong password 1" }, req()).catch(() => {});
    await expect(auth.login({ email: ghost, password: PASSWORD }, req())).rejects.toThrow("TOO_MANY_ATTEMPTS");
  });
  it("limits one address attacking many accounts", async () => {
    await web.query("insert into rate_limits values ($1, $2, 50)", [`login:ip:10.7.7.${ip}`, new Date(clock + MIN)]);
    await expect(signIn({ ip: `10.7.7.${ip}` })).rejects.toThrow("TOO_MANY_ATTEMPTS");
  });
  it("records login history including failures", async () => {
    await auth.login({ email, password: "wrong password 1" }, req()).catch(() => {});
    const s = await auth.authenticate((await signIn()).sessionToken);
    expect((await auth.loginHistory(s)).map((e) => e.outcome)).toEqual(["SUCCESS", "WRONG_PASSWORD"]);
  });
  it("refuses a suspended account, and ends its live sessions", async () => {
    const { sessionToken } = await signIn();
    await owner.query("update users set status = 'SUSPENDED' where email = $1", [email]);
    await expect(auth.authenticate(sessionToken)).rejects.toThrow("UNAUTHENTICATED");
    await expect(signIn()).rejects.toThrow("ACCOUNT_SUSPENDED");
    await expect(auth.login({ email, password: "wrong password 1" }, req())).rejects.toThrow("INVALID_CREDENTIALS");
  });
});

describe("sessions and devices", () => {
  beforeEach(verified);

  it("expires after 30 idle minutes", async () => {
    const { sessionToken } = await signIn();
    wait(29 * MIN);
    await auth.authenticate(sessionToken);
    wait(29 * MIN);
    await auth.authenticate(sessionToken);
    wait(30 * MIN);
    await expect(auth.authenticate(sessionToken)).rejects.toThrow("UNAUTHENTICATED");
  });
  it("expires after 12 hours even when active", async () => {
    const { sessionToken } = await signIn();
    for (let i = 0; i < 35; i++) {
      wait(20 * MIN);
      await auth.authenticate(sessionToken);
    }
    wait(20 * MIN);
    await expect(auth.authenticate(sessionToken)).rejects.toThrow("UNAUTHENTICATED");
  });
  it("logs out, and rejects garbage", async () => {
    const { sessionToken } = await signIn();
    await auth.logout(sessionToken);
    await expect(auth.authenticate(sessionToken)).rejects.toThrow("UNAUTHENTICATED");
    await expect(auth.authenticate("")).rejects.toThrow("UNAUTHENTICATED");
  });
  it("revokes one session, or all the others", async () => {
    const [a, b, c] = [await signIn(), await signIn(), await signIn()];
    const sa = await auth.authenticate(a.sessionToken);
    const sb = await auth.authenticate(b.sessionToken);
    expect(await auth.listSessions(sa)).toHaveLength(3);
    await auth.revokeSession(sa, sb.id);
    await expect(auth.authenticate(b.sessionToken)).rejects.toThrow("UNAUTHENTICATED");
    await auth.revokeOtherSessions(sa);
    await expect(auth.authenticate(c.sessionToken)).rejects.toThrow("UNAUTHENTICATED");
    await auth.authenticate(a.sessionToken);
  });
  it("cannot touch another customer's sessions or devices", async () => {
    const victim = await signIn();
    const v = await auth.authenticate(victim.sessionToken);
    email = `user-${randomUUID()}@test.invalid`;
    await verified();
    const attacker = await auth.authenticate((await signIn()).sessionToken);
    await auth.revokeSession(attacker, v.id);
    await auth.removeDevice(attacker, v.deviceId);
    await auth.trustDevice(attacker, v.deviceId, true);
    const after = await auth.authenticate(victim.sessionToken);
    expect((await auth.listDevices(after))[0].trusted).toBe(false);
  });
  it("recognizes a known device and alerts on a new one", async () => {
    const first = await signIn();
    await signIn({ deviceToken: first.deviceToken });
    const alerts = async () => (await mails()).filter((m) => m.subject === "New device signed in").length;
    expect(await alerts()).toBe(0);
    await signIn();
    expect(await alerts()).toBe(1);
  });
  it("does not accept another customer's device token", async () => {
    const other = await signIn();
    email = `user-${randomUUID()}@test.invalid`;
    await verified();
    const mine = await signIn({ deviceToken: other.deviceToken });
    expect(mine.deviceToken).not.toBe(other.deviceToken);
  });
  it("removing a device ends its sessions and forgets it", async () => {
    const a = await signIn();
    const b = await signIn();
    const sb = await auth.authenticate(b.sessionToken);
    await auth.removeDevice(sb, (await auth.authenticate(a.sessionToken)).deviceId);
    await expect(auth.authenticate(a.sessionToken)).rejects.toThrow("UNAUTHENTICATED");
    expect((await signIn({ deviceToken: a.deviceToken })).deviceToken).not.toBe(a.deviceToken);
  });
});

describe("re-authentication", () => {
  beforeEach(verified);

  it("is required for sensitive actions after 10 minutes, and replaces the token", async () => {
    const { sessionToken } = await signIn();
    wait(10 * MIN);
    await expect(auth.changePassword(sessionToken, NEW_PASSWORD)).rejects.toThrow("REAUTH_REQUIRED");
    await expect(auth.beginTwoFactor(sessionToken)).rejects.toThrow("REAUTH_REQUIRED");
    await expect(auth.reauthenticate(sessionToken, { password: "wrong password 1" })).rejects.toThrow(
      "INVALID_CREDENTIALS",
    );
    const next = await auth.reauthenticate(sessionToken, { password: PASSWORD });
    await expect(auth.authenticate(sessionToken)).rejects.toThrow("UNAUTHENTICATED");
    await auth.requireFresh(next);
  });
  it("parallel use of one session token yields exactly one new token", async () => {
    const { sessionToken } = await signIn();
    const results = await Promise.allSettled(
      [1, 2, 3, 4].map(() => auth.reauthenticate(sessionToken, { password: PASSWORD })),
    );
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
  });
  it("needs the second factor when enabled, and is rate limited", async () => {
    const t = await enable2fa();
    await expect(auth.reauthenticate(t.sessionToken, { password: PASSWORD })).rejects.toThrow("INVALID_CODE");
    for (let i = 0; i < 9; i++)
      await auth.reauthenticate(t.sessionToken, { password: PASSWORD, code: "000000" }).catch(() => {});
    await expect(auth.reauthenticate(t.sessionToken, { password: PASSWORD, code: t.code() })).rejects.toThrow(
      "TOO_MANY_ATTEMPTS",
    );
  });
});

describe("passwords", () => {
  beforeEach(verified);

  it("change keeps this session, ends the others, and holds withdrawals for 24 hours", async () => {
    const [a, b] = [await signIn(), await signIn()];
    await auth.changePassword(a.sessionToken, NEW_PASSWORD);
    const s = await auth.authenticate(a.sessionToken);
    await expect(auth.authenticate(b.sessionToken)).rejects.toThrow("UNAUTHENTICATED");
    await expect(signIn()).rejects.toThrow("INVALID_CREDENTIALS");
    await signIn({}, NEW_PASSWORD);
    expect((await heldUntil()).getTime()).toBe(clock + 24 * 60 * MIN);
    expect((await auth.getProfile(s)).hold_reason).toBe("Password changed");
    expect((await mails()).map((m) => m.subject)).toContain("Your password was changed");
  });
  it("a security hold can be extended but never shortened or removed", async () => {
    const { sessionToken } = await signIn();
    await auth.changePassword(sessionToken, NEW_PASSWORD);
    await expect(web.query("update user_security_holds set withdrawals_held_until = '2000-01-01'")).rejects.toThrow(
      /cannot be shortened/,
    );
    await expect(web.query("delete from user_security_holds")).rejects.toThrow(/permission denied/);
    await expect(owner.query("delete from user_security_holds")).rejects.toThrow(/cannot be shortened/);
  });
  it("reset works once, ends every session, and voids other reset links", async () => {
    const { sessionToken } = await signIn();
    await auth.requestPasswordReset(email, req());
    const first = await linkToken(/reset/i);
    wait(1000);
    await auth.requestPasswordReset(email, req());
    const second = await linkToken(/reset your/i);
    expect(second).not.toBe(first);
    await auth.resetPassword(second, NEW_PASSWORD);
    await expect(auth.resetPassword(second, PASSWORD)).rejects.toThrow("INVALID_TOKEN");
    await expect(auth.resetPassword(first, PASSWORD)).rejects.toThrow("INVALID_TOKEN");
    await expect(auth.authenticate(sessionToken)).rejects.toThrow("UNAUTHENTICATED");
    await signIn({}, NEW_PASSWORD);
    expect(await heldUntil()).toBeDefined();
  });
  it("reset link expires, survives a rejected password, and wins once in parallel", async () => {
    await auth.requestPasswordReset(email, req());
    const t = await linkToken(/reset/i);
    await expect(auth.resetPassword(t, "short")).rejects.toThrow("INVALID_INPUT");
    const results = await Promise.allSettled([1, 2, 3].map((n) => auth.resetPassword(t, `${NEW_PASSWORD} ${n}`)));
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    await auth.requestPasswordReset(email, req());
    const late = await linkToken(/reset your/i);
    wait(30 * MIN);
    await expect(auth.resetPassword(late, NEW_PASSWORD)).rejects.toThrow("INVALID_TOKEN");
  });
  it("is silent about unknown addresses and limited per account", async () => {
    const ghost = `${randomUUID()}@test.invalid`;
    expect(await auth.requestPasswordReset(ghost, req())).toBeUndefined();
    expect(await mails(ghost)).toEqual([]);
    for (let i = 0; i < 3; i++) await auth.requestPasswordReset(email, req());
    await expect(auth.requestPasswordReset(email, req())).rejects.toThrow("TOO_MANY_ATTEMPTS");
  });
  it("a sign-in racing a password change never leaves a live session on the old password", async () => {
    const { sessionToken } = await signIn();
    const logins = Array.from({ length: 8 }, () => signIn().catch(() => null));
    await auth.changePassword(sessionToken, NEW_PASSWORD);
    for (const s of await Promise.all(logins)) {
      if (s) await expect(auth.authenticate(s.sessionToken)).rejects.toThrow("UNAUTHENTICATED");
    }
  });
});

describe("two-factor", () => {
  beforeEach(verified);

  it("is required at sign-in once enabled, and a password alone gives no session", async () => {
    const t = await enable2fa();
    const c = await challenge();
    await expect(auth.authenticate(c)).rejects.toThrow("UNAUTHENTICATED");
    const s = await auth.completeTwoFactor({ challenge: c, code: t.code() }, req());
    await auth.authenticate(s.sessionToken);
  });
  it("is not enabled by an unconfirmed setup or a wrong code", async () => {
    const s = await signIn();
    await expect(auth.confirmTwoFactor(s.sessionToken, "123456")).rejects.toThrow("TWO_FACTOR_NOT_ENABLED");
    await auth.beginTwoFactor(s.sessionToken);
    await expect(auth.confirmTwoFactor(s.sessionToken, "abcdef")).rejects.toThrow("INVALID_CODE");
    await signIn();
  });
  it("cannot be silently replaced once enabled", async () => {
    const t = await enable2fa();
    await expect(auth.beginTwoFactor(t.sessionToken)).rejects.toThrow("TWO_FACTOR_ALREADY_ENABLED");
  });
  it("rejects a replayed code, even in parallel", async () => {
    const t = await enable2fa();
    const code = t.code();
    const challenges = [await challenge(), await challenge(), await challenge()];
    const results = await Promise.allSettled(
      challenges.map((c) => auth.completeTwoFactor({ challenge: c, code }, req())),
    );
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
  });
  it("rejects codes outside the time window", async () => {
    const t = await enable2fa();
    const stale = t.code();
    wait(61_000);
    await expect(auth.completeTwoFactor({ challenge: await challenge(), code: stale }, req())).rejects.toThrow(
      "INVALID_CODE",
    );
  });
  it("allows 5 tries per challenge and 10 per account, whatever the number of challenges", async () => {
    const t = await enable2fa();
    for (let n = 0; n < 2; n++) {
      const c = await challenge();
      for (let i = 0; i < 5; i++) {
        await expect(auth.completeTwoFactor({ challenge: c, code: "x" }, req())).rejects.toThrow("INVALID_CODE");
      }
      await expect(auth.completeTwoFactor({ challenge: c, code: t.code() }, req())).rejects.toThrow("INVALID_TOKEN");
    }
    await expect(auth.completeTwoFactor({ challenge: await challenge(), code: t.code() }, req())).rejects.toThrow(
      "TOO_MANY_ATTEMPTS",
    );
  });
  it("challenge expires and works once", async () => {
    const t = await enable2fa();
    const c = await challenge();
    await auth.completeTwoFactor({ challenge: c, code: t.code() }, req());
    wait(31_000);
    await expect(auth.completeTwoFactor({ challenge: c, code: t.code() }, req())).rejects.toThrow("INVALID_TOKEN");
    const late = await challenge();
    wait(5 * MIN);
    await expect(auth.completeTwoFactor({ challenge: late, code: t.code() }, req())).rejects.toThrow("INVALID_TOKEN");
  });
  it("a challenge dies when the password changes", async () => {
    const t = await enable2fa();
    const c = await challenge();
    await auth.changePassword(t.sessionToken, NEW_PASSWORD);
    await expect(auth.completeTwoFactor({ challenge: c, code: t.code() }, req())).rejects.toThrow("INVALID_TOKEN");
  });
  it("replacing recovery codes needs a fresh sign-in and a current code; the old ones stop working", async () => {
    const t = await enable2fa();
    await expect(auth.replaceRecoveryCodes(t.sessionToken, "000000")).rejects.toThrow("INVALID_CODE");
    const { recoveryCodes } = await auth.replaceRecoveryCodes(t.sessionToken, t.code());
    expect(new Set(recoveryCodes).size).toBe(10);
    expect((await auth.getProfile(await auth.authenticate(t.sessionToken))).recovery_codes).toBe(10);
    expect((await mails()).map((m) => m.subject)).toContain("Your recovery codes were replaced");
    wait(31_000);
    const old = t.recoveryCodes[0] ?? "";
    await expect(auth.completeTwoFactor({ challenge: await challenge(), code: old }, req())).rejects.toThrow(
      "INVALID_CODE",
    );
    const fresh = recoveryCodes[0] ?? "";
    await auth.completeTwoFactor({ challenge: await challenge(), code: fresh }, req());
    wait(11 * MIN);
    await expect(auth.replaceRecoveryCodes(t.sessionToken, t.code())).rejects.toThrow("REAUTH_REQUIRED");
  });
  it("guessing a code to replace recovery codes is limited", async () => {
    const t = await enable2fa();
    for (let i = 0; i < 10; i++) await auth.replaceRecoveryCodes(t.sessionToken, "000000").catch(() => {});
    await expect(auth.replaceRecoveryCodes(t.sessionToken, t.code())).rejects.toThrow("TOO_MANY_ATTEMPTS");
  });
  it("without two-factor there are no recovery codes to replace", async () => {
    const s = await signIn();
    await expect(auth.replaceRecoveryCodes(s.sessionToken, "000000")).rejects.toThrow("TWO_FACTOR_NOT_ENABLED");
  });
  it("removing a device tells its owner, once, and never anyone else", async () => {
    const a = await signIn();
    const s = await auth.authenticate(a.sessionToken);
    const b = await auth.authenticate((await signIn({ userAgent: "Other" })).sessionToken);
    await auth.removeDevice(s, randomUUID());
    expect((await mails()).map((m) => m.subject)).not.toContain("A device was removed");
    await auth.removeDevice(s, b.deviceId);
    await auth.removeDevice(s, b.deviceId);
    expect((await mails()).filter((m) => m.subject === "A device was removed")).toHaveLength(1);
  });
  it("recovery codes work once, hold withdrawals, and alert the customer", async () => {
    const t = await enable2fa();
    const code = (t.recoveryCodes[0] ?? "").toLowerCase();
    await auth.completeTwoFactor({ challenge: await challenge(), code }, req());
    await expect(auth.completeTwoFactor({ challenge: await challenge(), code }, req())).rejects.toThrow("INVALID_CODE");
    expect(await heldUntil()).toBeDefined();
    expect((await mails()).map((m) => m.subject)).toContain("A recovery code was used");
  });
  it("password reset does not bypass it", async () => {
    await enable2fa();
    await auth.requestPasswordReset(email, req());
    await auth.resetPassword(await linkToken(/reset/i), NEW_PASSWORD);
    await challenge(NEW_PASSWORD);
  });
  it("disabling needs a valid code and holds withdrawals", async () => {
    const t = await enable2fa();
    await expect(auth.disableTwoFactor(t.sessionToken, "000000")).rejects.toThrow("INVALID_CODE");
    await auth.disableTwoFactor(t.sessionToken, t.code());
    expect(await heldUntil()).toBeDefined();
    await signIn();
  });
  it("the stored secret is encrypted and bound to its owner", async () => {
    const t = await enable2fa();
    const id = await userId();
    const r = await owner.query("select totp_secret s from user_credentials where user_id = $1", [id]);
    expect(r.rows[0].s.includes(Buffer.from(t.secret))).toBe(false);
    email = `user-${randomUUID()}@test.invalid`;
    await verified();
    await enable2fa();
    await owner.query("update user_credentials set totp_secret = $2 where user_id = $1", [await userId(), r.rows[0].s]);
    await expect(auth.completeTwoFactor({ challenge: await challenge(), code: t.code() }, req())).rejects.toThrow();
  });
});

describe("profile", () => {
  beforeEach(verified);

  it("updates preferences and rejects bad values", async () => {
    const s = await auth.authenticate((await signIn()).sessionToken);
    const good = { phone: "+2348031234567", timeZone: "Africa/Lagos", locale: "en", fiat: "NGN" };
    await auth.updateProfile(s, good);
    expect(await auth.getProfile(s)).toMatchObject({
      phone: "+2348031234567",
      time_zone: "Africa/Lagos",
      fiat: "NGN",
      date_of_birth: "1990-05-01",
    });
    for (const bad of [{ phone: "1" }, { timeZone: "X" }, { locale: "xx" }, { fiat: "BTC" }]) {
      await expect(auth.updateProfile(s, { ...good, ...bad })).rejects.toThrow("INVALID_INPUT");
    }
  });
  it("identity facts cannot be edited by the customer service", async () => {
    for (const column of ["first_name", "last_name", "date_of_birth", "country"]) {
      await expect(web.query(`update user_profiles set ${column} = ${column}`), column).rejects.toThrow(
        /permission denied/,
      );
    }
    for (const column of ["status", "email"]) {
      await expect(web.query(`update users set ${column} = ${column}`), column).rejects.toThrow(/permission denied/);
    }
  });
});

describe("separation and audit", () => {
  it("only the customer service can read credentials, tokens and sessions", async () => {
    for (const t of ["user_credentials", "recovery_codes", "auth_tokens", "user_sessions", "devices", "rate_limits"]) {
      for (const role of ["cp_admin", "cp_worker", "cp_signer"]) {
        const r = await superuser.query(
          "select has_table_privilege($1, $2, 'select') or has_any_column_privilege($1, $2, 'select') v",
          [role, t],
        );
        expect(r.rows[0].v, `${role} ${t}`).toBe(false);
      }
    }
  });
  it("the customer service can queue mail but not read it", async () => {
    await expect(web.query("select body from email_outbox")).rejects.toThrow(/permission denied/);
  });
  it("audits each security change without recording secrets", async () => {
    await verified();
    const t = await enable2fa();
    await auth.changePassword(t.sessionToken, NEW_PASSWORD);
    const r = await admin.query("select action, detail::text d from audit_logs where actor_id = $1 order by seq", [
      await userId(),
    ]);
    expect(r.rows.map((x) => x.action)).toEqual([
      "auth.registered",
      "auth.email_verified",
      "auth.login",
      "auth.two_factor_enabled",
      "auth.password_changed",
    ]);
    const all = r.rows.map((x) => x.d).join();
    for (const secret of [PASSWORD, NEW_PASSWORD, t.secret, t.sessionToken]) expect(all).not.toContain(secret);
    expect(await verifyLedger(worker)).toEqual([]);
  });
});

describe("mail delivery", () => {
  beforeEach(async () => {
    await owner.query("update email_outbox set sent_at = now() where sent_at is null");
  });

  it("sends each message once across parallel workers and erases the body", async () => {
    for (let i = 0; i < 5; i++) await auth.register(form({ email: `${i}-${email}` }), req());
    const sent: Mail[] = [];
    const send = async (m: Mail) => {
      sent.push(m);
      await new Promise((r) => setTimeout(r, 100)); // overlap the workers
    };
    await Promise.all([1, 2, 3].map(() => deliverPending(worker, send, new Date(clock))));
    expect(sent).toHaveLength(5);
    expect(new Set(sent.map((m) => m.id)).size).toBe(5);
    expect(sent[0]?.body).toContain("#token=");
    expect((await mails(`0-${email}`))[0]?.body).toBe("");
  });
  it("backs off on failure, then gives up and erases the body", async () => {
    await auth.register(form(), req());
    const fail = async () => {
      throw new Error("smtp down");
    };
    expect(await deliverPending(worker, fail, new Date(clock))).toEqual({ sent: 0, failed: 1 });
    expect(await deliverPending(worker, fail, new Date(clock))).toEqual({ sent: 0, failed: 0 });
    for (let i = 0; i < 7; i++) {
      wait(24 * 60 * MIN);
      await deliverPending(worker, fail, new Date(clock));
    }
    const r = await owner.query("select attempts, failed_at, body from email_outbox where recipient = $1", [email]);
    expect(r.rows[0]).toMatchObject({ attempts: 8, body: "" });
    expect(r.rows[0].failed_at).not.toBeNull();
  });
  it("mail capture refuses to run outside development", () => {
    expect(() => captureToFolder("x", "production")).toThrow();
    expect(() => captureToFolder("x", undefined)).toThrow();
  });
});
