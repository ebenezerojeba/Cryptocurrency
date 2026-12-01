import { randomBytes, randomUUID } from "node:crypto";
import { hashToken } from "@platform/auth/crypto";
import { verify } from "@platform/ledger";
import { toChecksum } from "@platform/wallet";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, inject, it } from "vitest";
import { observed } from "../../db/test/support.ts";
import {
  addAddress,
  cancelWithdrawal,
  removeAddress,
  requestWithdrawal,
  sandboxScreener,
  screenWithdrawals,
  toUnits,
} from "../src/index.ts";

const urls = inject("urls");
const owner = new pg.Pool({ connectionString: urls.migrate });
const web = new pg.Pool({ connectionString: urls.web, max: 20 });
const worker = new pg.Pool({ connectionString: urls.worker });
const admin = new pg.Pool({ connectionString: urls.admin, max: 20 });
const one = async (text: string, params: unknown[] = []) => (await owner.query(text, params)).rows[0];
const REASON = "Reason for this test";
const NOTE = "Checked the request";
const MESSAGE = "We could not approve this request.";
const evm = () => toChecksum(`0x${randomBytes(20).toString("hex")}`);
const key = () => randomUUID();
const days = (n: number) => new Date(Date.now() + n * 86_400_000);

interface Customer {
  id: string;
  session: string;
  email: string;
}
let network: string;
let pair: string;
let alice: Customer;
let address: string;

async function makeSession(userId: string): Promise<string> {
  const d = await one(
    "insert into devices(user_id,token_hash,user_agent,first_seen_at,last_seen_at) values ($1,$2,'t',now() - interval '9 days',now()) returning id",
    [userId, randomBytes(32)],
  );
  const token = randomUUID();
  await owner.query(
    "insert into user_sessions(user_id,device_id,token_hash,ip,created_at,last_seen_at,reauth_at,expires_at) values ($1,$2,$3,'t',now(),now(),now(),now() + interval '12 hours')",
    [userId, d.id, hashToken(token)],
  );
  return token;
}
async function customer(amount = 1000n, unit = pair): Promise<Customer> {
  const email = `${randomUUID()}@t.invalid`;
  const { id } = await one("insert into users(email,email_verified_at) values ($1,now()) returning id", [email]);
  await owner.query("insert into user_profiles values ($1,'Ada','Obi','1990-01-01','+442079460018','DK','UTC')", [id]);
  await owner.query(
    "insert into user_credentials(user_id,password_hash,totp_secret,totp_enabled_at) values ($1,'x','x',now() - interval '30 days')",
    [id],
  );
  await owner.query(
    "insert into kyc_records(user_id,provider,provider_ref,status,result_version,documents,expires_at) values ($1,'SANDBOX',$2,'APPROVED',1,'{PASSPORT,PROOF_OF_ADDRESS}','2040-01-01')",
    [id, randomUUID()],
  );
  if (amount > 0n) await fund(id, amount, unit);
  return { id, session: await makeSession(id), email };
}
async function fund(userId: string, amount: bigint, unit = pair): Promise<void> {
  const n = (await one("select network_id from asset_networks where id = $1", [unit])).network_id;
  const a = await one(
    "insert into deposit_addresses(user_id,asset_network_id,address) values ($1,$2,$3) returning id",
    [userId, unit, evm()],
  );
  const e = await one(
    "insert into chain_events(deposit_address_id,asset_network_id,network_id,txid,output_index,amount,confirmations) values ($1,$2,$3,$4,0,$5,9) returning id",
    [a.id, unit, n, randomBytes(32).toString("hex"), amount.toString()],
  );
  await observed(owner, e.id);
  await owner.query("select ledger_credit_deposit($1)", [e.id]);
}
/** A saved address old enough to use and to raise no flag. */
async function saved(c: Customer, text = evm(), net = network): Promise<string> {
  const { id } = await one(
    "insert into withdrawal_addresses(user_id,network_id,address,address_key,label,created_at,usable_at) values ($1,$2,$3,$4,'Mine',now() - interval '9 days',now() - interval '8 days') returning id",
    [c.id, net, text, text.toLowerCase()],
  );
  return id;
}
const balances = async (c = alice, unit = pair) => {
  const { rows } = await owner.query(
    "select kind, balance::text b from ledger_accounts where user_id = $1 and asset_network_id = $2",
    [c.id, unit],
  );
  const get = (k: string) => BigInt(rows.find((r) => r.kind === k)?.b ?? "0");
  return [get("CUSTOMER_AVAILABLE"), get("CUSTOMER_WITHDRAWAL_HOLD")];
};
const ask = (amount: bigint, extra: Partial<{ c: Customer; addressId: string; pairId: string; key: string }> = {}) =>
  requestWithdrawal(web, (extra.c ?? alice).session, {
    pairId: extra.pairId ?? pair,
    addressId: extra.addressId ?? address,
    amount,
    key: extra.key ?? key(),
  });
const row = (id: string) =>
  one(
    "select *, amount::text as amount_text, encode(withdrawal_terms(w), 'hex') as terms from withdrawals w where id = $1",
    [id],
  );
const clear = { name: "TEST", screenAddress: async () => [] as string[] };
const screen = (s: typeof clear | undefined = clear) => screenWithdrawals(worker, s);
const subjects = async (email: string) =>
  (
    await owner.query("select subject from email_outbox where recipient = $1 order by created_at, ctid", [email])
  ).rows.map((r) => r.subject);

interface Admin {
  id: string;
  token: Buffer;
  email: string;
}
async function person(role: string, email = `${randomUUID()}@a.invalid`): Promise<Admin> {
  const { id } = await one("insert into admin_users(email,status) values ($1,'ACTIVE') returning id", [email]);
  await owner.query("insert into admin_user_roles values ($1,$2)", [id, role]);
  const token = hashToken(randomUUID());
  await owner.query("insert into admin_sessions(admin_id,token_hash,ip,user_agent) values ($1,$2,'t','t')", [
    id,
    token,
  ]);
  return { id, token, email };
}
let approver: Admin;
let approver2: Admin;
const run = async (a: Admin, fn: string, ...args: unknown[]) =>
  (await admin.query(`select ${fn}(${["$1", ...args.map((_, i) => `$${i + 2}`)].join(",")}) v`, [a.token, ...args]))
    .rows[0].v;
