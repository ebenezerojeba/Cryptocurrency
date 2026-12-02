import { randomBytes, randomUUID } from "node:crypto";
import { createAdmin } from "@platform/admin";
import { hashToken } from "@platform/auth/crypto";
import { verify } from "@platform/ledger";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, inject, it } from "vitest";
import { observed } from "../../db/test/support.ts";
import {
  csv,
  decimal,
  depositReceipt,
  exportCsv,
  financialReport,
  limitDocuments,
  period,
  receiptPdf,
  statement,
  statementCsv,
  statementPdf,
  withdrawalReceipt,
} from "../src/index.ts";
import { Pdf, printable, textWidth, wrap } from "../src/pdf.ts";

const urls = inject("urls");
const owner = new pg.Pool({ connectionString: urls.migrate });
const web = new pg.Pool({ connectionString: urls.web });
const worker = new pg.Pool({ connectionString: urls.worker });
const verifier = new pg.Pool({ connectionString: urls.verifier });
const signer = new pg.Pool({ connectionString: urls.signer });
const adminDb = new pg.Pool({ connectionString: urls.admin });
const superuser = new pg.Pool({ connectionString: urls.superuser });
const admin = createAdmin({ pool: adminDb, encryptionKey: randomBytes(32), origin: "https://a.test", issuer: "T" });
const one = async (text: string, params: unknown[] = []) => (await owner.query(text, params)).rows[0];
const raw = async (text: string, params: unknown[] = []) => {
  const c = await superuser.connect();
  try {
    await c.query("set session_replication_role = replica");
    return await c.query(text, params);
  } finally {
    await c.query("set session_replication_role = origin");
    c.release();
  }
};
const hex32 = () => randomBytes(32).toString("hex");
const evm = () => `0x${randomBytes(20).toString("hex")}`;
const day = (offset = 0) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
const today = () => ({ from: day(), to: day() });
const check = async () => (await worker.query("select ledger_check_run() n")).rows[0].n as number;

interface Unit {
  pair: string;
  network: string;
  symbol: string;
}
async function unit(isTest = true): Promise<Unit> {
  const symbol = `R${randomBytes(4).toString("hex").toUpperCase()}`;
  const a = await one("insert into assets(symbol,name,active) values ($1,'T',true) returning id", [symbol]);
  const n = await one(
    "insert into networks(code,name,family,chain_id,is_test,active) values ($1,$2,'EVM',$3,$4,true) returning id",
    [symbol, `Net ${symbol}`, randomBytes(4).readUInt32BE() + 1, isTest],
  );
  const p = await one(
    "insert into asset_networks(asset_id,network_id,decimals,required_confirmations) values ($1,$2,8,1) returning id",
    [a.id, n.id],
  );
  return { pair: p.id, network: n.id, symbol };
}
interface Customer {
  id: string;
  email: string;
}
async function customer(first = "Ada"): Promise<Customer> {
  const email = `${randomUUID()}@t.invalid`;
  const { id } = await one("insert into users(email,email_verified_at) values ($1,now()) returning id", [email]);
  await owner.query("insert into user_profiles values ($1,$2,'Obi','1990-01-01','+442079460018','AT','UTC')", [
    id,
    first,
  ]);
  return { id, email };
}
async function deposit(c: Customer, u: Unit, amount: bigint) {
  const address = evm();
  const txid = hex32();
  const d = await one(
    "insert into deposit_addresses(user_id,asset_network_id,address) values ($1,$2,$3) returning id",
    [c.id, u.pair, address],
  );
  const e = await one(
    "insert into chain_events(deposit_address_id,asset_network_id,network_id,txid,output_index,amount,confirmations) values ($1,$2,$3,$4,0,$5,9) returning id",
    [d.id, u.pair, u.network, txid, amount.toString()],
  );
  await observed(owner, e.id);
  const tx = (await one("select ledger_credit_deposit($1) v", [e.id])).v as string;
  const r = await one(
    "insert into deposits(user_id,network_id,txid,output_index,asset_network_id,amount,status,chain_event_id) values ($1,$2,$3,0,$4,$5,'CREDITED',$6) returning id",
    [c.id, u.network, txid, u.pair, amount.toString(), e.id],
  );
  return { id: r.id as string, tx, txid, address };
}
const hold = async (c: Customer, u: Unit, amount: bigint) =>
  (await one("select ledger_hold_withdrawal($1,$2,$3,$4) v", [randomUUID(), c.id, u.pair, amount.toString()]))
    .v as string;
