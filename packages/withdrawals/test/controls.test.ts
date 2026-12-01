import { randomBytes, randomUUID } from "node:crypto";
import { hashToken } from "@platform/auth/crypto";
import { verify } from "@platform/ledger";
import { toChecksum } from "@platform/wallet";
import pg from "pg";
import { afterAll, beforeEach, describe, expect, inject, it } from "vitest";
import { observed } from "../../db/test/support.ts";
import { cancelWithdrawal, requestWithdrawal, screenWithdrawals } from "../src/index.ts";

const urls = inject("urls");
const owner = new pg.Pool({ connectionString: urls.migrate, max: 20 });
const web = new pg.Pool({ connectionString: urls.web, max: 30 });
const worker = new pg.Pool({ connectionString: urls.worker });
const admin = new pg.Pool({ connectionString: urls.admin, max: 30 });
const superuser = new pg.Pool({ connectionString: urls.superuser });
const one = async (text: string, params: unknown[] = []) => (await owner.query(text, params)).rows[0];
const REASON = "Internal reason for this test";
const NOTE = "Checked the request";
const MESSAGE = "Withdrawals are paused while we check a problem.";
const days = (n: number) => new Date(Date.now() + n * 86_400_000);
const evm = () => toChecksum(`0x${randomBytes(20).toString("hex")}`);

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

interface Place {
  asset: string;
  network: string;
  pair: string;
}
interface Customer {
  id: string;
  session: string;
  email: string;
  address: string;
  pair: string;
}
const asset = async () =>
  (await one("insert into assets(symbol,name,active) values ($1,'T',true) returning id", [randomUUID()])).id;
const network = async () =>
  (
    await one(
      "insert into networks(code,name,family,chain_id,is_test,active) values ($1,'T','EVM',$2,true,true) returning id",
      [randomUUID(), randomBytes(4).readUInt32BE() + 1],
    )
  ).id;
async function place(a?: string, n?: string): Promise<Place> {
  const [asset_, network_] = [a ?? (await asset()), n ?? (await network())];
  const contract = a || n ? `0x${randomBytes(20).toString("hex")}` : null;
  const { id } = await one(
    "insert into asset_networks(asset_id,network_id,contract_address,decimals,required_confirmations,withdrawals_enabled,high_value) values ($1,$2,$3,8,1,true,500) returning id",
    [asset_, network_, contract],
  );
  await owner.query(
    "insert into reconciliation_runs(asset_network_id,custody,ledger,liabilities,uncredited,status) values ($1,1,1,1,0,'OK')",
    [id],
  );
  return { asset: asset_, network: network_, pair: id };
}
async function customer(p: Place, country = "DK"): Promise<Customer> {
  const email = `${randomUUID()}@t.invalid`;
  const { id } = await one("insert into users(email,email_verified_at) values ($1,now()) returning id", [email]);
  await owner.query("insert into user_profiles values ($1,'Ada','Obi','1990-01-01','+442079460018',$2,'UTC')", [
    id,
    country,
  ]);
  await owner.query(
    "insert into user_credentials(user_id,password_hash,totp_secret,totp_enabled_at) values ($1,'x','x',now() - interval '30 days')",
    [id],
  );
  await owner.query(
    "insert into kyc_records(user_id,provider,provider_ref,status,result_version,documents,expires_at) values ($1,'SANDBOX',$2,'APPROVED',1,'{PASSPORT,PROOF_OF_ADDRESS}','2040-01-01')",
    [id, randomUUID()],
  );
  const d = await one(
    "insert into devices(user_id,token_hash,user_agent,first_seen_at,last_seen_at) values ($1,$2,'t',now() - interval '9 days',now()) returning id",
    [id, randomBytes(32)],
  );
  const session = randomUUID();
  await owner.query(
    "insert into user_sessions(user_id,device_id,token_hash,ip,created_at,last_seen_at,reauth_at,expires_at) values ($1,$2,$3,'t',now(),now(),now(),now() + interval '12 hours')",
    [id, d.id, hashToken(session)],
  );
  const a = await one(
    "insert into deposit_addresses(user_id,asset_network_id,address) values ($1,$2,$3) returning id",
    [id, p.pair, evm()],
  );
  const e = await one(
    "insert into chain_events(deposit_address_id,asset_network_id,network_id,txid,output_index,amount,confirmations) values ($1,$2,$3,$4,0,1000,9) returning id",
    [a.id, p.pair, p.network, randomBytes(32).toString("hex")],
  );
  await observed(owner, e.id);
  await owner.query("select ledger_credit_deposit($1)", [e.id]);
  const text = evm();
  const w = await one(
    "insert into withdrawal_addresses(user_id,network_id,address,address_key,label,created_at,usable_at) values ($1,$2,$3,$4,'M',now() - interval '9 days',now() - interval '8 days') returning id",
    [id, p.network, text, text.toLowerCase()],
  );
  return { id, session, email, address: w.id, pair: p.pair };
}
const ask = (c: Customer, amount = 10n) =>
  requestWithdrawal(web, c.session, { pairId: c.pair, addressId: c.address, amount, key: randomUUID() });