const terms = async (id: string) => Buffer.from((await row(id)).terms, "hex");
const take = (id: string, a = approver) => run(a, "withdrawal_take", id);
const approve = async (id: string, a = approver, t?: Buffer) =>
  run(a, "withdrawal_approve", id, t ?? (await terms(id)), NOTE);
const reject = async (id: string, a = approver) => run(a, "withdrawal_reject", id, await terms(id), MESSAGE, NOTE);
const freeze = (id: string, a = approver, review: Date | null = days(5)) =>
  run(a, "withdrawal_freeze", id, "We are checking this request.", NOTE, review);
const backed = (status = "OK", unit = pair) =>
  owner.query(
    "insert into reconciliation_runs(asset_network_id,custody,ledger,liabilities,uncredited,status) values ($1,1,1,1,0,$2)",
    [unit, status],
  );
/** Requested, screened and taken into review. */
async function reviewing(amount = 100n, c = alice, addressId = address): Promise<string> {
  const id = await ask(amount, { c, addressId });
  await screen();
  await take(id);
  return id;
}

beforeAll(async () => {
  approver = await person("WITHDRAWAL_APPROVER");
  approver2 = await person("WITHDRAWAL_APPROVER");
});
afterAll(async () => {
  await owner.query(
    "update jurisdictions set registration_enabled = false, deposits_enabled = false where code = 'DK'",
  );
  await Promise.all([owner, web, worker, admin].map((p) => p.end()));
});
beforeEach(async () => {
  await owner.query(
    "update jurisdictions set registration_enabled = true, legal_evidence = 'TEST ONLY evidence' where code = 'DK'",
  );
  await owner.query("update admin_sessions set last_seen_at = now(), reauth_at = now()");
  const tag = randomBytes(6).toString("hex");
  const a = await one("insert into assets(symbol,name,active) values ($1,'T',true) returning id", [tag]);
  const n = await one(
    "insert into networks(code,name,family,chain_id,is_test,active) values ($1,'T','EVM',$2,true,true) returning id",
    [tag, randomBytes(4).readUInt32BE() + 1],
  );
  network = n.id;
  pair = (
    await one(
      "insert into asset_networks(asset_id,network_id,decimals,required_confirmations,withdrawals_enabled,min_withdrawal,withdrawal_fee,high_value) values ($1,$2,8,1,true,10,5,500) returning id",
      [a.id, network],
    )
  ).id;
  await backed();
  alice = await customer();
  address = await saved(alice);
});

describe("saved addresses", () => {
  const add = (text: string, c = alice, label = "Mine", net = network) =>
    addAddress(web, c.session, { networkId: net, address: text, label });
  it("are validated, emailed, and unusable for 24 hours", async () => {
    const text = evm();
    const id = await add(text);
    expect((await subjects(alice.email)).at(-1)).toBe("Withdrawal address added");
    await expect(ask(100n, { addressId: id })).rejects.toThrow("ADDRESS_TOO_NEW");
    const { h } = await one(
      "select extract(epoch from usable_at - created_at)::int / 3600 as h from withdrawal_addresses where id = $1",
      [id],
    );
    expect(h).toBe(24);
    for (const bad of [
      "",
      "0x123",
      text.toLowerCase(),
      "TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t",
      "1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa",
    ]) {
      await expect(add(bad), bad).rejects.toThrow("INVALID_ADDRESS");
    }
    for (const bad of ["", "x".repeat(61), "<b>", "a‮b"])
      await expect(add(evm(), alice, bad)).rejects.toThrow("INVALID_LABEL");
    await expect(add(evm(), alice, "Mine", randomUUID())).rejects.toThrow("NOT_FOUND");
    await expect(add(evm(), alice, "Mine", "x")).rejects.toThrow("NOT_FOUND");
  });
  it("cannot be one of the platform's own deposit addresses, on any network, in any letter case", async () => {
    const own = evm();
    await owner.query("insert into deposit_addresses(user_id,asset_network_id,address) values ($1,$2,$3)", [
      alice.id,
      pair,
      own,
    ]);
    await expect(add(own)).rejects.toThrow("OWN_DEPOSIT_ADDRESS");
    const n2 = await one(
      "insert into networks(code,name,family,chain_id,is_test,active) values ($1,'T','EVM',$2,true,true) returning id",
      [randomUUID(), randomBytes(4).readUInt32BE() + 1],
    );
    await expect(add(own, alice, "Mine", n2.id)).rejects.toThrow("OWN_DEPOSIT_ADDRESS");
  });
  it("need a recent two-factor confirmation", async () => {
    const set = (sql: string) => owner.query(`update user_sessions set ${sql} where user_id = $1`, [alice.id]);
    await set("reauth_at = now() - interval '11 minutes'");
    await expect(add(evm())).rejects.toThrow("REAUTH_REQUIRED");
    await set("reauth_at = now()");
    await owner.query("update user_credentials set totp_enabled_at = null where user_id = $1", [alice.id]);
    await expect(add(evm())).rejects.toThrow("TWO_FACTOR_REQUIRED");
    await owner.query("update user_credentials set totp_enabled_at = now() + interval '1 second' where user_id = $1", [
      alice.id,
    ]);
    await expect(add(evm())).rejects.toThrow("TWO_FACTOR_REQUIRED");
  });
  it("cannot be edited, duplicated, or added without limit, and removal is only by the owner", async () => {
    const text = evm();
    const id = await add(text);
    await expect(add(text)).rejects.toThrow("ALREADY_SAVED");
    await expect(owner.query("update withdrawal_addresses set address = 'x' where id = $1", [id])).rejects.toThrow(
      /cannot be edited/,
    );
    await expect(owner.query("update withdrawal_addresses set usable_at = now() where id = $1", [id])).rejects.toThrow(
      /cannot be edited/,
    );
    await expect(owner.query("delete from withdrawal_addresses where id = $1", [id])).rejects.toThrow(
      /cannot be edited/,
    );
    const bob = await customer(0n);
    await expect(removeAddress(web, bob.session, id)).rejects.toThrow("NOT_FOUND");
    await removeAddress(web, alice.session, id);
    await expect(removeAddress(web, alice.session, id)).rejects.toThrow("NOT_FOUND");
    const again = await add(text);
    await expect(ask(100n, { addressId: again })).rejects.toThrow("ADDRESS_TOO_NEW"); // re-adding restarts the wait
    const r = await Promise.allSettled(Array.from({ length: 25 }, () => add(evm(), bob)));
    expect(r.filter((x) => x.status === "fulfilled")).toHaveLength(20);
  });
});