/** A finished withdrawal, as the signer, both observers and the worker would have left it. */
async function withdrawal(c: Customer, u: Unit, amount: bigint, fee: bigint, status = "COMPLETED") {
  const h = await hold(c, u, amount);
  const address = evm();
  const txid = hex32();
  const id = randomUUID();
  const net = (amount - fee).toString();
  // A real saved address: other test files pause whole countries, which updates these rows.
  const saved = await one(
    "insert into withdrawal_addresses(user_id,network_id,address,address_key,label) values ($1,$2,$3,lower($3),'Test') returning id",
    [c.id, u.network, address],
  );
  await raw(
    "insert into withdrawals(id,user_id,asset_network_id,address_id,address,amount,fee,net,request_key,hold_id,status,risks,approvals_needed) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'{}',1)",
    [id, c.id, u.pair, saved.id, address, amount.toString(), fee.toString(), net, randomUUID(), h, status],
  );
  if (status !== "COMPLETED") return { id, txid, address };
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
  const account = async (k: string, user: string | null) =>
    (await one("select ledger_account($1,$2,$3) v", [k, u.pair, user])).v;
  const held = await account("CUSTOMER_WITHDRAWAL_HOLD", c.id);
  await owner.query("select ledger_post($1,'WITHDRAWAL_SETTLE',$2,$3,$4,null,null)", [
    `settle:${id}`,
    held,
    await account("CUSTODY", null),
    net,
  ]);
  if (fee)
    await owner.query("select ledger_post($1,'WITHDRAWAL_FEE',$2,$3,$4,null,null)", [
      `fee:${id}`,
      held,
      await account("FEE_REVENUE", null),
      fee.toString(),
    ]);
  return { id, txid, address };
}
async function person(role: string) {
  const { id } = await one("insert into admin_users(email,status) values ($1,'ACTIVE') returning id", [
    `${randomUUID()}@a.invalid`,
  ]);
  await owner.query("insert into admin_user_roles values ($1,$2)", [id, role]);
  const token = randomUUID();
  await owner.query("insert into admin_sessions(admin_id,token_hash,ip,user_agent) values ($1,$2,'t','t')", [
    id,
    hashToken(token),
  ]);
  return { id, token, email: (await one("select email from admin_users where id = $1", [id])).email as string };
}
/** Runs with some transactions moved in time, and puts them back, because their hashes cover it. */
async function moved<T>(txs: string[], to: string, run: () => Promise<T>): Promise<T> {
  const { rows } = await owner.query("select id, created_at::text as was from ledger_transactions where id = any($1)", [
    txs,
  ]);
  await raw("update ledger_transactions set created_at = $2 where id = any($1)", [txs, to]);
  try {
    return await run();
  } finally {
    for (const r of rows) await raw("update ledger_transactions set created_at = $2 where id = $1", [r.id, r.was]);
  }
}
const pdfText = (b: Buffer) =>
  [...b.toString("latin1").matchAll(/\(((?:\\.|[^\\)])*)\) Tj/g)]
    .map((m) => (m[1] ?? "").replace(/\\(.)/g, "$1"))
    .join("\n");

beforeAll(async () => {
  await owner.query(
    "update jurisdictions set registration_enabled = true, legal_evidence = 'TEST ONLY evidence' where code = 'AT'",
  );
});
beforeEach(async () => {
  expect(await check()).toBe(0);
});
afterAll(async () => {
  await owner.query("update jurisdictions set registration_enabled = false where code = 'AT'");
  await Promise.all([owner, web, worker, verifier, signer, adminDb, superuser].map((p) => p.end()));
});

describe("numbers and cells", () => {
  it("are exact at every size", () => {
    for (const [a, d, text] of [
      [0n, 8, "0"],
      [1n, 8, "0.00000001"],
      [-1n, 8, "-0.00000001"],
      [100000000n, 8, "1"],
      [123456789n, 8, "1.23456789"],
      [5n, 0, "5"],
      [10n ** 77n + 1n, 18, `1${"0".repeat(59)}.000000000000000001`],
      [-250n, 2, "-2.5"],
    ] as const)
      expect(decimal(a, d)).toBe(text);
  });
  it("cannot carry a formula into a spreadsheet, break the row, or lose another alphabet", () => {
    const text = csv([
      ["=1+1", "+x", "-x", "@x", "\tx", "\rx", "-5", "-5.25", "a,b", 'a"b', "a\nb", "Ọláwálé Жанна 王", "=a,b"],
    ]).toString("utf8");
    expect(text).toBe(`﻿'=1+1,'+x,'-x,'@x,'\tx,"'\rx",-5,-5.25,"a,b","a""b","a\nb",Ọláwálé Жанна 王,"'=a,b"\r\n`);
  });
});

describe("periods", () => {
  const now = new Date("2026-03-10T15:00:00Z");
  it("are real days, in order, at most a year, and not in the future", () => {
    expect(period("2026-03-01", "2026-03-10", now)).toEqual({ from: "2026-03-01", to: "2026-03-10" });
    expect(period("2025-03-09", "2026-03-10", now).from).toBe("2025-03-09");
    for (const [a, b] of [
      ["2026-03-10", "2026-03-09"],
      ["2026-03-01", "2026-03-11"],
      ["2025-03-08", "2026-03-10"],
      ["2026-02-30", "2026-03-01"],
      ["2026-13-01", "2026-03-01"],
      ["", ""],
      [null, "2026-03-01"],
      ["2026-03-01", undefined],
      ["2026-3-1", "2026-03-02"],
      ["1999-01-01", "1999-01-02"],
      ["2026-03-01'--", "2026-03-02"],
      [["2026-03-01"], "2026-03-02"],
    ])
      expect(() => period(a, b, now), `${a} ${b}`).toThrow("INVALID_PERIOD");
  });
});

