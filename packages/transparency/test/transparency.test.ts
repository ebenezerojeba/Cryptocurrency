import { createHash, randomBytes, randomUUID } from "node:crypto";
import { createAdmin } from "@platform/admin";
import { hashToken } from "@platform/auth/crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import {
  checkReports,
  custody,
  type Fetch,
  fingerprint,
  incidents,
  isPrivateAddress,
  levels,
  loyaltyStatus,
  MAX_DOCUMENT,
  publicReports,
} from "../src/index.ts";

const urls = inject("urls");
const owner = new pg.Pool({ connectionString: urls.migrate });
const web = new pg.Pool({ connectionString: urls.web });
const worker = new pg.Pool({ connectionString: urls.worker });
const admin = new pg.Pool({ connectionString: urls.admin });
const superuser = new pg.Pool({ connectionString: urls.superuser });
const one = async (text: string, params: unknown[] = []) => (await owner.query(text, params)).rows[0];
const REASON = "Reason for this test";
const COUNTRIES = ["AT"];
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
    (e) => String(e.message).split(":")[0],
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
/** Requested by one person and approved by another. */
async function approved(kind: string, payload: object): Promise<string> {
  const [a, b] = [await person("COMPLIANCE"), await person("SUPER_ADMIN")];
  const id = await run(a, "approval_request", kind, JSON.stringify(payload), REASON);
  expect(await code(run(a, "approval_vote", id, true, ""))).toBe("SELF_APPROVAL");
  await run(b, "approval_vote", id, true, "");
  return id;
}

// ---------- documents ----------

const document = Buffer.from(`Independent report ${randomUUID()}`);
const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");
const serve =
  (body: Buffer | null, status = 200, headers: Record<string, string> = {}): Fetch =>
  async () =>
    new Response(body ? new Uint8Array(body) : null, { status, headers });
const publicDns = async () => ["93.184.216.34"];
const report = (over: object = {}) => ({
  kind: "PROOF_OF_RESERVES",
  title: `Reserves report ${randomBytes(3).toString("hex")}`,
  issuer: "Example Assurance LLP",
  summary: "Liabilities to customers compared with assets held, at the end of the period.",
  periodEnd: "2026-10-31",
  url: `https://reports.example.com/${randomUUID()}.pdf`,
  sha256: sha(document),
  ...over,
});
const row = async (requestId: string) => one("select * from transparency_reports where request_id = $1", [requestId]);
const shown = async () => (await publicReports(web)).map((r) => r.title);

describe("fingerprints", () => {
  it("are taken over https from public addresses only, without redirects, and within the size limit", async () => {
    expect(await fingerprint("https://a.example.com/x", serve(document), publicDns)).toBe(sha(document));
    let init: RequestInit = {};
    await fingerprint(
      "https://a.example.com/x",
      async (_, i) => {
        init = i;
        return new Response(document);
      },
      publicDns,
    );
    expect(init.redirect).toBe("manual");
    for (const [url, fetcher, dns, why] of [
      ["http://a.example.com/x", serve(document), publicDns, /https/],
      ["https://user:pw@a.example.com/x", serve(document), publicDns, /https/],
      ["https://a.example.com/x", serve(document), async () => ["10.1.2.3"], /not public/],
      ["https://a.example.com/x", serve(document), async () => ["93.184.216.34", "127.0.0.1"], /not public/],
      ["https://a.example.com/x", serve(document), async () => [], /not public/],
      ["https://a.example.com/x", serve(null, 302, { location: "https://b.example.com" }), publicDns, /302/],
      ["https://a.example.com/x", serve(document, 404), publicDns, /404/],
      [
        "https://a.example.com/x",
        serve(document, 200, { "content-length": String(MAX_DOCUMENT + 1) }),
        publicDns,
        /25 MB/,
      ],
      ["https://a.example.com/x", serve(Buffer.alloc(MAX_DOCUMENT + 1)), publicDns, /25 MB/],
    ] as const) {
      await expect(fingerprint(url, fetcher, dns), url).rejects.toThrow(why);
    }
  });
  it("know which addresses are private", () => {
    for (const ip of ["10.0.0.1", "127.0.0.1", "169.254.169.254", "172.16.0.1", "172.31.255.255", "192.168.1.1"]) {
      expect(isPrivateAddress(ip), ip).toBe(true);
    }
    for (const ip of ["100.64.0.1", "0.0.0.0", "224.0.0.1", "::1", "::", "fc00::1", "fe80::1", "::ffff:10.0.0.1"]) {
      expect(isPrivateAddress(ip), ip).toBe(true);
    }
    for (const ip of ["93.184.216.34", "172.32.0.1", "8.8.8.8", "2606:4700::1111", "::ffff:8.8.8.8"]) {
      expect(isPrivateAddress(ip), ip).toBe(false);
    }
  });
});

