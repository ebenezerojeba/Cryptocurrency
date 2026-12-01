import { randomBytes, randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, inject, it } from "vitest";
import { observed } from "../../db/test/support.ts";
import {
  audit,
  balances,
  creditDeposit,
  holdForWithdrawal,
  releaseHold,
  reverseDeposit,
  takeAnchor,
  verify,
} from "../src/index.ts";

const urls = inject("urls");
const pools = Object.fromEntries(
  Object.entries(urls).map(([role, url]) => [
    role,
    new pg.Pool({ connectionString: url, max: role === "web" ? 40 : 10 }),
  ]),
) as Record<keyof typeof urls, pg.Pool>;
const { superuser, migrate, web, admin, worker, signer } = pools;

let unit: string;
let otherUnit: string;
let network: string;
let alice: string;
let bob: string;

const one = async (pool: pg.Pool, text: string, params: unknown[] = []): Promise<string> =>
  String((await pool.query(text, params)).rows[0].id);

const newUser = () => one(web, "insert into users(email) values ($1) returning id", [`${randomUUID()}@test.invalid`]);
const newAdmin = () =>
  one(migrate, "insert into admin_users(email) values ($1) returning id", [`${randomUUID()}@test.invalid`]);

async function newUnit(decimals: number): Promise<{ unit: string; network: string }> {
  const tag = randomUUID();
  const asset = await one(migrate, "insert into assets(symbol, name) values ($1, 'Test') returning id", [tag]);
  const net = await one(migrate, "insert into networks(code, name) values ($1, 'Test') returning id", [tag]);
  const id = await one(
    migrate,
    "insert into asset_networks(asset_id, network_id, decimals, required_confirmations) values ($1,$2,$3,3) returning id",
    [asset, net, decimals],
  );
  return { unit: id, network: net };
}

const addresses = new Map<string, string>();
async function event(
  user: string,
  amount: bigint,
  confirmations = 3,
  txid: string = randomBytes(32).toString("hex"),
  index = 0,
): Promise<string> {
  let address = addresses.get(user + unit);
  if (!address) {
    address = await one(
      migrate,
      "insert into deposit_addresses(user_id, asset_network_id, address) values ($1,$2,$3) returning id",
      [user, unit, randomUUID()],
    );
    addresses.set(user + unit, address);
  }
  const id = await one(
    migrate,
    "insert into chain_events(deposit_address_id, asset_network_id, network_id, txid, output_index, amount, confirmations) values ($1,$2,$3,$4,$5,$6,$7) returning id",
    [address, unit, network, txid, index, amount.toString(), confirmations],
  );
  await observed(migrate, id);
  return id;
}
const fund = async (user: string, amount: bigint) => creditDeposit(migrate, await event(user, amount));
const hold = (userId: string, amount: bigint, key: string = randomUUID(), assetNetworkId = unit) =>
  holdForWithdrawal(web, { key, userId, assetNetworkId, amount });
const balance = async (user: string, kind = "CUSTOMER_AVAILABLE") =>
  (await balances(web, user)).find((b) => b.kind === kind && b.assetNetworkId === unit)?.amount ?? 0n;

beforeAll(async () => {
  await migrate.query("select 1");
});
beforeEach(async () => {
  ({ unit, network } = await newUnit(8));
  otherUnit = (await newUnit(6)).unit;
  alice = await newUser();
  bob = await newUser();
});
afterAll(async () => {
  await Promise.all(Object.values(pools).map((p) => p.end()));
});

/** Runs statements as the superuser and always rolls back, so tampering never leaks between tests. */
async function tamper(fn: (c: pg.PoolClient) => Promise<void>): Promise<void> {
  const c = await superuser.connect();
  try {
    await c.query("begin");
    await fn(c);
  } finally {
    await c.query("rollback");
    c.release();
  }
}