describe("requests", () => {
  it("reserve the whole amount, take the fee out of it, and tell everyone", async () => {
    const id = await ask(100n);
    expect(await balances()).toEqual([900n, 100n]);
    expect(await row(id)).toMatchObject({
      status: "REQUESTED",
      amount: "100",
      fee: "5",
      net: "95",
      approvals_needed: 1,
    });
    expect(await subjects(alice.email)).toContain("Withdrawal requested");
    expect(await subjects(approver.email)).toContain("New withdrawal request");
    await screen();
    expect((await row(id)).status).toBe("PENDING_REVIEW");
  });
  it("fix the fee at the time of the request", async () => {
    const id = await ask(100n);
    await owner.query("update asset_networks set withdrawal_fee = 90 where id = $1", [pair]);
    expect(await row(id)).toMatchObject({ fee: "5", net: "95" });
  });
  it("cannot exceed the available balance, even with 40 at once", async () => {
    await expect(ask(1001n)).rejects.toThrow("INSUFFICIENT_BALANCE");
    const r = await Promise.allSettled(Array.from({ length: 40 }, () => ask(30n)));
    expect(r.filter((x) => x.status === "fulfilled")).toHaveLength(33);
    expect(await balances()).toEqual([10n, 990n]);
  });
  it("the same customer on two devices cannot spend the same money twice", async () => {
    const second = { ...alice, session: await makeSession(alice.id) };
    const r = await Promise.allSettled([ask(600n), ask(600n, { c: second })]);
    expect(r.filter((x) => x.status === "fulfilled")).toHaveLength(1);
    expect(await balances()).toEqual([400n, 600n]);
  });
  it("money invested or reserved elsewhere is not available", async () => {
    await ask(950n);
    await expect(ask(60n)).rejects.toThrow("INSUFFICIENT_BALANCE");
  });
  it("money of another asset or another customer is not available", async () => {
    const bob = await customer(0n);
    const theirs = await saved(bob);
    await expect(ask(100n, { c: bob, addressId: theirs })).rejects.toThrow("INSUFFICIENT_BALANCE");
    await expect(ask(100n, { c: bob, addressId: address })).rejects.toThrow("ADDRESS_NOT_FOUND");
  });
  it("one request key makes one withdrawal, also in parallel", async () => {
    const k = key();
    const ids = await Promise.all(Array.from({ length: 8 }, () => ask(100n, { key: k })));
    expect(new Set(ids).size).toBe(1);
    expect(await balances()).toEqual([900n, 100n]);
    await expect(ask(101n, { key: k })).rejects.toThrow("KEY_REUSED");
  });
  for (const amount of ["0", "-5", "0.5", "NaN", "1e78", null]) {
    it(`refuse the amount ${amount}`, async () => {
      await expect(
        web.query("select withdrawal_request($1,$2,$3,$4::numeric,$5)", [
          hashToken(alice.session),
          pair,
          address,
          amount,
          key(),
        ]),
      ).rejects.toThrow(/INVALID_AMOUNT/);
      expect(await balances()).toEqual([1000n, 0n]);
    });
  }
  it("respect the minimum, which applies to what is received", async () => {
    for (const a of [1n, 5n, 14n]) await expect(ask(a), String(a)).rejects.toThrow("BELOW_MINIMUM");
    await ask(15n);
    await owner.query("update asset_networks set min_withdrawal = 0 where id = $1", [pair]);
    await expect(ask(5n)).rejects.toThrow("BELOW_MINIMUM"); // the fee would take everything
    await ask(6n);
  });
  it("respect the daily limit, counting what is still open and not what was cancelled", async () => {
    await owner.query("update asset_networks set daily_limit = 300 where id = $1", [pair]);
    const first = await ask(200n);
    await expect(ask(101n)).rejects.toThrow("DAILY_LIMIT");
    await cancelWithdrawal(web, alice.session, first);
    await ask(300n);
    await expect(ask(15n)).rejects.toThrow("DAILY_LIMIT");
  });
  it("respect the daily limit in parallel", async () => {
    await owner.query("update asset_networks set daily_limit = 300 where id = $1", [pair]);
    const r = await Promise.allSettled(Array.from({ length: 10 }, () => ask(100n)));
    expect(r.filter((x) => x.status === "fulfilled")).toHaveLength(3);
  });
  const blocks: [string, () => Promise<unknown>][] = [
    ["BLOCKED_ASSET", () => owner.query("update asset_networks set withdrawals_enabled = false where id = $1", [pair])],
    ["BLOCKED_ASSET", () => owner.query("update networks set active = false where id = $1", [network])],
    [
      "BLOCKED_ASSET",
      () =>
        owner.query("update assets set active = false where id = (select asset_id from asset_networks where id = $1)", [
          pair,
        ]),
    ],
    ["BLOCKED_IDENTITY", () => owner.query("update kyc_records set expires_at = now() where user_id = $1", [alice.id])],
    [
      "BLOCKED_SECURITY_HOLD",
      () =>
        owner.query("insert into user_security_holds values ($1, now() + interval '1 hour', 'Password changed')", [
          alice.id,
        ]),
    ],
    ["UNAUTHENTICATED", () => owner.query("update users set status = 'SUSPENDED' where id = $1", [alice.id])],
    [
      "UNAUTHENTICATED",
      () => owner.query("update user_sessions set revoked_at = now() where user_id = $1", [alice.id]),
    ],
    [
      "UNAUTHENTICATED",
      () =>
        owner.query("update user_sessions set last_seen_at = now() - interval '31 minutes' where user_id = $1", [
          alice.id,
        ]),
    ],
    [
      "UNAUTHENTICATED",
      () => owner.query("update user_sessions set expires_at = now() where user_id = $1", [alice.id]),
    ],
    [
      "REAUTH_REQUIRED",
      () =>
        owner.query("update user_sessions set reauth_at = now() - interval '10 minutes' where user_id = $1", [
          alice.id,
        ]),
    ],
    [
      "TWO_FACTOR_REQUIRED",
      () => owner.query("update user_credentials set totp_enabled_at = null where user_id = $1", [alice.id]),
    ],
    [
      "ADDRESS_NOT_FOUND",
      () => owner.query("update withdrawal_addresses set removed_at = now() where id = $1", [address]),
    ],
  ];
  for (const [code, make] of blocks) {
    it(`are refused with ${code}: ${make.toString().slice(19, 75)}`, async () => {
      await make();
      await expect(ask(100n)).rejects.toThrow(code);
      expect(await balances()).toEqual([1000n, 0n]);
    });
  }
  it("are not blocked because the country closed: balances are never trapped", async () => {
    await owner.query(
      "update jurisdictions set registration_enabled = false, deposits_enabled = false where code = 'DK'",
    );
    await ask(100n);
  });
  it("an address saved for another network cannot be used", async () => {
    const n2 = await one(
      "insert into networks(code,name,family,chain_id,is_test,active) values ($1,'T','EVM',$2,true,true) returning id",
      [randomUUID(), randomBytes(4).readUInt32BE() + 1],
    );
    await expect(ask(100n, { addressId: await saved(alice, evm(), n2.id) })).rejects.toThrow("ADDRESS_NOT_FOUND");
  });
  it("a made-up session or identifier gets nowhere", async () => {
    await expect(ask(100n, { c: { ...alice, session: "x" } })).rejects.toThrow("UNAUTHENTICATED");
    await expect(ask(100n, { addressId: "x" })).rejects.toThrow("NOT_FOUND");
    await expect(ask(100n, { pairId: randomUUID() })).rejects.toThrow("BLOCKED_ASSET");
  });
});