describe("transparency reports", () => {
  it("appear only after two people approve and the document is found to match", async () => {
    const p = report();
    const id = await approved("TRANSPARENCY_PUBLISH", p);
    expect(await shown()).not.toContain(p.title);
    // Unreachable: not shown, tried again later.
    await checkReports(
      worker,
      async () => {
        throw new Error("offline");
      },
      publicDns,
    );
    expect((await row(id)).failed_at).toBeNull();
    expect(await shown()).not.toContain(p.title);
    await raw("update transparency_reports set checked_at = now() - interval '11 minutes' where request_id = $1", [id]);
    expect(await checkReports(worker, serve(document), publicDns)).toBe(0);
    const r = (await publicReports(web)).find((x) => x.title === p.title);
    expect(r).toMatchObject({
      issuer: p.issuer,
      document_url: p.url,
      document_sha256: p.sha256,
      period_end: "2026-10-31",
    });
    const audit = await one(
      "select count(*)::int n from audit_logs where action = 'transparency.verified' and target = $1",
      [(await row(id)).id],
    );
    expect(audit.n).toBe(1);
  });
  it("are withdrawn for good when the document no longer matches, and staff are told", async () => {
    const p = report();
    const id = await approved("TRANSPARENCY_PUBLISH", p);
    const r = await row(id);
    await checkReports(worker, serve(document), publicDns);
    expect(await shown()).toContain(p.title);
    // Checked again a day later: someone changed the file.
    await raw("update transparency_reports set checked_at = now() - interval '25 hours' where id = $1", [r.id]);
    expect(await checkReports(worker, serve(Buffer.from("changed")), publicDns)).toBeGreaterThan(0);
    expect(await shown()).not.toContain(p.title);
    expect((await row(id)).failure).toMatch(/does not match/);
    const mail = await one(
      "select count(*)::int n from email_outbox where subject = 'URGENT: a transparency report was withdrawn' and body like $1",
      [`%${p.title}%`],
    );
    expect(mail.n).toBeGreaterThan(0);
    // It cannot come back by itself, even if the right file returns.
    await raw("update transparency_reports set checked_at = now() - interval '2 days' where id = $1", [r.id]);
    await checkReports(worker, serve(document), publicDns);
    expect(await shown()).not.toContain(p.title);
    await expect(worker.query("select transparency_checked($1, true, '')", [r.id])).resolves.toBeDefined();
    expect(await shown()).not.toContain(p.title);
  });
  it("that cannot be downloaded for 7 days are withdrawn", async () => {
    const p = report();
    const id = await approved("TRANSPARENCY_PUBLISH", p);
    const r = await row(id);
    await raw("update transparency_reports set published_at = now() - interval '8 days' where id = $1", [r.id]);
    await checkReports(worker, serve(null, 503), publicDns);
    expect((await row(id)).failure).toMatch(/could not be downloaded for 7 days.*503/);
  });
  it("need evidence: an issuer, a past period, an https address and a fingerprint", async () => {
    const [a, b] = [await person("COMPLIANCE"), await person("SUPER_ADMIN")];
    for (const p of [
      report({ kind: "OPINION" }),
      report({ issuer: "" }),
      report({ issuer: undefined }),
      report({ title: "abc" }),
      report({ summary: "short" }),
      report({ periodEnd: "2999-01-01" }),
      report({ periodEnd: "soon" }),
      report({ url: "http://reports.example.com/x.pdf" }),
      report({ url: "https://localhost/x.pdf" }),
      report({ url: "https://10.0.0.1/x.pdf" }),
      report({ url: "https://reports.example.com/a b.pdf" }),
      report({ url: "javascript:alert(1)" }),
      report({ sha256: "abc" }),
      report({ sha256: "z".repeat(64) }),
      report({ sha256: undefined }),
      {},
    ]) {
      const id = await run(a, "approval_request", "TRANSPARENCY_PUBLISH", JSON.stringify(p), REASON);
      expect(await code(run(b, "approval_vote", id, true, "")), JSON.stringify(p)).toMatch(
        /INVALID_INPUT|violates|null value|invalid input syntax|out of range/,
      );
    }
  });
  it("a failed report stays failed, with the same reason", async () => {
    const id = await approved("TRANSPARENCY_PUBLISH", report());
    const r = await row(id);
    await worker.query("select transparency_checked($1, false, 'found something else')", [r.id]);
    const failed = await row(id);
    expect(failed.failure).toMatch(/does not match/);
    for (const set of [
      "failed_at = now() - interval '1 day'",
      "failure = 'all fine'",
      "failed_at = null, failure = null",
    ]) {
      expect(await code(owner.query(`update transparency_reports set ${set} where id = $1`, [r.id])), set).toMatch(
        /permanent/,
      );
    }
    await raw("update transparency_reports set checked_at = null where id = $1", [r.id]);
    expect((await worker.query("select id from transparency_due()")).rows.map((x) => x.id)).not.toContain(r.id);
    await worker.query("select transparency_checked($1, true, '')", [r.id]);
    expect((await row(id)).checked_at).toBeNull();
    const { id: requestId } = await one("select request_id as id from transparency_reports where id = $1", [r.id]);
    expect(
      await code(
        owner.query(
          "insert into transparency_reports(kind,title,issuer,summary,period_end,document_url,document_sha256,request_id) values ('AUDIT','A title','Issuer','A summary of it','2026-01-01','https://a.example.com/x','\\x00',$1)",
          [requestId],
        ),
      ),
    ).toMatch(/violates check constraint/);
  });
  it("are taken back by one person with fresh 2FA, and cannot be edited", async () => {
    const id = await approved("TRANSPARENCY_PUBLISH", report());
    const r = await row(id);
    await worker.query("select transparency_checked($1, true, '')", [r.id]);
    expect(await shown()).toContain(r.title);
    for (const role of ["SUPPORT", "FINANCE", "CONTENT", "AUDITOR", "TREASURY", "WITHDRAWAL_APPROVER"]) {
      const p = await person(role);
      expect(await code(run(p, "transparency_retract", r.id, REASON)), role).toBe("FORBIDDEN");
      expect(await code(run(p, "approval_request", "TRANSPARENCY_PUBLISH", "{}", REASON)), role).toBe("FORBIDDEN");
    }
    const c = await person("COMPLIANCE");
    expect(await code(run(c, "transparency_retract", r.id, "short"))).toBe("INVALID_INPUT");
    await owner.query("update admin_sessions set reauth_at = now() - interval '6 minutes' where admin_id = $1", [c.id]);
    expect(await code(run(c, "transparency_retract", r.id, REASON))).toBe("REAUTH_REQUIRED");
    await owner.query("update admin_sessions set reauth_at = now() where admin_id = $1", [c.id]);
    await run(c, "transparency_retract", r.id, REASON);
    expect(await shown()).not.toContain(r.title);
    expect(await code(run(c, "transparency_retract", r.id, REASON))).toBe("NOT_FOUND");
    await raw("update transparency_reports set checked_at = null where id = $1", [r.id]);
    expect((await worker.query("select id from transparency_due()")).rows.map((x) => x.id)).not.toContain(r.id);
    const before = (await row(id)).checked_at;
    await worker.query("select transparency_checked($1, true, '')", [r.id]);
    expect((await row(id)).checked_at).toEqual(before);
    await checkReports(worker, serve(document), publicDns);
    expect(await shown()).not.toContain(r.title);
    for (const set of [
      "title = 'Another title'",
      "document_sha256 = '\\x00'",
      "document_url = 'https://evil.example.com/x'",
      "issuer = 'Someone else'",
      "retracted_at = null, retracted_by = null",
      "verified_at = now() - interval '1 year'",
      "verified_at = null",
    ]) {
      expect(await code(owner.query(`update transparency_reports set ${set} where id = $1`, [r.id])), set).toMatch(
        /permanent/,
      );
    }
    expect(await code(owner.query("delete from transparency_reports where id = $1", [r.id]))).toMatch(/permanent/);
    expect(await code(owner.query("truncate transparency_reports"))).toMatch(/append-only/);
  });
  it("the public sees only checked reports, and nothing else", async () => {
    expect(await code(web.query("select * from transparency_reports limit 1"))).toMatch(/permission denied/);
    expect(await code(web.query("select transparency_checked($1, true, '')", [randomUUID()]))).toMatch(
      /permission denied/,
    );
    expect(await code(admin.query("select transparency_checked($1, true, '')", [randomUUID()]))).toMatch(
      /permission denied/,
    );
    expect(await code(web.query("select * from service_incidents"))).toMatch(/permission denied/);
    expect(await code(web.query("select * from custody_vaults"))).toMatch(/permission denied/);
    expect((await web.query("select * from public_incidents limit 0")).fields.map((f) => f.name)).toEqual([
      "started_at",
      "ended_at",
    ]);
  });
  it("custody and availability come from the records", async () => {
    const symbol = `T${randomBytes(3).toString("hex").toUpperCase()}`;
    const a = await one("insert into assets(symbol,name,active) values ($1,'Test',true) returning id", [symbol]);
    const n = await one(
      "insert into networks(code,name,family,chain_id,is_test,active) values ($1,$2,'EVM',$3,true,true) returning id",
      [symbol, `Net ${symbol}`, randomBytes(4).readUInt32BE() + 1],
    );
    const v = await one(
      "insert into custody_vaults(provider,external_ref,kind,label) values ('SANDBOX',$1,'CUSTOMER','x') returning id",
      [randomUUID()],
    );
    await owner.query(
      "insert into asset_networks(asset_id,network_id,decimals,required_confirmations,vault_id) values ($1,$2,8,1,$3)",
      [a.id, n.id, v.id],
    );
    expect((await custody(web)).find((c) => c.symbol === symbol)).toEqual({
      symbol,
      asset: "Test",
      network: `Net ${symbol}`,
      is_test: true,
      provider: "SANDBOX",
    });
    const company = await one(
      "insert into custody_vaults(provider,external_ref,kind,label) values ('OTHER',$1,'OPERATING','x') returning id",
      [randomUUID()],
    );
    await raw("update asset_networks set vault_id = $1 where asset_id = $2", [company.id, a.id]);
    expect((await custody(web)).find((c) => c.symbol === symbol)?.provider).toBeNull();
    // Put it back: a pair on a company vault is not allowed, and other test files update every pair.
    await raw("update asset_networks set vault_id = $1 where asset_id = $2", [v.id, a.id]);
    await owner.query("insert into service_incidents(name,detail) values ($1,'secret detail')", [
      `Test ${randomUUID()}`,
    ]);
    const open = (await incidents(web)).filter((i) => i.ended_at === null);
    expect(open.length).toBeGreaterThan(0);
    expect(JSON.stringify(await incidents(web))).not.toContain("secret detail");
  });
});

