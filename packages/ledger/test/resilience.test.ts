import { randomBytes, randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, describe, expect, inject, it } from "vitest";
import { observed } from "../../db/test/support.ts";

// Load and failure checks on the money path. Timings are printed for docs/RESILIENCE.md; the budgets are generous
// so that a slow machine does not fail them, while a real regression (an order of magnitude) still would.
const urls = inject("urls");
const owner = new pg.Pool({ connectionString: urls.migrate, max: 25 });
const superuser = new pg.Pool({ connectionString: urls.superuser, max: 2 });
afterAll(() => Promise.all([owner.end(), superuser.end()]));
const one = async (text: string, params: unknown[] = []) => (await owner.query(text, params)).rows[0];
const problems = async () => (await one("select count(*)::int n from ledger_verify()")).n as number;
const auditProblems = async () => (await one("select count(*)::int n from audit_verify()")).n as number;

async function funded(amount: bigint) {
  const { id: user } = await one("insert into users(email) values ($1) returning id", [`${randomUUID()}@t.invalid`]);
  const symbol = `L${randomBytes(4).toString("hex").toUpperCase()}`;
  const a = await one("insert into assets(symbol,name,active) values ($1,'T',true) returning id", [symbol]);
  const n = await one(
    "insert into networks(code,name,family,chain_id,is_test,active) values ($1,'T','EVM',$2,true,true) returning id",
    [symbol, randomBytes(4).readUInt32BE() + 1],
  );
  const { id: unit } = await one(
    "insert into asset_networks(asset_id,network_id,decimals,required_confirmations) values ($1,$2,8,1) returning id",
    [a.id, n.id],
  );
  const d = await one(
    "insert into deposit_addresses(user_id,asset_network_id,address) values ($1,$2,$3) returning id",
    [user, unit, `0x${randomBytes(20).toString("hex")}`],
  );
  const e = await one(
    "insert into chain_events(deposit_address_id,asset_network_id,network_id,txid,output_index,amount,confirmations) values ($1,$2,$3,$4,0,$5,9) returning id",
    [d.id, unit, n.id, randomBytes(32).toString("hex"), amount.toString()],
  );
  await observed(owner, e.id);
  await owner.query("select ledger_credit_deposit($1)", [e.id]);
  return { user: user as string, unit: unit as string };
}
const available = async (user: string, unit: string) =>
  BigInt(
    (
      await one(
        "select balance::text b from ledger_accounts where user_id = $1 and asset_network_id = $2 and kind = 'CUSTOMER_AVAILABLE'",
        [user, unit],
      )
    ).b,
  );

describe("under load", () => {
  it("1,000 postings in a row keep both chains intact", async () => {
    const { user, unit } = await funded(1_000_000n);
    const started = performance.now();
    for (let i = 0; i < 500; i++) {
      const { h } = await one("select ledger_hold_withdrawal($1,$2,$3,7) h", [randomUUID(), user, unit]);
      await owner.query("select ledger_release_hold($1)", [h]);
    }
    const seconds = (performance.now() - started) / 1000;
    console.log(`RESILIENCE postings: 1000 in ${seconds.toFixed(1)} s, ${(1000 / seconds).toFixed(0)} per second`);
    expect(seconds).toBeLessThan(120);
    expect(await available(user, unit)).toBe(1_000_000n);
    expect(await problems()).toBe(0);
    expect(await auditProblems()).toBe(0);
  });
  it("200 holds at once on one balance never spend more than it holds", async () => {
    const { user, unit } = await funded(100n);
    const started = performance.now();
    const results = await Promise.allSettled(
      Array.from({ length: 200 }, () =>
        owner.query("select ledger_hold_withdrawal($1,$2,$3,1)", [randomUUID(), user, unit]),
      ),
    );
    const seconds = (performance.now() - started) / 1000;
    console.log(`RESILIENCE contention: 200 holds on one balance in ${seconds.toFixed(1)} s`);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(100);
    for (const r of results) {
      if (r.status === "rejected") expect(String(r.reason?.message)).toMatch(/check constraint|balance|insufficient/i);
    }
    expect(await available(user, unit)).toBe(0n);
    expect(await problems()).toBe(0);
  });
  it("the same request sent 50 times at once is posted once", async () => {
    const { user, unit } = await funded(1000n);
    const key = randomUUID();
    const results = await Promise.allSettled(
      Array.from({ length: 50 }, () => owner.query("select ledger_hold_withdrawal($1,$2,$3,10) h", [key, user, unit])),
    );
    const ids = new Set(results.filter((r) => r.status === "fulfilled").map((r) => r.value.rows[0].h));
    expect(ids.size).toBe(1);
    expect(await available(user, unit)).toBe(990n);
    expect(await problems()).toBe(0);
  });
});

describe("when something fails part-way", () => {
  it("a posting whose connection dies before it commits leaves nothing, and a retry posts once", async () => {
    const { user, unit } = await funded(500n);
    const key = randomUUID();
    const client = await owner.connect();
    client.on("error", () => {}); // the connection is about to be killed on purpose
    const { pid } = (await client.query("select pg_backend_pid() pid")).rows[0];
    await client.query("begin");
    await client.query("select ledger_hold_withdrawal($1,$2,$3,200)", [key, user, unit]);
    await superuser.query("select pg_terminate_backend($1)", [pid]);
    await expect(client.query("commit")).rejects.toThrow();
    client.release(true);
    expect(await one("select count(*)::int n from ledger_transactions where idempotency_key = $1", [key])).toEqual({
      n: 0,
    });
    expect(await available(user, unit)).toBe(500n);
    expect(await problems()).toBe(0);
    await owner.query("select ledger_hold_withdrawal($1,$2,$3,200)", [key, user, unit]);
    await owner.query("select ledger_hold_withdrawal($1,$2,$3,200)", [key, user, unit]);
    expect(await available(user, unit)).toBe(300n);
    expect(await problems()).toBe(0);
    expect(await auditProblems()).toBe(0);
  });
  it("a statement cancelled mid-way leaves the chains intact", async () => {
    const { user, unit } = await funded(500n);
    const client = await owner.connect();
    try {
      await client.query("set statement_timeout = 1");
      await client
        .query("select ledger_hold_withdrawal($1,$2,$3,5), pg_sleep(0.1)", [randomUUID(), user, unit])
        .catch(() => {});
    } finally {
      await client.query("reset statement_timeout").catch(() => {});
      client.release();
    }
    const after = await available(user, unit);
    expect([500n, 495n]).toContain(after);
    expect(await problems()).toBe(0);
  });
});