const screen = () => screenWithdrawals(worker, { name: "TEST", screenAddress: async () => [] });
const take = (id: string) => run(approver, "withdrawal_take", id);
async function approve(id: string, a = approver): Promise<string> {
  const { t } = await one("select withdrawal_terms(w) t from withdrawals w where id = $1", [id]);
  return run(a, "withdrawal_approve", id, t, NOTE);
}
async function reviewing(c: Customer, amount = 10n): Promise<string> {
  const id = await ask(c, amount);
  await screen();
  await take(id);
  return id;
}
const row = (id: string) => one("select status, round from withdrawals where id = $1", [id]);
const balances = async (c: Customer) => {
  const { rows } = await owner.query(
    "select kind, balance::int b from ledger_accounts where user_id = $1 and asset_network_id = $2",
    [c.id, c.pair],
  );
  const get = (k: string) => rows.find((r) => r.kind === k)?.b ?? 0;
  return [get("CUSTOMER_AVAILABLE"), get("CUSTOMER_WITHDRAWAL_HOLD")];
};
const pause = (
  a: Admin,
  scope: string,
  target: string | null = "",
  o: Partial<{ category: string; message: string | null; reason: string | null; review: Date | null }> = {},
) =>
  run(
    a,
    "withdrawals_pause",
    scope,
    target,
    o.category ?? "SECURITY",
    o.message === undefined ? MESSAGE : o.message,
    o.reason === undefined ? REASON : o.reason,
    o.review === undefined ? days(5) : o.review,
  );
const requestResume = async (a: Admin, id: string, kind = "WITHDRAWALS_RESUME") =>
  run(a, "approval_request", kind, JSON.stringify({ pauseId: id }), REASON);
const vote = (a: Admin, request: string, ok = true) => run(a, "approval_vote", request, ok, "");
async function resume(id: string): Promise<void> {
  const { scope } = await one("select scope from withdrawal_pauses where id = $1", [id]);
  const all = scope === "GLOBAL" || scope === "EMERGENCY";
  const r = await requestResume(all ? root1 : compliance, id, all ? "WITHDRAWALS_RESUME_ALL" : "WITHDRAWALS_RESUME");
  expect(await vote(all ? root2 : compliance2, r)).toBe("EXECUTED");
}
const mails = async (email: string) =>
  (await owner.query("select subject, body from email_outbox where recipient = $1 order by created_at, ctid", [email]))
    .rows;
const notices = async (c: Customer) => (await web.query("select * from withdrawal_notices($1)", [c.id])).rows;

let root1: Admin;
let root2: Admin;
let compliance: Admin;
let compliance2: Admin;
let approver: Admin;
let approver2: Admin;
let here: Place;
let alice: Customer;

/** Ends every open pause without going through approvals, between tests only. */
const reset = async () => {
  const c = await superuser.connect();
  await c.query("set session_replication_role = replica");
  await c.query("delete from withdrawal_pauses");
  await c.query("set session_replication_role = origin");
  c.release();
};
beforeEach(async () => {
  root1 ??= await person("SUPER_ADMIN");
  root2 ??= await person("SUPER_ADMIN");
  compliance ??= await person("COMPLIANCE");
  compliance2 ??= await person("COMPLIANCE");
  approver ??= await person("WITHDRAWAL_APPROVER");
  approver2 ??= await person("WITHDRAWAL_APPROVER");
  await reset();
  await owner.query(
    "update jurisdictions set registration_enabled = true, legal_evidence = 'TEST ONLY evidence' where code in ('DK','SE')",
  );
  await owner.query("update admin_sessions set last_seen_at = now(), reauth_at = now()");
  here = await place();
  alice = await customer(here);
});
afterAll(async () => {
  await reset();
  await owner.query("update jurisdictions set registration_enabled = false where code in ('DK','SE')");
  await Promise.all([owner, web, worker, admin, superuser].map((p) => p.end()));
});