describe("verification", () => {
  it("documents and reports need a clean check from the last two hours", async () => {
    const c = await customer();
    const u = await unit();
    const d = await deposit(c, u, 5n);
    const w = await withdrawal(c, u, 3n, 1n);
    const all = [
      () => statement(web, c.id, today()),
      () => depositReceipt(web, c.id, d.id),
      () => withdrawalReceipt(web, c.id, w.id),
      () => financialReport(adminDb, today()),
      () => exportCsv(adminDb, "LEDGER", today()),
    ];
    for (const f of all) await f();
    const states: [string, number, boolean][] = [
      ["1 hour 59 minutes", 0, true],
      ["2 hours 1 minute", 0, false],
      ["0 minutes", 1, false],
    ];
    for (const [ago, problems, ok] of states) {
      await owner.query("insert into ledger_checks(at,ledger_seq,problems) values (now() - $1::interval,1,$2)", [
        ago,
        problems,
      ]);
      for (const f of all) {
        if (ok) await f();
        else await expect(f(), `${ago} ${problems}`).rejects.toThrow("UNVERIFIED");
      }
    }
    await raw("create table ledger_checks_kept as select * from ledger_checks");
    await raw("delete from ledger_checks");
    for (const f of all) await expect(f()).rejects.toThrow("UNVERIFIED");
    await raw(
      "insert into ledger_checks(at,ledger_seq,problems,detail) select at,ledger_seq,problems,detail from ledger_checks_kept",
    );
    await raw("drop table ledger_checks_kept");
  });
  it("finds an altered ledger, stops every document, and alerts once", async () => {
    const boss = await person("SUPER_ADMIN");
    const other = await person("FINANCE");
    const c = await customer();
    const d = await deposit(c, await unit(), 7n);
    await raw("update ledger_entries set amount = amount * 2 where transaction_id = $1", [d.tx]);
    try {
      expect(await check()).toBeGreaterThan(0);
      await check();
      await expect(statement(web, c.id, today())).rejects.toThrow("UNVERIFIED");
      const { rows } = await owner.query("select subject from email_outbox where recipient = $1", [boss.email]);
      expect(rows.map((r) => r.subject)).toEqual(["URGENT: the ledger failed verification"]);
      expect((await owner.query("select 1 from email_outbox where recipient = $1", [other.email])).rowCount).toBe(0);
    } finally {
      await raw("update ledger_entries set amount = amount / 2 where transaction_id = $1", [d.tx]);
    }
    expect(await check()).toBe(0);
  });
  it("finds an altered audit log", async () => {
    await owner.query("select audit_write('SYSTEM',null,'for.this.test',null,'{}')");
    const { seq, action } = await one("select seq, action from audit_logs order by seq desc limit 1");
    await raw("update audit_logs set action = 'x' where seq = $1", [seq]);
    expect(await check()).toBe(1);
    expect((await one("select detail from ledger_checks order by id desc limit 1")).detail).toContain(
      "audit: altered record",
    );
    await raw("update audit_logs set action = $2 where seq = $1", [seq, action]);
  });
  it("checks are permanent", async () => {
    await expect(owner.query("update ledger_checks set problems = 0")).rejects.toThrow(/append-only/);
    await expect(owner.query("delete from ledger_checks")).rejects.toThrow(/append-only/);
    await expect(owner.query("truncate ledger_checks")).rejects.toThrow(/append-only/);
  });
});

