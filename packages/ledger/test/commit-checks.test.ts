// The commit-time checks are a second layer behind the posting functions. These tests go
// around the functions as the schema owner, so that each layer is proven on its own.
import { randomBytes, randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeEach, expect, inject, it } from "vitest";
import { observed } from "../../db/test/support.ts";

const urls = inject("urls");
const db = new pg.Pool({ connectionString: urls.migrate });
afterAll(() => db.end());

const id = async (text: string, params: unknown[] = []): Promise<string> =>
  String((await db.query(text, params)).rows[0].id);

let network: string;
let unit: string;
let address: string;
let custody: string;
let available: string;
let held: string;

beforeEach(async () => {
  const tag = randomUUID();
  const user = await id("insert into users(email) values ($1) returning id", [`${tag}@test.invalid`]);
  const asset = await id("insert into assets(symbol, name) values ($1, 'T') returning id", [tag]);
  network = await id("insert into networks(code, name) values ($1, 'T') returning id", [tag]);
  unit = await id(
    "insert into asset_networks(asset_id, network_id, decimals, required_confirmations) values ($1,$2,8,3) returning id",
    [asset, network],
  );
  address = await id(
    "insert into deposit_addresses(user_id, asset_network_id, address) values ($1,$2,$3) returning id",
    [user, unit, tag],
  );
  const account = (kind: string, owner: string | null) => id("select ledger_account($1,$2,$3) id", [kind, unit, owner]);
  custody = await account("CUSTODY", null);
  available = await account("CUSTOMER_AVAILABLE", user);
  held = await account("CUSTOMER_WITHDRAWAL_HOLD", user);
});

// The observers have always seen enough here, so each test isolates the older checks.
const event = async (confirmations: number, orphaned = false) => {
  const e = await id(
    `insert into chain_events(deposit_address_id, asset_network_id, network_id, txid, output_index, amount, confirmations, orphaned)
     values ($1,$2,$3,$4,0,100,$5,$6) returning id`,
    [address, unit, network, randomBytes(32).toString("hex"), confirmations, orphaned],
  );
  await observed(db, e, 3);
  return e;
};
const post = (kind: string, debit: string, credit: string, amount: number, ev: string | null, rev: string | null) =>
  id("select ledger_post($1,$2,$3,$4,$5,$6,$7) id", [randomUUID(), kind, debit, credit, amount, ev, rev]);
const deposit = async () => post("DEPOSIT", custody, available, 100, await event(3), null);

it("commit check rejects an unconfirmed, orphaned or wrong-amount deposit", async () => {
  await expect(post("DEPOSIT", custody, available, 100, await event(2), null)).rejects.toThrow(/not backed/);
  await expect(post("DEPOSIT", custody, available, 100, await event(3, true), null)).rejects.toThrow(/not backed/);
  await expect(post("DEPOSIT", custody, available, 101, await event(3), null)).rejects.toThrow(/not backed/);
});

it("the credit function itself refuses an unconfirmed deposit before commit", async () => {
  const e = await event(2);
  const c = await db.connect();
  try {
    await c.query("begin");
    await expect(c.query("select ledger_credit_deposit($1)", [e])).rejects.toThrow(/not backed/);
  } finally {
    await c.query("rollback");
    c.release();
  }
});

it("commit check rejects a deposit reversal without two approvals", async () => {
  const tx = await deposit();
  await expect(post("DEPOSIT_REVERSAL", available, custody, 100, null, tx)).rejects.toThrow(/two approvals/);
});

it("commit check rejects a partial release", async () => {
  await deposit();
  const hold = await post("WITHDRAWAL_HOLD", available, held, 60, null, null);
  await expect(post("WITHDRAWAL_RELEASE", held, available, 59, null, hold)).rejects.toThrow(/does not mirror/);
  await post("WITHDRAWAL_RELEASE", held, available, 60, null, hold);
});

it("commit check rejects reversing the wrong kind of transaction", async () => {
  const tx = await deposit();
  await post("WITHDRAWAL_HOLD", available, held, 60, null, null);
  await expect(post("WITHDRAWAL_RELEASE", held, available, 60, null, tx)).rejects.toThrow(/cannot reverse DEPOSIT/);
});

it("commit check rejects a forged hash on an otherwise valid transaction", async () => {
  await deposit();
  const c = await db.connect();
  try {
    await c.query("begin");
    const tx = randomUUID();
    await c.query(
      `insert into ledger_transactions(id, seq, idempotency_key, kind, prev_hash, hash)
       select $1, max(seq) + 1, $2, 'WITHDRAWAL_HOLD', (array_agg(hash order by seq desc))[1], 'forged'::bytea
       from ledger_transactions`,
      [tx, tx],
    );
    await c.query("insert into ledger_entries values ($1,1,$2,10), ($1,2,$3,-10)", [tx, available, held]);
    await expect(c.query("commit")).rejects.toThrow(/hash mismatch/);
  } finally {
    await c.query("rollback").catch(() => {});
    c.release();
  }
});
