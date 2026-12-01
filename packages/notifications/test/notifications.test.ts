import { randomBytes, randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { hashToken } from "@platform/auth/crypto";
import { verify } from "@platform/ledger";
import pg from "pg";
import { afterAll, beforeEach, describe, expect, inject, it } from "vitest";
import { observed } from "../../db/test/support.ts";

const urls = inject("urls");
const owner = new pg.Pool({ connectionString: urls.migrate });
const web = new pg.Pool({ connectionString: urls.web });
const worker = new pg.Pool({ connectionString: urls.worker });
const verifier = new pg.Pool({ connectionString: urls.verifier });
const signer = new pg.Pool({ connectionString: urls.signer });
const admin = new pg.Pool({ connectionString: urls.admin });
const superuser = new pg.Pool({ connectionString: urls.superuser });
afterAll(() => Promise.all([owner, web, worker, verifier, signer, admin, superuser].map((p) => p.end())));
const one = async (text: string, params: unknown[] = []) => (await owner.query(text, params)).rows[0];
const REASON = "Reason for this test";
const tomorrow = () => new Date(Date.now() + 86_400_000);
const hex = () => `0x${randomBytes(20).toString("hex")}`;
const raw = async (text: string, params: unknown[] = []) => {
  const c = await superuser.connect();
  try {
    await c.query("set session_replication_role = replica");
    await c.query(text, params);
  } finally {
    await c.query("set session_replication_role = origin");
    c.release();
  }
};

interface Admin {
  id: string;
  token: Buffer;
  email: string;
}
async function person(role: string): Promise<Admin> {
  const email = `${randomUUID()}@a.invalid`;
  const { id } = await one("insert into admin_users(email,status) values ($1,'ACTIVE') returning id", [email]);
  await owner.query("insert into admin_user_roles values ($1,$2)", [id, role]);
  const token = hashToken(randomUUID());
  await owner.query("insert into admin_sessions(admin_id,token_hash,ip,user_agent) values ($1,$2,'t','t')", [
    id,
    token,
  ]);
  return { id, token, email };
}
const run = async (a: Admin, fn: string, ...args: unknown[]) =>
  (await admin.query(`select ${fn}(${["$1", ...args.map((_, i) => `$${i + 2}`)].join(",")}) v`, [a.token, ...args]))
    .rows[0].v;

interface Customer {
  id: string;
  email: string;
  session: Buffer;
}
async function customer(verified = true): Promise<Customer> {
  const email = `${randomUUID()}@t.invalid`;
  const { id } = await one("insert into users(email,email_verified_at) values ($1,$2) returning id", [
    email,
    verified ? new Date() : null,
  ]);
  await owner.query("insert into user_profiles values ($1,'A','B','1990-01-01','+442079460018','AT','UTC')", [id]);
  await owner.query("insert into user_credentials(user_id,password_hash) values ($1,'x')", [id]);
  const d = await one(
    "insert into devices(user_id,token_hash,user_agent,first_seen_at,last_seen_at) values ($1,$2,'t',now(),now()) returning id",
    [id, randomBytes(32)],
  );
  const session = hashToken(randomUUID());
  await owner.query(
    "insert into user_sessions(user_id,device_id,token_hash,ip,created_at,last_seen_at,reauth_at,expires_at) values ($1,$2,$3,'t',now(),now(),now(),now() + interval '12 hours')",
    [id, d.id, session],
  );
  return { id, email, session };
}
async function pairOf(): Promise<{ pair: string; asset: string; network: string }> {
  const a = await one("insert into assets(symbol,name,active) values ($1,'T',true) returning id", [randomUUID()]);
  const n = await one(
    "insert into networks(code,name,family,chain_id,is_test,active) values ($1,'S','EVM',$2,true,true) returning id",
    [randomUUID(), randomBytes(4).readUInt32BE() + 1],
  );
  const p = await one(
    "insert into asset_networks(asset_id,network_id,decimals,required_confirmations) values ($1,$2,8,1) returning id",
    [a.id, n.id],
  );
  return { pair: p.id, asset: a.id, network: n.id };
}
async function fund(c: Customer, p: { pair: string; network: string }): Promise<void> {
  const d = await one(
    "insert into deposit_addresses(user_id,asset_network_id,address) values ($1,$2,$3) returning id",
    [c.id, p.pair, hex()],
  );
  const e = await one(
    "insert into chain_events(deposit_address_id,asset_network_id,network_id,txid,output_index,amount,confirmations) values ($1,$2,$3,$4,0,100,9) returning id",
    [d.id, p.pair, p.network, randomBytes(32).toString("hex")],
  );
  await observed(owner, e.id);
  await owner.query("select ledger_credit_deposit($1)", [e.id]);
}
const mail = (to: string, subject: string, body = "body", pool = web) =>
  pool.query(
    "insert into email_outbox(recipient,subject,body,created_at,next_attempt_at) values ($1,$2,$3,now(),now())",
    [to, subject, body],
  );
const emails = async (to: string): Promise<string[]> =>
  (await owner.query("select subject from email_outbox where recipient = $1 order by created_at, ctid", [to])).rows.map(
    (r) => r.subject,
  );
const inApp = async (c: Customer): Promise<string[]> =>
  (
    await owner.query("select subject from user_notifications where user_id = $1 order by created_at, ctid", [c.id])
  ).rows.map((r) => r.subject);
const fanout = () => worker.query("select notifications_fanout()");
const scan = async () => (await worker.query("select security_scan() n")).rows[0].n as number;
const check = async () => (await worker.query("select services_check() n")).rows[0].n as number;

beforeEach(async () => {
  await owner.query(
    "update jurisdictions set registration_enabled = true, legal_evidence = 'TEST ONLY evidence' where code = 'AT'",
  );
});
afterAll(async () => {
  const o = new pg.Client({ connectionString: urls.migrate });
  await o.connect();
  await o.query("update jurisdictions set registration_enabled = false where code = 'AT'");
  await o.end();
});

describe("the in-app copy", () => {
  it("every message the platform sends a customer is catalogued", async () => {
    const root = resolve(import.meta.dirname, "../../..");
    const dir = `${root}/packages/db/prisma/migrations`;
    const sql = readdirSync(dir)
      .filter((f) => /^\d/.test(f))
      .map((f) => readFileSync(`${dir}/${f}/migration.sql`, "utf8"))
      .join("\n");
    const auth = readFileSync(`${root}/packages/auth/src/index.ts`, "utf8");
    const found = new Set<string>();
    for (const re of [
      /(?:withdrawal_mail|deposit_notify)\(\w+, '([^']+)'/g,
      /mail_user\([\w.]+, '([^']+)'/g,
      /SELECT email, '([^']+)'/g,
      /VALUES \(e, '([^']+)'/g,
      /VALUES\s+\(e, '([^']+)'/g,
    ]) {
      for (const m of sql.matchAll(re)) found.add(m[1] as string);
    }
    for (const m of auth.matchAll(/mailUser\(\s*c,\s*(?:s\.)?userId,\s*"([^"]+)"/g)) found.add(m[1] as string);
    for (const s of ["Your password was changed", "Your password was reset"]) found.add(s);
    for (const s of ["Administrator invitation", "Suspicious activity detected"]) found.delete(s); // for administrators
    const { rows } = await owner.query("select subject from notification_topics");
    const topics = new Set(rows.map((r) => r.subject));
    expect([...found].filter((s) => !topics.has(s))).toEqual([]);
    expect([...topics].filter((s) => !found.has(s))).toEqual([]);
    expect(found.size).toBeGreaterThan(30);
  });
  it("exists for each message, once, in its category", async () => {
    const c = await customer();
    await mail(c.email.toUpperCase(), "Withdrawal approved", "the body");
    const { rows } = await owner.query(
      "select category, subject, body, read_at from user_notifications where user_id = $1 and subject <> 'Account created'",
      [c.id],
    );
    expect(rows).toEqual([{ category: "WITHDRAWAL", subject: "Withdrawal approved", body: "the body", read_at: null }]);
    expect(await emails(c.email.toUpperCase())).toEqual(["Withdrawal approved"]);
  });
  it("disappears with the event when it is rolled back", async () => {
    const c = await customer();
    const x = await web.connect();
    await x.query("begin");
    await x.query(
      "insert into email_outbox(recipient,subject,body,created_at,next_attempt_at) values ($1,'Withdrawal approved','b',now(),now())",
      [c.email],
    );
    await x.query("rollback");
    x.release();
    expect(await inApp(c)).toEqual(["Account created"]);
  });
  it("never holds one-time links, uncatalogued messages, or another person's", async () => {
    const [c, other] = [await customer(), await customer()];
    await mail(c.email, "Reset your password", "x#token=abc");
    await mail(c.email, "Email verified", "x#token=abc");
    await mail(c.email, "Suspicious activity detected");
    await mail(`${randomUUID()}@nobody.invalid`, "Email verified");
    expect(await inApp(c)).toEqual(["Account created"]);
    expect(await inApp(other)).toEqual(["Account created"]);
    expect(await emails(c.email)).toEqual(["Reset your password", "Email verified", "Suspicious activity detected"]);
    await expect(
      owner.query(
        "insert into user_notifications(user_id,category,subject,body) values ($1,'ACCOUNT','x','#token=1')",
        [c.id],
      ),
    ).rejects.toThrow(/check/);
  });
  it("an administrator with the same email address leaks nothing into a customer's list", async () => {
    const c = await customer();
    const { id } = await one("insert into admin_users(email,status) values ($1,'ACTIVE') returning id", [c.email]);
    await owner.query("insert into admin_user_roles values ($1,'COMPLIANCE')", [id]);
    const victim = await customer();
    for (let i = 0; i < 5; i++) await failed(victim);
    await scan();
    expect(await emails(c.email)).toContain("Suspicious activity detected");
    expect(await inApp(c)).toEqual(["Account created"]);
  });
  it("account creation, contact changes and address removal notify once each", async () => {
    const c = await customer();
    expect(await inApp(c)).toEqual(["Account created"]);
    expect(await emails(c.email)).toEqual([]);
    await web.query("update user_profiles set phone = '+442079460019' where user_id = $1", [c.id]);
    await web.query("update user_profiles set phone = '+442079460019', fiat = 'EUR' where user_id = $1", [c.id]);
    const { network } = await pairOf();
    const a = await one(
      "insert into withdrawal_addresses(user_id,network_id,address,address_key,label) values ($1,$2,$3,$3,'L') returning id",
      [c.id, network, hex()],
    );
    await web.query("select withdrawal_address_remove($1,$2)", [c.session, a.id]);
    await expect(web.query("select withdrawal_address_remove($1,$2)", [c.session, a.id])).rejects.toThrow("NOT_FOUND");
    expect(await emails(c.email)).toEqual(["Your contact details were changed", "Withdrawal address removed"]);
    expect(await inApp(c)).toEqual([
      "Account created",
      "Your contact details were changed",
      "Withdrawal address removed",
    ]);
  });
  it("does not wait for the customer's row, so it cannot deadlock behind the audit lock", async () => {
    const c = await customer();
    const x = await owner.connect();
    const y = await web.connect();
    try {
      await x.query("begin");
      await x.query("select 1 from users where id = $1 for update", [c.id]);
      await y.query("set statement_timeout = 2000");
      await y.query(
        "insert into email_outbox(recipient,subject,body,created_at,next_attempt_at) values ($1,'Email verified','b',now(),now())",
        [c.email],
      );
    } finally {
      await x.query("rollback");
      x.release();
      await y.query("set statement_timeout = 0");
      y.release();
    }
  });
});