const scopes: [string, () => string, () => Promise<Customer>, () => Admin][] = [
  ["EMERGENCY", () => "", async () => alice, () => root1],
  ["GLOBAL", () => "", async () => alice, () => root1],
  ["ASSET", () => here.asset, async () => customer(await place(undefined, here.network)), () => compliance],
  ["NETWORK", () => here.network, async () => customer(await place(here.asset)), () => compliance],
  ["PAIR", () => here.pair, async () => customer(await place(here.asset)), () => compliance],
  ["JURISDICTION", () => "DK", async () => customer(here, "SE"), () => compliance],
  ["USER", () => alice.id, async () => customer(here), () => compliance],
];
for (const [scope, target, unaffected, by] of scopes) {
  describe(scope, () => {
    const everyone = scope === "GLOBAL" || scope === "EMERGENCY";
    it("stops new requests and approvals, keeps balances and records, and says so", async () => {
      const [requested, pending, inReview, approved] = [
        await ask(alice),
        await ask(alice),
        await reviewing(alice),
        await reviewing(alice),
      ];
      await approve(approved);
      const before = await balances(alice);
      await pause(by(), scope, target());
      await expect(ask(alice)).rejects.toThrow("BLOCKED_PAUSED");
      for (const id of [inReview, approved]) expect(await row(id)).toEqual({ status: "PENDING_REVIEW", round: 2 });
      expect((await row(requested)).round).toBe(2);
      await screen();
      await take(pending);
      await expect(approve(pending)).rejects.toThrow("BLOCKED_PAUSED");
      expect(await balances(alice)).toEqual(before);
      const told = (await mails(alice.email)).filter((m) => m.subject === "Withdrawals are paused");
      expect(told).toHaveLength(4);
      expect(told[0].body).toContain(MESSAGE);
      expect(told[0].body).toContain("stays reserved for you");
      expect(told[0].body).not.toContain(REASON);
      expect((await notices(alice)).map((n) => n.message)).toEqual([MESSAGE]);
    });
    it("cannot be bypassed by writing the records directly, even as the owner role", async () => {
      const id = await reviewing(alice);
      const { t } = await one("select withdrawal_terms(w) t from withdrawals w where id = $1", [id]);
      await pause(by(), scope, target());
      await owner.query("update withdrawals set status = 'UNDER_REVIEW' where id = $1", [id]);
      const round = (await row(id)).round;
      const now = (await one("select withdrawal_terms(w) t from withdrawals w where id = $1", [id])).t;
      expect(now.equals(t)).toBe(false);
      await owner.query("insert into withdrawal_votes values ($1,$2,$3,$4,'forged vote note')", [
        id,
        round,
        approver.id,
        now,
      ]);
      await expect(owner.query("update withdrawals set status = 'APPROVED' where id = $1", [id])).rejects.toThrow(
        /withdrawals are paused/,
      );
      const w = await one("select * from withdrawals where id = $1", [id]);
      const hold = (await one("select ledger_hold_withdrawal($1,$2,$3,10) id", [randomUUID(), alice.id, alice.pair]))
        .id;
      await expect(
        owner.query(
          "insert into withdrawals(user_id,asset_network_id,address_id,address,amount,fee,net,request_key,hold_id,risks,approvals_needed) values ($1,$2,$3,'x',10,0,10,$4,$5,'{}',1)",
          [w.user_id, w.asset_network_id, w.address_id, randomUUID(), hold],
        ),
      ).rejects.toThrow(/withdrawals are paused/);
    });
    if (!everyone) {
      it("leaves everything else working", async () => {
        const other = await unaffected();
        const theirs = await reviewing(other);
        await pause(by(), scope, target());
        expect((await row(theirs)).status).toBe("UNDER_REVIEW");
        expect(await approve(theirs)).toBe("APPROVED");
        await ask(other);
        expect(await notices(other)).toEqual([]);
        expect((await mails(other.email)).map((m) => m.subject)).not.toContain("Withdrawals are paused");
      });
    }
    it("still lets customers cancel and reviewers reject, returning the money", async () => {
      const [a, b] = [await ask(alice), await reviewing(alice)];
      await pause(by(), scope, target());
      await cancelWithdrawal(web, alice.session, a);
      await take(b);
      const { t } = await one("select withdrawal_terms(w) t from withdrawals w where id = $1", [b]);
      await run(approver, "withdrawal_reject", b, t, "We could not approve this request.", NOTE);
      expect(await balances(alice)).toEqual([1000, 0]);
    });
    it("resumes only with two people, rechecks everything, and needs new approvals", async () => {
      const id = await reviewing(alice, 600n);
      await approve(id);
      const p = await pause(by(), scope, target());
      const kind = everyone ? "WITHDRAWALS_RESUME_ALL" : "WITHDRAWALS_RESUME";
      const r = await requestResume(by(), p, kind);
      await expect(vote(by(), r)).rejects.toThrow("SELF_APPROVAL");
      await expect(ask(alice)).rejects.toThrow("BLOCKED_PAUSED");
      expect(await vote(everyone ? root2 : compliance2, r)).toBe("EXECUTED");
      await ask(alice);
      expect(await notices(alice)).toEqual([]);
      expect((await mails(alice.email)).map((m) => m.subject)).toContain("Withdrawals have resumed");
      await take(id);
      await owner.query("update kyc_records set expires_at = now() where user_id = $1", [alice.id]);
      await expect(approve(id)).rejects.toThrow("BLOCKED_IDENTITY");
      await owner.query("update kyc_records set expires_at = '2040-01-01' where user_id = $1", [alice.id]);
      expect(await approve(id, approver2)).toBe("UNDER_REVIEW"); // the earlier vote is void
      expect(await approve(id)).toBe("APPROVED");
    });
    it("cannot be ended by a rejected, expired, repeated or mismatched request", async () => {
      const p = await pause(by(), scope, target());
      const kind = everyone ? "WITHDRAWALS_RESUME_ALL" : "WITHDRAWALS_RESUME";
      const [a, b] = everyone ? [root1, root2] : [compliance, compliance2];
      expect(await vote(b, await requestResume(a, p, kind), false)).toBe("REJECTED");
      await expect(vote(b, await requestResume(a, randomUUID(), kind))).rejects.toThrow("STALE");
      const wrong = await requestResume(root1, p, everyone ? "WITHDRAWALS_RESUME" : "WITHDRAWALS_RESUME_ALL");
      await expect(vote(root2, wrong)).rejects.toThrow("INVALID_INPUT");
      const spare = await requestResume(a, p, kind);
      await resume(p);
      await expect(vote(b, spare)).rejects.toThrow("STALE");
      const again = await pause(by(), scope, target());
      await expect(vote(b, spare)).rejects.toThrow("STALE"); // an old request never ends a new pause
      expect((await one("select ended_at from withdrawal_pauses where id = $1", [again])).ended_at).toBeNull();
    });
    it("cannot be ended by editing the record, even as the owner role", async () => {
      const p = await pause(by(), scope, target());
      await expect(owner.query("update withdrawal_pauses set ended_at = now() where id = $1", [p])).rejects.toThrow(
        /check/,
      );
      const other = await one("select id from approval_requests limit 1");
      await expect(
        owner.query("update withdrawal_pauses set ended_at = now(), end_request = $2 where id = $1", [p, other.id]),
      ).rejects.toThrow(/only through its approval/);
      for (const set of [
        "scope = case scope when 'USER' then 'PAIR' else 'USER' end",
        "target = 'x'",
        "reason = 'something else here'",
        "customer_message = 'something else'",
        "started_by = gen_random_uuid()",
      ]) {
        await expect(owner.query(`update withdrawal_pauses set ${set} where id = $1`, [p]), set).rejects.toThrow(
          /permanent/,
        );
      }
      await expect(owner.query("delete from withdrawal_pauses where id = $1", [p])).rejects.toThrow(/permanent/);
      await expect(owner.query("truncate withdrawal_pauses cascade")).rejects.toThrow(/append-only/);
    });
    it("needs a reason, a message, a category, a review within 30 days, and cannot be doubled", async () => {
      for (const bad of [
        { message: "short" },
        { message: null },
        { reason: "short" },
        { reason: null },
        { category: "OTHER" },
        { review: days(31) },
        { review: days(-1) },
        { review: null },
      ]) {
        await expect(pause(by(), scope, target(), bad), JSON.stringify(bad)).rejects.toThrow(/INVALID_INPUT|violates/);
      }
      await ask(alice);
      await pause(by(), scope, target());
      await expect(pause(by(), scope, target())).rejects.toThrow("ALREADY_PAUSED");
    });
  });
}

