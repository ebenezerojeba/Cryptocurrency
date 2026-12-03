import { randomBytes, randomUUID } from "node:crypto";
import { hashToken } from "@platform/auth/crypto";
import {
  type KycResult,
  pollKyc,
  processWebhooks,
  receiveWebhook,
  sandboxKyc,
  signWebhook,
  startKyc,
} from "@platform/compliance";
import { creditDeposit, verify } from "@platform/ledger";
import * as OTPAuth from "otpauth";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, inject, it } from "vitest";
import { observed } from "../../db/test/support.ts";
import { createAdmin } from "../src/index.ts";

const urls = inject("urls");
const owner = new pg.Pool({ connectionString: urls.migrate });
const db = new pg.Pool({ connectionString: urls.admin, max: 20 });
const web = new pg.Pool({ connectionString: urls.web });
const worker = new pg.Pool({ connectionString: urls.worker });
afterAll(() => Promise.all([owner, db, web, worker].map((p) => p.end())));

let clock = Date.now();
const admin = createAdmin({
  pool: db,
  encryptionKey: randomBytes(32),
  origin: "https://admin.test",
  issuer: "Test",
  now: () => clock,
});
const PASSWORD = "long staple battery horse";
const REASON = "Reason for the test";
let ip = 0;

interface Person {
  id: string;
  email: string;
  token: string;
  code: () => string;
}
const nextCode = (p: Person) => {
  clock += 31_000;
  return p.code();
};
const signIn = (p: Person, code = nextCode(p), password = PASSWORD) =>
  admin.login({ email: p.email, password, code }, { ip: `10.1.0.${++ip}`, userAgent: "t" });

async function enroll(invite: string, id: string): Promise<Person> {
  const { secret } = await admin.beginEnrollment(invite);
  const code = () => new OTPAuth.TOTP({ secret: OTPAuth.Secret.fromBase32(secret) }).generate({ timestamp: clock });
  await admin.completeEnrollment(invite, { password: PASSWORD, code: code() });
  const { rows } = await owner.query("select email from admin_users where id = $1", [id]);
  const p = { id, email: rows[0].email, token: "", code };
  p.token = await signIn(p);
  return p;
}
async function ownerInvite(id: string): Promise<string> {
  const invite = randomUUID();
  await owner.query("insert into admin_invites values ($1,$2,null, now() + interval '1 day')", [id, hashToken(invite)]);
  return invite;
}
/** Creates an administrator directly as the database owner, standing in for a past approved invitation. */
async function person(...roles: string[]): Promise<Person> {
  const { rows } = await owner.query("insert into admin_users(email) values ($1) returning id", [
    `${randomUUID()}@admin.invalid`,
  ]);
  const id = rows[0].id;
  for (const r of roles) await owner.query("insert into admin_user_roles values ($1,$2)", [id, r]);
  return enroll(await ownerInvite(id), id);
}
const age = (p: Person, column: string, by: string) =>
  owner.query(`update admin_sessions set ${column} = ${column} - $2::interval where token_hash = $1`, [
    hashToken(p.token),
    by,
  ]);

async function customer(country = "GB"): Promise<string> {
  const { rows } = await owner.query("insert into users(email, email_verified_at) values ($1, now()) returning id", [
    `${randomUUID()}@test.invalid`,
  ]);
  await owner.query("insert into user_profiles values ($1,'Ada','Obi','1990-01-01','+442079460018',$2,'UTC')", [
    rows[0].id,
    country,
  ]);
  return rows[0].id;
}
const mailsTo = async (userId: string) =>
  (
    await owner.query(
      "select subject, body from email_outbox where recipient = (select email from users where id = $1)",
      [userId],
    )
  ).rows;
const days = (n: number) => new Date(Date.now() + n * 86_400_000);

let root1: Person;
let root2: Person;
let compliance: Person;
let compliance2: Person;
let finance: Person;
let finance2: Person;
let support: Person;
let auditor: Person;

beforeAll(async () => {
  await owner.query(
    "update jurisdictions set registration_enabled = true, legal_evidence = 'TEST ONLY evidence' where code = 'GB'",
  );
  root1 = await person("SUPER_ADMIN");
  root2 = await person("SUPER_ADMIN");
  compliance = await person("COMPLIANCE");
  compliance2 = await person("COMPLIANCE");
  finance = await person("FINANCE");
  finance2 = await person("FINANCE");
  support = await person("SUPPORT");
  auditor = await person("AUDITOR");
}, 60_000);
beforeEach(() => {
  clock += 31_000;
});