describe("a customer's own list", () => {
  it("only its owner marks it read, one or all, and only while signed in", async () => {
    const [c, other] = [await customer(), await customer()];
    await mail(c.email, "Email verified");
    const { id } = await one("select id from user_notifications where user_id = $1 and subject = 'Email verified'", [
      c.id,
    ]);
    const read = async (s: Buffer, i: string | null) =>
      (await web.query("select notification_read($1,$2) n", [s, i])).rows[0].n;
    expect(await read(other.session, id)).toBe(0);
    expect(await read(c.session, id)).toBe(1);
    expect(await read(c.session, id)).toBe(0);
    expect(await read(other.session, null)).toBe(1);
    expect(await read(c.session, null)).toBe(1);
    await expect(read(hashToken("x"), null)).rejects.toThrow("UNAUTHENTICATED");
  });
  it("cannot be changed or deleted, not even by the owner role", async () => {
    const c = await customer();
    for (const set of [
      "subject = 'x'",
      "body = 'x'",
      "category = 'DEPOSIT'",
      "user_id = gen_random_uuid()",
      "created_at = now()",
    ]) {
      await expect(owner.query(`update user_notifications set ${set} where user_id = $1`, [c.id]), set).rejects.toThrow(
        /permanent/,
      );
    }
    await expect(owner.query("delete from user_notifications where user_id = $1", [c.id])).rejects.toThrow(/permanent/);
    await web.query("select notification_read($1,null)", [c.session]);
    await expect(
      owner.query("update user_notifications set read_at = null where user_id = $1", [c.id]),
    ).rejects.toThrow(/permanent/);
  });
  it("preferences turn off only the email of optional messages, never the in-app copy", async () => {
    const c = await customer();
    const { rows: topics } = await owner.query("select subject, optional from notification_topics order by subject");
    for (const cat of ["DEPOSIT", "WITHDRAWAL", "ANNOUNCEMENT"])
      await web.query("select notification_preference($1,$2,false)", [c.session, cat]);
    for (const t of topics) await mail(c.email, t.subject);
    expect((await emails(c.email)).sort()).toEqual(
      topics
        .filter((t) => !t.optional)
        .map((t) => t.subject)
        .sort(),
    );
    expect((await inApp(c)).filter((s) => s !== "Account created").sort()).toEqual(topics.map((t) => t.subject).sort());
    expect(topics.filter((t) => t.optional)).toHaveLength(5);
    const other = await customer();
    await mail(other.email, "Deposit detected");
    expect(await emails(other.email)).toEqual(["Deposit detected"]);
    await web.query("select notification_preference($1,'DEPOSIT',true)", [c.session]);
    await mail(c.email, "Deposit detected");
    expect((await emails(c.email)).filter((s) => s === "Deposit detected")).toHaveLength(1);
  });
  it("preferences need a session and a known, optional category", async () => {
    const c = await customer();
    await expect(web.query("select notification_preference($1,'DEPOSIT',false)", [hashToken("x")])).rejects.toThrow(
      "UNAUTHENTICATED",
    );
    for (const bad of ["SECURITY", "ACCOUNT", "MAINTENANCE", "x"]) {
      await expect(web.query("select notification_preference($1,$2,false)", [c.session, bad]), bad).rejects.toThrow(
        /check/,
      );
    }
    await expect(
      owner.query("insert into user_notification_preferences values ($1,'SECURITY',false)", [c.id]),
    ).rejects.toThrow(/check/);
  });
});