describe("ended pauses", () => {
  it("cannot be ended with a request that was never approved", async () => {
    const p = await pause(compliance, "PAIR", here.pair);
    const r = await requestResume(compliance, p);
    await expect(
      owner.query("update withdrawal_pauses set ended_at = now(), end_request = $2 where id = $1", [p, r]),
    ).rejects.toThrow(/only through its approval/);
  });
  it("cannot be changed afterwards", async () => {
    const p = await pause(compliance, "PAIR", here.pair);
    await resume(p);
    await expect(owner.query("update withdrawal_pauses set review_at = now() where id = $1", [p])).rejects.toThrow(
      /permanent/,
    );
    await expect(
      owner.query("update withdrawal_pauses set ended_at = null, end_request = null where id = $1", [p]),
    ).rejects.toThrow(/permanent/);
  });
});

describe("several at once", () => {
  it("ending one leaves the others in force", async () => {
    const [e, g, a] = [
      await pause(root1, "EMERGENCY"),
      await pause(root1, "GLOBAL"),
      await pause(compliance, "ASSET", here.asset),
    ];
    for (const [p, rest] of [
      [e, "still paused"],
      [g, "still paused"],
      [a, "open"],
    ] as const) {
      await expect(ask(alice)).rejects.toThrow("BLOCKED_PAUSED");
      expect((await mails(alice.email)).map((m) => m.subject)).not.toContain("Withdrawals have resumed");
      await resume(p);
      if (rest === "open") await ask(alice);
    }
  });
  it("a request made before two pauses is told it resumed only when the last one ends", async () => {
    await ask(alice);
    const [u, p] = [await pause(compliance, "USER", alice.id), await pause(compliance, "PAIR", here.pair)];
    await resume(u);
    expect((await mails(alice.email)).map((m) => m.subject)).not.toContain("Withdrawals have resumed");
    await resume(p);
    expect((await mails(alice.email)).map((m) => m.subject)).toContain("Withdrawals have resumed");
  });
  it("the same asset on another network, and the same network with another asset, are separate", async () => {
    const otherNetwork = await customer(await place(here.asset));
    const otherAsset = await customer(await place(undefined, here.network));
    await pause(compliance, "PAIR", here.pair);
    await ask(otherNetwork);
    await ask(otherAsset);
    await pause(compliance, "ASSET", here.asset);
    await expect(ask(otherNetwork)).rejects.toThrow("BLOCKED_PAUSED");
    await ask(otherAsset);
    await pause(compliance, "NETWORK", here.network);
    await expect(ask(otherAsset)).rejects.toThrow("BLOCKED_PAUSED");
  });
});