describe("statements", () => {
  it("show every change of one customer, per asset and network, and add up", async () => {
    const [c, other] = [await customer(), await customer()];
    const [u, v] = [await unit(), await unit()];
    const d = await deposit(c, u, 1000n);
    const theirs = await deposit(other, u, 777n);
    await deposit(c, v, 5n);
    await hold(c, u, 100n);
    const released = await hold(c, u, 50n);
    await owner.query("select ledger_release_hold($1)", [released]);
    const w = await withdrawal(c, u, 200n, 20n);
    const s = await statement(web, c.id, today());
    expect(s.customer).toEqual({ email: c.email, name: "Ada Obi" });
    const a = s.units.find((x) => x.symbol === u.symbol);
    expect(a?.lines.map((l) => [l.kind, l.available, l.reserved])).toEqual([
      ["DEPOSIT", 1000n, 0n],
      ["WITHDRAWAL_HOLD", -100n, 100n],
      ["WITHDRAWAL_HOLD", -50n, 50n],
      ["WITHDRAWAL_RELEASE", 50n, -50n],
      ["WITHDRAWAL_HOLD", -200n, 200n],
      ["WITHDRAWAL_SETTLE", 0n, -180n],
      ["WITHDRAWAL_FEE", 0n, -20n],
    ]);
    expect(a?.lines[0]?.reference).toBe(d.txid);
    expect(a?.lines[5]?.reference).toBe(w.txid);
    expect([a?.opening, a?.closing]).toEqual([
      { available: 0n, reserved: 0n },
      { available: 700n, reserved: 100n },
    ]);
    expect(s.units.map((x) => x.symbol).sort()).toEqual([u.symbol, v.symbol].sort());
    // By the other customer's transaction: a bare amount can appear by chance inside a random ID.
    expect(JSON.stringify(s, (_, x) => (typeof x === "bigint" ? `${x}` : x))).not.toContain(theirs.txid);
    expect(s.units.flatMap((x) => x.lines.map((l) => l.available))).not.toContain(777n);
  });
  it("opening and closing balances follow the period, to the moment, in UTC", async () => {
    const c = await customer();
    const u = await unit();
    const a = await deposit(c, u, 100n);
    const b = await deposit(c, u, 20n);
    await deposit(c, u, 3n);
    await moved([a.tx], `${day(-9)}T23:59:59.999Z`, () =>
      moved([b.tx], `${day(-8)}T00:00:00Z`, async () => {
        const at = async (from: string, to: string) => {
          const x = (await statement(web, c.id, { from, to })).units[0];
          return x && [x.opening.available, x.lines.map((l) => l.available), x.closing.available];
        };
        expect(await at(day(-9), day(-9))).toEqual([0n, [100n], 100n]);
        expect(await at(day(-8), day(-8))).toEqual([100n, [20n], 120n]);
        expect(await at(day(-7), day(-1))).toEqual([120n, [], 120n]);
        expect(await at(day(-8), day())).toEqual([100n, [20n, 3n], 123n]);
        expect(await at(day(-20), day(-10))).toBeUndefined();
      }),
    );
    await moved([b.tx], `${day(-1)}T23:59:59.999Z`, async () => {
      const x = (await statement(web, c.id, { from: day(-1), to: day(-1) })).units[0];
      expect(x?.lines.map((l) => l.available)).toEqual([20n]);
    });
  });
  it("does not depend on the database's time zone", async () => {
    const c = await customer();
    const d = await deposit(c, await unit(), 9n);
    const far = new pg.Pool({ connectionString: urls.web, options: "-c TimeZone=Pacific/Kiritimati" });
    await moved([d.tx], `${day(-3)}T12:00:00Z`, async () => {
      expect((await statement(far, c.id, { from: day(-3), to: day(-3) })).units[0]?.lines).toHaveLength(1);
      expect((await statement(far, c.id, { from: day(-2), to: day() })).units[0]?.lines).toEqual([]);
    });
    await far.end();
  });
  it("is refused when the balance does not match the entries", async () => {
    const c = await customer();
    await deposit(c, await unit(), 9n);
    await raw("update ledger_accounts set balance = balance + 1 where user_id = $1", [c.id]);
    await expect(statement(web, c.id, today())).rejects.toThrow("UNVERIFIED");
    await raw("update ledger_accounts set balance = balance - 1 where user_id = $1", [c.id]);
    await statement(web, c.id, today());
  });
  it("is refused when a balance would have been negative", async () => {
    const c = await customer();
    const u = await unit();
    const d = await deposit(c, u, 9n);
    await hold(c, u, 5n);
    const h = (
      await one(
        "select t.id from ledger_transactions t join ledger_entries e on e.transaction_id = t.id join ledger_accounts l on l.id = e.account_id where l.user_id = $1 and t.kind = 'WITHDRAWAL_HOLD' limit 1",
        [c.id],
      )
    ).id;
    await moved([h], `${day(-2)}T00:00:00Z`, () =>
      expect(statement(web, c.id, { from: day(-2), to: day(-1) })).rejects.toThrow("UNVERIFIED"),
    );
    expect(d.id).toBeTruthy();
  });
  it("is empty, not invented, for a customer with nothing, and unknown for nobody", async () => {
    const c = await customer();
    const s = await statement(web, c.id, today());
    expect(s.units).toEqual([]);
    expect(pdfText(statementPdf(s, "Brand", false))).toContain(
      "There were no balances and no transactions in this period.",
    );
    await expect(statement(web, randomUUID(), today())).rejects.toThrow("NOT_FOUND");
  });
  it("too many transactions are refused, never cut off", async () => {
    const c = await customer();
    const u = await unit();
    const d = await deposit(c, u, 100n);
    const { account_id } = await one("select account_id from ledger_entries where transaction_id = $1 and amount < 0", [
      d.tx,
    ]);
    await raw(
      `with t as (insert into ledger_transactions(seq,idempotency_key,kind,prev_hash,hash)
         select 1000000 + n, 'many:' || n, 'MANY', 'x', 'x' from generate_series(1, 5000) n returning id, seq)
       insert into ledger_entries select id, 1, $1, case when seq % 2 = 0 then 1 else -1 end from t`,
      [account_id],
    );
    try {
      await expect(statement(web, c.id, today())).rejects.toThrow("TOO_LARGE");
    } finally {
      await raw("delete from ledger_entries where account_id = $1 and transaction_id <> $2", [account_id, d.tx]);
      await raw("delete from ledger_transactions where kind = 'MANY'");
    }
  });
  it("is one moment in time, even while money moves", async () => {
    const c = await customer();
    const u = await unit();
    await deposit(c, u, 10_000n);
    let stop = false;
    const busy = (async () => {
      while (!stop) await hold(c, u, 1n);
    })();
    for (let i = 0; i < 25; i++) await statement(web, c.id, today());
    stop = true;
    await busy;
  });
  it("as a file says the same", async () => {
    const c = await customer("=HYPERLINK(1)");
    const u = await unit();
    const d = await deposit(c, u, 123456789n);
    const s = await statement(web, c.id, today());
    const text = pdfText(statementPdf(s, "Brand (x)", true));
    for (const part of [
      "Brand (x)",
      "Account statement",
      "TEST ENVIRONMENT. NOT A REAL DOCUMENT.",
      c.email,
      "+1.23456789",
      "Opening balance",
      "Closing balance",
      "Page 1 of 1",
      `${day()} to ${day()}, both days included`,
    ])
      expect(text).toContain(part);
    expect(text.replaceAll("\n", "")).toContain(d.txid);
    expect(pdfText(statementPdf(s, "Brand", false))).not.toContain("TEST ENVIRONMENT");
    const lines = statementCsv(s).toString("utf8").trim().split("\r\n");
    expect(lines).toHaveLength(2);
    expect(lines[1]).toBe(
      [
        s.units[0]?.lines[0]?.at.toISOString(),
        u.symbol,
        `Net ${u.symbol}`,
        "Deposit credited",
        "1.23456789",
        "0",
        d.txid,
        d.tx,
      ].join(","),
    );
  });
  it("a name the PDF cannot show is left out, never misspelled", async () => {
    for (const [first, shown] of [
      ["Zoë", true],
      ["Ọláwálé", false],
      ["Жанна", false],
    ] as const) {
      const c = await customer(first);
      const text = pdfText(statementPdf(await statement(web, c.id, today()), "Brand", false));
      expect(text.includes("Customer"), first).toBe(shown);
      expect(text).toContain(c.email);
      if (shown) expect(text).toContain(`${first} Obi`);
      else expect(text).not.toContain("?");
    }
  });
});