describe("bootstrap and enrollment", () => {
  it("bootstrap needs two different people, works only on an empty system, and only for the owner", async () => {
    await expect(owner.query("select admin_bootstrap('a@x.invalid','b@x.invalid')")).rejects.toThrow(/already exist/);
    await expect(db.query("select admin_bootstrap('a@x.invalid','b@x.invalid')")).rejects.toThrow(/permission denied/);
  });
  it("bootstrap creates exactly two invited super administrators on an empty system", async () => {
    const superuser = new pg.Client({ connectionString: urls.superuser });
    await superuser.connect();
    try {
      await superuser.query("begin");
      await superuser.query("set local session_replication_role = replica");
      await superuser.query("truncate admin_users cascade");
      await superuser.query("set local session_replication_role = origin");
      await superuser.query("savepoint s");
      await expect(superuser.query("select admin_bootstrap('A@x.invalid','a@x.invalid')")).rejects.toThrow(
        /two different/,
      );
      await superuser.query("rollback to s");
      await superuser.query("select admin_bootstrap('a@x.invalid','b@x.invalid')");
      const { rows } = await superuser.query(
        "select status, role from admin_users u join admin_user_roles r on r.admin_id = u.id",
      );
      expect(rows).toEqual(Array(2).fill({ status: "INVITED", role: "SUPER_ADMIN" }));
    } finally {
      await superuser.query("rollback");
      await superuser.end();
    }
  });
  it("invitation works once and needs 2FA and a strong password", async () => {
    const { rows } = await owner.query("insert into admin_users(email) values ($1) returning id", [
      `${randomUUID()}@admin.invalid`,
    ]);
    const invite = await ownerInvite(rows[0].id);
    await expect(admin.completeEnrollment(invite, { password: PASSWORD, code: "123456" })).rejects.toThrow(
      "INVALID_TOKEN",
    );
    const { secret } = await admin.beginEnrollment(invite);
    const code = new OTPAuth.TOTP({ secret: OTPAuth.Secret.fromBase32(secret) }).generate({ timestamp: clock });
    await expect(admin.completeEnrollment(invite, { password: "short pass 12", code })).rejects.toThrow(
      "INVALID_INPUT",
    );
    await expect(admin.completeEnrollment(invite, { password: PASSWORD, code: "abc" })).rejects.toThrow("INVALID_CODE");
    const tries = await Promise.allSettled(
      [1, 2, 3].map(() => admin.completeEnrollment(invite, { password: PASSWORD, code })),
    );
    expect(tries.filter((t) => t.status === "fulfilled")).toHaveLength(1);
    await expect(admin.beginEnrollment(invite)).rejects.toThrow("INVALID_TOKEN");
  });
  it("expired invitations fail", async () => {
    const { rows } = await owner.query("insert into admin_users(email) values ($1) returning id", [
      `${randomUUID()}@admin.invalid`,
    ]);
    const invite = await ownerInvite(rows[0].id);
    await owner.query("update admin_invites set expires_at = now() where admin_id = $1", [rows[0].id]);
    await expect(admin.beginEnrollment(invite)).rejects.toThrow("INVALID_TOKEN");
  });
  it("the database itself refuses an expired invitation or a swapped 2FA secret", async () => {
    const { rows } = await owner.query("insert into admin_users(email) values ($1) returning id", [
      `${randomUUID()}@admin.invalid`,
    ]);
    const invite = await ownerInvite(rows[0].id);
    const secret = async () =>
      (await owner.query("select totp_secret s from admin_invites where admin_id = $1", [rows[0].id])).rows[0].s;
    const complete = (s: Buffer) =>
      db.query("select admin_complete_enrollment($1,'hash',$2,1)", [hashToken(invite), s]);
    await admin.beginEnrollment(invite);
    const first = await secret();
    await admin.beginEnrollment(invite);
    await expect(complete(first)).rejects.toThrow("INVALID_TOKEN");
    await owner.query("update admin_invites set expires_at = now() where admin_id = $1", [rows[0].id]);
    await expect(complete(await secret())).rejects.toThrow("INVALID_TOKEN");
  });
  it("the admin service cannot grant itself credentials, roles, status or approvals", async () => {
    for (const sql of [
      "insert into admin_credentials values (gen_random_uuid(),'x','x',0)",
      "update admin_credentials set password_hash = 'x'",
      "update admin_credentials set totp_secret = 'x'",
      "insert into admin_invites values (gen_random_uuid(),'x',null,now())",
      "update admin_invites set expires_at = now() + interval '1 year'",
      "update admin_users set status = 'ACTIVE'",
      "insert into admin_users(email) values ('x')",
      "insert into admin_user_roles values (gen_random_uuid(),'SUPER_ADMIN')",
      "delete from admin_user_roles",
      "insert into admin_role_permissions values ('SUPPORT','admins.manage')",
      "delete from admin_role_conflicts",
      "update approval_kinds set approvals = 1",
      "insert into approval_requests(kind,payload,reason,requested_by) values ('ADMIN_ROLES','{}','xxxxxxxxxx',gen_random_uuid())",
      "update approval_requests set status = 'EXECUTED'",
      "insert into approval_votes values (gen_random_uuid(),gen_random_uuid(),true)",
      "update users set status = 'ACTIVE'",
      "update kyc_records set status = 'APPROVED'",
      "update jurisdictions set registration_enabled = true",
      "update legal_documents set published_at = now()",
      "update user_restrictions set review_at = now()",
      "insert into ledger_reversal_approvals values (gen_random_uuid(),gen_random_uuid())",
      "update asset_networks set required_confirmations = 1",
      "insert into asset_networks(deposits_enabled) values (true)",
      "update admin_sessions set admin_id = gen_random_uuid()",
      "update admin_sessions set created_at = now()",
      "select approval_apply(r) from approval_requests r",
      "select kyc_apply_approval(gen_random_uuid(),1)",
      "select admin_set_roles(gen_random_uuid(),'[]')",
      "select audit_write('ADMIN',null,'x','x','{}')",
      "select audit_append('ADMIN',gen_random_uuid(),'x','x','{}')",
      "select ledger_reverse_deposit(gen_random_uuid())",
    ]) {
      await expect(db.query(sql), sql).rejects.toThrow(/permission denied/);
    }
  });
  it("no service can write an administrator audit record", async () => {
    for (const pool of [web, worker]) {
      await expect(pool.query("select audit_append('ADMIN',$1,'x','x','{}')", [root1.id])).rejects.toThrow(
        /live session/,
      );
    }
  });
});

describe("sign-in", () => {
  it("gives one error for wrong password, wrong code, unknown and disabled", async () => {
    const p = await person("SUPPORT");
    await expect(signIn(p, nextCode(p), "wrong password here")).rejects.toThrow("INVALID_CREDENTIALS");
    await expect(signIn(p, "abc")).rejects.toThrow("INVALID_CREDENTIALS");
    await expect(signIn({ ...p, email: "nobody@admin.invalid" })).rejects.toThrow("INVALID_CREDENTIALS");
    await admin.disableAdmin(root1.token, p.id, REASON);
    await expect(signIn(p)).rejects.toThrow("INVALID_CREDENTIALS");
  });
  it("accepts each code once, even in parallel", async () => {
    const p = await person("SUPPORT");
    const code = nextCode(p);
    const r = await Promise.allSettled([1, 2, 3].map(() => signIn(p, code)));
    expect(r.filter((x) => x.status === "fulfilled")).toHaveLength(1);
  });
  it("locks after 5 attempts, counting parallel guesses", async () => {
    const p = await person("SUPPORT"); // used one attempt
    const r = await Promise.allSettled(Array.from({ length: 12 }, () => signIn(p, "abc")));
    expect(r.filter((x) => x.status === "rejected" && x.reason.code === "INVALID_CREDENTIALS")).toHaveLength(4);
    await expect(signIn(p)).rejects.toThrow("TOO_MANY_ATTEMPTS");
  });
  it("ends sessions after 15 idle minutes, 8 hours, or logout", async () => {
    const p = await person("SUPPORT");
    await admin.me(p.token);
    await age(p, "last_seen_at", "15 minutes");
    await expect(admin.me(p.token)).rejects.toThrow("UNAUTHENTICATED");
    p.token = await signIn(p);
    await age(p, "created_at", "8 hours");
    await expect(admin.me(p.token)).rejects.toThrow("UNAUTHENTICATED");
    p.token = await signIn(p);
    await admin.logout(p.token);
    await expect(admin.me(p.token)).rejects.toThrow("UNAUTHENTICATED");
  });
  it("sensitive actions need 2FA within 5 minutes; re-authentication replaces the token", async () => {
    const p = await person("COMPLIANCE");
    const u = await customer();
    await age(p, "reauth_at", "5 minutes");
    await admin.searchUsers(p.token);
    const suspend = () => admin.suspendUser(p.token, u, "SECURITY", "We are checking a sign-in.", REASON, days(5));
    await expect(suspend()).rejects.toThrow("REAUTH_REQUIRED");
    await expect(admin.reauthenticate(p.token, { password: PASSWORD, code: "abc" })).rejects.toThrow(
      "INVALID_CREDENTIALS",
    );
    await expect(admin.reauthenticate(p.token, { password: "wrong password here", code: nextCode(p) })).rejects.toThrow(
      "INVALID_CREDENTIALS",
    );
    const old = p.token;
    p.token = await admin.reauthenticate(old, { password: PASSWORD, code: nextCode(p) });
    await expect(admin.me(old)).rejects.toThrow("UNAUTHENTICATED");
    await suspend();
  });
});