describe("who may do what", () => {
  const roles = [
    "SUPER_ADMIN",
    "COMPLIANCE",
    "SUPPORT",
    "FINANCE",
    "TREASURY",
    "WITHDRAWAL_APPROVER",
    "CONTENT",
    "AUDITOR",
  ];
  for (const role of roles) {
    it(`${role}`, async () => {
      const a = await person(role);
      for (const [scope, target] of scopes) {
        const all = scope === "GLOBAL" || scope === "EMERGENCY";
        const may = all ? role === "SUPER_ADMIN" : role === "SUPER_ADMIN" || role === "COMPLIANCE";
        const p = await pause(a, scope, target()).then(
          (id) => id,
          (e) => e,
        );
        if (may) expect(typeof p, scope).toBe("string");
        else expect(String(p?.message), scope).toBe("FORBIDDEN");
        for (const kind of ["WITHDRAWALS_RESUME", "WITHDRAWALS_RESUME_ALL"]) {
          const ok =
            kind === "WITHDRAWALS_RESUME" ? role === "SUPER_ADMIN" || role === "COMPLIANCE" : role === "SUPER_ADMIN";
          const r = await requestResume(a, randomUUID(), kind).then(
            () => "OK",
            (e) => e.message,
          );
          expect(r, `${scope} ${kind}`).toBe(ok ? "OK" : "FORBIDDEN");
        }
      }
    });
  }
  it("needs a live session and fresh 2FA", async () => {
    const a = await person("SUPER_ADMIN");
    await expect(pause({ ...a, token: Buffer.alloc(32) }, "EMERGENCY")).rejects.toThrow("UNAUTHENTICATED");
    await owner.query("update admin_sessions set reauth_at = now() - interval '6 minutes' where admin_id = $1", [a.id]);
    await expect(pause(a, "EMERGENCY")).rejects.toThrow("REAUTH_REQUIRED");
  });
  it("targets must exist and fit the scope", async () => {
    for (const [scope, target] of [
      ["ASSET", here.network],
      ["NETWORK", here.asset],
      ["PAIR", here.asset],
      ["USER", here.pair],
      ["JURISDICTION", "ZZ"],
      ["ASSET", ""],
      ["ASSET", null],
      ["OTHER", here.asset],
    ] as const) {
      await expect(pause(root1, scope, target), `${scope} ${target}`).rejects.toThrow(/NOT_FOUND/);
    }
    await expect(pause(root1, "GLOBAL", here.asset)).rejects.toThrow(/check/);
  });
  it("nobody keeps their own pause going alone", async () => {
    const p = await pause(compliance, "PAIR", here.pair);
    await expect(run(compliance, "withdrawals_pause_extend", p, REASON, days(9))).rejects.toThrow("SELF_APPROVAL");
    await expect(run(compliance2, "withdrawals_pause_extend", p, "short", days(9))).rejects.toThrow("INVALID_INPUT");
    await expect(run(compliance2, "withdrawals_pause_extend", p, REASON, days(31))).rejects.toThrow("INVALID_INPUT");
    await run(compliance2, "withdrawals_pause_extend", p, REASON, days(9));
    const g = await pause(root1, "GLOBAL");
    await expect(run(compliance, "withdrawals_pause_extend", g, REASON, days(9))).rejects.toThrow("FORBIDDEN");
    await run(root2, "withdrawals_pause_extend", g, REASON, days(9));
    await expect(run(root2, "withdrawals_pause_extend", randomUUID(), REASON, days(9))).rejects.toThrow("NOT_FOUND");
  });
  it("no service can write pauses, or reach the functions behind the gate", async () => {
    for (const pool of [web, admin, worker]) {
      for (const sql of [
        "insert into withdrawal_pauses(scope,target,category,customer_message,reason,review_at,started_by) values ('GLOBAL','','LEGAL','xxxxxxxxxx','xxxxxxxxxx',now(),gen_random_uuid())",
        "update withdrawal_pauses set ended_at = now()",
        "delete from withdrawal_pauses",
        "select withdrawal_request_core('x',gen_random_uuid(),gen_random_uuid(),1,'12345678')",
        "select withdrawal_approve_core('x',gen_random_uuid(),'x','x')",
        "select withdrawal_block_reason_core(gen_random_uuid(),gen_random_uuid())",
        "select approval_vote_core('x',gen_random_uuid(),true,'')",
        "select approval_apply(r) from approval_requests r",
      ]) {
        await expect(pool.query(sql), sql).rejects.toThrow(/permission denied/);
      }
    }
    await expect(web.query("select * from withdrawal_pauses")).rejects.toThrow(/permission denied/);
  });
});