describe("locking one's own withdrawals", () => {
  const lock = async (c: Customer, hours: number | null) =>
    new Date((await web.query("select withdrawals_lock_self($1,$2) v", [c.session, hours])).rows[0].v).getTime();
  it("takes effect at once, can be extended, and never shortened", async () => {
    const c = await customer();
    const a = await lock(c, 72);
    expect(a).toBeGreaterThan(Date.now() + 71.9 * 3_600_000);
    expect(await lock(c, 24)).toBe(a);
    expect(await lock(c, 168)).toBeGreaterThan(a);
    expect(await emails(c.email)).toEqual(Array(3).fill("Your withdrawals are locked"));
    expect((await one("select reason from user_security_holds where user_id = $1", [c.id])).reason).toBe(
      "Locked by the customer",
    );
    expect(
      (await one("select count(*)::int n from audit_logs where action = 'withdrawals.locked' and target = $1", [c.id]))
        .n,
    ).toBe(3);
  });
  it("does not weaken a longer hold that already exists", async () => {
    const c = await customer();
    await owner.query("insert into user_security_holds values ($1, now() + interval '30 days', 'Password reset')", [
      c.id,
    ]);
    await lock(c, 24);
    expect(
      await one(
        "select reason, withdrawals_held_until > now() + interval '29 days' as kept from user_security_holds where user_id = $1",
        [c.id],
      ),
    ).toEqual({ reason: "Password reset", kept: true });
  });
  it("refuses other periods and other people", async () => {
    const c = await customer();
    for (const h of [0, 1, -24, 25, 9999, null]) await expect(lock(c, h), String(h)).rejects.toThrow("INVALID_INPUT");
    await expect(lock({ ...c, session: hashToken("x") }, 24)).rejects.toThrow("UNAUTHENTICATED");
  });
});