describe("unauthorized actions, for every role", () => {
  const id = randomUUID();
  // Every privileged operation, and the only roles that may attempt it.
  const operations: [string, string[], (t: string) => Promise<unknown>][] = [
    [
      "searchUsers",
      ["SUPER_ADMIN", "COMPLIANCE", "SUPPORT", "FINANCE", "AUDITOR", "WITHDRAWAL_APPROVER"],
      (t) => admin.searchUsers(t),
    ],
    [
      "getUser",
      ["SUPER_ADMIN", "COMPLIANCE", "SUPPORT", "FINANCE", "AUDITOR", "WITHDRAWAL_APPROVER"],
      (t) => admin.getUser(t, id),
    ],
    [
      "overdueReviews",
      ["SUPER_ADMIN", "COMPLIANCE", "SUPPORT", "FINANCE", "AUDITOR", "WITHDRAWAL_APPROVER"],
      (t) => admin.overdueReviews(t),
    ],
    [
      "overview",
      ["SUPER_ADMIN", "COMPLIANCE", "SUPPORT", "FINANCE", "AUDITOR", "WITHDRAWAL_APPROVER"],
      (t) => admin.overview(t),
    ],
    ["listJurisdictions", ["SUPER_ADMIN", "COMPLIANCE"], (t) => admin.listJurisdictions(t)],
    ["listLegal", ["COMPLIANCE"], (t) => admin.listLegal(t)],
    ["assets", ["SUPER_ADMIN", "FINANCE"], (t) => admin.assets(t)],
    ["deposits", ["SUPER_ADMIN", "COMPLIANCE", "SUPPORT", "FINANCE", "AUDITOR"], (t) => admin.deposits(t)],
    ["DEPOSIT_RELEASE", ["COMPLIANCE"], (t) => admin.requestApproval(t, "DEPOSIT_RELEASE", {}, REASON)],
    ["DEPOSIT_REJECT", ["COMPLIANCE"], (t) => admin.requestApproval(t, "DEPOSIT_REJECT", {}, REASON)],
    [
      "withdrawals",
      ["SUPER_ADMIN", "COMPLIANCE", "SUPPORT", "FINANCE", "AUDITOR", "WITHDRAWAL_APPROVER", "TREASURY"],
      (t) => admin.withdrawals(t),
    ],
    [
      "withdrawal",
      ["SUPER_ADMIN", "COMPLIANCE", "SUPPORT", "FINANCE", "AUDITOR", "WITHDRAWAL_APPROVER", "TREASURY"],
      (t) => admin.withdrawal(t, id),
    ],
    ["takeWithdrawal", ["WITHDRAWAL_APPROVER"], (t) => admin.takeWithdrawal(t, id)],
    ["WITHDRAWAL_POLICY", ["SUPER_ADMIN", "FINANCE"], (t) => admin.requestApproval(t, "WITHDRAWAL_POLICY", {}, REASON)],
    [
      "controls",
      ["SUPER_ADMIN", "COMPLIANCE", "SUPPORT", "FINANCE", "AUDITOR", "WITHDRAWAL_APPROVER", "TREASURY"],
      (t) => admin.controls(t),
    ],
    [
      "pauseWithdrawals",
      ["SUPER_ADMIN", "COMPLIANCE"],
      (t) => admin.pauseWithdrawals(t, "USER", id, "LEGAL", REASON, REASON, days(1)),
    ],
    [
      "pause everything",
      ["SUPER_ADMIN"],
      (t) => admin.pauseWithdrawals(t, "GLOBAL", "", "LEGAL", "short", "short", days(1)),
    ],
    ["extendPause", ["SUPER_ADMIN", "COMPLIANCE"], (t) => admin.extendPause(t, id, REASON, days(1))],
    [
      "WITHDRAWALS_RESUME",
      ["SUPER_ADMIN", "COMPLIANCE"],
      (t) => admin.requestApproval(t, "WITHDRAWALS_RESUME", {}, REASON),
    ],
    ["WITHDRAWALS_RESUME_ALL", ["SUPER_ADMIN"], (t) => admin.requestApproval(t, "WITHDRAWALS_RESUME_ALL", {}, REASON)],
    ["EXECUTION_LIMIT", ["SUPER_ADMIN", "FINANCE"], (t) => admin.requestApproval(t, "EXECUTION_LIMIT", {}, REASON)],
    ["EXECUTION_NOT_SENT", ["TREASURY"], (t) => admin.requestApproval(t, "EXECUTION_NOT_SENT", {}, REASON)],
    ["security", ["SUPER_ADMIN", "COMPLIANCE", "AUDITOR"], (t) => admin.security(t)],
    ["resolveAlert", ["SUPER_ADMIN", "COMPLIANCE"], (t) => admin.resolveAlert(t, id, REASON)],
    ["announcements", ["SUPER_ADMIN", "COMPLIANCE"], (t) => admin.announcements(t)],
    ["retractAnnouncement", ["SUPER_ADMIN", "COMPLIANCE"], (t) => admin.retractAnnouncement(t, id, REASON)],
    ["ANNOUNCEMENT", ["SUPER_ADMIN", "COMPLIANCE"], (t) => admin.requestApproval(t, "ANNOUNCEMENT", {}, REASON)],
    ["report", ["SUPER_ADMIN", "FINANCE", "AUDITOR"], (t) => admin.report(t, { from: "2026-01-01", to: "2026-01-02" })],
    [
      "exportReport",
      ["SUPER_ADMIN", "FINANCE", "AUDITOR"],
      (t) => admin.exportReport(t, "POSITION", { from: "2026-01-01", to: "2026-01-02" }),
    ],
    ["launch", ["SUPER_ADMIN"], (t) => admin.launch(t)],
    ["pauseDeposits", ["SUPER_ADMIN", "FINANCE"], (t) => admin.pauseDeposits(t, id, REASON)],
    ["deactivateAsset", ["SUPER_ADMIN", "FINANCE"], (t) => admin.deactivateAsset(t, id, REASON)],
    ["deactivateNetwork", ["SUPER_ADMIN", "FINANCE"], (t) => admin.deactivateNetwork(t, id, REASON)],
    ["closeDeposits", ["SUPER_ADMIN", "COMPLIANCE"], (t) => admin.closeDeposits(t, "ZZ", REASON)],
    ["LAUNCH_ITEM", ["SUPER_ADMIN"], (t) => admin.requestApproval(t, "LAUNCH_ITEM", {}, REASON)],
    [
      "JURISDICTION_DEPOSITS",
      ["SUPER_ADMIN", "COMPLIANCE"],
      (t) => admin.requestApproval(t, "JURISDICTION_DEPOSITS", {}, REASON),
    ],
    ...(
      [
        "ASSET_CREATE",
        "ASSET_SET",
        "NETWORK_CREATE",
        "NETWORK_SET",
        "VAULT_REGISTER",
        "PAIR_CREATE",
        "PAIR_SET",
      ] as const
    ).map((kind): [string, string[], (t: string) => Promise<unknown>] => [
      kind,
      ["SUPER_ADMIN", "FINANCE"],
      (t) => admin.requestApproval(t, kind, {}, REASON),
    ]),
    ["listAdmins", ["SUPER_ADMIN"], (t) => admin.listAdmins(t)],
    ["auditLog", ["SUPER_ADMIN", "AUDITOR"], (t) => admin.auditLog(t)],
    ["listApprovals", ["SUPER_ADMIN", "COMPLIANCE", "FINANCE", "AUDITOR", "TREASURY"], (t) => admin.listApprovals(t)],
    ["kycQueue", ["COMPLIANCE"], (t) => admin.kycQueue(t)],
    ["approveKyc", ["COMPLIANCE"], (t) => admin.approveKyc(t, id, 1)],
    ["rejectKyc", ["COMPLIANCE"], (t) => admin.rejectKyc(t, id, 1, REASON, REASON)],
    ["suspendUser", ["COMPLIANCE"], (t) => admin.suspendUser(t, id, "SECURITY", REASON, REASON, days(1))],
    ["extendReview", ["COMPLIANCE"], (t) => admin.extendReview(t, id, REASON, days(1))],
    ["reinstateUser", ["COMPLIANCE"], (t) => admin.reinstateUser(t, id, REASON)],
    ["draftLegal", ["COMPLIANCE"], (t) => admin.draftLegal(t, "TERMS", "ZZ", "x")],
    ["closeJurisdiction", ["SUPER_ADMIN", "COMPLIANCE"], (t) => admin.closeJurisdiction(t, "ZZ", REASON)],
    ["disableAdmin", ["SUPER_ADMIN"], (t) => admin.disableAdmin(t, id, REASON)],
    ["issueInvite", ["SUPER_ADMIN"], (t) => admin.issueInvite(t, id)],
    ["ADMIN_INVITE", ["SUPER_ADMIN"], (t) => admin.requestApproval(t, "ADMIN_INVITE", {}, REASON)],
    ["ADMIN_ROLES", ["SUPER_ADMIN"], (t) => admin.requestApproval(t, "ADMIN_ROLES", {}, REASON)],
    ["ADMIN_RESET", ["SUPER_ADMIN"], (t) => admin.requestApproval(t, "ADMIN_RESET", {}, REASON)],
    [
      "JURISDICTION_OPEN",
      ["SUPER_ADMIN", "COMPLIANCE"],
      (t) => admin.requestApproval(t, "JURISDICTION_OPEN", {}, REASON),
    ],
    ["LEGAL_PUBLISH", ["COMPLIANCE"], (t) => admin.requestApproval(t, "LEGAL_PUBLISH", {}, REASON)],
    ["KYC_APPROVE_FLAGGED", ["COMPLIANCE"], (t) => admin.requestApproval(t, "KYC_APPROVE_FLAGGED", {}, REASON)],
    ["LEDGER_REVERSAL", ["SUPER_ADMIN", "FINANCE"], (t) => admin.requestApproval(t, "LEDGER_REVERSAL", {}, REASON)],
    ["tickets", ["SUPER_ADMIN", "COMPLIANCE", "SUPPORT"], (t) => admin.tickets(t, "OPEN")],
    ["ticket", ["SUPER_ADMIN", "COMPLIANCE", "SUPPORT"], (t) => admin.ticket(t, id)],
    ["takeTicket", ["SUPER_ADMIN", "SUPPORT"], (t) => admin.takeTicket(t, id)],
    ["answerTicket", ["SUPER_ADMIN", "SUPPORT"], (t) => admin.answerTicket(t, id, "A reply", false)],
    ["setTicketStatus", ["SUPER_ADMIN", "SUPPORT"], (t) => admin.setTicketStatus(t, id, "CLOSED")],
    ["articles", ["SUPER_ADMIN", "COMPLIANCE", "CONTENT"], (t) => admin.articles(t)],
    ["retractArticle", ["SUPER_ADMIN", "COMPLIANCE", "CONTENT"], (t) => admin.retractArticle(t, id, REASON)],
    ["transparencyReports", ["SUPER_ADMIN", "COMPLIANCE"], (t) => admin.transparencyReports(t)],
    ["retractTransparency", ["SUPER_ADMIN", "COMPLIANCE"], (t) => admin.retractTransparency(t, id, REASON)],
    [
      "TRANSPARENCY_PUBLISH",
      ["SUPER_ADMIN", "COMPLIANCE"],
      (t) => admin.requestApproval(t, "TRANSPARENCY_PUBLISH", {}, REASON),
    ],
    ["loyaltyLevels", ["SUPER_ADMIN", "COMPLIANCE"], (t) => admin.loyaltyLevels(t)],
    ["referrals", ["SUPER_ADMIN", "FINANCE", "COMPLIANCE", "AUDITOR"], (t) => admin.referrals(t)],
    ["rejectReferral", ["SUPER_ADMIN", "FINANCE"], (t) => admin.rejectReferral(t, id, REASON)],
    [
      "REFERRAL_PROGRAMME",
      ["SUPER_ADMIN", "FINANCE"],
      (t) => admin.requestApproval(t, "REFERRAL_PROGRAMME", {}, REASON),
    ],
    ["REWARD_FUNDING", ["SUPER_ADMIN", "FINANCE"], (t) => admin.requestApproval(t, "REWARD_FUNDING", {}, REASON)],
    ["LOYALTY_LEVELS", ["SUPER_ADMIN", "COMPLIANCE"], (t) => admin.requestApproval(t, "LOYALTY_LEVELS", {}, REASON)],
    [
      "ARTICLE_PUBLISH",
      ["SUPER_ADMIN", "COMPLIANCE", "CONTENT"],
      (t) => admin.requestApproval(t, "ARTICLE_PUBLISH", {}, REASON),
    ],
  ];
  const READS = [
    "referrals",
    "transparencyReports",
    "loyaltyLevels",
    "tickets",
    "ticket",
    "takeTicket",
    "articles",
    "report",
    "security",
    "announcements",
    "controls",
    "withdrawals",
    "withdrawal",
    "takeWithdrawal",
    "deposits",
    "assets",
    "launch",
    "overview",
    "listJurisdictions",
    "listLegal",
    "searchUsers",
    "getUser",
    "overdueReviews",
    "listAdmins",
    "auditLog",
    "listApprovals",
    "kycQueue",
  ];
  const outcome = (p: Promise<unknown>) =>
    p.then(
      () => "OK",
      (e) => e.code ?? String(e),
    );

  for (const role of [
    "SUPER_ADMIN",
    "COMPLIANCE",
    "SUPPORT",
    "FINANCE",
    "TREASURY",
    "WITHDRAWAL_APPROVER",
    "CONTENT",
    "AUDITOR",
  ]) {
    it(`${role} can do exactly what it is allowed`, async () => {
      const p = await person(role);
      for (const [name, allowed, run] of operations) {
        const result = await outcome(run(p.token));
        if (allowed.includes(role))
          expect(["OK", "NOT_FOUND", "INVALID_INPUT", "STALE", "UNVERIFIED"], `${role} ${name}: ${result}`).toContain(
            result,
          );
        else expect(result, `${role} ${name}`).toBe("FORBIDDEN");
      }
    });
  }
  it("every operation needs a session, and every write needs fresh 2FA", async () => {
    const p = await person("SUPER_ADMIN");
    const c = await person("COMPLIANCE");
    await age(p, "reauth_at", "6 minutes");
    await age(c, "reauth_at", "6 minutes");
    for (const [name, allowed, run] of operations) {
      expect(await outcome(run("not a token")), name).toBe("UNAUTHENTICATED");
      if (name === "EXECUTION_NOT_SENT") continue; // treasury only; covered in packages/signing
      const token = allowed.includes("COMPLIANCE") ? c.token : p.token;
      if (!READS.includes(name)) expect(await outcome(run(token)), name).toBe("REAUTH_REQUIRED");
    }
    for (const run of [
      () => admin.vote(p.token, randomUUID(), true, ""),
      () => admin.cancelApproval(p.token, randomUUID()),
    ]) {
      expect(await outcome(run())).toBe("REAUTH_REQUIRED");
    }
  });
  it("records denied attempts", async () => {
    const p = await person("CONTENT");
    await admin.disableAdmin(p.token, root1.id, REASON).catch(() => {});
    const { rows } = await owner.query(
      "select action, target, detail from audit_logs where actor_id = $1 order by seq desc limit 1",
      [p.id],
    );
    expect(rows[0]).toEqual({ action: "security.denied", target: "admin_disable", detail: { code: "FORBIDDEN" } });
  });
  it("conflicting roles cannot be combined, in either order", async () => {
    for (const [a, b] of [
      ["TREASURY", "WITHDRAWAL_APPROVER"],
      ["WITHDRAWAL_APPROVER", "TREASURY"],
      ["SUPPORT", "AUDITOR"],
      ["SUPER_ADMIN", "TREASURY"],
    ]) {
      await expect(person(a as string, b as string)).rejects.toThrow("CONFLICTING_ROLES");
    }
  });
});