describe("emergency", () => {
  it("alerts the administrators at once and is permanently recorded", async () => {
    const p = await pause(root1, "EMERGENCY");
    for (const a of [root2, compliance, approver]) {
      expect((await mails(a.email)).map((m) => m.subject)).toContain("EMERGENCY: all withdrawals stopped");
    }
    expect(
      await one(
        "select action, actor_id, detail->>'scope' as scope, detail->>'reason' as reason from audit_logs where target = $1",
        [p],
      ),
    ).toEqual({
      action: "withdrawals.paused",
      actor_id: root1.id,
      scope: "EMERGENCY",
      reason: REASON,
    });
    await expect(owner.query("delete from audit_logs where target = $1", [p])).rejects.toThrow(/append-only/);
  });
  it("cannot be lifted by disabling the person who started it, or by one person with two sessions", async () => {
    const a = await person("SUPER_ADMIN");
    const p = await pause(a, "EMERGENCY");
    const r = await requestResume(a, p, "WITHDRAWALS_RESUME_ALL");
    const second = hashToken(randomUUID());
    await owner.query("insert into admin_sessions(admin_id,token_hash,ip,user_agent) values ($1,$2,'t','t')", [
      a.id,
      second,
    ]);
    await expect(vote({ ...a, token: second }, r)).rejects.toThrow("SELF_APPROVAL");
    await owner.query("update admin_users set status = 'DISABLED' where id = $1", [a.id]);
    await expect(vote(root2, r)).rejects.toThrow("REQUESTER_INELIGIBLE");
    await expect(ask(alice)).rejects.toThrow("BLOCKED_PAUSED");
    await resume(p);
  });
});