describe("pauses reach everyone they cover, once", () => {
  const end = async (id: string) =>
    raw("update withdrawal_pauses set ended_at = now(), end_request = gen_random_uuid() where id = $1", [id]);
  const PAUSED = "Withdrawals are paused";
  const RESUMED = "Withdrawals have resumed";
  const told = async (c: Customer) => (await emails(c.email)).filter((s) => s === PAUSED || s === RESUMED);
  it("asset, network, pair, customer and country: holders only, when it starts and when it ends", async () => {
    const compliance = await person("COMPLIANCE");
    const p = await pairOf();
    const [holder, outsider, empty] = [await customer(), await customer(), await customer()];
    await fund(holder, p);
    await fund(outsider, await pairOf());
    const abroad = await customer();
    await fund(abroad, await pairOf());
    await raw("update user_profiles set country = 'DE' where user_id = $1", [abroad.id]);
    for (const [scope, target] of [
      ["ASSET", p.asset],
      ["NETWORK", p.network],
      ["PAIR", p.pair],
      ["USER", holder.id],
    ] as const) {
      await owner.query("select pg_sleep(0.01)");
      const before = (await told(holder)).length;
      const id = await run(
        compliance,
        "withdrawals_pause",
        scope,
        target,
        "TECHNICAL",
        "We are checking this network now.",
        REASON,
        tomorrow(),
      );
      await fanout();
      await fanout();
      expect((await told(holder)).slice(before), scope).toEqual([PAUSED]);
      await end(id);
      await fanout();
      await fanout();
      expect((await told(holder)).slice(before), scope).toEqual([PAUSED, RESUMED]);
    }
    const id = await run(
      compliance,
      "withdrawals_pause",
      "JURISDICTION",
      "AT",
      "LEGAL",
      "We are checking a rule in your country.",
      REASON,
      tomorrow(),
    );
    await fanout();
    expect(await told(outsider)).toEqual([PAUSED]);
    expect(await told(empty)).toEqual([]);
    expect(await told(abroad)).toEqual([]);
    await end(id);
    await fanout();
    expect(await told(outsider)).toEqual([PAUSED, RESUMED]);
    const { rows } = await owner.query("select body from email_outbox where recipient = $1 and subject = $2", [
      holder.email,
      PAUSED,
    ]);
    for (const r of rows) expect(r.body).not.toContain(REASON);
  });
  it("in parallel workers still once, and a pause that was never announced is not announced as ended", async () => {
    const root = await person("SUPER_ADMIN");
    const c = await customer();
    await fund(c, await pairOf());
    const id = await run(
      root,
      "withdrawals_pause",
      "EMERGENCY",
      "",
      "SECURITY",
      "Withdrawals are stopped for a check.",
      REASON,
      tomorrow(),
    );
    await Promise.all([fanout(), fanout(), fanout()]);
    expect(await told(c)).toEqual([PAUSED]);
    await end(id);
    await Promise.all([fanout(), fanout(), fanout()]);
    expect(await told(c)).toEqual([PAUSED, RESUMED]);
    const quick = await run(
      root,
      "withdrawals_pause",
      "GLOBAL",
      "",
      "SECURITY",
      "Withdrawals are stopped for a check.",
      REASON,
      tomorrow(),
    );
    await end(quick);
    await fanout();
    expect(await told(c)).toEqual([PAUSED, RESUMED]);
  });
  it("nobody is told that withdrawals resumed while another pause still covers them", async () => {
    const compliance = await person("COMPLIANCE");
    const p = await pairOf();
    const c = await customer();
    await fund(c, p);
    const a = await run(
      compliance,
      "withdrawals_pause",
      "ASSET",
      p.asset,
      "TECHNICAL",
      "We are checking this network now.",
      REASON,
      tomorrow(),
    );
    const b = await run(
      compliance,
      "withdrawals_pause",
      "PAIR",
      p.pair,
      "TECHNICAL",
      "We are checking this network now.",
      REASON,
      tomorrow(),
    );
    await fanout();
    await end(a);
    await fanout();
    expect(await told(c)).toEqual([PAUSED]);
    await end(b);
    await fanout();
    expect(await told(c)).toEqual([PAUSED, RESUMED]);
  });
  it("a customer already told by the pause itself is not told twice", async () => {
    const compliance = await person("COMPLIANCE");
    const p = await pairOf();
    const c = await customer();
    await fund(c, p);
    await run(
      compliance,
      "withdrawals_pause",
      "PAIR",
      p.pair,
      "TECHNICAL",
      "We are checking this network now.",
      REASON,
      tomorrow(),
    );
    await mail(c.email, PAUSED);
    await fanout();
    expect(await told(c)).toEqual([PAUSED]);
  });
});