describe("receipts", () => {
  it("of a deposit: what the ledger credited, to its owner only", async () => {
    const [c, other] = [await customer(), await customer()];
    const u = await unit();
    const d = await deposit(c, u, 250_000_000n);
    const r = await depositReceipt(web, c.id, d.id);
    const rows = Object.fromEntries(r.rows);
    expect(rows).toMatchObject({
      Status: "Credited",
      Amount: `2.5 ${u.symbol}`,
      "To address": d.address,
      Transaction: d.txid,
      "Ledger reference": d.tx,
      Network: `Net ${u.symbol} (test network, no value)`,
    });
    const real = await unit(false);
    const e = await deposit(c, real, 1n);
    expect(Object.fromEntries((await depositReceipt(web, c.id, e.id)).rows).Network).toBe(`Net ${real.symbol}`);
    const text = pdfText(receiptPdf(r, "Brand", true)).replaceAll("\n", "");
    for (const part of ["Deposit receipt", "TEST ENVIRONMENT", d.txid, c.email, `2.5 ${u.symbol}`])
      expect(text).toContain(part);
    await expect(depositReceipt(web, other.id, d.id)).rejects.toThrow("NOT_FOUND");
    for (const bad of [randomUUID(), "x", "", `${d.id}'`])
      await expect(depositReceipt(web, c.id, bad), bad).rejects.toThrow("NOT_FOUND");
  });
  it("of a deposit that is not credited does not exist", async () => {
    const c = await customer();
    const d = await deposit(c, await unit(), 5n);
    for (const status of ["PENDING", "CONFIRMING", "CONFIRMED", "FAILED", "UNDER_REVIEW"]) {
      await raw("update deposits set status = $2 where id = $1", [d.id, status]);
      await expect(depositReceipt(web, c.id, d.id), status).rejects.toThrow("NOT_FOUND");
    }
  });
  it("of a reversed deposit says so", async () => {
    const c = await customer();
    const d = await deposit(c, await unit(), 5n);
    const before = await one("select seq from ledger_transactions order by seq desc limit 1");
    await raw(
      "insert into ledger_transactions(seq,idempotency_key,kind,reverses_id,prev_hash,hash) values ($1::bigint + 1,$2,'DEPOSIT_REVERSAL',$3,'x','x')",
      [before.seq, randomUUID(), d.tx],
    );
    try {
      expect(Object.fromEntries((await depositReceipt(web, c.id, d.id)).rows).Status).toContain("REVERSED");
    } finally {
      await raw("delete from ledger_transactions where reverses_id = $1", [d.tx]);
    }
  });
  it("is refused when the record and the ledger disagree", async () => {
    const c = await customer();
    const u = await unit();
    const d = await deposit(c, u, 500n);
    await raw("update deposits set amount = 501 where id = $1", [d.id]);
    await expect(depositReceipt(web, c.id, d.id)).rejects.toThrow("UNVERIFIED");
    const w = await withdrawal(c, u, 100n, 10n);
    for (const set of ["net = 91, amount = 101", "fee = 11, amount = 101"]) {
      await raw(`update withdrawals set ${set} where id = $1`, [w.id]);
      await expect(withdrawalReceipt(web, c.id, w.id), set).rejects.toThrow("UNVERIFIED");
      await raw("update withdrawals set net = 90, fee = 10, amount = 100 where id = $1", [w.id]);
    }
    await withdrawalReceipt(web, c.id, w.id);
  });
  it("of a withdrawal: what the ledger settled, to its owner only", async () => {
    const [c, other] = [await customer(), await customer()];
    const u = await unit();
    await deposit(c, u, 1_000_000_000n);
    const w = await withdrawal(c, u, 600_000_000n, 1_000_000n);
    const rows = Object.fromEntries((await withdrawalReceipt(web, c.id, w.id)).rows);
    expect(rows).toMatchObject({
      Status: "Completed",
      Sent: `5.99 ${u.symbol}`,
      Fee: `0.01 ${u.symbol}`,
      "Taken from balance": `6 ${u.symbol}`,
      Transaction: w.txid,
      "To address": w.address,
    });
    const free = await withdrawal(c, u, 100n, 0n);
    expect(Object.fromEntries((await withdrawalReceipt(web, c.id, free.id)).rows).Fee).toBe(`0 ${u.symbol}`);
    await expect(withdrawalReceipt(web, other.id, w.id)).rejects.toThrow("NOT_FOUND");
    for (const bad of [randomUUID(), "x", ""])
      await expect(withdrawalReceipt(web, c.id, bad), bad).rejects.toThrow("NOT_FOUND");
  });
  it("of a withdrawal that is not completed does not exist", async () => {
    const c = await customer();
    const u = await unit();
    await deposit(c, u, 1000n);
    for (const status of ["REQUESTED", "APPROVED", "PROCESSING", "BROADCAST", "REJECTED", "FAILED"]) {
      const w = await withdrawal(c, u, 10n, 1n, status);
      await expect(withdrawalReceipt(web, c.id, w.id), status).rejects.toThrow("NOT_FOUND");
    }
    const done = await withdrawal(c, u, 10n, 1n);
    await raw("update withdrawals set status = 'BROADCAST' where id = $1", [done.id]);
    await expect(withdrawalReceipt(web, c.id, done.id)).rejects.toThrow("NOT_FOUND");
  });
  it("documents per customer are limited, without affecting others", async () => {
    const [c, other] = [await customer(), await customer()];
    for (let i = 0; i < 30; i++) await limitDocuments(web, c.id);
    await expect(limitDocuments(web, c.id)).rejects.toThrow("TOO_MANY");
    await limitDocuments(web, other.id);
    await owner.query("update rate_limits set window_ends_at = now() where key = $1", [`documents:${c.id}`]);
    await limitDocuments(web, c.id);
  });
});