describe("I2 deposits", () => {
  it("credits exactly the on-chain amount to the address owner, beyond float precision", async () => {
    const amount = 123456789012345678901234567890n;
    await fund(alice, amount);
    expect(await balance(alice)).toBe(amount);
    expect(await balance(bob)).toBe(0n);
  });
  it("credits once when replayed, including concurrently", async () => {
    const e = await event(alice, 500n);
    const ids = await Promise.all(Array.from({ length: 10 }, () => creditDeposit(migrate, e)));
    expect(new Set(ids).size).toBe(1);
    expect(await balance(alice)).toBe(500n);
  });
  it("rejects a second record of the same chain output but accepts another output", async () => {
    const tx = randomBytes(32).toString("hex");
    await event(alice, 5n, 3, tx, 0);
    await expect(event(bob, 5n, 3, tx, 0)).rejects.toThrow(/duplicate key/);
    await event(alice, 5n, 3, tx, 1);
  });
  it("rejects unconfirmed, orphaned and unknown events", async () => {
    await expect(creditDeposit(migrate, await event(alice, 5n, 2))).rejects.toThrow(/not backed/);
    const e = await event(alice, 5n);
    await migrate.query("update chain_events set orphaned = true where id = $1", [e]);
    await expect(creditDeposit(migrate, e)).rejects.toThrow(/not backed/);
    await expect(creditDeposit(migrate, randomUUID())).rejects.toThrow(/unknown chain event/);
    expect(await balance(alice)).toBe(0n);
  });
  it("does not let the worker alter or delete an event, or change its owner", async () => {
    const e = await event(alice, 5n);
    await expect(worker.query("update chain_events set amount = 9 where id = $1", [e])).rejects.toThrow(
      /permission denied/,
    );
    await expect(worker.query("delete from chain_events where id = $1", [e])).rejects.toThrow(/permission denied/);
    await expect(worker.query("update deposit_addresses set user_id = $1", [bob])).rejects.toThrow(/permission denied/);
    await expect(migrate.query("update chain_events set amount = 9 where id = $1", [e])).rejects.toThrow(/immutable/);
  });
  it("rejects an event recorded against the wrong network or asset", async () => {
    const addr = await one(
      migrate,
      "insert into deposit_addresses(user_id, asset_network_id, address) values ($1,$2,$3) returning id",
      [alice, unit, randomUUID()],
    );
    await expect(
      migrate.query(
        "insert into chain_events(deposit_address_id, asset_network_id, network_id, txid, output_index, amount) values ($1,$2,$3,'x',0,1)",
        [addr, otherUnit, network],
      ),
    ).rejects.toThrow(/does not match/);
  });
});

describe("I1 and I3 balances and history", () => {
  for (const role of ["web", "admin", "worker", "signer"] as const) {
    it(`${role} cannot write the ledger or audit log directly`, async () => {
      for (const t of ["ledger_accounts", "ledger_transactions", "ledger_entries", "audit_logs", "ledger_flow_rules"]) {
        for (const p of ["INSERT", "UPDATE", "DELETE", "TRUNCATE"]) {
          const r = await superuser.query(
            "select has_table_privilege($1, $2, $3) or (case when $3 in ('INSERT','UPDATE') then has_any_column_privilege($1, $2, $3) else false end) v",
            [`cp_${role}`, t, p],
          );
          expect(r.rows[0].v, `${role} ${p} ${t}`).toBe(false);
        }
      }
    });
  }
  it("grants each posting function only to the intended roles", async () => {
    const r = await superuser.query(
      `select p.proname, array_agg(r.rolname order by 1)::text[] roles from pg_proc p
       cross join pg_roles r where p.pronamespace = 'public'::regnamespace and p.proname ~ '^(ledger|audit)_' and r.rolname in ('cp_web','cp_admin','cp_worker','cp_signer')
       and has_function_privilege(r.oid, p.oid, 'execute') group by 1 order by 1`,
    );
    expect(Object.fromEntries(r.rows.map((x) => [x.proname, x.roles.sort()]))).toEqual({
      audit_append: ["cp_signer", "cp_web", "cp_worker"],
      audit_verify: ["cp_admin", "cp_worker"],
      ledger_hold_withdrawal: ["cp_web"],
      ledger_release_hold: ["cp_worker"],
      ledger_verify: ["cp_admin", "cp_worker"],
    });
  });
  it("the owner role cannot edit, delete or truncate history or balances", async () => {
    await fund(alice, 5n);
    await expect(migrate.query("update ledger_accounts set balance = 999")).rejects.toThrow(/cannot be edited/);
    await expect(migrate.query("delete from ledger_accounts")).rejects.toThrow(/cannot be deleted/);
    for (const t of ["ledger_entries", "ledger_transactions"]) {
      await expect(migrate.query(`delete from ${t}`)).rejects.toThrow(/append-only/);
      await expect(migrate.query(`truncate ${t} cascade`)).rejects.toThrow(/append-only/);
    }
    await expect(migrate.query("update ledger_entries set amount = amount * 2")).rejects.toThrow(/append-only/);
  });
  it("rejects opening an account with money in it", async () => {
    await expect(
      migrate.query(
        "insert into ledger_accounts(kind, asset_network_id, user_id, balance) values ('CUSTOMER_AVAILABLE',$1,$2,5)",
        [unit, alice],
      ),
    ).rejects.toThrow(/open at zero/);
  });
  it("admin cannot rescale balances by changing decimals or contract", async () => {
    await expect(admin.query("update asset_networks set decimals = 2 where id = $1", [unit])).rejects.toThrow(
      /permission denied/,
    );
    await expect(
      admin.query("update asset_networks set contract_address = '0x1' where id = $1", [unit]),
    ).rejects.toThrow(/permission denied/);
  });
  it("new assets, networks and pairs start disabled", async () => {
    const r = await admin.query("select deposits_enabled, withdrawals_enabled from asset_networks where id = $1", [
      unit,
    ]);
    expect(r.rows[0]).toEqual({ deposits_enabled: false, withdrawals_enabled: false });
  });
});