describe("under load", () => {
  it("takes effect promptly, and nothing is requested or approved afterwards", async () => {
    const people = await Promise.all(Array.from({ length: 10 }, () => customer(here)));
    const ready: string[] = [];
    for (const c of people) for (let i = 0; i < 3; i++) ready.push(await ask(c, 1n));
    await screen();
    for (const id of ready) await take(id);
    let stop = false;
    const loops = people.map(async (c, n) => {
      while (!stop) {
        await ask(c, 1n).catch(() => {});
        const id = ready[n * 3 + (Math.random() < 0.5 ? 0 : 1)];
        if (id) await approve(id).catch(() => {});
      }
    });
    await new Promise((r) => setTimeout(r, 1500));
    const started = Date.now();
    await pause(root1, "EMERGENCY");
    const took = Date.now() - started;
    const at = async () =>
      one(
        "select (select count(*)::int from withdrawals) w, (select count(*)::int from withdrawal_votes) v, (select count(*)::int from withdrawals where status = 'APPROVED' and asset_network_id = $1) a",
        [here.pair],
      );
    const first = await at();
    await new Promise((r) => setTimeout(r, 1500));
    const later = await at();
    stop = true;
    await Promise.all(loops);
    expect(later).toEqual(first);
    expect(first.a).toBe(0);
    expect(took).toBeLessThan(5000);
  }, 60_000);
  it("pauses, cancellations, freezes, requests and resumptions never deadlock, and the emergency stop is never the one aborted", async () => {
    const people = await Promise.all(Array.from({ length: 6 }, () => customer(here)));
    const errors: string[] = [];
    const note = (e: unknown) => {
      if (/deadlock/.test(String(e))) errors.push(String(e));
    };
    for (let round = 0; round < 6; round++) {
      const ids = (await Promise.all(people.map((c) => ask(c, 5n)))).map((id, i) => ({ id, c: people[i] as Customer }));
      await screen();
      await Promise.all(ids.map(({ id }) => take(id)));
      const g = pause(root1, "EMERGENCY");
      const work = [
        ...ids.slice(0, 3).map(({ id, c }) => cancelWithdrawal(web, c.session, id).catch(note)),
        ...ids.slice(3, 4).map(({ id }) => run(approver, "withdrawal_freeze", id, MESSAGE, NOTE, days(2)).catch(note)),
        ...ids.slice(4).map(({ id }) => approve(id, approver2).catch(note)),
        ...people.map((c) => ask(c, 5n).catch(note)),
      ];
      const p = await g; // must succeed every time
      await Promise.all(work);
      const r = await requestResume(root1, p, "WITHDRAWALS_RESUME_ALL");
      const v = vote(root2, r);
      const more = people.map((c) => ask(c, 5n).catch(note));
      expect(await v).toBe("EXECUTED");
      await Promise.all(more);
    }
    expect(errors).toEqual([]);
  }, 120_000);
  it("a vote to resume waits for checks in progress before it touches anything else", async () => {
    const p = await pause(root1, "EMERGENCY");
    const r = await requestResume(root1, p, "WITHDRAWALS_RESUME_ALL");
    const c = await owner.connect();
    try {
      await c.query("begin");
      await c.query("select pg_advisory_xact_lock_shared(7500)"); // a check in progress
      const v = vote(root2, r);
      await new Promise((x) => setTimeout(x, 500));
      // The audit chain must still be free, or the check could not finish and both would be stuck.
      const free = await c.query("select pg_try_advisory_xact_lock(7002) ok");
      expect(free.rows[0].ok).toBe(true);
      await c.query("commit");
      expect(await v).toBe("EXECUTED");
    } finally {
      await c.query("rollback");
      c.release();
    }
  });
  /** Runs `step` while someone else holds `lock`, and reports whether it waited for them. */
  async function waitsFor(lock: string, step: () => Promise<unknown>): Promise<boolean> {
    const c = await owner.connect();
    try {
      await c.query("begin");
      await c.query(lock);
      let finished = false;
      const p = step().finally(() => {
        finished = true;
      });
      p.catch(() => {});
      await new Promise((x) => setTimeout(x, 600));
      const waited = !finished;
      await c.query("commit");
      await p.catch(() => {});
      return waited;
    } finally {
      await c.query("rollback");
      c.release();
    }
  }
  const CHECKING = "select pg_advisory_xact_lock_shared(7500)";
  const CHANGING = "select pg_advisory_xact_lock(7500)";
  it("a pause waits for checks in progress, so none of them can finish after it", async () => {
    expect(await waitsFor(CHECKING, () => pause(compliance, "PAIR", here.pair))).toBe(true);
  });
  it("a request and an approval wait for a pause in progress, and then see it", async () => {
    const id = await reviewing(alice);
    expect(await waitsFor(CHANGING, () => ask(alice))).toBe(true);
    expect(await waitsFor(CHANGING, () => approve(id))).toBe(true);
  });
  it("so does a status written directly", async () => {
    const id = await reviewing(alice);
    const w = await one("select withdrawal_terms(w) t, round from withdrawals w where id = $1", [id]);
    await owner.query("insert into withdrawal_votes values ($1,$2,$3,$4,'a direct vote note')", [
      id,
      w.round,
      approver.id,
      w.t,
    ]);
    expect(
      await waitsFor(CHANGING, () => owner.query("update withdrawals set status = 'APPROVED' where id = $1", [id])),
    ).toBe(true);
  });
  it("two checks do not wait for each other", async () => {
    expect(await waitsFor(CHECKING, () => ask(alice))).toBe(false);
  });
  /** While a step waits for what `block` holds, the audit chain must still be free for whoever holds it. */
  async function auditFreeWhile(block: string, params: unknown[], step: () => Promise<unknown>): Promise<void> {
    const c = await owner.connect();
    try {
      await c.query("begin");
      await c.query(block, params);
      let finished = false;
      const p = step().finally(() => {
        finished = true;
      });
      await new Promise((x) => setTimeout(x, 500));
      expect(finished).toBe(false); // it really is waiting
      expect((await c.query("select pg_try_advisory_xact_lock(7002) ok")).rows[0].ok).toBe(true);
      await c.query("commit");
      await p;
    } finally {
      await c.query("rollback");
      c.release();
    }
  }
  const LEDGER = "select pg_advisory_xact_lock(7001)";
  it("cancelling takes the ledger before the audit chain", async () => {
    const id = await ask(alice);
    await auditFreeWhile(LEDGER, [], () => cancelWithdrawal(web, alice.session, id));
  });
  it("rejecting takes the ledger before the audit chain", async () => {
    const id = await reviewing(alice);
    const { t } = await one("select withdrawal_terms(w) t from withdrawals w where id = $1", [id]);
    await auditFreeWhile(LEDGER, [], () =>
      run(approver, "withdrawal_reject", id, t, "We could not approve this.", NOTE),
    );
  });
  it("a vote that reverses a deposit takes the ledger before the audit chain", async () => {
    const e = await one(
      "select e.id, t.id as tx from chain_events e join ledger_transactions t on t.chain_event_id = e.id join deposit_addresses d on d.id = e.deposit_address_id where d.user_id = $1",
      [alice.id],
    );
    await owner.query("update chain_events set orphaned = true where id = $1", [e.id]);
    const [a, b] = [await person("FINANCE"), await person("FINANCE")];
    const r = await run(a, "approval_request", "LEDGER_REVERSAL", JSON.stringify({ transactionId: e.tx }), REASON);
    await vote(b, r);
    await auditFreeWhile(LEDGER, [], () => vote(root1, r));
  });
  it("a vote that decides on an identity takes the record before the audit chain", async () => {
    const k = await one(
      "insert into kyc_records(user_id,provider,provider_ref,status,result_version,documents,flags,expires_at) values ($1,'SANDBOX',$2,'IN_REVIEW',1,'{PASSPORT,PROOF_OF_ADDRESS}','{PEP}','2040-01-01') returning id",
      [alice.id, randomUUID()],
    );
    const r = await run(
      compliance,
      "approval_request",
      "KYC_APPROVE_FLAGGED",
      JSON.stringify({ recordId: k.id, version: 1 }),
      REASON,
    );
    await auditFreeWhile("select 1 from kyc_records where id = $1 for update", [k.id], () => vote(compliance2, r));
  });
  it("a vote that changes an administrator takes the quorum lock before the audit chain", async () => {
    const a = await person("SUPPORT");
    const r = await run(
      root1,
      "approval_request",
      "ADMIN_ROLES",
      JSON.stringify({ adminId: a.id, roles: ["CONTENT"] }),
      REASON,
    );
    await auditFreeWhile("select pg_advisory_xact_lock(7003)", [], () => vote(root2, r));
  });
  it("a pause locks the requests before the audit chain, as a cancellation does", async () => {
    const id = await ask(alice);
    const c = await owner.connect();
    try {
      await c.query("begin");
      await c.query("select 1 from withdrawals where id = $1 for update", [id]); // a cancellation in progress
      const p = pause(root1, "EMERGENCY");
      await new Promise((x) => setTimeout(x, 500));
      const free = await c.query("select pg_try_advisory_xact_lock(7002) ok");
      expect(free.rows[0].ok).toBe(true);
      await c.query("commit");
      await p;
    } finally {
      await c.query("rollback");
      c.release();
    }
  });
});

