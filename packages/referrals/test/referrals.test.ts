import { randomBytes, randomUUID } from "node:crypto";
import { hashToken } from "@platform/auth/crypto";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, inject, it } from "vitest";
import { observed } from "../../db/test/support.ts";
import { CODE, myReferrals, programme, referralCode, summary } from "../src/index.ts";

const urls = inject("urls");
const owner = new pg.Pool({ connectionString: urls.migrate });
const web = new pg.Pool({ connectionString: urls.web });
const worker = new pg.Pool({ connectionString: urls.worker });
const admin = new pg.Pool({ connectionString: urls.admin });
const superuser = new pg.Pool({ connectionString: urls.superuser });
const one = async (text: string, params: unknown[] = []) => (await owner.query(text, params)).rows[0];
const REASON = "Reason for this test";
let terms = "";
beforeAll(async () => {
  await owner.query(
    "update jurisdictions set registration_enabled = true, legal_evidence = 'TEST ONLY evidence' where code = 'AT'",
  );
  terms = (
    await one(
      "insert into legal_documents(kind,jurisdiction,version,body,published_at) values ('TERMS','AT',$1,'Test terms',now()) returning id",
      [100000 + randomBytes(2).readUInt16BE()],
    )
  ).id;
});
afterAll(async () => {
  await owner.query("update jurisdictions set registration_enabled = false where code = 'AT'");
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
const tick = async () => (await worker.query("select referrals_process() n")).rows[0].n as number;

// ---------- people ----------
interface Staff {
  id: string;
  token: Buffer;
}
async function person(role: string): Promise<Staff> {
  const { id } = await one("insert into admin_users(email,status) values ($1,'ACTIVE') returning id", [
    `${randomUUID()}@a.invalid`,
  ]);
  await owner.query("insert into admin_user_roles values ($1,$2)", [id, role]);
  const token = hashToken(randomUUID());
  await owner.query("insert into admin_sessions(admin_id,token_hash,ip,user_agent) values ($1,$2,'t','t')", [
    id,
    token,
  ]);
  return { id, token };
}
const run = async (a: Staff, fn: string, ...args: unknown[]) =>
  (await admin.query(`select ${fn}(${["$1", ...args.map((_, i) => `$${i + 2}`)].join(",")}) v`, [a.token, ...args]))
    .rows[0].v;
async function approved(kind: string, payload: object): Promise<string> {
  const [a, b] = [await person("FINANCE"), await person("SUPER_ADMIN")];
  const id = await run(a, "approval_request", kind, JSON.stringify(payload), REASON);
  expect(await code(run(a, "approval_vote", id, true, ""))).toBe("SELF_APPROVAL");
  await run(b, "approval_vote", id, true, "");
  return id;
}

interface Customer {
  id: string;
  email: string;
  session: string;
  device: Buffer;
}
let phones = 0;
async function customer(
  over: { first?: string; phone?: string; ip?: string; device?: Buffer; at?: string } = {},
): Promise<Customer> {
  const email = `${randomUUID()}@t.invalid`;
  const { id } = await one("insert into users(email,email_verified_at) values ($1,now()) returning id", [email]);
  const phone = over.phone ?? `+4420794${String(++phones).padStart(5, "0")}${randomBytes(1).readUInt8() % 10}`;
  await owner.query("insert into user_profiles values ($1,$2,'Obi','1990-01-01',$3,'AT','UTC')", [
    id,
    over.first ?? `A${randomBytes(4).toString("hex")}`,
    phone,
  ]);
  await owner.query("insert into user_credentials(user_id,password_hash) values ($1,'x')", [id]);
  await owner.query("insert into consents values ($1,$2,now(),$3)", [
    id,
    terms,
    over.ip ?? `10.0.${phones % 250}.${randomBytes(1).readUInt8()}`,
  ]);
  const device = over.device ?? randomBytes(32);
  const d = await one(
    "insert into devices(user_id,token_hash,user_agent,first_seen_at,last_seen_at) values ($1,$2,'t',now(),now()) returning id",
    [id, device],
  );
  const session = randomUUID();
  await owner.query(
    "insert into user_sessions(user_id,device_id,token_hash,ip,created_at,last_seen_at,reauth_at,expires_at) values ($1,$2,$3,'t',now(),now(),now(),now() + interval '12 hours')",
    [id, d.id, hashToken(session)],
  );
  return { id, email, session, device };
}
async function verify(c: Customer) {
  const docs = (await one("select kyc_documents from jurisdictions where code = 'AT'")).kyc_documents;
  await owner.query(
    "insert into kyc_records(user_id,provider,provider_ref,status,result_version,documents,expires_at,decided_at) values ($1,'SANDBOX',$2,'APPROVED',1,$3,'2040-01-01',now())",
    [c.id, randomUUID(), docs],
  );
}
/** Invited with the referrer's code, from the given address. */
async function invite(referrer: Customer, over: Parameters<typeof customer>[0] = {}, ip = "198.51.100.7") {
  const c = await customer(over);
  const attached = (
    await web.query("select referral_attach($1,$2,$3) v", [c.id, await referralCode(web, referrer.session), ip])
  ).rows[0].v;
  expect(attached).toBe(true);
  return c;
}

// ---------- money ----------
interface Unit {
  pair: string;
  network: string;
}
async function unit(): Promise<Unit> {
  const symbol = `F${randomBytes(4).toString("hex").toUpperCase()}`;
  const a = await one("insert into assets(symbol,name,active) values ($1,'T',true) returning id", [symbol]);
  const n = await one(
    "insert into networks(code,name,family,chain_id,is_test,active) values ($1,$2,'EVM',$3,true,true) returning id",
    [symbol, `Net ${symbol}`, randomBytes(4).readUInt32BE() + 1],
  );
  const p = await one(
    "insert into asset_networks(asset_id,network_id,decimals,required_confirmations) values ($1,$2,8,1) returning id",
    [a.id, n.id],
  );
  return { pair: p.id, network: n.id };
}
const evm = () => `0x${randomBytes(20).toString("hex")}`;
async function deposit(c: Customer, u: Unit, amount: bigint) {
  const txid = randomBytes(32).toString("hex");
  const d = await one(
    "insert into deposit_addresses(user_id,asset_network_id,address) values ($1,$2,$3) returning id",
    [c.id, u.pair, evm()],
  );
  const e = await one(
    "insert into chain_events(deposit_address_id,asset_network_id,network_id,txid,output_index,amount,confirmations) values ($1,$2,$3,$4,0,$5,9) returning id",
    [d.id, u.pair, u.network, txid, amount.toString()],
  );
  await observed(owner, e.id);
  await owner.query("select ledger_credit_deposit($1)", [e.id]);
  await owner.query(
    "insert into deposits(user_id,network_id,txid,output_index,asset_network_id,amount,status,chain_event_id) values ($1,$2,$3,0,$4,$5,'CREDITED',$6)",
    [c.id, u.network, txid, u.pair, amount.toString(), e.id],
  );
}
const account = async (k: string, u: Unit, user: string | null) =>
  (await one("select ledger_account($1,$2,$3) v", [k, u.pair, user])).v as string;
const balance = async (k: string, u: Unit, user: string | null) =>
  BigInt((await one("select balance::text b from ledger_accounts where id = $1", [await account(k, u, user)])).b);
/** Fee revenue, earned the way the platform earns it: from a customer's completed withdrawal. */
async function earn(u: Unit, fee: bigint) {
  const c = await customer();
  await deposit(c, u, 1000n);
  const id = randomUUID();
  const h = (await one("select ledger_hold_withdrawal($1,$2,$3,$4) v", [randomUUID(), c.id, u.pair, "500"])).v;
  const address = evm();
  const txid = randomBytes(32).toString("hex");
  const saved = await one(
    "insert into withdrawal_addresses(user_id,network_id,address,address_key,label) values ($1,$2,$3,lower($3),'Test') returning id",
    [c.id, u.network, address],
  );
  const net = (500n - fee).toString();
  await raw(
    "insert into withdrawals(id,user_id,asset_network_id,address_id,address,amount,fee,net,request_key,hold_id,status,risks,approvals_needed) values ($1,$2,$3,$4,$5,500,$6,$7,$8,$9,'COMPLETED','{}',1)",
    [id, c.id, u.pair, saved.id, address, fee.toString(), net, randomUUID(), h],
  );
  await raw(
    "insert into withdrawal_executions(withdrawal_id,round,terms,status,provider,txid) values ($1,1,'x','COMPLETED','SANDBOX',$2)",
    [id, txid],
  );
  for (const s of ["cp_worker", "cp_verifier"]) {
    await owner.query(
      "insert into outgoing_observations(source,network_id,txid,output_index,asset_network_id,address_key,amount,height,block_hash) values ($1,$2,$3,0,$4,$5,$6,10,'x')",
      [s, u.network, txid, u.pair, address, net],
    );
  }
  const held = await account("CUSTOMER_WITHDRAWAL_HOLD", u, c.id);
  await owner.query("select ledger_post($1,'WITHDRAWAL_SETTLE',$2,$3,$4,null,null)", [
    `settle:${id}`,
    held,
    await account("CUSTODY", u, null),
    net,
  ]);
  await owner.query("select ledger_post($1,'WITHDRAWAL_FEE',$2,$3,$4,null,null)", [
    `fee:${id}`,
    held,
    await account("FEE_REVENUE", u, null),
    fee.toString(),
  ]);
}
const fund = (u: Unit, amount: bigint) => approved("REWARD_FUNDING", { pairId: u.pair, amount: amount.toString() });
const open = (u: Unit, over: object = {}) =>
  approved("REFERRAL_PROGRAMME", {
    active: true,
    pairId: u.pair,
    reward: "10",
    minDeposit: "100",
    withinDays: 30,
    holdDays: 0,
    monthlyCap: 5,
    ...over,
  });
const state = async (c: Customer) => one("select * from referrals where referred_id = $1", [c.id]);
const verified = async () => (await one("select count(*)::int n from ledger_verify()")).n as number;

beforeEach(async () => {
  // Other test files may leave referrals waiting; this file's tests start from a closed programme.
  await approved("REFERRAL_PROGRAMME", { active: false });
});

describe("the reward fund", () => {
  it("is filled only from fee revenue, never beyond it, and only by two people", async () => {
    const u = await unit();
    await earn(u, 50n);
    expect(await code(fund(u, 60n))).toMatch(/violates check constraint|balance/);
    await fund(u, 40n);
    expect([await balance("FEE_REVENUE", u, null), await balance("REWARD_FUND", u, null)]).toEqual([10n, 40n]);
    for (const role of ["SUPPORT", "COMPLIANCE", "CONTENT", "AUDITOR", "TREASURY", "WITHDRAWAL_APPROVER"]) {
      expect(await code(run(await person(role), "approval_request", "REWARD_FUNDING", "{}", REASON)), role).toBe(
        "FORBIDDEN",
      );
    }
    expect(await verified()).toBe(0);
  });
  it("cannot be paid into or out of in any other way", async () => {
    const u = await unit();
    const c = await customer();
    await deposit(c, u, 100n);
    await earn(u, 30n);
    await fund(u, 20n); // so that only the rules, not an empty fund, can refuse
    const post = (kind: string, debit: string, credit: string) =>
      code(owner.query("select ledger_post($1,$2,$3,$4,5,null,null)", [randomUUID(), kind, debit, credit]));
    const [custody, fees, fundAccount, available, hold] = [
      await account("CUSTODY", u, null),
      await account("FEE_REVENUE", u, null),
      await account("REWARD_FUND", u, null),
      await account("CUSTOMER_AVAILABLE", u, c.id),
      await account("CUSTOMER_WITHDRAWAL_HOLD", u, c.id),
    ];
    for (const [kind, debit, credit] of [
      ["REWARD_FUNDING", available, fundAccount], // from a customer
      ["REWARD_FUNDING", custody, fundAccount], // from custody
      ["REFERRAL_REWARD", custody, available], // not from the fund
      ["REFERRAL_REWARD", fees, available], // straight from fee revenue
      ["REFERRAL_REWARD", available, fundAccount], // backwards
      ["REFERRAL_REWARD", fundAccount, hold], // into a reservation
      ["DEPOSIT", fundAccount, available], // another kind
    ] as const) {
      expect(await post(kind, debit, credit), `${kind}`).not.toBe("OK");
    }
    // A reward is for one customer, never more than the fund holds.
    expect(
      await code(
        owner.query("select ledger_post($1,'REFERRAL_REWARD',$2,$3,21,null,null)", [
          randomUUID(),
          fundAccount,
          available,
        ]),
      ),
    ).toMatch(/violates check constraint|balance/);
    expect(await verified()).toBe(0);
  });
});

describe("codes and invitations", () => {
  it("each customer has one code, the same every time", async () => {
    const c = await customer();
    const codes = await Promise.all([referralCode(web, c.session), referralCode(web, c.session)]);
    expect(codes[0]).toMatch(CODE);
    expect(codes[1]).toBe(codes[0]);
    expect(await referralCode(web, c.session)).toBe(codes[0]);
    expect(await code(referralCode(web, "not a session"))).toBe("UNAUTHENTICATED");
    expect(await code(owner.query("update referral_codes set code = 'AAAAAAAA' where user_id = $1", [c.id]))).toMatch(
      /append-only/,
    );
  });
  it("are attached once, at registration, and never to oneself", async () => {
    const a = await customer();
    const ref = await referralCode(web, a.session);
    const attach = async (user: string, c: string) =>
      (await web.query("select referral_attach($1,$2,'198.51.100.1') v", [user, c])).rows[0].v;
    const b = await customer();
    expect(await attach(b.id, "NOPE2345")).toBe(false);
    expect(await attach(a.id, ref)).toBe(false);
    expect(await attach(b.id, ` ${ref.toLowerCase()} `)).toBe(true);
    expect(await attach(b.id, ref)).toBe(false);
    const late = await customer();
    await raw("update users set created_at = now() - interval '2 hours' where id = $1", [late.id]);
    expect(await attach(late.id, ref)).toBe(false);
    const d = await customer();
    await raw("update users set status = 'SUSPENDED' where id = $1", [a.id]);
    expect(await attach(d.id, ref)).toBe(false);
    await raw("update users set status = 'ACTIVE' where id = $1", [a.id]);
    for (const sql of [
      "update referrals set referrer_id = $1 where referred_id = $1",
      "delete from referrals where referred_id = $1",
      "update referrals set created_at = now() where referred_id = $1",
    ]) {
      expect(await code(owner.query(sql, [b.id])), sql).toMatch(/permanent|violates/);
    }
    expect(await code(web.query("select * from referrals"))).toMatch(/permission denied/);
    expect(await code(web.query("select referrals_process()"))).toMatch(/permission denied/);
  });
});

describe("rewards", () => {
  it("are paid once, from the fund, when the invited customer is verified and has deposited enough", async () => {
    const u = await unit();
    await earn(u, 100n);
    await fund(u, 50n);
    await open(u);
    const a = await customer();
    await verify(a);
    const b = await invite(a);
    await deposit(b, u, 150n);
    await tick();
    expect((await state(b)).status).toBe("PENDING"); // not verified yet
    await verify(b);
    await Promise.all([tick(), tick()]);
    await tick();
    const s = await state(b);
    expect(s.status).toBe("REWARDED");
    expect(await balance("CUSTOMER_AVAILABLE", u, a.id)).toBe(10n);
    expect(await balance("REWARD_FUND", u, null)).toBe(40n);
    expect((await one("select kind from ledger_transactions where id = $1", [s.transaction_id])).kind).toBe(
      "REFERRAL_REWARD",
    );
    expect(
      (
        await one(
          "select count(*)::int n from email_outbox where recipient = $1 and subject = 'Referral reward credited'",
          [a.email],
        )
      ).n,
    ).toBe(1);
    const mine = await myReferrals(web, a.session);
    expect(mine).toEqual([expect.objectContaining({ status: "REWARDED", reward: "10", decimals: 8 })]);
    expect(JSON.stringify(mine)).not.toContain(b.email);
    expect(JSON.stringify(mine)).not.toContain(b.id);
    expect(summary(mine)).toEqual({ invited: 1, eligible: 1, rewarded: 1 });
    expect(await myReferrals(web, b.session)).toEqual([]);
    expect(await verified()).toBe(0);
    for (const set of ["status = 'QUALIFIED'", "reward = 99", "transaction_id = null, status = 'PENDING'"]) {
      expect(await code(owner.query(`update referrals set ${set} where referred_id = $1`, [b.id])), set).toMatch(
        /permanent|violates/,
      );
    }
  });
  it("count only deposits made after joining, on the programme's asset, and expire", async () => {
    const [u, other] = [await unit(), await unit()];
    await earn(u, 100n);
    await fund(u, 50n);
    await open(u, { withinDays: 5 });
    const a = await customer();
    await verify(a);
    const b = await invite(a);
    await verify(b);
    await deposit(b, other, 500n);
    await tick();
    expect((await state(b)).status).toBe("PENDING");
    await raw("update deposits set created_at = now() - interval '1 day' where user_id = $1", [b.id]);
    await deposit(b, u, 99n);
    await tick();
    expect((await state(b)).status).toBe("PENDING");
    await raw("update referrals set created_at = now() - interval '6 days' where referred_id = $1", [b.id]);
    await tick();
    expect((await state(b)).status).toBe("EXPIRED");
  });
  it("wait for the hold, the monthly cap and an empty fund, without being lost", async () => {
    const u = await unit();
    await earn(u, 100n);
    await fund(u, 15n);
    await open(u, { holdDays: 7, monthlyCap: 1 });
    const a = await customer();
    await verify(a);
    const [b, c] = [await invite(a), await invite(a)];
    for (const x of [b, c]) {
      await verify(x);
      await deposit(x, u, 100n);
    }
    await tick();
    expect([(await state(b)).status, (await state(c)).status]).toEqual(["QUALIFIED", "QUALIFIED"]);
    expect(await balance("CUSTOMER_AVAILABLE", u, a.id)).toBe(0n);
    // Terms are fixed once qualified: a smaller reward later does not change this one.
    await open(u, { holdDays: 7, monthlyCap: 1, reward: "1" });
    await raw("update referrals set available_at = now() - interval '1 minute' where referrer_id = $1", [a.id]);
    await tick();
    const paid = [await state(b), await state(c)].filter((x) => x.status === "REWARDED");
    expect(paid).toHaveLength(1); // the cap
    expect(await balance("CUSTOMER_AVAILABLE", u, a.id)).toBe(10n);
    await raw(
      "update referrals set decided_at = now() - interval '31 days' where referrer_id = $1 and status = 'REWARDED'",
      [a.id],
    );
    await tick();
    // 5 left in the fund, 10 owed: it waits, and finance is told once.
    expect([(await state(b)).status, (await state(c)).status].sort()).toEqual(["QUALIFIED", "REWARDED"]);
    await tick();
    const told = await one(
      "select count(*)::int n from email_outbox where subject = 'Reward fund is empty' and created_at > now() - interval '1 minute'",
    );
    expect(told.n).toBeGreaterThan(0);
    const perPerson = await one(
      "select max(n)::int m from (select count(*) n from email_outbox where subject = 'Reward fund is empty' and created_at > now() - interval '1 minute' group by recipient) x",
    );
    expect(perPerson.m).toBe(1);
    await fund(u, 10n);
    await tick();
    expect([(await state(b)).status, (await state(c)).status]).toEqual(["REWARDED", "REWARDED"]);
    expect(await balance("CUSTOMER_AVAILABLE", u, a.id)).toBe(20n);
    expect(await verified()).toBe(0);
  });
  it("are refused when the two accounts look like one person or household", async () => {
    const u = await unit();
    await earn(u, 100n);
    await fund(u, 100n);
    await open(u, { holdDays: 3 });
    const a = await customer({ first: "Ada" });
    await verify(a);
    const aIp = (await one("select ip from consents where user_id = $1", [a.id])).ip;
    const cases: [string, Customer][] = [
      ["SAME_PERSON", await invite(a, { first: "Ada" })],
      [
        "SAME_PHONE",
        await invite(a, { phone: (await one("select phone from user_profiles where user_id = $1", [a.id])).phone }),
      ],
      ["SAME_NETWORK", await invite(a, {}, aIp)],
    ];
    for (const [, x] of cases) {
      await verify(x);
      await deposit(x, u, 100n);
    }
    const fine = await invite(a);
    await verify(fine);
    await deposit(fine, u, 100n);
    await tick();
    for (const [why, x] of cases) {
      expect(await state(x), why).toMatchObject({ status: "REJECTED", reason: why });
    }
    expect((await state(fine)).status).toBe("QUALIFIED");
    // Checked again before paying: the referrer was restricted meanwhile.
    await raw("update referrals set available_at = now() - interval '1 minute' where referred_id = $1", [fine.id]);
    await raw("update users set status = 'SUSPENDED' where id = $1", [a.id]);
    await tick();
    expect(await state(fine)).toMatchObject({ status: "REJECTED", reason: "REFERRER_INELIGIBLE" });
    await raw("update users set status = 'ACTIVE' where id = $1", [a.id]);
    expect(await balance("CUSTOMER_AVAILABLE", u, a.id)).toBe(0n);
    const mine = await myReferrals(web, a.session);
    expect(summary(mine)).toEqual({ invited: 4, eligible: 0, rewarded: 0 });
  });
  it("can be stopped by finance before they are paid", async () => {
    const u = await unit();
    await earn(u, 100n);
    await fund(u, 100n);
    await open(u, { holdDays: 3 });
    const a = await customer();
    await verify(a);
    const b = await invite(a);
    await verify(b);
    await deposit(b, u, 100n);
    await tick();
    expect((await state(b)).status).toBe("QUALIFIED");
    for (const role of ["SUPPORT", "COMPLIANCE", "AUDITOR"]) {
      expect(await code(run(await person(role), "referral_reject", b.id, REASON)), role).toBe("FORBIDDEN");
    }
    const f = await person("FINANCE");
    expect(await code(run(f, "referral_reject", b.id, "short"))).toBe("INVALID_INPUT");
    await owner.query("update admin_sessions set reauth_at = now() - interval '6 minutes' where admin_id = $1", [f.id]);
    expect(await code(run(f, "referral_reject", b.id, REASON))).toBe("REAUTH_REQUIRED");
    await owner.query("update admin_sessions set reauth_at = now() where admin_id = $1", [f.id]);
    await run(f, "referral_reject", b.id, REASON);
    expect(await code(run(f, "referral_reject", b.id, REASON))).toBe("NOT_FOUND");
    await raw("update referrals set available_at = now() - interval '1 minute' where referred_id = $1", [b.id]);
    await tick();
    expect(await state(b)).toMatchObject({ status: "REJECTED", reason: "STAFF" });
    expect(await balance("CUSTOMER_AVAILABLE", u, a.id)).toBe(0n);
    const audit = await one(
      "select count(*)::int n from audit_logs where action = 'referral.rejected' and target = $1 and actor_id = $2",
      [b.id, f.id],
    );
    expect(audit.n).toBe(1);
  });
  it("nothing qualifies while the programme is closed, and its terms are checked", async () => {
    const u = await unit();
    expect((await programme(web))?.active).toBe(false);
    const a = await customer();
    await verify(a);
    const b = await invite(a);
    await verify(b);
    await deposit(b, u, 1000n);
    await tick();
    expect((await state(b)).status).toBe("PENDING");
    const [x, y] = [await person("FINANCE"), await person("SUPER_ADMIN")];
    for (const p of [
      { active: "yes" },
      { active: true, pairId: randomUUID(), reward: "1", minDeposit: "1", withinDays: 1, holdDays: 0, monthlyCap: 1 },
      { active: true, pairId: u.pair, reward: "0", minDeposit: "1", withinDays: 1, holdDays: 0, monthlyCap: 1 },
      { active: true, pairId: u.pair, reward: "1", minDeposit: "1", withinDays: 0, holdDays: 0, monthlyCap: 1 },
      { active: true, pairId: u.pair, reward: "1", minDeposit: "1", withinDays: 1, holdDays: -1, monthlyCap: 1 },
      { active: true, pairId: u.pair, reward: "1", minDeposit: "1", withinDays: 1, holdDays: 0, monthlyCap: 0 },
      { active: true, pairId: u.pair, reward: "1.5", minDeposit: "1", withinDays: 1, holdDays: 0, monthlyCap: 1 },
      { active: true, pairId: u.pair, reward: "1" },
      {},
    ]) {
      const id = await run(x, "approval_request", "REFERRAL_PROGRAMME", JSON.stringify(p), REASON);
      expect(await code(run(y, "approval_vote", id, true, "")), JSON.stringify(p)).toMatch(
        /INVALID_INPUT|violates|null value|invalid input syntax/,
      );
    }
  });
});

describe("and at the edges", () => {
  async function qualified(u: Unit, over: object = {}) {
    await open(u, over);
    const a = await customer();
    await verify(a);
    const b = await invite(a);
    await verify(b);
    await deposit(b, u, 100n);
    await tick();
    return { a, b };
  }
  it("funding takes whole smallest units, written out", async () => {
    const u = await unit();
    await earn(u, 50n);
    for (const amount of ["1e1", "10.0", "0", "-5", " 10"]) {
      expect(await code(approved("REWARD_FUNDING", { pairId: u.pair, amount })), amount).toMatch(
        /INVALID_INPUT|amount must be|violates/,
      );
    }
    expect(await balance("REWARD_FUND", u, null)).toBe(0n);
  });
  it("only finance and super administrators change the programme", async () => {
    for (const role of ["SUPPORT", "COMPLIANCE", "CONTENT", "AUDITOR", "TREASURY", "WITHDRAWAL_APPROVER"]) {
      expect(
        await code(run(await person(role), "approval_request", "REFERRAL_PROGRAMME", '{"active":false}', REASON)),
        role,
      ).toBe("FORBIDDEN");
    }
  });
  it("a programme needs an asset in service and all of its periods", async () => {
    const u = await unit();
    await raw("update assets set active = false where id = (select asset_id from asset_networks where id = $1)", [
      u.pair,
    ]);
    expect(await code(open(u))).toMatch(/INVALID_INPUT/);
    const v = await unit();
    for (const missing of ["withinDays", "holdDays", "monthlyCap"]) {
      const p: Record<string, unknown> = {
        active: true,
        pairId: v.pair,
        reward: "1",
        minDeposit: "1",
        withinDays: 1,
        holdDays: 0,
        monthlyCap: 1,
      };
      delete p[missing];
      expect(await code(approved("REFERRAL_PROGRAMME", p)), missing).toMatch(/violates|null value|INVALID_INPUT/);
    }
  });
  it("leaves other approvals working", async () => {
    const [a, b] = [await person("COMPLIANCE"), await person("SUPER_ADMIN")];
    const title = `News ${randomUUID()}`;
    const id = await run(
      a,
      "approval_request",
      "ANNOUNCEMENT",
      JSON.stringify({ kind: "ANNOUNCEMENT", title, body: "The full text of it." }),
      REASON,
    );
    await run(b, "approval_vote", id, true, "");
    expect((await one("select title from announcements where request_id = $1", [id])).title).toBe(title);
  });
  it("a referral to oneself cannot even be stored", async () => {
    const c = await customer();
    expect(
      await code(owner.query("insert into referrals(referred_id,referrer_id,ip) values ($1,$1,'x')", [c.id])),
    ).toMatch(/violates check constraint/);
  });
  it("only credited deposits made after joining count", async () => {
    const u = await unit();
    await open(u);
    const a = await customer();
    await verify(a);
    const b = await invite(a);
    await verify(b);
    await deposit(b, u, 100n);
    await raw("update deposits set created_at = now() - interval '1 day' where user_id = $1", [b.id]);
    await raw(
      "insert into deposits(user_id,network_id,txid,output_index,asset_network_id,amount,status) values ($1,$2,$3,0,$4,500,'CONFIRMING')",
      [b.id, u.network, randomBytes(32).toString("hex"), u.pair],
    );
    await tick();
    expect((await state(b)).status).toBe("PENDING");
    await deposit(b, u, 100n);
    await tick();
    expect((await state(b)).status).toBe("QUALIFIED");
  });
  it("the terms of a qualified referral cannot be edited", async () => {
    const u = await unit();
    const { b } = await qualified(u, { holdDays: 7 });
    for (const set of ["reward = 99", "asset_network_id = null"]) {
      expect(await code(owner.query(`update referrals set ${set} where referred_id = $1`, [b.id])), set).toMatch(
        /permanent|violates/,
      );
    }
  });
  it("an invited customer who is restricted before payment ends it", async () => {
    const u = await unit();
    await earn(u, 100n);
    await fund(u, 50n);
    const { a, b } = await qualified(u, { holdDays: 3 });
    await raw("update referrals set available_at = now() - interval '1 minute' where referred_id = $1", [b.id]);
    await raw("update users set status = 'SUSPENDED' where id = $1", [b.id]);
    await tick();
    expect(await state(b)).toMatchObject({ status: "REJECTED", reason: "REFERRED_INELIGIBLE" });
    expect(await balance("CUSTOMER_AVAILABLE", u, a.id)).toBe(0n);
  });
  it("the monthly cap alone holds payments back, and a paid referral cannot be stopped", async () => {
    const u = await unit();
    await earn(u, 100n);
    await fund(u, 100n);
    await open(u, { monthlyCap: 1 });
    const a = await customer();
    await verify(a);
    const [b, c] = [await invite(a), await invite(a)];
    for (const x of [b, c]) {
      await verify(x);
      await deposit(x, u, 100n);
    }
    await tick();
    const states = [(await state(b)).status, (await state(c)).status].sort();
    expect(states).toEqual(["QUALIFIED", "REWARDED"]);
    expect(await balance("CUSTOMER_AVAILABLE", u, a.id)).toBe(10n);
    const paid = (await state(b)).status === "REWARDED" ? b : c;
    expect(await code(run(await person("FINANCE"), "referral_reject", paid.id, REASON))).toBe("NOT_FOUND");
  });
  it("tells finance once a day that the fund is empty", async () => {
    const u = await unit();
    const { b } = await qualified(u);
    expect((await state(b)).status).toBe("QUALIFIED");
    await tick();
    await tick();
    const { m } = await one(
      "select max(n)::int m from (select count(*) n from email_outbox where subject = 'Reward fund is empty' and created_at > now() - interval '1 day' group by recipient) x",
    );
    expect(m).toBe(1);
    // A day later, still empty: they are told again.
    await raw("update email_outbox set created_at = now() - interval '2 days' where subject = 'Reward fund is empty'");
    await tick();
    const again = await one(
      "select count(*)::int n from email_outbox where subject = 'Reward fund is empty' and created_at > now() - interval '1 minute'",
    );
    expect(again.n).toBeGreaterThan(0);
  });
});