describe("risk flags", () => {
  const risks = async (id: string) => (await row(id)).risks as string[];
  it("an ordinary request carries only what applies", async () => {
    expect(await risks(await ask(100n))).toEqual(["FIRST_WITHDRAWAL"]);
  });
  it("notices each circumstance", async () => {
    await owner.query("insert into user_security_holds values ($1, now() - interval '2 days', 'Password changed')", [
      alice.id,
    ]);
    await owner.query("update devices set first_seen_at = now() where user_id = $1", [alice.id]);
    for (const status of ["CREDITED_LATER", "UNDER_REVIEW"]) {
      await owner.query(
        "insert into deposits(user_id,network_id,txid,output_index,asset_network_id,amount,status) values ($1,$2,$3,0,$4,5,$5)",
        [alice.id, network, randomBytes(32).toString("hex"), pair, status === "UNDER_REVIEW" ? status : "PENDING"],
      );
    }
    const { id } = await one(
      "insert into withdrawal_addresses(user_id,network_id,address,address_key,label,created_at,usable_at) values ($1,$2,$3,$3,'N',now() - interval '2 days',now() - interval '1 day') returning id",
      [alice.id, network, evm()],
    );
    expect((await risks(await ask(800n, { addressId: id }))).sort()).toEqual([
      "DEPOSIT_UNDER_REVIEW",
      "FIRST_WITHDRAWAL",
      "MOST_OF_BALANCE",
      "NEW_ADDRESS",
      "NEW_DEVICE",
      "RECENT_DEPOSIT",
      "RECENT_SECURITY_CHANGE",
    ]);
  });
  it("an address saved by two customers needs two approvers, even after one removed it", async () => {
    const text = evm();
    const bob = await customer(0n);
    const theirs = await saved(bob, text);
    await owner.query("update withdrawal_addresses set removed_at = now() where id = $1", [theirs]);
    const w = await row(await ask(100n, { addressId: await saved(alice, text) }));
    expect(w.risks).toContain("ADDRESS_USED_BY_ANOTHER_CUSTOMER");
    expect(w.approvals_needed).toBe(2);
  });
  for (const [amount, high, needed] of [
    [499n, "500", 1],
    [500n, "500", 2],
    [15n, null, 2],
    [15n, "0", 2],
  ] as const) {
    it(`an amount of ${amount} with the threshold ${high} needs ${needed}`, async () => {
      await owner.query("update asset_networks set high_value = $2 where id = $1", [pair, high]);
      expect((await row(await ask(amount))).approvals_needed).toBe(needed);
    });
  }
  it("a screening flag raises it to two and alerts; the first result is final", async () => {
    const compliance = await person("COMPLIANCE");
    const id = await ask(100n);
    await screen({ name: "TEST", screenAddress: async () => ["SANCTIONS"] });
    expect(await row(id)).toMatchObject({ approvals_needed: 2, status: "PENDING_REVIEW" });
    expect((await row(id)).risks).toContain("SCREENING_FLAGGED");
    expect(await subjects(compliance.email)).toContain("Suspicious withdrawal: screening flag");
    await worker.query("select withdrawal_screened($1,'TEST','{}')", [id]);
    expect((await one("select flags from withdrawal_screenings where withdrawal_id = $1", [id])).flags).toEqual([
      "SANCTIONS",
    ]);
  });
  it("a second screening result changes nothing, whatever it says", async () => {
    const id = await ask(100n);
    await screen();
    await worker.query("select withdrawal_screened($1,'TEST','{SANCTIONS}')", [id]);
    expect(await row(id)).toMatchObject({ approvals_needed: 1, risks: ["FIRST_WITHDRAWAL"] });
  });
  it("an address the customer site should never have accepted is caught by the worker", async () => {
    const id = await ask(100n, { addressId: await saved(alice, "0x000000000000000000000000000000000000000g") });
    await screen();
    expect((await one("select flags from withdrawal_screenings where withdrawal_id = $1", [id])).flags).toEqual([
      "INVALID_ADDRESS",
    ]);
  });
  it("without a screener, or when it fails, requests wait", async () => {
    const id = await ask(100n);
    expect((await screenWithdrawals(worker, undefined)).failed).toBeGreaterThan(0);
    expect(
      (
        await screen({
          name: "T",
          screenAddress: async () => {
            throw new Error("down");
          },
        })
      ).failed,
    ).toBeGreaterThan(0);
    expect((await row(id)).status).toBe("REQUESTED");
    await expect(take(id)).rejects.toThrow("STALE");
    await screen();
  });
  it("the sandbox flags as documented, in development only", async () => {
    const s = sandboxScreener("development");
    expect(await s.screenAddress({ address: "0x00deAd", network: "" })).toEqual(["SANDBOX_FLAG"]);
    expect(await s.screenAddress({ address: "0x00beef", network: "" })).toEqual([]);
    expect(() => sandboxScreener("production")).toThrow();
  });
});