describe("I3 reversal", () => {
  async function request(tx: string, by: string) {
    return one(
      migrate,
      "insert into ledger_reversal_requests(transaction_id, requested_by, reason) values ($1,$2,'orphaned by chain reorg') returning id",
      [tx, by],
    );
  }
  const approve = (req: string, by: string) =>
    migrate.query("insert into ledger_reversal_approvals(request_id, admin_id) values ($1,$2)", [req, by]);

  it("needs an orphaned deposit and two approvers other than the requester, once", async () => {
    const e = await event(alice, 100n);
    const tx = await creditDeposit(migrate, e);
    const [a, b, c] = [await newAdmin(), await newAdmin(), await newAdmin()];
    const req = await request(tx, a);
    await expect(approve(req, a)).rejects.toThrow(/own reversal/);
    await approve(req, b);
    await expect(approve(req, b)).rejects.toThrow(/duplicate key/);
    await expect(reverseDeposit(migrate, req)).rejects.toThrow(/two approvals/);
    await approve(req, c);
    await expect(reverseDeposit(migrate, req)).rejects.toThrow(/orphaned on chain/);
    await migrate.query("update chain_events set orphaned = true where id = $1", [e]);
    const first = await reverseDeposit(migrate, req);
    expect(await reverseDeposit(migrate, req)).toBe(first);
    expect(await balance(alice)).toBe(0n);
  });
  it("fails rather than overdraw when the funds are already committed", async () => {
    const e = await event(alice, 100n);
    const tx = await creditDeposit(migrate, e);
    await hold(alice, 60n);
    await migrate.query("update chain_events set orphaned = true where id = $1", [e]);
    const req = await request(tx, await newAdmin());
    await approve(req, await newAdmin());
    await approve(req, await newAdmin());
    await expect(reverseDeposit(migrate, req)).rejects.toThrow(/balance_check/);
    expect(await balance(alice)).toBe(40n);
  });
});