describe("dual approval", () => {
  const invite = (extra: object = {}) =>
    admin.requestApproval(
      root1.token,
      "ADMIN_INVITE",
      { email: `${randomUUID()}@admin.invalid`, name: "New Person", roles: ["SUPPORT"], ...extra },
      REASON,
    );

  it("invites an administrator end to end only after another person approves", async () => {
    const email = `${randomUUID()}@admin.invalid`;
    const req = await invite({ email });
    expect((await owner.query("select 1 from admin_users where email = $1", [email])).rowCount).toBe(0);
    await expect(admin.vote(root1.token, req, true, "")).rejects.toThrow("SELF_APPROVAL");
    expect(await admin.vote(root2.token, req, true, "ok")).toBe("EXECUTED");
    const created = (await admin.listAdmins(root1.token)).find((a) => a.email === email);
    expect(created).toMatchObject({ status: "INVITED", roles: ["SUPPORT"] });
    await admin.issueInvite(root1.token, created?.id);
    const { rows } = await owner.query("select body from email_outbox where recipient = $1", [email]);
    const token = /#token=([\w-]+)/.exec(rows[0].body)?.[1] ?? "";
    const p = await enroll(token, created?.id);
    expect((await admin.me(p.token)).permissions).toEqual([
      "controls.read",
      "deposits.read",
      "support.read",
      "support.reply",
      "users.read",
      "withdrawals.read",
    ]);
    await expect(admin.issueInvite(root1.token, p.id)).rejects.toThrow("NOT_FOUND");
  });
  it("executes once under parallel approvals", async () => {
    const root3 = await person("SUPER_ADMIN");
    const req = await invite();
    const r = await Promise.allSettled([
      admin.vote(root2.token, req, true, ""),
      admin.vote(root3.token, req, true, ""),
    ]);
    expect(r.filter((x) => x.status === "fulfilled")).toHaveLength(1);
  });
  it("cannot vote after rejection, cancellation, execution or expiry", async () => {
    const rejected = await invite();
    expect(await admin.vote(root2.token, rejected, false, "no")).toBe("REJECTED");
    const cancelled = await invite();
    await expect(admin.cancelApproval(root2.token, cancelled)).rejects.toThrow("NOT_FOUND");
    await admin.cancelApproval(root1.token, cancelled);
    const root3 = await person("SUPER_ADMIN");
    for (const req of [rejected, cancelled]) {
      await expect(admin.vote(root3.token, req, true, "")).rejects.toThrow("NOT_PENDING");
    }
    const { rows } = await owner.query(
      "insert into approval_requests(kind, payload, reason, requested_by, expires_at) values ('ADMIN_INVITE','{}',$1,$2,now()) returning id",
      [REASON, root1.id],
    );
    await expect(admin.vote(root2.token, rows[0].id, true, "")).rejects.toThrow("NOT_PENDING");
  });
  it("cannot be altered after it is requested, even by the owner role", async () => {
    const req = await invite();
    await expect(owner.query("update approval_requests set payload = '{}' where id = $1", [req])).rejects.toThrow(
      /immutable/,
    );
    await expect(owner.query("delete from approval_requests where id = $1", [req])).rejects.toThrow(/immutable/);
    await admin.vote(root2.token, req, false, "");
    await expect(owner.query("update approval_requests set status = 'PENDING' where id = $1", [req])).rejects.toThrow(
      /immutable/,
    );
    await expect(owner.query("delete from approval_votes where request_id = $1", [req])).rejects.toThrow(/append-only/);
  });
  it("rolls back entirely when the action fails, leaving it pending", async () => {
    const req = await invite({ roles: ["AUDITOR", "SUPPORT"] });
    await expect(admin.vote(root2.token, req, true, "")).rejects.toThrow("CONFLICTING_ROLES");
    for (const bad of [{ roles: [] }, { roles: ["GOD"] }, { email: "nope" }]) {
      await expect(admin.vote(root2.token, await invite(bad), true, ""), JSON.stringify(bad)).rejects.toThrow(
        "INVALID_INPUT",
      );
    }
    expect((await owner.query("select status from approval_requests where id = $1", [req])).rows[0].status).toBe(
      "PENDING",
    );
    expect((await owner.query("select 1 from approval_votes where request_id = $1", [req])).rowCount).toBe(0);
  });
  it("stops if the requester lost their permission", async () => {
    const temp = await person("SUPER_ADMIN");
    const req = await admin.requestApproval(
      temp.token,
      "ADMIN_INVITE",
      { email: "a@b.invalid", roles: ["SUPPORT"] },
      REASON,
    );
    await admin.disableAdmin(root1.token, temp.id, REASON);
    await expect(admin.vote(root2.token, req, true, "")).rejects.toThrow("REQUESTER_INELIGIBLE");
  });
  it("nobody can approve a change to their own roles; a change ends their sessions", async () => {
    const p = await person("SUPER_ADMIN");
    const req = await admin.requestApproval(root1.token, "ADMIN_ROLES", { adminId: p.id, roles: ["SUPPORT"] }, REASON);
    await expect(admin.vote(p.token, req, true, "")).rejects.toThrow("SELF_APPROVAL");
    await admin.vote(root2.token, req, true, "");
    await expect(admin.me(p.token)).rejects.toThrow("UNAUTHENTICATED");
    p.token = await signIn(p);
    await expect(admin.listAdmins(p.token)).rejects.toThrow("FORBIDDEN");
  });
  it("a reset voids credentials and sessions until a new enrollment", async () => {
    const p = await person("SUPPORT");
    await admin.vote(
      root2.token,
      await admin.requestApproval(root1.token, "ADMIN_RESET", { adminId: p.id }, REASON),
      true,
      "",
    );
    await expect(admin.me(p.token)).rejects.toThrow("UNAUTHENTICATED");
    await expect(signIn(p)).rejects.toThrow("INVALID_CREDENTIALS");
    await enroll(await ownerInvite(p.id), p.id);
  });
  it("two super administrators always remain, even under parallel disabling", async () => {
    const active = async () =>
      (
        await owner.query(
          "select count(*)::int n from admin_users u join admin_user_roles r on r.admin_id = u.id where r.role = 'SUPER_ADMIN' and u.status = 'ACTIVE'",
        )
      ).rows[0].n;
    for (let round = 0; round < 5; round++) {
      const [a, b, c] = [await person("SUPER_ADMIN"), await person("SUPER_ADMIN"), await person("SUPER_ADMIN")];
      await owner.query(
        "update admin_users set status = 'DISABLED' where id not in ($1,$2,$3) and id in (select admin_id from admin_user_roles where role = 'SUPER_ADMIN')",
        [a.id, b.id, c.id],
      );
      // Each tries to remove the next. Some may be signed out before they act, so only the outcome is fixed.
      const r = await Promise.allSettled([
        admin.disableAdmin(a.token, b.id, REASON),
        admin.disableAdmin(b.token, c.id, REASON),
        admin.disableAdmin(c.token, a.id, REASON),
      ]);
      expect(r.filter((x) => x.status === "fulfilled")).toHaveLength(1);
      expect(await active()).toBe(2);
      const left = [a, b, c];
      for (const x of left) for (const y of left) await admin.disableAdmin(x.token, y.id, REASON).catch(() => {});
      expect(await active()).toBe(2);
    }
    root1 = await person("SUPER_ADMIN");
    root2 = await person("SUPER_ADMIN");
  });
});