describe("cancelling", () => {
  for (const stage of ["REQUESTED", "PENDING_REVIEW", "UNDER_REVIEW"]) {
    it(`returns everything from ${stage}`, async () => {
      const id = await ask(100n);
      if (stage !== "REQUESTED") await screen();
      if (stage === "UNDER_REVIEW") await take(id);
      await cancelWithdrawal(web, alice.session, id);
      expect((await row(id)).status).toBe("CANCELLED");
      expect(await balances()).toEqual([1000n, 0n]);
      await expect(cancelWithdrawal(web, alice.session, id)).rejects.toThrow("NOT_CANCELLABLE");
      await screen();
      expect((await row(id)).status).toBe("CANCELLED");
    });
  }
  it("is only for the owner, and not once approved or frozen", async () => {
    const id = await reviewing();
    const bob = await customer(0n);
    await expect(cancelWithdrawal(web, bob.session, id)).rejects.toThrow("NOT_FOUND");
    await approve(id);
    await expect(cancelWithdrawal(web, alice.session, id)).rejects.toThrow("NOT_CANCELLABLE");
    await freeze(id);
    await expect(cancelWithdrawal(web, alice.session, id)).rejects.toThrow("NOT_CANCELLABLE");
    expect(await balances()).toEqual([900n, 100n]);
  });
  it("racing an approval, exactly one wins and the money is in exactly one place", async () => {
    for (let i = 0; i < 6; i++) {
      const c = await customer();
      const id = await reviewing(100n, c, await saved(c));
      const r = await Promise.allSettled([approve(id), cancelWithdrawal(web, c.session, id)]);
      expect(r.filter((x) => x.status === "fulfilled")).toHaveLength(1);
      const cancelled = (await row(id)).status === "CANCELLED";
      expect(await balances(c)).toEqual(cancelled ? [1000n, 0n] : [900n, 100n]);
    }
  });
});

describe("mandatory approval", () => {
  it("one approver for an ordinary amount", async () => {
    const id = await reviewing();
    expect(await approve(id)).toBe("APPROVED");
    expect(await row(id)).toMatchObject({ status: "APPROVED", reviewer: approver.id });
    expect(await balances()).toEqual([900n, 100n]);
    expect(await subjects(alice.email)).toEqual([
      "Withdrawal requested",
      "Withdrawal under review",
      "Withdrawal approved",
    ]);
  });
  it("two different approvers for a high amount", async () => {
    const id = await reviewing(600n);
    expect(await approve(id)).toBe("UNDER_REVIEW");
    await expect(approve(id)).rejects.toThrow(/withdrawal_votes_pkey/);
    expect((await row(id)).status).toBe("UNDER_REVIEW");
    expect(await approve(id, approver2)).toBe("APPROVED");
  });
  it("the same approver in two sessions, at the same moment, still counts once", async () => {
    const id = await reviewing(600n);
    const t = hashToken(randomUUID());
    await owner.query("insert into admin_sessions(admin_id,token_hash,ip,user_agent) values ($1,$2,'t','t')", [
      approver.id,
      t,
    ]);
    const r = await Promise.allSettled([approve(id), approve(id, { ...approver, token: t })]);
    expect(r.filter((x) => x.status === "fulfilled")).toHaveLength(1);
    expect((await row(id)).status).toBe("UNDER_REVIEW");
  });
  it("two approvers at the same moment approve exactly once", async () => {
    for (let i = 0; i < 5; i++) {
      const c = await customer();
      const id = await reviewing(600n, c, await saved(c));
      const r = await Promise.all([approve(id), approve(id, approver2)]);
      expect(r.sort()).toEqual(["APPROVED", "UNDER_REVIEW"]);
      expect(
        (
          await one("select count(*)::int n from withdrawal_events where withdrawal_id = $1 and status = 'APPROVED'", [
            id,
          ])
        ).n,
      ).toBe(1);
    }
  });
  it("an approval waits for the request row, so decisions are always taken one at a time", async () => {
    const id = await reviewing(600n);
    const c = await owner.connect();
    try {
      await c.query("begin");
      // Compatible with the vote's foreign key check, so only an explicit row lock can make it wait.
      await c.query("select 1 from withdrawals where id = $1 for no key update", [id]);
      let finished = false;
      const vote = approve(id).finally(() => {
        finished = true;
      });
      await new Promise((r) => setTimeout(r, 600));
      expect(finished).toBe(false);
      await c.query("commit");
      expect(await vote).toBe("UNDER_REVIEW");
    } finally {
      await c.query("rollback");
      c.release();
    }
  });
  it("cannot be approved twice, or after rejection", async () => {
    const id = await reviewing();
    await approve(id);
    await expect(approve(id, approver2)).rejects.toThrow("STALE");
    const id2 = await reviewing();
    await reject(id2);
    await expect(approve(id2)).rejects.toThrow("STALE");
    await expect(reject(id2)).rejects.toThrow("STALE");
  });
  it("an approval by someone since disabled does not count", async () => {
    const temp = await person("WITHDRAWAL_APPROVER");
    const id = await reviewing(600n);
    await approve(id, temp);
    await owner.query("update admin_users set status = 'DISABLED' where id = $1", [temp.id]);
    expect(await approve(id)).toBe("UNDER_REVIEW");
    expect(await approve(id, approver2)).toBe("APPROVED");
  });
  it("binds to the exact terms that were reviewed", async () => {
    const id = await reviewing();
    const other = await reviewing();
    await expect(approve(id, approver, await terms(other))).rejects.toThrow("STALE");
    await expect(approve(id, approver, Buffer.alloc(32))).rejects.toThrow("STALE");
    const old = await terms(id);
    await freeze(id);
    await run(approver2, "withdrawal_unfreeze", id, NOTE);
    await take(id);
    await expect(approve(id, approver, old)).rejects.toThrow("STALE");
    expect(await approve(id)).toBe("APPROVED");
  });
  it("must be taken into review first, and needs a note and fresh 2FA", async () => {
    const id = await ask(100n);
    await screen();
    await expect(approve(id)).rejects.toThrow("STALE");
    await take(id);
    await expect(take(id, approver2)).rejects.toThrow("STALE");
    await expect(run(approver, "withdrawal_approve", id, await terms(id), "short")).rejects.toThrow("INVALID_INPUT");
    await owner.query("update admin_sessions set reauth_at = now() - interval '6 minutes' where admin_id = $1", [
      approver.id,
    ]);
    await expect(approve(id)).rejects.toThrow("REAUTH_REQUIRED");
    await expect(reject(id)).rejects.toThrow("REAUTH_REQUIRED");
    await expect(freeze(id)).rejects.toThrow("REAUTH_REQUIRED");
  });
  it("nobody approves their own withdrawal", async () => {
    const self = await person("WITHDRAWAL_APPROVER", alice.email.toUpperCase());
    const id = await reviewing();
    await expect(approve(id, self)).rejects.toThrow("SELF_APPROVAL");
  });
  const recheck: [string, () => Promise<unknown>][] = [
    ["BLOCKED_ACCOUNT", () => owner.query("update users set status = 'SUSPENDED' where id = $1", [alice.id])],
    [
      "BLOCKED_TWO_FACTOR",
      () => owner.query("update user_credentials set totp_enabled_at = null where user_id = $1", [alice.id]),
    ],
    ["BLOCKED_ASSET", () => owner.query("update asset_networks set withdrawals_enabled = false where id = $1", [pair])],
    ["BLOCKED_ASSET", () => owner.query("update networks set active = false where id = $1", [network])],
    [
      "BLOCKED_SECURITY_HOLD",
      () => owner.query("insert into user_security_holds values ($1, now() + interval '1 hour', 'x')", [alice.id]),
    ],
    ["BLOCKED_IDENTITY", () => owner.query("update kyc_records set expires_at = now() where user_id = $1", [alice.id])],
    [
      "BLOCKED_ADDRESS_REMOVED",
      () => owner.query("update withdrawal_addresses set removed_at = now() where id = $1", [address]),
    ],
    ["BLOCKED_UNBACKED", () => backed("SHORTFALL")],
    ["BLOCKED_UNBACKED", () => backed("UNAVAILABLE")],
  ];
  for (const [code, make] of recheck) {
    it(`is refused when things changed since the request: ${code} ${make.toString().slice(19, 60)}`, async () => {
      const id = await reviewing();
      await make();
      await expect(approve(id)).rejects.toThrow(code);
      expect((await row(id)).status).toBe("UNDER_REVIEW");
      expect(await balances()).toEqual([900n, 100n]);
    });
  }
  it("is refused without screening", async () => {
    const id = await ask(100n);
    await owner.query("update withdrawals set status = 'PENDING_REVIEW' where id = $1", [id]);
    await take(id);
    await expect(approve(id)).rejects.toThrow("BLOCKED_SCREENING");
  });
  it("cannot be skipped by writing the status, even as the owner role", async () => {
    const id = await reviewing();
    await expect(owner.query("update withdrawals set status = 'APPROVED' where id = $1", [id])).rejects.toThrow(
      /lacks its approvals/,
    );
    const high = await reviewing(600n);
    await approve(high);
    await expect(owner.query("update withdrawals set status = 'APPROVED' where id = $1", [high])).rejects.toThrow(
      /lacks its approvals/,
    );
  });
  it("no status past approved can be written without an execution", async () => {
    const id = await reviewing();
    await approve(id);
    for (const s of [
      "PROCESSING",
      "BROADCAST",
      "COMPLETED",
      "FAILED",
      "REJECTED",
      "CANCELLED",
      "REQUESTED",
      "UNDER_REVIEW",
    ]) {
      await expect(owner.query("update withdrawals set status = $2 where id = $1", [id, s]), s).rejects.toThrow(
        /cannot move|not backed by its execution/,
      );
    }
  });
});