describe("I4 overspending", () => {
  it("never holds more than available under 200 concurrent attempts", async () => {
    await fund(alice, 1000n);
    const results = await Promise.allSettled(Array.from({ length: 200 }, () => hold(alice, 30n)));
    const failures = results.filter((r) => r.status === "rejected");
    expect(failures.length).toBe(167);
    for (const f of failures) expect(String(f.reason)).toMatch(/balance_check/);
    expect(await balance(alice)).toBe(10n);
    expect(await balance(alice, "CUSTOMER_WITHDRAWAL_HOLD")).toBe(990n);
  });
  it("survives concurrent deposits, holds and releases for several users without deadlock", async () => {
    await fund(alice, 10_000n);
    await fund(bob, 10_000n);
    const results = await Promise.allSettled(
      Array.from({ length: 90 }, async (_, i) => {
        const user = i % 2 ? alice : bob;
        if (i % 3 === 0) await fund(user, 10n);
        else if (i % 3 === 1) await hold(user, 10n);
        else await releaseHold(worker, await hold(user, 10n));
      }),
    );
    expect(results.filter((r) => r.status === "rejected")).toEqual([]);
    const total =
      (await balance(alice)) +
      (await balance(bob)) +
      (await balance(alice, "CUSTOMER_WITHDRAWAL_HOLD")) +
      (await balance(bob, "CUSTOMER_WITHDRAWAL_HOLD"));
    expect(total).toBe(20_300n);
  });
  it("rejects zero, negative, fractional and wrong-asset amounts", async () => {
    await fund(alice, 100n);
    await expect(hold(alice, 0n)).rejects.toThrow(/positive integer/);
    await expect(hold(alice, -5n)).rejects.toThrow(/positive integer/);
    for (const bad of ["0.5", "NaN", "Infinity", null]) {
      await expect(
        web.query("select ledger_hold_withdrawal($1,$2,$3,$4::numeric)", [randomUUID(), alice, unit, bad]),
        String(bad),
      ).rejects.toThrow();
    }
    await expect(hold(alice, 1n, randomUUID(), otherUnit)).rejects.toThrow(/balance_check/);
    expect(await balance(alice)).toBe(100n);
  });
  it("returns the original on retry and rejects a reused key with different details", async () => {
    await fund(alice, 100n);
    const id = await hold(alice, 10n, "k");
    expect(await hold(alice, 10n, "k")).toBe(id);
    await expect(hold(alice, 11n, "k")).rejects.toThrow(/reused/);
    expect(await balance(alice)).toBe(90n);
  });
  it("a customer's key cannot collide with another customer's", async () => {
    await fund(alice, 100n);
    await fund(bob, 100n);
    expect(await hold(alice, 10n, "same")).not.toBe(await hold(bob, 10n, "same"));
  });
});

describe("I11 release", () => {
  it("returns the full hold exactly once under concurrency", async () => {
    await fund(alice, 100n);
    const h = await hold(alice, 70n);
    await Promise.all(Array.from({ length: 8 }, () => releaseHold(worker, h)));
    expect(await balance(alice)).toBe(100n);
    expect(await balance(alice, "CUSTOMER_WITHDRAWAL_HOLD")).toBe(0n);
  });
  it("rejects releasing something that is not a hold", async () => {
    await expect(releaseHold(worker, await fund(alice, 5n))).rejects.toThrow(/unknown hold/);
  });
});

describe("I5 owners and direct writes by the owner role", () => {
  // Calls the internal primitive as the schema owner: stands in for a future buggy function.
  const post = (kind: string, debit: string, credit: string, amount: bigint) =>
    migrate.query("select ledger_post($1,$2,$3,$4,$5,null,null)", [
      randomUUID(),
      kind,
      debit,
      credit,
      amount.toString(),
    ]);
  const account = async (kind: string, user: string, u = unit) =>
    one(migrate, "select ledger_account($1,$2,$3) as id", [kind, u, user]);

  it("rejects moving value between customers even along an allowed flow", async () => {
    await fund(alice, 100n);
    await expect(
      post(
        "WITHDRAWAL_HOLD",
        await account("CUSTOMER_AVAILABLE", alice),
        await account("CUSTOMER_WITHDRAWAL_HOLD", bob),
        10n,
      ),
    ).rejects.toThrow(/mixes assets or owners/);
    expect(await balance(alice)).toBe(100n);
  });
  it("rejects moving value between assets", async () => {
    await fund(alice, 100n);
    await expect(
      post(
        "WITHDRAWAL_HOLD",
        await account("CUSTOMER_AVAILABLE", alice),
        await account("CUSTOMER_WITHDRAWAL_HOLD", alice, otherUnit),
        10n,
      ),
    ).rejects.toThrow(/mixes assets or owners/);
  });
  it("rejects a disallowed flow and an unknown kind", async () => {
    await fund(alice, 100n);
    const [a, b] = [await account("CUSTOMER_AVAILABLE", alice), await account("CUSTOMER_AVAILABLE", bob)];
    await expect(post("WITHDRAWAL_HOLD", a, b, 10n)).rejects.toThrow(/flow not allowed/);
    await expect(post("ADJUSTMENT", a, b, 10n)).rejects.toThrow(/flow not allowed/);
  });
  it("rejects a transaction without entries and extra entries on an old one", async () => {
    const tx = await fund(alice, 100n);
    await expect(
      migrate.query(
        "insert into ledger_transactions(seq, idempotency_key, kind, prev_hash, hash) values (999999,'x','WITHDRAWAL_HOLD','a','b')",
      ),
    ).rejects.toThrow(/unbalanced/);
    const acct = await account("CUSTOMER_AVAILABLE", alice);
    await expect(migrate.query("insert into ledger_entries values ($1, 3, $2, -50)", [tx, acct])).rejects.toThrow(
      /unbalanced/,
    );
    expect(await balance(alice)).toBe(100n);
  });
});