// ---------- membership levels ----------

async function customer() {
  const email = `${randomUUID()}@t.invalid`;
  const { id } = await one("insert into users(email,email_verified_at) values ($1,now()) returning id", [email]);
  await owner.query("insert into user_profiles values ($1,'A','B','1990-01-01','+442079460018','AT','UTC')", [id]);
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
  return { id, session };
}
async function verified(userId: string, daysAgo: number) {
  const docs = (await one("select kyc_documents from jurisdictions where code = 'AT'")).kyc_documents;
  await owner.query(
    "insert into kyc_records(user_id,provider,provider_ref,status,result_version,documents,expires_at,decided_at) values ($1,'SANDBOX',$2,'APPROVED',1,$3,'2040-01-01',now() - make_interval(days => $4))",
    [userId, randomUUID(), docs, daysAgo],
  );
}
let pair: { id: string; network: string } | undefined;
/** Credited deposits on a real asset and network, so that other test files can rely on the references. */
async function deposits(userId: string, n: number) {
  if (!pair) {
    const symbol = `L${randomBytes(3).toString("hex").toUpperCase()}`;
    const a = await one("insert into assets(symbol,name,active) values ($1,'Test',true) returning id", [symbol]);
    const w = await one(
      "insert into networks(code,name,family,chain_id,is_test,active) values ($1,$2,'EVM',$3,true,true) returning id",
      [symbol, `Net ${symbol}`, randomBytes(4).readUInt32BE() + 1],
    );
    const p = await one(
      "insert into asset_networks(asset_id,network_id,decimals,required_confirmations) values ($1,$2,8,1) returning id",
      [a.id, w.id],
    );
    pair = { id: p.id, network: w.id };
  }
  const address = await one(
    "insert into deposit_addresses(user_id,asset_network_id,address) values ($1,$2,$3) returning id",
    [userId, pair.id, `0x${randomBytes(20).toString("hex")}`],
  );
  for (let i = 0; i < n; i++) {
    const txid = randomBytes(32).toString("hex");
    const e = await one(
      "insert into chain_events(deposit_address_id,asset_network_id,network_id,txid,output_index,amount,confirmations) values ($1,$2,$3,$4,0,1,9) returning id",
      [address.id, pair.id, pair.network, txid],
    );
    await raw(
      "insert into deposits(user_id,network_id,txid,output_index,asset_network_id,amount,status,chain_event_id) values ($1,$2,$3,0,$4,1,'CREDITED',$5)",
      [userId, pair.network, txid, pair.id, e.id],
    );
  }
}
const LEVELS = [
  { level: "BRONZE", minDays: 0, minDeposits: 0, prioritySupport: false, benefits: ["Learning resources"] },
  { level: "SILVER", minDays: 30, minDeposits: 1, prioritySupport: false, benefits: [] },
  { level: "GOLD", minDays: 180, minDeposits: 5, prioritySupport: true, benefits: ["Priority support"] },
  { level: "PLATINUM", minDays: 365, minDeposits: 20, prioritySupport: true, benefits: ["Priority support"] },
];