describe("rejecting", () => {
  it("returns the full amount and tells the customer only what is meant for them", async () => {
    const id = await reviewing();
    await reject(id);
    expect(await balances()).toEqual([1000n, 0n]);
    const { body } = await one(
      "select body from email_outbox where recipient = $1 and subject = 'Withdrawal not approved'",
      [alice.email],
    );
    expect(body).toContain(MESSAGE);
    expect(body).not.toContain(NOTE);
  });
  it("needs both a message and a note", async () => {
    const id = await reviewing();
    const t = await terms(id);
    await expect(run(approver, "withdrawal_reject", id, t, "short", NOTE)).rejects.toThrow("INVALID_INPUT");
    await expect(run(approver, "withdrawal_reject", id, t, MESSAGE, "short")).rejects.toThrow("INVALID_INPUT");
    await expect(run(approver, "withdrawal_reject", id, t, null, null)).rejects.toThrow("INVALID_INPUT");
  });
  it("racing an approval, exactly one wins", async () => {
    for (let i = 0; i < 5; i++) {
      const c = await customer();
      const id = await reviewing(100n, c, await saved(c));
      const r = await Promise.allSettled([approve(id), reject(id, approver2)]);
      expect(r.filter((x) => x.status === "fulfilled")).toHaveLength(1);
      expect(await balances(c)).toEqual((await row(id)).status === "REJECTED" ? [1000n, 0n] : [900n, 100n]);
    }
  });
});