describe("jurisdictions and legal documents", () => {
  const open = (extra: object = {}) =>
    admin.requestApproval(
      compliance.token,
      "JURISDICTION_OPEN",
      { code: "JP", evidence: "TEST ONLY: licence reference", minAge: 20, kycDocuments: ["PASSPORT"], ...extra },
      REASON,
    );
  const state = async () => (await owner.query("select * from jurisdictions where code = 'JP'")).rows[0];

  it("opens only with two people, evidence, and valid requirements; closes at once", async () => {
    for (const bad of [
      { evidence: null },
      { evidence: "x" },
      { minAge: 17 },
      { kycDocuments: [] },
      { kycDocuments: ["SELFIE"] },
    ]) {
      await expect(admin.vote(compliance2.token, await open(bad), true, ""), JSON.stringify(bad)).rejects.toThrow(
        "INVALID_INPUT",
      );
    }
    await expect(admin.vote(compliance2.token, await open({ code: "ZZ" }), true, "")).rejects.toThrow("NOT_FOUND");
    const req = await open();
    await expect(admin.vote(compliance.token, req, true, "")).rejects.toThrow("SELF_APPROVAL");
    expect((await state()).registration_enabled).toBe(false);
    await admin.vote(compliance2.token, req, true, "");
    expect(await state()).toMatchObject({ registration_enabled: true, min_age: 20, kyc_documents: ["PASSPORT"] });
    await admin.closeJurisdiction(compliance.token, "JP", REASON);
    expect((await state()).registration_enabled).toBe(false);
  });
  it("publishes a document only with two people, and then it is fixed", async () => {
    const doc = await admin.draftLegal(compliance.token, "TERMS", "JP", "TEST ONLY terms");
    const req = await admin.requestApproval(compliance.token, "LEGAL_PUBLISH", { documentId: doc }, REASON);
    await admin.vote(compliance2.token, req, true, "");
    await expect(owner.query("update legal_documents set body = 'x' where id = $1", [doc])).rejects.toThrow(
      /immutable/,
    );
    const next = await admin.draftLegal(compliance.token, "TERMS", "JP", "TEST ONLY terms 2");
    expect((await owner.query("select version from legal_documents where id = $1", [next])).rows[0].version).toBe(2);
  });
});