describe("announcements", () => {
  const request = (a: Admin, payload: object) =>
    run(a, "approval_request", "ANNOUNCEMENT", JSON.stringify(payload), REASON);
  const vote = (a: Admin, id: string) => run(a, "approval_vote", id, true, "");
  const publish = async (kind: string, title: string, body = "The full text of it.") => {
    const [a, b] = [await person("COMPLIANCE"), await person("SUPER_ADMIN")];
    const id = await request(a, { kind, title, body });
    await expect(vote(a, id)).rejects.toThrow("SELF_APPROVAL");
    expect((await one("select count(*)::int n from announcements where request_id = $1", [id])).n).toBe(0);
    await vote(b, id);
    return { ...(await one("select * from announcements where request_id = $1", [id])), by: a };
  };
  it("reach every verified customer once, and email only those who asked", async () => {
    const [asked, silent, unverified] = [await customer(), await customer(), await customer(false)];
    await web.query("select notification_preference($1,'ANNOUNCEMENT',true)", [asked.session]);
    const title = `News ${randomUUID()}`;
    await publish("ANNOUNCEMENT", title);
    await Promise.all([fanout(), fanout()]);
    await fanout();
    expect((await inApp(asked)).filter((s) => s === title)).toHaveLength(1);
    expect((await inApp(silent)).filter((s) => s === title)).toHaveLength(1);
    expect(await inApp(unverified)).not.toContain(title);
    expect(await emails(asked.email)).toEqual([title]);
    expect(await emails(silent.email)).toEqual([]);
  });
  it("maintenance is emailed to every verified customer", async () => {
    const [c, unverified] = [await customer(), await customer(false)];
    const title = `Maintenance ${randomUUID()}`;
    await publish("MAINTENANCE", title);
    await fanout();
    expect(await emails(c.email)).toEqual([title]);
    expect(await emails(unverified.email)).toEqual([]);
  });
  it("cannot imitate a platform message, carry a token, or be empty", async () => {
    const [a, b] = [await person("COMPLIANCE"), await person("SUPER_ADMIN")];
    for (const p of [
      { kind: "ANNOUNCEMENT", title: "Withdrawal approved", body: "Long enough text" },
      { kind: "ANNOUNCEMENT", title: " withdrawal APPROVED ", body: "Long enough text" },
      { kind: "ANNOUNCEMENT", title: "A normal title", body: "https://x/#token=abc and more" },
      { kind: "ANNOUNCEMENT", title: "abc", body: "Long enough text" },
      { kind: "ANNOUNCEMENT", title: "Two\nlines of title", body: "Long enough text" },
      { kind: "ANNOUNCEMENT", title: "x".repeat(121), body: "Long enough text" },
      { kind: "ANNOUNCEMENT", title: "A normal title", body: "short" },
      { kind: "SECURITY", title: "A normal title", body: "Long enough text" },
      { kind: "ANNOUNCEMENT", title: "A normal title" },
      {},
    ]) {
      await expect(vote(b, await request(a, p)), JSON.stringify(p)).rejects.toThrow(/INVALID_INPUT|violates/);
    }
  });
  it("only compliance and super administrators publish or take back", async () => {
    const a = await publish("ANNOUNCEMENT", `News ${randomUUID()}`);
    for (const role of ["SUPPORT", "FINANCE", "TREASURY", "WITHDRAWAL_APPROVER", "AUDITOR", "CONTENT"]) {
      const p = await person(role);
      await expect(request(p, {}), role).rejects.toThrow("FORBIDDEN");
      await expect(run(p, "announcement_retract", a.id, REASON), role).rejects.toThrow("FORBIDDEN");
    }
  });
  it("taken back before delivery, it reaches nobody; records are permanent", async () => {
    const c = await customer();
    const a = await publish("MAINTENANCE", `Old ${randomUUID()}`);
    await expect(run(a.by, "announcement_retract", a.id, "short")).rejects.toThrow("INVALID_INPUT");
    await owner.query("update admin_sessions set reauth_at = now() - interval '6 minutes' where admin_id = $1", [
      a.by.id,
    ]);
    await expect(run(a.by, "announcement_retract", a.id, REASON)).rejects.toThrow("REAUTH_REQUIRED");
    await owner.query("update admin_sessions set reauth_at = now() where admin_id = $1", [a.by.id]);
    await run(a.by, "announcement_retract", a.id, REASON);
    await expect(run(a.by, "announcement_retract", a.id, REASON)).rejects.toThrow("NOT_FOUND");
    await fanout();
    expect(await inApp(c)).not.toContain(a.title);
    for (const set of [
      "title = 'Another title'",
      "body = 'Another body text'",
      "kind = 'ANNOUNCEMENT'",
      "retracted_at = null, retracted_by = null",
      "published_at = now()",
    ]) {
      await expect(owner.query(`update announcements set ${set} where id = $1`, [a.id]), set).rejects.toThrow(
        /permanent/,
      );
    }
    await expect(owner.query("delete from announcements where id = $1", [a.id])).rejects.toThrow(/permanent/);
    const b = await publish("ANNOUNCEMENT", `New ${randomUUID()}`);
    await fanout();
    await expect(owner.query("update announcements set delivered_at = null where id = $1", [b.id])).rejects.toThrow(
      /permanent/,
    );
  });
});