describe("freezing", () => {
  for (const stage of ["REQUESTED", "PENDING_REVIEW", "UNDER_REVIEW", "APPROVED"]) {
    it(`stops a request at ${stage}, keeps the money reserved, and says so`, async () => {
      const id = await ask(100n);
      if (stage !== "REQUESTED") await screen();
      if (stage === "UNDER_REVIEW" || stage === "APPROVED") await take(id);
      if (stage === "APPROVED") await approve(id);
      await freeze(id);
      expect((await row(id)).status).toBe("FROZEN");
      expect(await balances()).toEqual([900n, 100n]);
      const { body } = await one(
        "select body from email_outbox where recipient = $1 and subject = 'Withdrawal on hold'",
        [alice.email],
      );
      expect(body).toContain("We are checking this request.");
      expect(body).toContain("stays reserved for you");
      expect(body).not.toContain(NOTE);
      await expect(approve(id)).rejects.toThrow("STALE");
      await expect(take(id)).rejects.toThrow("STALE");
      await expect(freeze(id)).rejects.toThrow("STALE");
      await screen();
      expect((await row(id)).status).toBe("FROZEN");
    });
  }
  it("needs a message, a note, and a review within 30 days", async () => {
    const id = await reviewing();
    for (const d of [days(31), days(-1), null]) await expect(freeze(id, approver, d)).rejects.toThrow("INVALID_INPUT");
    await expect(run(approver, "withdrawal_freeze", id, "short", NOTE, days(1))).rejects.toThrow("INVALID_INPUT");
    await expect(run(approver, "withdrawal_freeze", id, MESSAGE, "short", days(1))).rejects.toThrow("INVALID_INPUT");
  });
  it("is lifted only by someone else, and voids earlier approvals", async () => {
    const id = await reviewing(600n);
    await approve(id);
    await freeze(id);
    await expect(run(approver, "withdrawal_unfreeze", id, NOTE)).rejects.toThrow("SELF_APPROVAL");
    await expect(run(approver2, "withdrawal_unfreeze", id, "short")).rejects.toThrow("INVALID_INPUT");
    await run(approver2, "withdrawal_unfreeze", id, NOTE);
    expect(await row(id)).toMatchObject({
      status: "PENDING_REVIEW",
      round: 2,
      customer_message: null,
      review_at: null,
    });
    await take(id);
    expect(await approve(id, approver2)).toBe("UNDER_REVIEW");
    expect(await approve(id)).toBe("APPROVED");
  });
  it("an approval that was complete is void after a freeze", async () => {
    const id = await reviewing();
    await approve(id);
    await freeze(id);
    await run(approver2, "withdrawal_unfreeze", id, NOTE);
    expect((await row(id)).status).toBe("PENDING_REVIEW");
    await take(id);
    await expect(owner.query("update withdrawals set status = 'APPROVED' where id = $1", [id])).rejects.toThrow(
      /lacks its approvals/,
    );
  });
  it("can end in rejection, which returns the money", async () => {
    const id = await reviewing();
    await freeze(id);
    await reject(id, approver2);
    expect(await balances()).toEqual([1000n, 0n]);
  });
  it("can be extended with a note, and the customer is told", async () => {
    const id = await reviewing();
    await freeze(id);
    await expect(run(approver, "withdrawal_extend", id, "short", days(9))).rejects.toThrow("INVALID_INPUT");
    await expect(run(approver, "withdrawal_extend", id, NOTE, days(31))).rejects.toThrow("INVALID_INPUT");
    await run(approver, "withdrawal_extend", id, NOTE, days(9));
    expect((await subjects(alice.email)).at(-1)).toBe("Withdrawal review extended");
    // Extending does not make someone else the person who froze it.
    await run(approver2, "withdrawal_extend", id, NOTE, days(8));
    await expect(run(approver, "withdrawal_unfreeze", id, NOTE)).rejects.toThrow("SELF_APPROVAL");
    await run(approver2, "withdrawal_unfreeze", id, NOTE);
    await expect(run(approver2, "withdrawal_extend", id, NOTE, days(9))).rejects.toThrow("STALE");
  });
  it("racing an approval never leaves an approved request unfrozen by accident", async () => {
    for (let i = 0; i < 5; i++) {
      const c = await customer();
      const id = await reviewing(100n, c, await saved(c));
      await Promise.allSettled([approve(id), freeze(id, approver2)]);
      expect((await row(id)).status).toBe("FROZEN");
    }
  });
});

describe("who may do what", () => {
  const operations: [string, string[], (a: Admin, id: string) => Promise<unknown>][] = [
    ["take", ["WITHDRAWAL_APPROVER"], (a, id) => take(id, a)],
    ["approve", ["WITHDRAWAL_APPROVER"], (a, id) => approve(id, a, Buffer.alloc(32))],
    ["reject", ["WITHDRAWAL_APPROVER"], (a, id) => run(a, "withdrawal_reject", id, Buffer.alloc(32), MESSAGE, NOTE)],
    ["freeze", ["WITHDRAWAL_APPROVER", "COMPLIANCE", "SUPER_ADMIN"], (a, id) => freeze(id, a)],
    [
      "unfreeze",
      ["WITHDRAWAL_APPROVER", "COMPLIANCE", "SUPER_ADMIN"],
      (a, id) => run(a, "withdrawal_unfreeze", id, NOTE),
    ],
    [
      "extend",
      ["WITHDRAWAL_APPROVER", "COMPLIANCE", "SUPER_ADMIN"],
      (a, id) => run(a, "withdrawal_extend", id, NOTE, days(2)),
    ],
  ];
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
    it(`${role}`, async () => {
      const a = await person(role);
      for (const [name, allowed, op] of operations) {
        const r = await op(a, randomUUID()).then(
          () => "OK",
          (e) => String(e.message),
        );
        if (allowed.includes(role)) expect(r, name).toBe("STALE");
        else expect(r, name).toBe("FORBIDDEN");
      }
      await expect(run({ ...a, token: Buffer.alloc(32) }, "withdrawal_take", randomUUID())).rejects.toThrow(
        "UNAUTHENTICATED",
      );
    });
  }
  for (const other of ["SUPER_ADMIN", "TREASURY", "COMPLIANCE", "FINANCE", "AUDITOR"]) {
    it(`an approver cannot also be ${other}`, async () => {
      const a = await person("WITHDRAWAL_APPROVER");
      await expect(owner.query("insert into admin_user_roles values ($1,$2)", [a.id, other])).rejects.toThrow(
        "CONFLICTING_ROLES",
      );
    });
  }
  it("no service can write withdrawals, votes or addresses directly, or move holds", async () => {
    for (const pool of [web, admin, worker]) {
      for (const sql of [
        "update withdrawals set status = 'APPROVED'",
        "insert into withdrawal_votes values (gen_random_uuid(),1,gen_random_uuid(),'x','x')",
        "insert into withdrawal_screenings values (gen_random_uuid(),'x','{}')",
        "insert into withdrawal_events(withdrawal_id,status,actor_type) values (gen_random_uuid(),'x','SYSTEM')",
        "insert into withdrawal_addresses(user_id,network_id,address,address_key,label) values (gen_random_uuid(),gen_random_uuid(),'x','x','x')",
        "update withdrawal_addresses set usable_at = now()",
        "insert into withdrawal_transitions values ('APPROVED','PROCESSING')",
        "update asset_networks set high_value = 0",
        "select ledger_hold_withdrawal('k',gen_random_uuid(),gen_random_uuid(),1)",
        "select ledger_release_hold(gen_random_uuid())",
        "select withdrawal_move(w,'APPROVED','SYSTEM',null,null) from withdrawals w",
        "select user_require('x',true)",
      ]) {
        await expect(pool.query(sql), sql).rejects.toThrow(/permission denied/);
      }
    }
    await expect(web.query("select withdrawal_screened(gen_random_uuid(),'x','{}')")).rejects.toThrow(
      /permission denied/,
    );
    await expect(
      worker.query("select withdrawal_request('x',gen_random_uuid(),gen_random_uuid(),1,'12345678')"),
    ).rejects.toThrow(/permission denied/);
    await expect(
      admin.query("select withdrawal_request('x',gen_random_uuid(),gen_random_uuid(),1,'12345678')"),
    ).rejects.toThrow(/permission denied/);
    for (const column of ["risks", "approvals_needed", "reviewer", "round"]) {
      await expect(web.query(`select ${column} from withdrawals`), column).rejects.toThrow(/permission denied/);
    }
  });
});