describe("tamper evidence", () => {
  beforeEach(async () => {
    await fund(alice, 100n);
    await fund(alice, 50n);
    await audit(web, {
      actor: { type: "CUSTOMER", id: randomUUID() },
      action: "test.one",
      target: alice,
      detail: { n: 1, s: 'é|"' },
    });
    await audit(worker, { actor: { type: "SYSTEM" }, action: "test.two" });
  });
  it("is clean after everything above", async () => {
    expect(await verify(worker, [await takeAnchor(worker)])).toEqual([]);
  });
  it("verifies the same in another session time zone", async () => {
    await tamper(async (c) => {
      await c.query("set local timezone = 'Asia/Kathmandu'");
      expect(await verify(c)).toEqual([]);
    });
  });
  // A superuser can switch triggers off. These prove that the result is detectable.
  const cases: [string, string, RegExp][] = [
    [
      "edited entry",
      "update ledger_entries set amount = amount * 2 where transaction_id = (select id from ledger_transactions order by seq desc limit 1)",
      /altered transaction|balance drift/,
    ],
    ["edited balance", "update ledger_accounts set balance = balance + 1 where balance > 0", /balance drift/],
    [
      "edited timestamp",
      "update ledger_transactions set created_at = created_at - interval '1 day' where seq = 1",
      /altered transaction/,
    ],
    ["deleted middle transaction", "delete from ledger_transactions where seq = 1", /sequence gap|broken link/],
    ["edited audit detail", "update audit_logs set detail = '{\"forged\":true}' where seq = 1", /altered record/],
    ["deleted audit record", "delete from audit_logs where seq = 1", /sequence gap|broken link/],
  ];
  for (const [name, statement, expected] of cases) {
    it(`detects ${name}`, async () => {
      await tamper(async (c) => {
        await c.query("set local session_replication_role = replica");
        expect((await c.query(statement)).rowCount).toBeGreaterThan(0);
        expect((await verify(c)).map((p) => p.problem).join()).toMatch(expected);
      });
    });
  }
  it("detects a rewritten tail only because of the anchor", async () => {
    const anchor = await takeAnchor(worker);
    await tamper(async (c) => {
      await c.query("set local session_replication_role = replica");
      await c.query("delete from audit_logs where seq = (select max(seq) from audit_logs)");
      expect(await verify(c)).toEqual([]);
      expect((await verify(c, [anchor])).map((p) => p.source)).toEqual(["anchor"]);
    });
  });
  it("service roles cannot change the audit log, and records carry the true database role", async () => {
    await expect(admin.query("delete from audit_logs")).rejects.toThrow(/permission denied/);
    await expect(migrate.query("delete from audit_logs")).rejects.toThrow(/append-only/);
    const seq = await audit(signer, { actor: { type: "SYSTEM" }, action: "test.role" });
    const r = await admin.query("select db_role from audit_logs where seq = $1", [seq]);
    expect(r.rows[0].db_role).toBe("cp_signer");
  });
  it("keeps one unbroken audit chain under concurrency", async () => {
    await Promise.all(
      Array.from({ length: 50 }, (_, i) => audit(worker, { actor: { type: "SYSTEM" }, action: `c${i}` })),
    );
    expect(await verify(worker)).toEqual([]);
  });
});