const failed = (c: { id: string }, outcome = "WRONG_PASSWORD", ip = randomUUID(), ago = "0 minutes") =>
  owner.query(
    "insert into login_events(user_id,outcome,ip,user_agent,at) values ($1,$2,$3,'t',clock_timestamp() - $4::interval)",
    [c.id, outcome, ip, ago],
  );
describe("security monitoring", () => {
  const alerts = async (subject: string) =>
    (
      await owner.query(
        "select kind, events, resolved_at is not null as closed from security_alerts where subject = $1 order by created_at",
        [subject],
      )
    ).rows;
  const admins = async (email: string | null, ip: string, n: number, id: string | null = null) => {
    for (let i = 0; i < n; i++)
      await owner.query("insert into admin_login_events(admin_id,outcome,ip) values ($1,'FAILED',$2)", [id, ip]);
    return email;
  };
  beforeEach(() => scan());
  const cases: [string, string, number, string][] = [
    ["PASSWORD_GUESSING", "WRONG_PASSWORD", 5, "Someone tried"],
    ["CODE_GUESSING", "WRONG_CODE", 3, "entered your password correctly"],
  ];
  for (const [kind, outcome, n, text] of cases) {
    it(`${kind}: at the threshold, not below, once, and the customer is told`, async () => {
      const c = await customer();
      for (let i = 0; i < n - 1; i++) await failed(c, outcome);
      await failed(c, outcome, randomUUID(), "16 minutes");
      expect(await scan()).toBe(0);
      await failed(c, outcome);
      expect(await scan()).toBe(1);
      expect(await scan()).toBe(0);
      await failed(c, outcome);
      expect(await scan()).toBe(0);
      expect(await alerts(c.id)).toEqual([{ kind, events: n + 1, closed: false }]);
      expect(await emails(c.email)).toEqual(["Unusual sign-in attempts"]);
      expect(
        (
          await one("select body from user_notifications where user_id = $1 and subject = 'Unusual sign-in attempts'", [
            c.id,
          ])
        ).body,
      ).toContain(text);
    });
  }
  it("a sign-in after many failures", async () => {
    const [c, ordinary, late] = [await customer(), await customer(), await customer()];
    for (let i = 0; i < 4; i++) await failed(ordinary, i % 2 ? "WRONG_CODE" : "WRONG_PASSWORD");
    await failed(ordinary, "SUCCESS");
    for (let i = 0; i < 5; i++) await failed(late, "WRONG_PASSWORD", randomUUID(), "31 minutes");
    await failed(late, "SUCCESS", randomUUID(), "1 minute");
    for (let i = 0; i < 5; i++) await failed(c, i % 2 ? "WRONG_CODE" : "WRONG_PASSWORD", randomUUID(), "1 minute");
    await failed(c, "SUCCESS");
    await scan();
    expect((await alerts(c.id)).map((a) => a.kind)).toEqual(["GUESSING_THEN_SIGN_IN"]);
    expect(await alerts(ordinary.id)).toEqual([]);
    expect(await alerts(late.id)).toEqual([]);
    expect(await emails(c.email)).toEqual(["Unusual sign-in attempts"]);
  });
  it("a sign-in before the failures is not suspicious", async () => {
    const c = await customer();
    await failed(c, "SUCCESS", randomUUID(), "2 minutes");
    for (let i = 0; i < 5; i++) await failed(c, i < 3 ? "WRONG_PASSWORD" : "WRONG_CODE", randomUUID(), "1 minute");
    await scan();
    expect(await alerts(c.id)).toEqual([]);
  });
  it("one address trying many customers", async () => {
    const ip = randomUUID();
    const four = [];
    for (let i = 0; i < 4; i++) four.push(await customer());
    for (const c of [...four, ...four]) await failed(c, "WRONG_PASSWORD", ip);
    await scan();
    expect(await alerts(ip)).toEqual([]);
    await failed(await customer(), "WRONG_PASSWORD", ip);
    await scan();
    expect(await alerts(ip)).toEqual([{ kind: "ACCOUNT_SWEEP", events: 5, closed: false }]);
  });
  it("administrator sign-in: one person, or one address", async () => {
    const p = await person("FINANCE");
    await admins(p.email, randomUUID(), 2, p.id);
    await scan();
    expect(await alerts(p.id)).toEqual([]);
    await admins(p.email, randomUUID(), 1, p.id);
    const ip = randomUUID();
    await admins(null, ip, 9);
    await scan();
    expect(await alerts(p.id)).toEqual([{ kind: "ADMIN_GUESSING", events: 3, closed: false }]);
    expect(await alerts(ip)).toEqual([]);
    await admins(null, ip, 1);
    await scan();
    expect(await alerts(ip)).toEqual([{ kind: "ADMIN_SWEEP", events: 10, closed: false }]);
  });
  it("an administrator who is refused again and again", async () => {
    const p = await person("SUPPORT");
    const deny = () => admin.query("select admin_log_denied($1,'user_suspend','FORBIDDEN')", [p.token]);
    for (let i = 0; i < 4; i++) await deny();
    for (let i = 0; i < 6; i++) await owner.query("select audit_write('ADMIN',$1,'ordinary.action',null,'{}')", [p.id]);
    await scan();
    expect(await alerts(p.id)).toEqual([]);
    await deny();
    await scan();
    expect(await alerts(p.id)).toEqual([{ kind: "ADMIN_DENIED", events: 5, closed: false }]);
  });
  it("in parallel raises and tells once", async () => {
    const boss = await person("SUPER_ADMIN");
    const c = await customer();
    for (let i = 0; i < 5; i++) await failed(c);
    const n = await Promise.all([scan(), scan(), scan(), scan()]);
    expect(n.reduce((a, b) => a + b)).toBe(1);
    expect(await emails(boss.email)).toEqual(["Suspicious activity detected"]);
    expect(await emails(c.email)).toEqual(["Unusual sign-in attempts"]);
  });
  it("tells exactly the people who may read alerts", async () => {
    const people = await Promise.all(
      ["SUPER_ADMIN", "COMPLIANCE", "AUDITOR", "SUPPORT", "FINANCE", "TREASURY", "WITHDRAWAL_APPROVER", "CONTENT"].map(
        person,
      ),
    );
    const gone = await person("COMPLIANCE");
    await owner.query("update admin_users set status = 'DISABLED' where id = $1", [gone.id]);
    const c = await customer();
    for (let i = 0; i < 5; i++) await failed(c);
    await scan();
    expect(await Promise.all(people.map(async (p) => (await emails(p.email)).length))).toEqual([
      1, 1, 1, 0, 0, 0, 0, 0,
    ]);
    expect(await emails(gone.email)).toEqual([]);
  });
  it("closing needs a note and fresh 2FA; only what happens afterwards raises a new alert", async () => {
    const p = await person("COMPLIANCE");
    const c = await customer();
    for (let i = 0; i < 5; i++) await failed(c);
    await scan();
    const { id } = await one("select id from security_alerts where subject = $1", [c.id]);
    await expect(run(p, "security_alert_resolve", id, "short")).rejects.toThrow("INVALID_INPUT");
    await expect(run(p, "security_alert_resolve", id, null)).rejects.toThrow("INVALID_INPUT");
    for (const role of ["AUDITOR", "SUPPORT", "FINANCE"]) {
      await expect(run(await person(role), "security_alert_resolve", id, REASON), role).rejects.toThrow("FORBIDDEN");
    }
    await owner.query("update admin_sessions set reauth_at = now() - interval '6 minutes' where admin_id = $1", [p.id]);
    await expect(run(p, "security_alert_resolve", id, REASON)).rejects.toThrow("REAUTH_REQUIRED");
    await owner.query("update admin_sessions set reauth_at = now() where admin_id = $1", [p.id]);
    await run(p, "security_alert_resolve", id, REASON);
    await expect(run(p, "security_alert_resolve", id, REASON)).rejects.toThrow("NOT_FOUND");
    await scan();
    expect(await alerts(c.id)).toHaveLength(1);
    await failed(c);
    await scan();
    expect((await alerts(c.id)).map((a) => a.closed)).toEqual([true, false]);
    for (const set of ["note = 'Another note here'", "resolved_at = now()", "events = 1"]) {
      await expect(owner.query(`update security_alerts set ${set} where id = $1`, [id]), set).rejects.toThrow(
        /permanent/,
      );
    }
    await expect(owner.query("delete from security_alerts where id = $1", [id])).rejects.toThrow(/permanent/);
    await expect(
      owner.query("update security_alerts set kind = 'ADMIN_DENIED' where subject = $1 and resolved_at is null", [
        c.id,
      ]),
    ).rejects.toThrow(/permanent/);
  });
  it("nobody closes an alert about themselves", async () => {
    const p = await person("SUPER_ADMIN");
    await admins(null, randomUUID(), 3, p.id);
    await scan();
    const { id } = await one("select id from security_alerts where subject = $1", [p.id]);
    await expect(run(p, "security_alert_resolve", id, REASON)).rejects.toThrow("SELF_APPROVAL");
    await run(await person("COMPLIANCE"), "security_alert_resolve", id, REASON);
  });
});