describe("customer restriction", () => {
  const suspend = (u: string, review = days(7)) =>
    admin.suspendUser(
      compliance.token,
      u,
      "SECURITY",
      "We are checking unusual activity.",
      "Internal detail here",
      review,
    );

  it("suspends with a truthful notice, ends sessions, and leaves balances alone", async () => {
    const u = await customer();
    const device = (
      await owner.query(
        "insert into devices(user_id,token_hash,user_agent,first_seen_at,last_seen_at) values ($1,$2,'t',now(),now()) returning id",
        [u, randomBytes(32)],
      )
    ).rows[0].id;
    await owner.query(
      "insert into user_sessions(user_id,device_id,token_hash,ip,created_at,last_seen_at,reauth_at,expires_at) values ($1,$2,$3,'x',now(),now(),now(),now())",
      [u, device, randomBytes(32)],
    );
    await suspend(u);
    expect(
      (await owner.query("select revoked_at from user_sessions where user_id = $1", [u])).rows[0].revoked_at,
    ).not.toBeNull();
    const [mail] = await mailsTo(u);
    expect(mail.body).toContain("We are checking unusual activity.");
    expect(mail.body).toContain("balances are unchanged");
    expect(mail.body).not.toContain("Internal detail");
    await expect(suspend(u)).rejects.toThrow("NOT_FOUND");
    await admin.reinstateUser(compliance.token, u, REASON);
    const d = await admin.getUser(support.token, u);
    expect(d.user.status).toBe("ACTIVE");
    expect(d.restrictions[0]).toMatchObject({ lifted_by: compliance.id });
  });
  it("needs a reason and a review within 30 days; extensions are notified", async () => {
    const u = await customer();
    for (const bad of [days(31), days(-1), null as unknown as Date])
      await expect(suspend(u, bad)).rejects.toThrow("INVALID_INPUT");
    await expect(admin.suspendUser(compliance.token, u, "SECURITY", "short", REASON, days(1))).rejects.toThrow(
      "INVALID_INPUT",
    );
    await expect(admin.suspendUser(compliance.token, u, "OTHER", REASON, REASON, days(1))).rejects.toThrow(
      "INVALID_INPUT",
    );
    expect((await admin.getUser(support.token, u)).user.status).toBe("ACTIVE");
    await suspend(u);
    await expect(admin.extendReview(compliance.token, u, "x", days(3))).rejects.toThrow("INVALID_INPUT");
    await admin.extendReview(compliance.token, u, REASON, days(20));
    expect((await mailsTo(u)).map((m) => m.subject)).toContain("Your account review was extended");
  });
  it("shows overdue reviews, and keeps restriction records permanently", async () => {
    const u = await customer();
    await suspend(u);
    await owner.query("update user_restrictions set review_at = now() - interval '1 day' where user_id = $1", [u]);
    expect((await admin.overdueReviews(auditor.token)).some((r) => r.user_id === u)).toBe(true);
    await expect(owner.query("delete from user_restrictions where user_id = $1", [u])).rejects.toThrow(/permanent/);
    await expect(
      owner.query("update user_restrictions set customer_message = 'changed later' where user_id = $1", [u]),
    ).rejects.toThrow(/permanent/);
  });
  it("a lifted restriction can no longer be changed", async () => {
    const u = await customer();
    await suspend(u);
    await admin.reinstateUser(compliance.token, u, REASON);
    await expect(
      owner.query("update user_restrictions set lift_note = 'changed' where user_id = $1", [u]),
    ).rejects.toThrow(/permanent/);
  });
  it("search finds customers and treats wildcards literally", async () => {
    const u = await customer();
    const { email } = (await admin.getUser(support.token, u)).user;
    expect((await admin.searchUsers(support.token, { text: email.toUpperCase() })).map((x) => x.id)).toEqual([u]);
    expect(await admin.searchUsers(support.token, { text: "%" })).toEqual([]);
    await expect(admin.getUser(support.token, "not-a-uuid")).rejects.toThrow("INVALID_INPUT");
  });
});