describe("records", () => {
  it("terms, votes, events and screenings are permanent, even for the owner role", async () => {
    const id = await reviewing(600n);
    await approve(id);
    for (const set of [
      "amount = 1",
      "net = 1",
      "fee = 0",
      "address = 'x'",
      "user_id = gen_random_uuid()",
      "hold_id = gen_random_uuid()",
      "created_at = now()",
    ]) {
      await expect(owner.query(`update withdrawals set ${set} where id = $1`, [id]), set).rejects.toThrow(/permanent/);
    }
    for (const set of ["approvals_needed = 1", "round = 0", "risks = '{}'"]) {
      await expect(owner.query(`update withdrawals set ${set} where id = $1`, [id]), set).rejects.toThrow(
        /cannot be lowered/,
      );
    }
    await expect(owner.query("delete from withdrawals where id = $1", [id])).rejects.toThrow(/permanent/);
    for (const t of ["withdrawal_votes", "withdrawal_events", "withdrawal_screenings"]) {
      await expect(owner.query(`delete from ${t} where withdrawal_id = $1`, [id]), t).rejects.toThrow(/append-only/);
      await expect(owner.query(`truncate ${t} cascade`), t).rejects.toThrow(/append-only/);
    }
  });
  it("a withdrawal cannot exist without its exact hold", async () => {
    const good = await row(await ask(100n));
    const insert = (over: object) => {
      const w = {
        user_id: alice.id,
        asset_network_id: pair,
        address_id: address,
        address: "x",
        amount: 100,
        fee: 5,
        net: 95,
        request_key: key(),
        hold_id: good.hold_id,
        status: "REQUESTED",
        risks: [],
        approvals_needed: 1,
        ...over,
      };
      const k = Object.keys(w);
      return owner.query(
        `insert into withdrawals(${k.join(",")}) values (${k.map((_, i) => `$${i + 1}`).join(",")})`,
        Object.values(w),
      );
    };
    const deposit = await one("select id from ledger_transactions where kind = 'DEPOSIT' limit 1");
    await expect(insert({ amount: 101, net: 96 })).rejects.toThrow(/not backed by its hold/);
    await expect(insert({ user_id: (await customer(0n)).id })).rejects.toThrow(/not backed by its hold/);
    await expect(insert({ hold_id: deposit.id })).rejects.toThrow(/not backed by its hold/);
    await expect(insert({ status: "APPROVED" })).rejects.toThrow(/start as requested/);
    await expect(insert({})).rejects.toThrow(/withdrawals_hold_id_key/);
    const free = (await one("select ledger_hold_withdrawal($1,$2,$3,100) id", [key(), alice.id, pair])).id;
    await expect(insert({ hold_id: free, net: 96 })).rejects.toThrow(/check/); // fee on top of the amount
    await expect(insert({ hold_id: free, fee: 0, net: 100, approvals_needed: 0 })).rejects.toThrow(/check/);
    await insert({ hold_id: free });
  });
  it("a hold cannot be released while its withdrawal is open, nor kept once it has ended", async () => {
    const id = await reviewing();
    const { hold_id } = await row(id);
    await expect(owner.query("select ledger_release_hold($1)", [hold_id])).rejects.toThrow(/hold does not match/);
    await expect(owner.query("update withdrawals set status = 'REJECTED' where id = $1", [id])).rejects.toThrow(
      /hold does not match/,
    );
    await approve(id);
    await expect(owner.query("select ledger_release_hold($1)", [hold_id])).rejects.toThrow(/hold does not match/);
    expect(await balances()).toEqual([900n, 100n]);
  });
});

describe("policy", () => {
  async function set(payload: object) {
    const [a, b] = [await person("FINANCE"), await person("FINANCE")];
    const r = await run(a, "approval_request", "WITHDRAWAL_POLICY", JSON.stringify(payload), REASON);
    await expect(run(a, "approval_vote", r, true, "")).rejects.toThrow("SELF_APPROVAL");
    return run(b, "approval_vote", r, true, "");
  }
  it("changes only with two people, whole units, and unchanged settings", async () => {
    const v = async () => (await one("select version from asset_networks where id = $1", [pair])).version;
    await set({ pairId: pair, version: await v(), highValue: "700", dailyLimit: "" });
    expect(await one("select high_value::text h, daily_limit d from asset_networks where id = $1", [pair])).toEqual({
      h: "700",
      d: null,
    });
    await set({ pairId: pair, version: await v(), highValue: "0", dailyLimit: "900" });
    for (const bad of [
      { highValue: "" },
      { highValue: null },
      { highValue: "-1" },
      { highValue: "0.5" },
      { dailyLimit: "x" },
      { dailyLimit: "0" },
    ]) {
      await expect(
        set({ pairId: pair, version: await v(), highValue: "1", dailyLimit: "1", ...bad }),
        JSON.stringify(bad),
      ).rejects.toThrow(/INVALID_INPUT|check/);
    }
    await expect(set({ pairId: pair, version: 1, highValue: "999", dailyLimit: "" })).rejects.toThrow("STALE");
  });
});

it("converts typed amounts exactly", () => {
  expect(toUnits("1.5", 8)).toBe(150000000n);
  expect(toUnits(" 0.00000001 ", 8)).toBe(1n);
  expect(toUnits("123456789012345678901234567890", 18)).toBe(123456789012345678901234567890n * 10n ** 18n);
  expect(toUnits("7", 0)).toBe(7n);
  for (const bad of ["", "1.", ".5", "-1", "1e3", "1,5", "0.123456789", "NaN", "0x1"])
    expect(toUnits(bad, 8), bad).toBeNull();
});
it("leaves the ledger and audit chains intact", async () => {
  expect(await verify(worker)).toEqual([]);
});