describe("services", () => {
  const job = (name: string, failures: number) =>
    worker.query(
      "insert into worker_jobs(name,last_error,failures) values ($1,'boom',$2) on conflict (name) do update set failures = excluded.failures",
      [name, failures],
    );
  const about = async (email: string, name: string) =>
    (
      await owner.query(
        "select subject from email_outbox where recipient = $1 and body like '%' || $2 || '%' order by created_at",
        [email, name],
      )
    ).rows.map((r) => r.subject);
  it("a failing job is reported once when it breaks and once when it works again", async () => {
    const boss = await person("SUPER_ADMIN");
    const other = await person("FINANCE");
    const name = randomUUID();
    await job(name, 2);
    await check();
    expect(await about(boss.email, name)).toEqual([]);
    await job(name, 3);
    await Promise.all([check(), check()]);
    await check();
    expect(await about(boss.email, name)).toEqual(["URGENT: service problem"]);
    await job(name, 0);
    await check();
    await check();
    expect(await about(boss.email, name)).toEqual(["URGENT: service problem", "Services are working again"]);
    await job(name, 3);
    await check();
    expect(await about(boss.email, name)).toHaveLength(3);
    expect(await about(other.email, name)).toEqual([]);
    await job(name, 0);
    await check();
  });
  for (const source of ["cp_worker", "cp_verifier"]) {
    it(`a silent blockchain observer is reported: ${source}`, async () => {
      const boss = await person("SUPER_ADMIN");
      const { network } = await pairOf();
      const { code } = await one("select code from networks where id = $1", [network]);
      const silent = (ago: string) =>
        owner.query(
          "insert into chain_cursors(source,network_id,host,height,tip,updated_at) values ($1,$2,'h',1,1,now() - $3::interval) on conflict (source,network_id) do update set updated_at = excluded.updated_at",
          [source, network, ago],
        );
      await silent("9 minutes");
      await check();
      expect(await about(boss.email, code)).toEqual([]);
      await silent("11 minutes");
      await check();
      expect(await about(boss.email, code)).toEqual(["URGENT: service problem"]);
      await owner.query("update networks set active = false where id = $1", [network]);
      await check();
      expect(await about(boss.email, code)).toHaveLength(2);
    });
  }
  it("jobs that fail in order to report something are not reported twice", async () => {
    const boss = await person("SUPER_ADMIN");
    for (const n of ["overdue-reviews", "withdrawal-monitor"]) await job(n, 9);
    await check();
    expect(await about(boss.email, "Background job")).toEqual([]);
    for (const n of ["overdue-reviews", "withdrawal-monitor"]) await job(n, 0);
  });
});