describe("KYC", () => {
  const SECRET = "s".repeat(32);
  const kyc = sandboxKyc("development");
  const FULL: KycResult = { documents: ["PASSPORT", "PROOF_OF_ADDRESS"], flags: [], expiresAt: new Date("2040-01-01") };
  const record = async (u: string) =>
    (await owner.query("select * from kyc_records where user_id = $1 order by created_at desc limit 1", [u])).rows[0];
  const approved = async (u: string) => (await web.query("select user_kyc_approved($1) v", [u])).rows[0].v;
  async function begin(result?: Partial<KycResult>, u?: string): Promise<{ u: string; ref: string; id: string }> {
    u ??= await customer();
    await startKyc(web, kyc, u);
    const r = await record(u);
    if (result) {
      kyc.setResult(r.provider_ref, { ...FULL, ...result });
      await pollKyc(worker, kyc);
    }
    return { u, ref: r.provider_ref, id: r.id };
  }
  const hook = (body: string, extra: object = {}) => {
    const timestamp = String(Date.now());
    return receiveWebhook(worker, "SANDBOX", SECRET, {
      timestamp,
      body,
      signature: signWebhook(SECRET, timestamp, body),
      ...extra,
    });
  };

  it("runs from webhook to approval by one reviewer when clean", async () => {
    const { u, ref, id } = await begin();
    kyc.setResult(ref, FULL);
    const body = JSON.stringify({ id: randomUUID(), ref, status: "approved" });
    expect(await hook(body)).toBe(true);
    expect(await hook(body)).toBe(false);
    expect((await processWebhooks(worker, kyc)).done).toBe(1);
    expect((await processWebhooks(worker, kyc)).done).toBe(0);
    expect(await approved(u)).toBe(false);
    await admin.approveKyc(compliance.token, id, 1);
    expect(await approved(u)).toBe(true);
    expect((await mailsTo(u)).map((m) => m.subject)).toEqual(["Identity verified"]);
  });
  it("rejects forged, altered, old and malformed webhooks", async () => {
    const body = JSON.stringify({ id: randomUUID(), ref: "x" });
    await expect(hook(body, { signature: "0".repeat(64) })).rejects.toThrow("INVALID_SIGNATURE");
    await expect(hook(body, { signature: "" })).rejects.toThrow("INVALID_SIGNATURE");
    await expect(hook(body, { body: body.replace("x", "y") })).rejects.toThrow("INVALID_SIGNATURE");
    const t = String(Date.now() - 6 * 60_000);
    await expect(hook(body, { timestamp: t, signature: signWebhook(SECRET, t, body) })).rejects.toThrow(
      "STALE_WEBHOOK",
    );
    await expect(hook("{}")).rejects.toThrow("INVALID_WEBHOOK");
    await expect(
      receiveWebhook(worker, "SANDBOX", "", { timestamp: t, body, signature: signWebhook("", t, body) }),
    ).rejects.toThrow(/secret/);
  });
  it("a webhook claiming success does nothing when the provider has no result", async () => {
    const { u, ref } = await begin();
    await hook(JSON.stringify({ id: randomUUID(), ref, status: "approved", documents: ["PASSPORT"] }));
    await processWebhooks(worker, kyc);
    expect((await record(u)).status).toBe("STARTED");
  });
  it("one failing event does not block the others", async () => {
    const { u, ref } = await begin();
    kyc.setResult("unknown", FULL);
    kyc.setResult(ref, FULL);
    await hook(JSON.stringify({ id: randomUUID(), ref: "unknown" }));
    await hook(JSON.stringify({ id: randomUUID(), ref }));
    expect(await processWebhooks(worker, kyc)).toMatchObject({ done: 1, failed: 1 });
    expect((await record(u)).status).toBe("IN_REVIEW");
    await owner.query("update webhook_events set processed_at = now()");
  });
  it("cannot be approved while documents are missing, expired, or not yet received", async () => {
    const cases: Partial<KycResult>[] = [
      { documents: [] },
      { documents: ["PASSPORT"] },
      { documents: ["NATIONAL_ID", "PROOF_OF_ADDRESS"] },
      { expiresAt: null },
      { expiresAt: new Date("2020-01-01") },
    ];
    for (const c of cases) {
      const { id, u } = await begin(c);
      await expect(admin.approveKyc(compliance.token, id, 1), JSON.stringify(c)).rejects.toThrow("KYC_INCOMPLETE");
      expect(await approved(u)).toBe(false);
    }
    const { id } = await begin();
    await expect(admin.approveKyc(compliance.token, id, 0)).rejects.toThrow("NOT_FOUND");
  });
  it("needs two reviewers when flagged, with the same completeness rules", async () => {
    const { u, id } = await begin({ flags: ["SANCTIONS"] });
    await expect(admin.approveKyc(compliance.token, id, 1)).rejects.toThrow("APPROVAL_REQUIRED");
    const req = await admin.requestApproval(
      compliance.token,
      "KYC_APPROVE_FLAGGED",
      { recordId: id, version: 1 },
      REASON,
    );
    await expect(admin.vote(compliance.token, req, true, "")).rejects.toThrow("SELF_APPROVAL");
    expect(await approved(u)).toBe(false);
    await admin.vote(compliance2.token, req, true, "False positive, checked");
    expect(await approved(u)).toBe(true);
    const partial = await begin({ flags: ["PEP"], documents: ["PASSPORT"] });
    const req2 = await admin.requestApproval(
      compliance.token,
      "KYC_APPROVE_FLAGGED",
      { recordId: partial.id, version: 1 },
      REASON,
    );
    await expect(admin.vote(compliance2.token, req2, true, "")).rejects.toThrow("KYC_INCOMPLETE");
  });
  it("a decision applies only to the result the reviewer saw", async () => {
    const { ref, id } = await begin({});
    kyc.setResult(ref, { ...FULL, expiresAt: new Date("2041-01-01") });
    await pollKyc(worker, kyc);
    await expect(admin.approveKyc(compliance.token, id, 1)).rejects.toThrow("STALE");
    await expect(admin.rejectKyc(compliance.token, id, 1, REASON, REASON)).rejects.toThrow("STALE");
    await admin.approveKyc(compliance.token, id, 2);
  });
  it("an approval already in flight is void once a new flag arrives", async () => {
    const { u, ref, id } = await begin({ flags: ["PEP"] });
    const req = await admin.requestApproval(
      compliance.token,
      "KYC_APPROVE_FLAGGED",
      { recordId: id, version: 1 },
      REASON,
    );
    kyc.setResult(ref, { ...FULL, flags: ["PEP", "SANCTIONS"] });
    await pollKyc(worker, kyc);
    await expect(admin.vote(compliance2.token, req, true, "")).rejects.toThrow("STALE");
    expect(await approved(u)).toBe(false);
  });
  it("a later sanctions hit suspends verified status, even with another record open", async () => {
    const { u, ref, id } = await begin({});
    await admin.approveKyc(compliance.token, id, 1);
    await startKyc(web, kyc, u);
    kyc.setResult(ref, { ...FULL, flags: ["SANCTIONS"] });
    expect((await pollKyc(worker, kyc)).failed).toBe(0);
    expect(await approved(u)).toBe(false);
  });
  it("a flag on a second record suspends verified status although the first stays approved", async () => {
    const { u, id } = await begin({});
    await admin.approveKyc(compliance.token, id, 1);
    await begin({ flags: ["SANCTIONS"] }, u);
    const { rows } = await owner.query("select status from kyc_records where id = $1", [id]);
    expect(rows[0].status).toBe("APPROVED");
    expect(await approved(u)).toBe(false);
  });
  it("a repeated identical result changes nothing", async () => {
    const { u, id } = await begin({});
    await admin.approveKyc(compliance.token, id, 1);
    await pollKyc(worker, kyc);
    expect(await approved(u)).toBe(true);
    expect((await record(u)).result_version).toBe(1);
  });
  it("verified status reacts at once to expiry and to a stricter country rule", async () => {
    const { u, id } = await begin({});
    await admin.approveKyc(compliance.token, id, 1);
    await owner.query("update jurisdictions set kyc_documents = '{PASSPORT,NATIONAL_ID}' where code = 'GB'");
    expect(await approved(u)).toBe(false);
    await owner.query("update jurisdictions set kyc_documents = '{PASSPORT,PROOF_OF_ADDRESS}' where code = 'GB'");
    expect(await approved(u)).toBe(true);
    await owner.query("update kyc_records set expires_at = now() where id = $1", [id]);
    expect(await approved(u)).toBe(false);
  });
  it("rejection needs both reasons, shows only the customer one, and is final for that record", async () => {
    const { u, ref, id } = await begin({});
    await expect(admin.rejectKyc(compliance.token, id, 1, "x", REASON)).rejects.toThrow("INVALID_INPUT");
    await admin.rejectKyc(compliance.token, id, 1, "The document was unreadable.", "Internal suspicion noted");
    const [mail] = await mailsTo(u);
    expect(mail.body).toBe("The document was unreadable.");
    kyc.setResult(ref, { ...FULL, expiresAt: new Date("2042-01-01") });
    await worker.query("select kyc_record_result('SANDBOX',$1,'{PASSPORT}','{}','2042-01-01')", [ref]);
    expect((await record(u)).status).toBe("REJECTED");
    await startKyc(web, kyc, u);
  });
  it("allows one open verification, even in parallel", async () => {
    const u = await customer();
    const r = await Promise.allSettled([1, 2, 3].map(() => startKyc(web, kyc, u)));
    expect(r.filter((x) => x.status === "fulfilled")).toHaveLength(1);
  });
  it("allows one open verification when both requests pass the first check together", async () => {
    const u = await customer();
    let arrived = 0;
    let release = () => {};
    const both = new Promise<void>((r) => {
      release = r;
    });
    const slow = {
      ...kyc,
      start: async () => {
        if (++arrived === 2) release();
        await both;
        return kyc.start();
      },
    };
    const r = await Promise.allSettled([startKyc(web, slow, u), startKyc(web, slow, u)]);
    expect(r.filter((x) => x.status === "fulfilled")).toHaveLength(1);
  });
  it("customers and the worker cannot decide, and customers cannot see flags or notes", async () => {
    for (const pool of [web, worker]) {
      await expect(pool.query("update kyc_records set status = 'APPROVED'")).rejects.toThrow(/permission denied/);
      await expect(pool.query("select kyc_approve('x', gen_random_uuid(), 1)")).rejects.toThrow(/permission denied/);
    }
    await expect(web.query("select flags from kyc_records")).rejects.toThrow(/permission denied/);
    await expect(web.query("select internal_note from user_restrictions")).rejects.toThrow(/permission denied/);
    await expect(web.query("select kyc_record_result('a','b','{}','{}',now())")).rejects.toThrow(/permission denied/);
  });
  it("the sandbox refuses to run outside development", () => {
    expect(() => sandboxKyc("production")).toThrow();
    expect(() => sandboxKyc(undefined)).toThrow();
  });
});