describe("financial reports", () => {
  it("position and movements match the ledger, per asset and network", async () => {
    const u = await unit();
    const [a, b] = [await customer(), await customer()];
    const first = await deposit(a, u, 1000n);
    await deposit(b, u, 500n);
    await withdrawal(a, u, 300n, 30n);
    await hold(b, u, 100n);
    await owner.query(
      "insert into reconciliation_runs(asset_network_id,custody,ledger,liabilities,uncredited,status) values ($1,1,1,1,0,'SHORTFALL'),($1,1,1,1,0,'OK')",
      [u.pair],
    );
    const mine = <T extends { symbol: string }>(rows: T[]) => rows.filter((r) => r.symbol === u.symbol);
    const r = await financialReport(adminDb, today());
    expect(mine(r.positions)).toMatchObject([
      { custody: 1230n, customers: 1200n, fees: 30n, difference: 0n, reconciled: "OK" },
    ]);
    expect(mine(r.movements).map((m) => [m.kind, m.count, m.total])).toEqual([
      ["DEPOSIT", 2, 1500n],
      ["WITHDRAWAL_FEE", 1, 30n],
      ["WITHDRAWAL_HOLD", 2, 400n],
      ["WITHDRAWAL_SETTLE", 1, 270n],
    ]);
    await moved([first.tx], `${day(-5)}T23:59:59.999Z`, async () => {
      const old = await financialReport(adminDb, { from: day(-5), to: day(-5) });
      expect(mine(old.positions)).toMatchObject([{ custody: 1000n, customers: 1000n, fees: 0n, reconciled: null }]);
      expect(mine(old.movements).map((m) => m.count)).toEqual([1]);
      expect(mine((await financialReport(adminDb, { from: day(-6), to: day(-6) })).positions)).toEqual([]);
      expect(mine((await financialReport(adminDb, { from: day(-4), to: day(-1) })).movements)).toEqual([]);
      expect(mine((await financialReport(adminDb, today())).positions)).toMatchObject([{ custody: 1230n }]);
    });
  });
  it("shows a difference instead of hiding it", async () => {
    const u = await unit();
    const d = await deposit(await customer(), u, 10n);
    await raw("update ledger_entries set amount = 12 where transaction_id = $1 and amount > 0", [d.tx]);
    try {
      const r = await financialReport(adminDb, today());
      expect(r.positions.find((p) => p.symbol === u.symbol)?.difference).toBe(2n);
    } finally {
      await raw("update ledger_entries set amount = 10 where transaction_id = $1 and amount > 0", [d.tx]);
    }
  });
  it("exports say the same as the ledger, without names or email addresses", async () => {
    const u = await unit();
    const c = await customer();
    const d = await deposit(c, u, 150_000_000n);
    const rows = (b: Buffer) =>
      b
        .toString("utf8")
        .slice(1)
        .trim()
        .split("\r\n")
        .map((l) => l.split(","));
    const ledger = rows(await exportCsv(adminDb, "LEDGER", today()));
    const { hash, seq } = await one(
      "select encode(hash,'hex') as hash, seq::text from ledger_transactions where id = $1",
      [d.tx],
    );
    expect(ledger.filter((r) => r[2] === d.tx).map((r) => [r[0], ...r.slice(3)])).toEqual([
      [seq, "DEPOSIT", u.symbol, `Net ${u.symbol}`, "CUSTODY", "", "1.5", "", d.txid, hash],
      [seq, "DEPOSIT", u.symbol, `Net ${u.symbol}`, "CUSTOMER_AVAILABLE", c.id, "", "1.5", d.txid, hash],
    ]);
    const n = (
      await one(
        "select count(*)::int n from ledger_entries e join ledger_transactions t on t.id = e.transaction_id where (t.created_at at time zone 'UTC')::date = (now() at time zone 'UTC')::date",
      )
    ).n;
    expect(ledger).toHaveLength(n + 1);
    const seqs = ledger.slice(1).map((r) => Number(r[0]));
    expect(seqs).toEqual([...seqs].sort((x, y) => x - y));
    expect(ledger.flat().join()).not.toContain("@");
    expect(rows(await exportCsv(adminDb, "POSITION", today())).find((r) => r[0] === u.symbol)).toEqual([
      u.symbol,
      `Net ${u.symbol}`,
      "1.5",
      "1.5",
      "0",
      "0",
      "never",
      "",
    ]);
    expect(rows(await exportCsv(adminDb, "MOVEMENTS", today())).filter((r) => r[0] === u.symbol)).toEqual([
      [u.symbol, `Net ${u.symbol}`, "DEPOSIT", "1", "1.5"],
    ]);
  });
  it("too much is refused, never cut off", async () => {
    await deposit(await customer(), await unit(), 1n);
    const n = (await exportCsv(adminDb, "LEDGER", today())).toString().trim().split("\r\n").length - 1;
    await exportCsv(adminDb, "LEDGER", today(), n);
    await expect(exportCsv(adminDb, "LEDGER", today(), n - 1)).rejects.toThrow("TOO_LARGE");
  });
  it("an export needs the permission and fresh 2FA, and is recorded even when it then fails", async () => {
    const exports = async (id: string) =>
      (
        await owner.query(
          "select target, detail from audit_logs where action = 'report.exported' and actor_id = $1 order by seq",
          [id],
        )
      ).rows;
    const p = await person("FINANCE");
    await admin.exportReport(p.token, "LEDGER", today());
    expect(await exports(p.id)).toEqual([{ target: "LEDGER", detail: today() }]);
    await owner.query("insert into ledger_checks(ledger_seq,problems) values (1,1)");
    await expect(admin.exportReport(p.token, "POSITION", today())).rejects.toThrow("UNVERIFIED");
    expect(await exports(p.id)).toHaveLength(2);
    expect((await admin.report(p.token, today())).report).toBeNull();
    for (const bad of ["", "ledger", "USERS", "POSITION'"])
      await expect(admin.exportReport(p.token, bad, today()), bad).rejects.toThrow("INVALID_INPUT");
    await owner.query("update admin_sessions set reauth_at = now() - interval '6 minutes' where admin_id = $1", [p.id]);
    await expect(admin.exportReport(p.token, "LEDGER", today())).rejects.toThrow("REAUTH_REQUIRED");
    expect(await exports(p.id)).toHaveLength(2);
    for (const role of ["COMPLIANCE", "SUPPORT", "TREASURY", "WITHDRAWAL_APPROVER", "CONTENT"]) {
      const o = await person(role);
      await expect(admin.exportReport(o.token, "LEDGER", today()), role).rejects.toThrow("FORBIDDEN");
      await expect(admin.report(o.token, today()), role).rejects.toThrow("FORBIDDEN");
      expect(await exports(o.id)).toEqual([]);
    }
    for (const bad of [
      ["x", "2026-01-01"],
      [null, "2026-01-01"],
      ["LEDGER", null],
    ]) {
      const q = await person("AUDITOR");
      await expect(
        adminDb.query("select report_export_begin($1,$2,$3,'2026-01-02')", [hashToken(q.token), ...bad]),
      ).rejects.toThrow("INVALID_INPUT");
      await expect(
        adminDb.query("select report_export_begin($1,$2,'2026-01-02',$3)", [hashToken(q.token), ...bad]),
      ).rejects.toThrow("INVALID_INPUT");
    }
  });
  it("each role can do only its part", async () => {
    const calls: [string, pg.Pool[]][] = [
      ["select ledger_check_run()", [worker]],
      ["select ledger_verified()", [web, adminDb]],
      ["select report_export_begin('x','LEDGER','2026-01-01','2026-01-01')", [adminDb]],
      ["select * from ledger_checks", [adminDb]],
      ["insert into ledger_checks(ledger_seq,problems) values (1,0)", []],
    ];
    for (const [sql, may] of calls) {
      for (const pool of [web, adminDb, worker, verifier, signer])
        if (!may.includes(pool)) await expect(pool.query(sql), sql).rejects.toThrow(/permission denied/);
    }
  });
});