it("each role can do only its part", async () => {
  const deny = async (pool: pg.Pool, sql: string) => expect(pool.query(sql), sql).rejects.toThrow(/permission denied/);
  const WORKER = ["select notifications_fanout()", "select security_scan()", "select services_check()"];
  const CUSTOMER = [
    "select notification_read('x',null)",
    "select notification_preference('x','DEPOSIT',true)",
    "select withdrawals_lock_self('x',24)",
  ];
  const ADMIN = [
    "select security_alert_resolve('x',gen_random_uuid(),'x')",
    "select announcement_retract('x',gen_random_uuid(),'x')",
  ];
  const NOBODY = [
    "select mail_user(gen_random_uuid(),'x','x')",
    "insert into user_notifications(user_id,category,subject,body) values (gen_random_uuid(),'ACCOUNT','x','x')",
    "update user_notifications set read_at = now()",
    "insert into announcements(kind,title,body,request_id) values ('ANNOUNCEMENT','title','body body body',gen_random_uuid())",
    "update security_alerts set resolved_at = now()",
    "update notification_topics set optional = true",
    "update user_notification_preferences set email = false",
    "insert into service_incidents(name,detail) values ('x','x')",
  ];
  const allowed: [pg.Pool, string[]][] = [
    [web, CUSTOMER],
    [admin, ADMIN],
    [worker, WORKER],
    [verifier, []],
    [signer, []],
  ];
  for (const [pool, may] of allowed) {
    for (const sql of [...WORKER, ...CUSTOMER, ...ADMIN, ...NOBODY]) if (!may.includes(sql)) await deny(pool, sql);
  }
  for (const pool of [admin, worker, verifier, signer]) await deny(pool, "select * from user_notifications");
  for (const pool of [web, verifier, signer]) await deny(pool, "select * from security_alerts");
  await deny(web, "select title from announcements");
  await deny(admin, "select * from email_outbox");
});

it("leaves the ledger and audit chains intact", async () => {
  expect(await verify(worker)).toEqual([]);
});