describe("ledger reversal through approvals", () => {
  async function orphanedDeposit(): Promise<{ tx: string; u: string; e: string }> {
    const u = await customer();
    const tag = randomUUID();
    const q = async (text: string, params: unknown[]) => (await owner.query(text, params)).rows[0].id as string;
    const asset = await q("insert into assets(symbol,name) values ($1,'T') returning id", [tag]);
    const net = await q("insert into networks(code,name) values ($1,'T') returning id", [tag]);
    const unit = await q(
      "insert into asset_networks(asset_id,network_id,decimals,required_confirmations) values ($1,$2,8,1) returning id",
      [asset, net],
    );
    const addr = await q(
      "insert into deposit_addresses(user_id,asset_network_id,address) values ($1,$2,$3) returning id",
      [u, unit, tag],
    );
    const e = await q(
      "insert into chain_events(deposit_address_id,asset_network_id,network_id,txid,output_index,amount,confirmations) values ($1,$2,$3,$4,0,100,1) returning id",
      [addr, unit, net, randomBytes(32).toString("hex")],
    );
    await observed(owner, e);
    const tx = await creditDeposit(owner, e);
    await owner.query("update chain_events set orphaned = true where id = $1", [e]);
    return { tx, u, e };
  }
  const balance = async (u: string) =>
    (await owner.query("select balance::int b from ledger_accounts where user_id = $1", [u])).rows[0].b;

  it("needs a requester and two more people, then runs once", async () => {
    const { tx, u } = await orphanedDeposit();
    const req = await admin.requestApproval(finance.token, "LEDGER_REVERSAL", { transactionId: tx }, REASON);
    await expect(admin.vote(finance.token, req, true, "")).rejects.toThrow("SELF_APPROVAL");
    expect(await admin.vote(finance2.token, req, true, "")).toBe("PENDING");
    await expect(admin.vote(finance2.token, req, true, "")).rejects.toThrow("ALREADY_VOTED");
    expect(await balance(u)).toBe(100);
    expect(await admin.vote(root1.token, req, true, "")).toBe("EXECUTED");
    expect(await balance(u)).toBe(0);
  });
  it("two approvals cast at the same moment still execute", async () => {
    for (let i = 0; i < 8; i++) {
      const { tx, u } = await orphanedDeposit();
      const req = await admin.requestApproval(finance.token, "LEDGER_REVERSAL", { transactionId: tx }, REASON);
      const votes = await Promise.all([
        admin.vote(finance2.token, req, true, ""),
        admin.vote(root1.token, req, true, ""),
      ]);
      expect(votes.sort()).toEqual(["EXECUTED", "PENDING"]);
      expect(await balance(u)).toBe(0);
    }
  });
  it("a vote waits for the request row, so votes are always judged one at a time", async () => {
    const { tx } = await orphanedDeposit();
    const req = await admin.requestApproval(finance.token, "LEDGER_REVERSAL", { transactionId: tx }, REASON);
    const c = await owner.connect();
    try {
      await c.query("begin");
      // Compatible with the vote's foreign key check, so only an explicit row lock can make it wait.
      await c.query("select 1 from approval_requests where id = $1 for no key update", [req]);
      let finished = false;
      const vote = admin.vote(finance2.token, req, true, "").finally(() => {
        finished = true;
      });
      await new Promise((r) => setTimeout(r, 500));
      expect(finished).toBe(false);
      await c.query("commit");
      expect(await vote).toBe("PENDING");
    } finally {
      await c.query("rollback");
      c.release();
    }
  });
  it("does not count a vote from someone since disabled", async () => {
    const { tx, u } = await orphanedDeposit();
    const temp = await person("FINANCE");
    const req = await admin.requestApproval(finance.token, "LEDGER_REVERSAL", { transactionId: tx }, REASON);
    await admin.vote(temp.token, req, true, "");
    await admin.disableAdmin(root1.token, temp.id, REASON);
    expect(await admin.vote(finance2.token, req, true, "")).toBe("PENDING");
    expect(await balance(u)).toBe(100);
    expect(await admin.vote(root1.token, req, true, "")).toBe("EXECUTED");
  });
  it("refuses a valid deposit whatever the approvals", async () => {
    const { tx, u, e } = await orphanedDeposit();
    await owner.query("update chain_events set orphaned = false where id = $1", [e]);
    const req = await admin.requestApproval(finance.token, "LEDGER_REVERSAL", { transactionId: tx }, REASON);
    await admin.vote(finance2.token, req, true, "");
    await expect(admin.vote(root1.token, req, true, "")).rejects.toThrow(/orphaned on chain/);
    expect(await balance(u)).toBe(100);
  });
  it("leaves the ledger and audit chains intact", async () => {
    expect(await verify(worker)).toEqual([]);
  });
});