describe("membership levels", () => {
  it("follow time as a verified customer and credited deposits, and need two people to set", async () => {
    await approved("LOYALTY_LEVELS", { levels: LEVELS });
    expect((await levels(web)).map((l) => l.level)).toEqual(["BRONZE", "SILVER", "GOLD", "PLATINUM"]);
    const c = await customer();
    expect(await loyaltyStatus(web, c.session)).toMatchObject({ level: null, next_level: "BRONZE", deposits: 0 });
    await verified(c.id, 40);
    expect(await loyaltyStatus(web, c.session)).toMatchObject({ level: "BRONZE", next_level: "SILVER" });
    // A deposit that was not credited does not count.
    await deposits(c.id, 0);
    await raw(
      "insert into deposits(user_id,network_id,txid,output_index,asset_network_id,amount,status) values ($1,$2,$3,0,$4,1,'PENDING')",
      [c.id, pair?.network, randomBytes(32).toString("hex"), pair?.id],
    );
    expect(await loyaltyStatus(web, c.session)).toMatchObject({ level: "BRONZE", deposits: 0 });
    await deposits(c.id, 1);
    expect(await loyaltyStatus(web, c.session)).toMatchObject({
      level: "SILVER",
      deposits: 1,
      next_level: "GOLD",
      next_min_days: 180,
      next_min_deposits: 5,
    });
    await deposits(c.id, 30);
    expect((await loyaltyStatus(web, c.session)).level).toBe("SILVER"); // not verified long enough for more
    await raw("update kyc_records set expires_at = now() - interval '1 day' where user_id = $1", [c.id]);
    expect((await one("select loyalty_level($1) l", [c.id])).l).toBeNull();
    await raw("update kyc_records set expires_at = '2040-01-01' where user_id = $1", [c.id]);
    await raw("update users set status = 'SUSPENDED' where id = $1", [c.id]);
    expect((await one("select loyalty_level($1) l", [c.id])).l).toBeNull();
    await raw("update users set status = 'ACTIVE' where id = $1", [c.id]);
    expect(await code(loyaltyStatus(web, "not a session"))).toBe("UNAUTHENTICATED");
  });
  it("never promise returns, and each asks for more than the one below", async () => {
    const [a, b] = [await person("COMPLIANCE"), await person("SUPER_ADMIN")];
    const bad = (change: (l: typeof LEVELS) => unknown) => change(structuredClone(LEVELS));
    for (const p of [
      bad((l) => {
        l.splice(2, 1, { ...(l[2] as (typeof LEVELS)[number]), benefits: ["Higher returns on investments"] });
        return { levels: l };
      }),
      ...[
        "Guaranteed yield",
        "Earn more",
        "5% interest",
        "APY boost",
        "A reward each month",
        "Profit sharing",
        "10% off",
      ].map((text) => bad((l) => ({ levels: [{ ...l[0], benefits: [text] }] }))),
      bad((l) => ({ levels: [{ ...l[0], benefits: ["x"] }] })),
      bad((l) => ({ levels: [{ ...l[0], benefits: Array(7).fill("Priority support") }] })),
      bad((l) => ({ levels: [l[1], l[0]] })),
      bad((l) => ({
        levels: [
          { ...l[0], level: "SILVER" },
          { ...l[1], level: "BRONZE" },
        ],
      })),
      bad((l) => ({ levels: [l[0], { ...l[1], minDays: 0, minDeposits: 0 }] })),
      bad((l) => ({ levels: [l[0], { ...l[1], minDays: 400 }, l[2]] })),
      bad((l) => ({ levels: [{ ...l[0], prioritySupport: "yes" }] })),
      bad((l) => ({ levels: [{ ...l[0], minDays: -1 }] })),
      bad((l) => ({ levels: [...l, { ...l[3], level: "DIAMOND" }] })),
      { levels: "all" },
      {},
    ]) {
      const id = await run(a, "approval_request", "LOYALTY_LEVELS", JSON.stringify(p), REASON);
      expect(await code(run(b, "approval_vote", id, true, "")), JSON.stringify(p)).toMatch(
        /INVALID_INPUT|violates|null value/,
      );
    }
    for (const role of ["SUPPORT", "FINANCE", "CONTENT", "AUDITOR"]) {
      expect(await code(run(await person(role), "approval_request", "LOYALTY_LEVELS", "{}", REASON)), role).toBe(
        "FORBIDDEN",
      );
    }
    expect(
      await code(web.query("insert into loyalty_levels values ('BRONZE',1,0,0,false,'{}',gen_random_uuid())")),
    ).toMatch(/permission denied/);
  });
  it("leave other approvals working", async () => {
    const title = `News ${randomUUID()}`;
    const id = await approved("ANNOUNCEMENT", { kind: "ANNOUNCEMENT", title, body: "The full text of it." });
    expect((await one("select title from announcements where request_id = $1", [id])).title).toBe(title);
  });
  it("put customers with priority support first in the support queue, after security", async () => {
    await approved("LOYALTY_LEVELS", { levels: LEVELS });
    const staff = createAdmin({ pool: admin, encryptionKey: randomBytes(32), origin: "https://a.test", issuer: "T" });
    const desk = await person("SUPPORT");
    const token = randomUUID();
    await owner.query("update admin_sessions set token_hash = $1 where admin_id = $2", [hashToken(token), desk.id]);
    const [plain, gold] = [await customer(), await customer()];
    await verified(gold.id, 200);
    await deposits(gold.id, 5);
    expect((await loyaltyStatus(web, gold.session)).level).toBe("GOLD");
    const tag = randomBytes(4).toString("hex");
    const ask = async (who: { id: string }, category: string, age: number) =>
      (
        await one(
          "insert into support_tickets(user_id,category,subject,updated_at) values ($1,$2,$3,now() - make_interval(mins => $4)) returning id",
          [who.id, category, `Question ${tag} ${age}`, age],
        )
      ).id;
    const older = await ask(plain, "OTHER", 30);
    const priority = await ask(gold, "OTHER", 10);
    const security = await ask(plain, "SECURITY", 5);
    const order = (await staff.tickets(token, "OPEN", tag)).map((t: { id: string }) => t.id);
    expect(order).toEqual([security, priority, older]);
  });
  it("can be turned off", async () => {
    const c = await customer();
    await verified(c.id, 1);
    await approved("LOYALTY_LEVELS", { levels: [] });
    expect(await levels(web)).toEqual([]);
    expect(await loyaltyStatus(web, c.session)).toMatchObject({ level: null, next_level: null });
    await approved("LOYALTY_LEVELS", { levels: LEVELS });
  });
});
