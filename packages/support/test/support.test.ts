import { randomBytes, randomUUID } from "node:crypto";
import { hashToken } from "@platform/auth/crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { DRAFTS } from "../src/drafts.ts";
import {
  article,
  articles,
  blocks,
  closeTicket,
  myTicket,
  myTickets,
  openTicket,
  replyTicket,
  SupportError,
} from "../src/index.ts";

const urls = inject("urls");
const owner = new pg.Pool({ connectionString: urls.migrate });
const web = new pg.Pool({ connectionString: urls.web });
const worker = new pg.Pool({ connectionString: urls.worker });
const admin = new pg.Pool({ connectionString: urls.admin });
const superuser = new pg.Pool({ connectionString: urls.superuser });
const COUNTRIES = ["AT", "DE", "GB"];
beforeAll(() =>
  owner.query(
    "update jurisdictions set registration_enabled = true, legal_evidence = 'TEST ONLY evidence' where code = any($1)",
    [COUNTRIES],
  ),
);
afterAll(async () => {
  await owner.query("update jurisdictions set registration_enabled = false where code = any($1)", [COUNTRIES]);
  await Promise.all([owner, web, worker, admin, superuser].map((p) => p.end()));
});
const one = async (text: string, params: unknown[] = []) => (await owner.query(text, params)).rows[0];
const REASON = "Reason for this test";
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
const code = (p: Promise<unknown>) =>
  p.then(
    () => "OK",
    (e) => (e instanceof SupportError ? e.code : String(e.message).split(":")[0]),
  );