describe("overdue reviews", () => {
  const subject = "Overdue reviews: customers are waiting";
  const overdue = async () => (await worker.query("select overdue_alerts() n")).rows[0].n as number;
  const count = async (a: Admin) => (await mails(a.email)).filter((m) => m.subject === subject).length;
  it("alert every super administrator once a day, for pauses, frozen withdrawals and restrictions", async () => {
    const base = await overdue();
    const p = await pause(compliance, "PAIR", here.pair);
    expect(await overdue()).toBe(base);
    await owner.query("update withdrawal_pauses set review_at = now() - interval '1 minute' where id = $1", [p]);
    expect(await overdue()).toBe(base + 1);
    await resume(p);
    const id = await ask(alice);
    await run(approver, "withdrawal_freeze", id, MESSAGE, NOTE, days(2));
    await owner.query("update withdrawals set review_at = now() - interval '1 minute' where id = $1", [id]);
    expect(await overdue()).toBe(base + 1);
    const bob = await customer(here);
    await run(compliance, "user_suspend", bob.id, "SECURITY", MESSAGE, NOTE, days(2));
    await owner.query("update user_restrictions set review_at = now() - interval '1 minute' where user_id = $1", [
      bob.id,
    ]);
    expect(await overdue()).toBe(base + 2);
    const fresh = await person("SUPER_ADMIN");
    await overdue();
    await overdue();
    expect(await count(fresh)).toBe(1);
    expect(await count(compliance)).toBe(0);
    await owner.query("update email_outbox set created_at = now() - interval '25 hours' where recipient = $1", [
      fresh.email,
    ]);
    await overdue();
    expect(await count(fresh)).toBe(2);
    await owner.query("update withdrawals set review_at = now() + interval '9 days' where id = $1", [id]);
    await run(compliance, "user_reinstate", bob.id, NOTE);
    expect(await overdue()).toBe(base);
  });
});

describe("what customers see", () => {
  it("only the public message and date, only when it concerns them", async () => {
    await pause(compliance, "ASSET", here.asset);
    const [n] = await notices(alice);
    expect(Object.keys(n).sort()).toEqual(["message", "review_at", "scope", "subject"]);
    expect(JSON.stringify(n)).not.toContain(REASON);
    const elsewhere = await customer(await place());
    expect(await notices(elsewhere)).toEqual([]);
    await pause(compliance, "USER", elsewhere.id, { message: "Your withdrawals are paused for a check." });
    expect(await notices(alice)).toHaveLength(1);
    expect((await notices(elsewhere)).map((x) => x.message)).toEqual(["Your withdrawals are paused for a check."]);
  });
});

it("leaves the ledger and audit chains intact", async () => {
  expect(await verify(worker)).toEqual([]);
});