describe("the PDF writer", () => {
  const structure = (b: Buffer) => {
    const s = b.toString("latin1");
    const start = Number(/startxref\n(\d+)\n%%EOF\n$/.exec(s)?.[1]);
    expect(s.slice(start, start + 4)).toBe("xref");
    const [, count] = /xref\n0 (\d+)/.exec(s.slice(start)) ?? [];
    const offsets = [...s.slice(start).matchAll(/^(\d{10}) 00000 n $/gm)].map((m) => Number(m[1]));
    expect(offsets).toHaveLength(Number(count) - 1);
    for (const [i, o] of offsets.entries()) {
      expect(s.slice(o, o + `${i + 1} 0 obj`.length)).toBe(`${i + 1} 0 obj`);
    }
    for (const m of s.matchAll(/\/Length (\d+) >>\nstream\n([\s\S]*?)\nendstream/g))
      expect(m[2]?.length).toBe(Number(m[1]));
    return s;
  };
  it("writes a well-formed file, also with accents and special characters", () => {
    const s = structure(new Pdf("T (x)", "F\\(").text("Zoë (a) \\ b) é").render());
    expect(s).toContain("(F\\\\\\() Tj");
    expect(s).toContain("(Zoë \\(a\\) \\\\ b\\) é) Tj");
  });
  it("breaks pages, repeats table headers, numbers pages, and keeps inside the margins", () => {
    const doc = new Pdf("T", "F");
    doc.heading("H").table(
      [
        { title: "Head", width: 100 },
        { title: "Right", width: 100, right: true },
      ],
      Array.from({ length: 200 }, (_, i) => [`row ${i}`, "x".repeat(60)]),
    );
    const b = doc.render();
    const s = structure(b);
    const text = pdfText(b);
    expect(doc.pages).toBeGreaterThan(3);
    expect(text.split("\n").filter((t) => t === "Head")).toHaveLength(doc.pages);
    for (let i = 0; i < 200; i++) expect(text).toContain(`row ${i}\n`);
    for (let i = 1; i <= doc.pages; i++) expect(text).toContain(`Page ${i} of ${doc.pages}`);
    for (const m of s.matchAll(/([\d.]+) ([\d.]+) Td \(((?:\\.|[^\\)])*)\)/g)) {
      expect(Number(m[1])).toBeGreaterThanOrEqual(48);
      expect(Number(m[1]) + textWidth(m[3] ?? "", 8)).toBeLessThanOrEqual(548);
      expect(Number(m[2])).toBeGreaterThanOrEqual(40);
    }
  });
  it("aligns numbers to the right edge of their column", () => {
    const s = new Pdf("T", "F")
      .table(
        [
          { title: "A", width: 100 },
          { title: "B", width: 100, right: true },
        ],
        [
          ["x", "1"],
          ["y", "12345.678"],
        ],
      )
      .render()
      .toString("latin1");
    for (const n of ["1", "12345.678"]) {
      const x = Number(s.match(new RegExp(`([0-9.]+) [0-9.]+ Td [(]${n}[)]`))?.[1]);
      expect(x + textWidth(n, 8)).toBeCloseTo(48 + 200 - 4, 0);
    }
  });
  it("wraps words, breaks long ones, and loses nothing", () => {
    const text = `one two ${"a".repeat(200)} three`;
    const lines = wrap(text, 10, 120);
    for (const l of lines) expect(textWidth(l, 10)).toBeLessThanOrEqual(120);
    expect(lines.join("").replaceAll(" ", "")).toBe(text.replaceAll(" ", ""));
    expect(wrap("", 10, 100)).toEqual([""]);
  });
  it("knows what it can print", () => {
    expect(printable("Zoë")).toBe("Zoë");
    for (const t of ["Ọ", "Ж", "王", "a\nb", "a\u0000"]) expect(printable(t), t).toBeNull();
  });
});

it("leaves the ledger and audit chains intact", async () => {
  expect(await verify(worker)).toEqual([]);
});