interface Staff {
  id: string;
  token: Buffer;
  email: string;
}
async function person(role: string): Promise<Staff> {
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
const run = async (a: Staff, fn: string, ...args: unknown[]) =>
  (await admin.query(`select ${fn}(${["$1", ...args.map((_, i) => `$${i + 2}`)].join(",")}) v`, [a.token, ...args]))
    .rows[0].v;
const stale = (a: Staff) =>
  owner.query("update admin_sessions set reauth_at = now() - interval '6 minutes' where admin_id = $1", [a.id]);

interface Customer {
  id: string;
  email: string;
  session: string;
}
async function customer(country = "AT"): Promise<Customer> {
  const email = `${randomUUID()}@t.invalid`;
  const { id } = await one("insert into users(email,email_verified_at) values ($1,now()) returning id", [email]);
  await owner.query("insert into user_profiles values ($1,'A','B','1990-01-01','+442079460018',$2,'UTC')", [
    id,
    country,
  ]);
  await owner.query("insert into user_credentials(user_id,password_hash) values ($1,'x')", [id]);
  const d = await one(
    "insert into devices(user_id,token_hash,user_agent,first_seen_at,last_seen_at) values ($1,$2,'t',now(),now()) returning id",
    [id, randomBytes(32)],
  );
  const session = randomUUID();
  await owner.query(
    "insert into user_sessions(user_id,device_id,token_hash,ip,created_at,last_seen_at,reauth_at,expires_at) values ($1,$2,$3,'t',now(),now(),now(),now() + interval '12 hours')",
    [id, d.id, hashToken(session)],
  );
  return { id, email, session };
}
const open = (c: Customer, subject = "My deposit has not arrived", body = "I sent it two hours ago.") =>
  openTicket(web, c.session, { category: "DEPOSIT", subject, body });
const audit = async (target: string) =>
  (await owner.query("select action from audit_logs where target = $1 order by seq", [target])).rows.map(
    (r) => r.action,
  );
const inbox = async (c: Customer) =>
  (await owner.query("select subject, body from email_outbox where recipient = $1 order by created_at", [c.email]))
    .rows;

describe("tickets", () => {
  it("a customer sees only their own tickets, and nobody else can tell they exist", async () => {
    const [c, other] = [await customer(), await customer()];
    const id = await open(c);
    expect((await myTickets(web, c.session)).map((t) => t.id)).toEqual([id]);
    expect(await myTickets(web, other.session)).toEqual([]);
    const mine = await myTicket(web, c.session, id);
    expect(mine?.ticket).toMatchObject({ subject: "My deposit has not arrived", status: "OPEN", can_reply: true });
    expect(mine?.messages).toEqual([
      { id: expect.any(String), at: expect.any(Date), fromSupport: false, body: "I sent it two hours ago." },
    ]);
    expect(await myTicket(web, other.session, id)).toBeNull();
    expect(await myTicket(web, c.session, "not-a-uuid")).toBeNull();
    expect(await myTicket(web, c.session, randomUUID())).toBeNull();
    expect(await code(replyTicket(web, other.session, id, "Let me in"))).toBe("NOT_FOUND");
    expect(await code(closeTicket(web, other.session, id))).toBe("NOT_FOUND");
    expect(await code(web.query("select * from ticket_messages($1,$2)", [hashToken(other.session), id]))).toBe(
      "NOT_FOUND",
    );
    expect(await code(myTickets(web, "not a session"))).toBe("UNAUTHENTICATED");
    expect(await code(open({ ...c, session: "not a session" }))).toBe("UNAUTHENTICATED");
    expect(await audit(id)).toEqual(["ticket.opened"]);
  });
  it("the customer site cannot read the tables, only its own tickets through the functions", async () => {
    for (const table of ["support_tickets", "support_messages", "articles"]) {
      expect(await code(web.query(`select * from ${table} limit 1`)), table).toMatch(/permission denied/);
    }
    for (const fn of ["ticket_take($1,$2)", "ticket_answer($1,$2,'x',false)", "ticket_set_status($1,$2,'OPEN')"]) {
      expect(await code(web.query(`select ${fn}`, [randomBytes(32), randomUUID()])), fn).toMatch(/permission denied/);
    }
    expect(await code(web.query("select support_housekeeping()"))).toMatch(/permission denied/);
  });
  it("checks what is written", async () => {
    const c = await customer();
    for (const input of [
      { category: "MONEY", subject: "A fine subject", body: "Fine" },
      { category: "OTHER", subject: "abc", body: "Fine" },
      { category: "OTHER", subject: "x".repeat(121), body: "Fine" },
      { category: "OTHER", subject: "Two\nlines", body: "Fine" },
      { category: "OTHER", subject: "A fine subject", body: " " },
      { category: "OTHER", subject: "A fine subject", body: "x".repeat(5001) },
      { category: "OTHER", subject: "A fine subject", body: "bell\u0007" },
    ]) {
      expect(await code(openTicket(web, c.session, input)), JSON.stringify(input)).toBe("INVALID_INPUT");
    }
    // The customer is told which field to fix.
    const field = (input: { category: string; subject: string; body: string }) =>
      openTicket(web, c.session, input).then(
        () => "OK",
        (e) => (e as SupportError).field,
      );
    expect(await field({ category: "MONEY", subject: "A fine subject", body: "Fine" })).toBe("category");
    expect(await field({ category: "OTHER", subject: "abc", body: "Fine" })).toBe("subject");
    expect(await field({ category: "OTHER", subject: "Tab\there", body: "Fine" })).toBe("subject");
    expect(await field({ category: "OTHER", subject: "A fine subject", body: " " })).toBe("message");
    // The database checks too, whatever calls it.
    for (const args of [
      ["MONEY", "A fine subject", "Fine"],
      ["OTHER", "abc", "Fine"],
      ["OTHER", "A fine subject", null],
      ["OTHER", "Line\tbreak", "Fine"],
    ]) {
      expect(await code(web.query("select ticket_open($1,$2,$3,$4)", [hashToken(c.session), ...args]))).toMatch(
        /violates|null value/,
      );
    }
    const id = await openTicket(web, c.session, {
      category: "OTHER",
      subject: "  Padded subject  ",
      body: "Line one\r\nLine two  ",
    });
    expect((await myTicket(web, c.session, id))?.messages[0]?.body).toBe("Line one\nLine two");
    expect((await myTicket(web, c.session, id))?.ticket.subject).toBe("Padded subject");
  });
  it("limits open tickets and messages, even when sent at once", async () => {
    const c = await customer();
    const results = await Promise.all(Array.from({ length: 8 }, (_, i) => code(open(c, `Question number ${i}`))));
    expect(results.filter((r) => r === "OK")).toHaveLength(5);
    expect(results.filter((r) => r === "TOO_MANY_TICKETS")).toHaveLength(3);
    const [first] = await myTickets(web, c.session);
    await closeTicket(web, c.session, first?.id ?? "");
    await open(c, "One more question");
    expect(await code(open(c, "And another one"))).toBe("TOO_MANY_TICKETS");

    const d = await customer();
    const id = await open(d);
    // Staff replies do not count towards the customer's limit.
    const desk = await person("SUPPORT");
    for (let i = 0; i < 5; i++) await run(desk, "ticket_answer", id, `Answer ${i}`, i % 2 === 0);
    for (let i = 0; i < 19; i++) await replyTicket(web, d.session, id, `More detail ${i}`);
    expect(await code(replyTicket(web, d.session, id, "Too many"))).toBe("TOO_MANY_TICKETS");

    const e = await customer();
    for (let i = 0; i < 10; i++) {
      await open(e, `Daily question ${i}`);
      const [t] = await myTickets(web, e.session);
      await closeTicket(web, e.session, t?.id ?? "");
    }
    expect(await code(open(e, "Eleventh today"))).toBe("TOO_MANY_TICKETS");
  });
  it("a closed ticket can be reopened by replying for 30 days, then not", async () => {
    const c = await customer();
    const id = await open(c);
    await closeTicket(web, c.session, id);
    expect(await code(closeTicket(web, c.session, id))).toBe("NOT_FOUND");
    await replyTicket(web, c.session, id, "Still not there");
    expect((await myTicket(web, c.session, id))?.ticket.status).toBe("OPEN");
    await closeTicket(web, c.session, id);
    await raw("update support_tickets set closed_at = now() - interval '31 days' where id = $1", [id]);
    expect((await myTicket(web, c.session, id))?.ticket.can_reply).toBe(false);
    expect(await code(replyTicket(web, c.session, id, "Hello?"))).toBe("TICKET_CLOSED");
    expect(await audit(id)).toEqual(["ticket.opened", "ticket.closed", "ticket.replied", "ticket.closed"]);
  });
  it("support answers; notes stay internal; staff are never named; the email carries no reply", async () => {
    const c = await customer();
    const id = await open(c);
    const s = await person("SUPPORT");
    await run(s, "ticket_take", id);
    await run(s, "ticket_answer", id, "Internal: check the chain explorer.", true);
    expect((await myTicket(web, c.session, id))?.messages).toHaveLength(1);
    expect((await myTicket(web, c.session, id))?.ticket.status).toBe("OPEN");
    expect(await inbox(c)).toEqual([]);
    await run(s, "ticket_answer", id, "It is waiting for one more confirmation.", false);
    const t = await myTicket(web, c.session, id);
    expect(t?.ticket.status).toBe("ANSWERED");
    expect(t?.messages.map((m) => [m.fromSupport, m.body])).toEqual([
      [false, "I sent it two hours ago."],
      [true, "It is waiting for one more confirmation."],
    ]);
    expect(JSON.stringify(t)).not.toContain(s.email);
    const [mail] = await inbox(c);
    expect(mail.subject).toBe("Support replied to your request");
    expect(mail.body).not.toContain("confirmation.");
    expect(mail.body).toContain("never ask for your password");
    const n = await one("select category from user_notifications where user_id = $1 and subject = $2", [
      c.id,
      mail.subject,
    ]);
    expect(n.category).toBe("ACCOUNT");
    expect(await one("select assigned_to from support_tickets where id = $1", [id])).toEqual({ assigned_to: s.id });
    await replyTicket(web, c.session, id, "Thank you");
    expect((await myTicket(web, c.session, id))?.ticket.status).toBe("OPEN");
    await run(s, "ticket_set_status", id, "CLOSED");
    expect(await code(run(s, "ticket_set_status", id, "CLOSED"))).toBe("NOT_FOUND");
    await run(s, "ticket_set_status", id, "OPEN");
    expect(await code(run(s, "ticket_set_status", id, "ANSWERED"))).toBe("INVALID_INPUT");
    expect(await audit(id)).toEqual([
      "ticket.opened",
      "ticket.taken",
      "ticket.noted",
      "ticket.answered",
      "ticket.replied",
      "ticket.closed",
      "ticket.reopened",
    ]);
  });
  it("what the customer sees needs fresh 2FA; taking a ticket and internal notes do not", async () => {
    const c = await customer();
    const id = await open(c);
    const s = await person("SUPPORT");
    await stale(s);
    await run(s, "ticket_take", id);
    await run(s, "ticket_answer", id, "A note", true);
    expect(await code(run(s, "ticket_answer", id, "A reply", false))).toBe("REAUTH_REQUIRED");
    expect(await code(run(s, "ticket_set_status", id, "CLOSED"))).toBe("REAUTH_REQUIRED");
    // Not saying whether it is internal counts as visible to the customer.
    expect(await code(run(s, "ticket_answer", id, "A reply", null))).toBe("REAUTH_REQUIRED");
    expect(await code(run(s, "ticket_answer", randomUUID(), "A note", true))).toBe("NOT_FOUND");
    await owner.query("update admin_sessions set reauth_at = now() where admin_id = $1", [s.id]);
    expect(await code(run(s, "ticket_answer", id, "A reply", null))).toBe("INVALID_INPUT");
  });
  it("only support and super administrators answer; compliance may read", async () => {
    const c = await customer();
    const id = await open(c);
    for (const role of ["COMPLIANCE", "FINANCE", "TREASURY", "WITHDRAWAL_APPROVER", "AUDITOR", "CONTENT"]) {
      const p = await person(role);
      for (const call of [
        () => run(p, "ticket_take", id),
        () => run(p, "ticket_answer", id, "A note", true),
        () => run(p, "ticket_set_status", id, "CLOSED"),
      ]) {
        expect(await code(call()), role).toBe("FORBIDDEN");
      }
    }
    await run(await person("SUPER_ADMIN"), "ticket_answer", id, "A note", true);
    const readers = (
      await owner.query("select role from admin_role_permissions where permission = 'support.read' order by 1")
    ).rows.map((r) => r.role);
    expect(readers).toEqual(["COMPLIANCE", "SUPER_ADMIN", "SUPPORT"]);
  });
  it("nothing that was said can be changed or removed", async () => {
    const c = await customer();
    const id = await open(c);
    for (const sql of [
      "update support_messages set body = 'changed' where ticket_id = $1",
      "delete from support_messages where ticket_id = $1",
      "update support_tickets set subject = 'Another subject' where id = $1",
      "update support_tickets set user_id = gen_random_uuid() where id = $1",
      "update support_tickets set category = 'OTHER' where id = $1",
      "update support_tickets set created_at = now() where id = $1",
      "delete from support_tickets where id = $1",
    ]) {
      expect(await code(owner.query(sql, [id])), sql).toMatch(/append-only|permanent/);
    }
    for (const t of ["support_messages", "support_tickets"]) {
      expect(await code(owner.query(`truncate ${t} cascade`)), t).toMatch(/append-only|permanent/);
    }
    expect(await code(admin.query("update support_tickets set status = 'CLOSED'"))).toMatch(/permission denied/);
  });
  it("answered tickets with no reply for 14 days close themselves, once", async () => {
    const c = await customer();
    const [quiet, recent, waiting] = [
      await open(c, "Quiet question"),
      await open(c, "Recent question"),
      await open(c, "Waiting question"),
    ];
    // Only answered requests close: one still waiting for support never does, however old.
    await raw("update support_tickets set updated_at = now() - interval '30 days' where id = $1", [waiting]);
    const s = await person("SUPPORT");
    for (const id of [quiet, recent]) await run(s, "ticket_answer", id, "Here is the answer.", false);
    await raw("update support_tickets set updated_at = now() - interval '15 days' where id = $1", [quiet]);
    await Promise.all([worker.query("select support_housekeeping()"), worker.query("select support_housekeeping()")]);
    await worker.query("select support_housekeeping()");
    expect((await myTicket(web, c.session, quiet))?.ticket.status).toBe("CLOSED");
    expect((await myTicket(web, c.session, recent))?.ticket.status).toBe("ANSWERED");
    expect((await myTicket(web, c.session, waiting))?.ticket.status).toBe("OPEN");
    expect((await inbox(c)).filter((m) => m.subject === "Your support request was closed")).toHaveLength(1);
    await replyTicket(web, c.session, quiet, "Actually, one more thing");
    expect((await myTicket(web, c.session, quiet))?.ticket.status).toBe("OPEN");
  });
});

describe("articles", () => {
  const request = (a: Staff, payload: object) =>
    run(a, "approval_request", "ARTICLE_PUBLISH", JSON.stringify(payload), REASON);
  const vote = (a: Staff, id: string) => run(a, "approval_vote", id, true, "");
  const slug = () => `test-${randomBytes(4).toString("hex")}`;
  const draft = (over: object = {}) => ({
    section: "ACADEMY",
    topic: "BITCOIN",
    slug: slug(),
    title: "A test article",
    summary: "A summary for this test.",
    body: "## Heading\n\nA paragraph of text that is long enough to be accepted here.\n\n- one\n- two",
    ...over,
  });
  const publish = async (payload: object) => {
    const [a, b] = [await person("CONTENT"), await person("COMPLIANCE")];
    const id = await request(a, payload);
    expect(await code(vote(a, id))).toBe("SELF_APPROVAL");
    expect(await one("select count(*)::int n from articles where request_id = $1", [id])).toEqual({ n: 0 });
    await vote(b, id);
    return { ...(await one("select * from articles where request_id = $1", [id])), by: a };
  };

  it("are published by two people, and a new version replaces the old", async () => {
    const d = draft();
    const v1 = await publish(d);
    expect(await article(web, "ACADEMY", d.slug)).toMatchObject({ id: v1.id, title: "A test article" });
    expect(await article(web, "HELP", d.slug)).toBeNull();
    const v2 = await publish({ ...d, title: "A better title" });
    expect(await article(web, "ACADEMY", d.slug)).toMatchObject({ id: v2.id, title: "A better title" });
    expect((await articles(web, "ACADEMY")).filter((a) => a.slug === d.slug)).toHaveLength(1);
    expect((await one("select superseded_at from articles where id = $1", [v1.id])).superseded_at).toEqual(
      v2.published_at,
    );
  });
  it("can be taken back by one person, with a reason and fresh 2FA", async () => {
    const a = await publish(draft());
    for (const role of ["SUPPORT", "FINANCE", "TREASURY", "WITHDRAWAL_APPROVER", "AUDITOR"]) {
      const p = await person(role);
      expect(await code(request(p, draft())), role).toBe("FORBIDDEN");
      expect(await code(run(p, "article_retract", a.id, REASON)), role).toBe("FORBIDDEN");
    }
    expect(await code(run(a.by, "article_retract", a.id, "short"))).toBe("INVALID_INPUT");
    await stale(a.by);
    expect(await code(run(a.by, "article_retract", a.id, REASON))).toBe("REAUTH_REQUIRED");
    await owner.query("update admin_sessions set reauth_at = now() where admin_id = $1", [a.by.id]);
    await run(a.by, "article_retract", a.id, REASON);
    expect(await code(run(a.by, "article_retract", a.id, REASON))).toBe("NOT_FOUND");
    expect(await article(web, "ACADEMY", a.slug)).toBeNull();
    expect(await audit(a.id)).toEqual(["article.retracted"]);
    // Published again later, as a new version.
    await publish({ ...draft(), slug: a.slug });
    expect(await article(web, "ACADEMY", a.slug)).not.toBeNull();
  });
  it("are checked when approved", async () => {
    const [a, b] = [await person("CONTENT"), await person("SUPER_ADMIN")];
    for (const p of [
      draft({ section: "BLOG" }),
      draft({ topic: "DEPOSITS" }),
      draft({ section: "HELP", topic: "BITCOIN" }),
      draft({ slug: "Not A Slug" }),
      draft({ slug: "x".repeat(81) }),
      draft({ title: "abc" }),
      draft({ title: "Two\nlines" }),
      draft({ summary: "short" }),
      draft({ body: "too short" }),
      draft({ locale: "eng" }),
      draft({ title: undefined }),
      {},
    ]) {
      expect(await code(vote(b, await request(a, p))), JSON.stringify(p)).toMatch(/INVALID_INPUT|violates|null value/);
    }
  });
  it("cannot be changed or removed once published", async () => {
    const a = await publish(draft());
    for (const set of [
      "title = 'Another title'",
      "body = repeat('x', 60)",
      "published_at = now()",
      "retracted_at = null, retracted_by = null, superseded_at = null, slug = 'other'",
    ]) {
      expect(await code(owner.query(`update articles set ${set} where id = $1`, [a.id])), set).toMatch(/permanent/);
    }
    expect(await code(owner.query("delete from articles where id = $1", [a.id]))).toMatch(/permanent/);
    await raw("update articles set superseded_at = now() where id = $1", [a.id]);
    expect(await code(owner.query("update articles set superseded_at = null where id = $1", [a.id]))).toMatch(
      /permanent/,
    );
  });
  it("search, filter by topic, and never match by wildcard", async () => {
    const word = `zq${randomBytes(4).toString("hex")}`;
    const a = await publish(draft({ topic: "RISK", summary: `About ${word} for searching.` }));
    expect((await articles(web, "ACADEMY", { q: word })).map((x) => x.id)).toEqual([a.id]);
    expect((await articles(web, "ACADEMY", { q: word.toUpperCase(), topic: "RISK" })).map((x) => x.id)).toEqual([a.id]);
    expect(await articles(web, "ACADEMY", { q: word, topic: "BITCOIN" })).toEqual([]);
    expect(await articles(web, "HELP", { q: word })).toEqual([]);
    expect(await articles(web, "ACADEMY", { q: "%" })).toEqual([]);
    expect(await articles(web, "ACADEMY", { q: "_" })).toEqual([]);
    // An unknown topic is ignored, not an error.
    expect((await articles(web, "ACADEMY", { q: word, topic: "NOPE" })).map((x) => x.id)).toEqual([a.id]);
    expect(await article(web, "ACADEMY", "../etc")).toBeNull();
  });
  it("every draft offered to administrators can be published", async () => {
    const seen = new Set<string>();
    for (const d of DRAFTS) {
      expect(seen.has(`${d.section}/${d.slug}`), d.slug).toBe(false);
      seen.add(`${d.section}/${d.slug}`);
      const id = await request(await person("CONTENT"), { ...d, slug: `${d.slug}-${randomBytes(3).toString("hex")}` });
      await vote(await person("COMPLIANCE"), id);
      expect(await one("select count(*)::int n from articles where request_id = $1", [id]), d.slug).toEqual({ n: 1 });
      expect(blocks(d.body).length, d.slug).toBeGreaterThan(0);
      expect(d.body, d.slug).not.toMatch(/https?:|<|guaranteed (return|profit|income)/i);
    }
  });
});

describe("article text", () => {
  it("becomes headings, paragraphs and lists, and nothing else", () => {
    expect(blocks("## Title\nfirst line\nsecond line\n\n- a\n- b\nafter\n\n<script>x</script>")).toEqual([
      { kind: "heading", text: "Title" },
      { kind: "paragraph", text: "first line second line" },
      { kind: "list", items: ["a", "b"] },
      { kind: "paragraph", text: "after" },
      { kind: "paragraph", text: "<script>x</script>" },
    ]);
    expect(blocks("text\n- item\r\n## H")).toEqual([
      { kind: "paragraph", text: "text" },
      { kind: "list", items: ["item"] },
      { kind: "heading", text: "H" },
    ]);
    expect(blocks("   \n\n")).toEqual([]);
    expect(blocks("##not a heading\n-not an item")).toEqual([
      { kind: "paragraph", text: "##not a heading -not an item" },
    ]);
  });
});

describe("announcements for chosen countries", () => {
  const publish = async (countries: unknown) => {
    const [a, b] = [await person("COMPLIANCE"), await person("SUPER_ADMIN")];
    const title = `News ${randomUUID()}`;
    const id = await run(
      a,
      "approval_request",
      "ANNOUNCEMENT",
      JSON.stringify({ kind: "MAINTENANCE", title, body: "The full text of it.", countries }),
      REASON,
    );
    await run(b, "approval_vote", id, true, "");
    return { title, row: await one("select * from announcements where request_id = $1", [id]) };
  };
  const got = async (c: Customer, title: string) =>
    (await owner.query("select 1 from user_notifications where user_id = $1 and subject = $2", [c.id, title])).rowCount;

  it("reach only customers living there", async () => {
    const [at, de, gb] = [await customer("AT"), await customer("DE"), await customer("GB")];
    const { title, row } = await publish(["DE", "AT", "AT"]);
    expect(row.countries).toEqual(["AT", "DE"]);
    await worker.query("select notifications_fanout()");
    expect([await got(at, title), await got(de, title), await got(gb, title)]).toEqual([1, 1, 0]);
    expect((await inbox(gb)).map((m) => m.subject)).not.toContain(title);
    expect((await inbox(de)).map((m) => m.subject)).toContain(title);
  });
  it("reach everyone when no country is chosen", async () => {
    const gb = await customer("GB");
    for (const countries of [[], null]) {
      const { title, row } = await publish(countries);
      expect(row.countries).toBeNull();
      await worker.query("select notifications_fanout()");
      expect(await got(gb, title)).toBe(1);
    }
  });
  it("refuse a country that does not exist", async () => {
    for (const countries of [["XX"], ["at"], "AT", [1], [null]]) {
      expect(await code(publish(countries)), JSON.stringify(countries)).toBe("INVALID_INPUT");
    }
  });
});
