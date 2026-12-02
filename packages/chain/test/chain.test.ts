import { randomBytes, randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { hashToken } from "@platform/auth/crypto";
import { verify } from "@platform/ledger";
import { toChecksum } from "@platform/wallet";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, inject, it } from "vitest";
import {
  type AmlProvider,
  bitcoinReader,
  evmReader,
  type Network,
  nodeUrls,
  processDeposits,
  reconcileAll,
  SimulatedChain,
  sandboxAml,
  scanAll,
  scanNetwork,
  toSatoshi,
  tronReader,
} from "../src/index.ts";

const urls = inject("urls");
const owner = new pg.Pool({ connectionString: urls.migrate });
const worker = new pg.Pool({ connectionString: urls.worker });
const verifier = new pg.Pool({ connectionString: urls.verifier });
const web = new pg.Pool({ connectionString: urls.web });
const admin = new pg.Pool({ connectionString: urls.admin });
const superuser = new pg.Pool({ connectionString: urls.superuser });
afterAll(() => Promise.all([owner, worker, verifier, web, admin, superuser].map((p) => p.end())));
const one = async (text: string, params: unknown[] = []) => (await owner.query(text, params)).rows[0];
const REASON = "Reason for this test";
const hex32 = () => randomBytes(32).toString("hex");
const evmAddress = () => toChecksum(`0x${randomBytes(20).toString("hex")}`);
const reply = (chain: SimulatedChain) => async (_: string, init: RequestInit) => {
  const b = JSON.parse(String(init.body));
  return new Response(JSON.stringify({ jsonrpc: "2.0", id: b.id, result: chain.answer(b.method, b.params) }));
};

let chain: SimulatedChain;
let network: Network;
let pair: string;
let token: string;
let contract: string;
let user: string;
let address: string;
const clear: AmlProvider = { name: "TEST", screen: async () => [] };

async function makeCustomer(): Promise<string> {
  const { id } = await one("insert into users(email,email_verified_at) values ($1,now()) returning id", [
    `${randomUUID()}@t.invalid`,
  ]);
  await owner.query("insert into user_profiles values ($1,'Ada','Obi','1990-01-01','+442079460018','FI','UTC')", [id]);
  await owner.query(
    "insert into kyc_records(user_id,provider,provider_ref,status,result_version,documents,expires_at) values ($1,'SANDBOX',$2,'APPROVED',1,'{PASSPORT,PROOF_OF_ADDRESS}','2040-01-01')",
    [id, randomUUID()],
  );
  return id;
}
const giveAddress = async (u: string, unit: string, a: string) =>
  owner.query("insert into deposit_addresses(user_id,asset_network_id,address) values ($1,$2,$3)", [u, unit, a]);

beforeAll(async () => {
  await owner.query(
    "update jurisdictions set registration_enabled = true, legal_evidence = 'TEST ONLY evidence', deposits_enabled = true, deposits_evidence = 'TEST ONLY evidence' where code = 'FI'",
  );
});
afterAll(async () => {
  await owner.query(
    "update jurisdictions set registration_enabled = false, deposits_enabled = false where code = 'FI'",
  );
});
beforeEach(async () => {
  await owner.query("update networks set active = false");
  const chainId = randomBytes(4).readUInt32BE() + 1;
  chain = new SimulatedChain(chainId);
  const code = `C${randomBytes(6).toString("hex").toUpperCase()}`;
  const n = await one(
    "insert into networks(code,name,family,chain_id,is_test,active) values ($1,'Sim','EVM',$2,true,true) returning id, code, family, chain_id::text, is_test",
    [code, chainId],
  );
  network = n;
  const vault = await one(
    "insert into custody_vaults(provider,external_ref,kind,label) values ('SANDBOX',$1,'CUSTOMER','T') returning id",
    [code],
  );
  contract = `0x${randomBytes(20).toString("hex")}`;
  const makePair = async (c: string | null) => {
    const a = await one("insert into assets(symbol,name,active) values ($1,'T',true) returning id", [
      `A${randomBytes(5).toString("hex")}`,
    ]);
    const p = await one(
      "insert into asset_networks(asset_id,network_id,contract_address,decimals,required_confirmations,min_deposit,vault_id,deposits_enabled) values ($1,$2,$3,8,3,100,$4,true) returning id",
      [a.id, n.id, c, vault.id],
    );
    return p.id as string;
  };
  pair = await makePair(null);
  token = await makePair(contract);
  user = await makeCustomer();
  address = evmAddress();
  await giveAddress(user, pair, address);
  await scan(worker);
  await scan(verifier);
});

const scan = (db: pg.Pool, c = chain, host = db === worker ? "http://node-a.test" : "http://node-b.test") =>
  scanNetwork(db, network, evmReader(host, BigInt(chain.chainId), reply(c)));
const both = async (c = chain) => {
  await scan(worker, c);
  await scan(verifier, c);
};
// Null means no screening provider. Not undefined: that would silently select the default.
const settle = async (aml: AmlProvider | null = clear) => processDeposits(worker, aml ?? undefined);
const deposit = async (txid: string) =>
  one(
    "select status, reason, amount::text, confirmations::int, user_id, asset_network_id, id from deposits where txid = $1 and network_id = $2",
    [txid, network.id],
  );
const balance = async (u = user, unit = pair) =>
  BigInt(
    (
      await one(
        "select balance::text b from ledger_accounts where user_id = $1 and asset_network_id = $2 and kind = 'CUSTOMER_AVAILABLE'",
        [u, unit],
      )
    )?.b ?? "0",
  );
/** Sends, confirms and processes a deposit, as in ordinary operation. */
async function complete(amount: bigint, to = address, c: string | null = null): Promise<string> {
  const tx = chain.send(to, amount, c);
  chain.mine(3);
  await both();
  await settle();
  return tx;
}
const subjects = async (u = user) =>
  (
    await owner.query(
      "select subject from email_outbox where recipient = (select email from users where id = $1) order by created_at",
      [u],
    )
  ).rows.map((r) => r.subject);

async function person(role: string) {
  const { id } = await one("insert into admin_users(email,status) values ($1,'ACTIVE') returning id", [
    `${randomUUID()}@a.invalid`,
  ]);
  await owner.query("insert into admin_user_roles values ($1,$2)", [id, role]);
  const t = hashToken(randomUUID());
  await owner.query("insert into admin_sessions(admin_id,token_hash,ip,user_agent) values ($1,$2,'t','t')", [id, t]);
  return t;
}
async function decide(kind: string, payload: object): Promise<string> {
  const [a, b] = [await person("COMPLIANCE"), await person("COMPLIANCE")];
  const r = (await admin.query("select approval_request($1,$2,$3,$4) v", [a, kind, JSON.stringify(payload), REASON]))
    .rows[0].v;
  return (await admin.query("select approval_vote($1,$2,true,'') v", [b, r])).rows[0].v;
}

describe("ordinary deposits", () => {
  it("moves from pending to confirming to credited, and tells the customer", async () => {
    const tx = chain.send(address, 123_456n);
    chain.mine();
    await scan(worker);
    await settle();
    expect(await deposit(tx)).toMatchObject({ status: "PENDING", reason: "SECOND_SOURCE" });
    await scan(verifier);
    await settle();
    expect(await deposit(tx)).toMatchObject({ status: "CONFIRMING", confirmations: 1 });
    expect(await balance()).toBe(0n);
    chain.mine();
    await both();
    await settle();
    expect(await deposit(tx)).toMatchObject({ status: "CONFIRMING", confirmations: 2 });
    chain.mine();
    await both();
    await settle();
    expect(await deposit(tx)).toMatchObject({ status: "CREDITED", confirmations: 3 });
    expect(await balance()).toBe(123_456n);
    expect(await subjects()).toEqual(["Deposit detected", "Deposit credited"]);
  });
  it("credits a token by its contract, and exact large amounts", async () => {
    await giveAddress(user, token, address);
    const amount = 123_456_789_012_345_678_901_234_567_890n;
    await complete(amount, address, contract);
    expect(await balance(user, token)).toBe(amount);
    expect(await balance()).toBe(0n);
  });
  it("credits once, however often and however parallel it is processed", async () => {
    const tx = await complete(5000n);
    await Promise.all([settle(), settle(), settle(), both(), settle()]);
    await both();
    await settle();
    expect(await balance()).toBe(5000n);
    expect(await deposit(tx)).toMatchObject({ status: "CREDITED" });
  });
  it("parallel processing of a freshly confirmed deposit credits once", async () => {
    chain.send(address, 700n);
    chain.mine(3);
    await both();
    await settle(null);
    const { id } = await one("select id from deposits where network_id = $1", [network.id]);
    await worker.query("select deposit_screened($1,'TEST','{}')", [id]);
    await Promise.all(Array.from({ length: 8 }, () => worker.query("select deposit_advance($1)", [id])));
    expect(await balance()).toBe(700n);
  });
  it("handles several deposits, customers and transfers in one block", async () => {
    const other = await makeCustomer();
    const otherAddress = evmAddress();
    await giveAddress(other, pair, otherAddress);
    chain.send(address, 1000n);
    chain.send(address, 2000n);
    chain.send(otherAddress, 4000n);
    chain.send(evmAddress(), 8000n);
    chain.mine(3);
    await both();
    await settle();
    expect(await balance()).toBe(3000n);
    expect(await balance(other)).toBe(4000n);
    expect((await one("select count(*)::int n from deposits where network_id = $1", [network.id])).n).toBe(3);
  });
  it("a supported token sent to the address of another asset is credited as what it is", async () => {
    await complete(900n, address, contract);
    expect(await balance(user, token)).toBe(900n);
    expect(await balance(user, pair)).toBe(0n);
  });
  it("matches the address whatever its letter case", async () => {
    await complete(800n, address.toUpperCase().replace("0X", "0x"));
    expect(await balance()).toBe(800n);
  });
});

describe("what is never credited", () => {
  const nothing = async (tx: string) => {
    chain.mine(5);
    await both();
    await settle();
    expect(await deposit(tx)).toBeUndefined();
    expect(await balance()).toBe(0n);
  };
  it("a failed transaction", async () => nothing(chain.send(address, 5000n, null, false)));
  it("a failed token transfer", async () => nothing(chain.send(address, 5000n, contract, false)));
  it("a token with an unsupported contract, whatever it calls itself", async () =>
    nothing(chain.send(address, 5000n, evmAddress())));
  it("a zero transfer", async () => nothing(chain.send(address, 0n)));
  it("a zero token transfer", async () => nothing(chain.send(address, 0n, contract)));
  it("a transfer to someone else", async () => nothing(chain.send(evmAddress(), 5000n)));
  it("a transaction hash claimed by the customer", async () => {
    const tx = hex32();
    expect(
      (await web.query("select deposit_claim($1,$2,$3) v", [user, network.id, `0x${tx.toUpperCase()}`])).rows[0].v,
    ).toBeNull();
    await nothing(tx);
    expect((await one("select txid from deposit_claims where user_id = $1", [user])).txid).toBe(tx);
  });
  it("claims must be well formed, belong to someone with an address there, and are limited", async () => {
    const claim = async (u: string, t: string | null) =>
      (await web.query("select deposit_claim($1,$2,$3) v", [u, network.id, t])).rows[0].v;
    for (const bad of ["", "0x12", "z".repeat(64), null]) expect(await claim(user, bad)).toBe("INVALID");
    expect(await claim(await makeCustomer(), hex32())).toBe("NO_ADDRESS");
    const r = await Promise.all(Array.from({ length: 14 }, () => claim(user, hex32())));
    expect(r.filter((x) => x === null)).toHaveLength(10);
  });
});

describe("two independent observers", () => {
  for (const [name, db] of [
    ["worker", () => worker],
    ["verifier", () => verifier],
  ] as const) {
    it(`an observation by the ${name} alone never credits`, async () => {
      const tx = chain.send(address, 5000n);
      chain.mine(10);
      await scan(db());
      await settle();
      expect(await deposit(tx)).toMatchObject({ status: "PENDING", reason: "SECOND_SOURCE" });
      expect(await balance()).toBe(0n);
    });
  }
  it("a compromised worker cannot invent a deposit", async () => {
    const tx = hex32();
    const tip = Number(
      (await one("select height from chain_cursors where network_id = $1 and source = 'cp_worker'", [network.id]))
        .height,
    );
    let parent = (
      await one("select hash from chain_blocks where network_id = $1 and source = 'cp_worker' and height = $2", [
        network.id,
        tip,
      ])
    ).hash;
    for (let i = 1; i <= 5; i++) {
      const h = hex32();
      const transfers = i === 1 ? [{ txid: tx, index: 0, to: address, contract: null, amount: "999999" }] : [];
      await worker.query("select chain_observe($1,'evil',$2,$3,$4,$5,$6)", [
        network.id,
        tip + i,
        h,
        parent,
        tip + i,
        JSON.stringify(transfers),
      ]);
      parent = h;
    }
    await settle();
    expect(await deposit(tx)).toMatchObject({ status: "PENDING", reason: "SECOND_SOURCE" });
    const { id } = await deposit(tx);
    await worker.query("select deposit_screened($1,'TEST','{}')", [id]);
    for (let i = 0; i < 3; i++) await worker.query("select deposit_advance($1)", [id]);
    expect(await balance()).toBe(0n);
    for (const sql of [
      "insert into chain_observations(source,network_id,txid,output_index,asset_network_id,address_key,amount,height,block_hash) values ('cp_verifier',gen_random_uuid(),'x',0,gen_random_uuid(),'a',1,1,'h')",
      "insert into chain_events(deposit_address_id,asset_network_id,network_id,txid,output_index,amount) values (gen_random_uuid(),gen_random_uuid(),gen_random_uuid(),'x',0,1)",
      "update chain_events set confirmations = 99",
      "update deposits set status = 'CREDITED'",
      "update deposits set released = true",
      "insert into deposits(user_id,network_id,txid,output_index,asset_network_id,amount,status) values (gen_random_uuid(),gen_random_uuid(),'x',0,gen_random_uuid(),1,'CONFIRMED')",
      "update chain_cursors set height = 0",
      "insert into chain_cursors values ('cp_verifier',gen_random_uuid(),'h',1,1)",
      "delete from chain_blocks",
      "select ledger_credit_deposit(gen_random_uuid())",
      "select deposit_set(d,'CREDITED',null,9) from deposits d",
      "insert into deposit_screenings values (gen_random_uuid(),'x','{}')",
      "insert into reconciliation_runs(asset_network_id,ledger,liabilities,uncredited,status) values (gen_random_uuid(),0,0,0,'OK')",
      "set role cp_verifier",
      "set session authorization cp_verifier",
    ]) {
      await expect(worker.query(sql), sql).rejects.toThrow(/permission denied/);
    }
  });
  it("the verifier can do nothing but report", async () => {
    for (const sql of [
      "select deposits_collect()",
      "select deposit_advance(gen_random_uuid())",
      "select deposit_screened(gen_random_uuid(),'x','{}')",
      "select * from users",
      "select * from deposits",
      "select * from ledger_accounts",
      "select * from user_credentials",
      "select audit_append('SYSTEM',null,'x','x','{}')",
      "insert into email_outbox(recipient,subject,body,created_at,next_attempt_at) values ('a','b','c',now(),now())",
    ]) {
      await expect(verifier.query(sql), sql).rejects.toThrow(/permission denied/);
    }
  });
  it("no other login can report at all", async () => {
    for (const pool of [web, admin]) {
      await expect(pool.query("select chain_observe($1,'h',1,'h','p',1,'[]')", [network.id])).rejects.toThrow(
        /permission denied/,
      );
    }
    await expect(owner.query("select chain_observe($1,'h',1,'h','p',1,'[]')", [network.id])).rejects.toThrow(
      /not an observer/,
    );
  });
  for (const [what, change] of [
    [
      "amount",
      (t: { value: bigint }) => {
        t.value += 1n;
      },
    ],
    [
      "recipient",
      (t: { to: string }) => {
        t.to = second.toLowerCase();
      },
    ],
    [
      "asset",
      (t: { contract: string | null }) => {
        t.contract = contract;
      },
    ],
  ] as [string, (t: { value: bigint; to: string; contract: string | null }) => void][]) {
    it(`goes to review when the observers disagree about the ${what}`, async () => {
      await giveAddress(await makeCustomer(), pair, second);
      const tx = chain.send(address, 5000n);
      chain.mine(5);
      await scan(worker);
      const lie = new SimulatedChain(chain.chainId);
      lie.blocks = structuredClone(chain.blocks);
      for (const t of lie.blocks.flatMap((b) => b.txs)) change(t);
      await scan(verifier, lie);
      await settle();
      const d = await owner.query("select status, reason from deposits where txid = $1", [tx]);
      for (const r of d.rows) expect(["UNDER_REVIEW", "PENDING"]).toContain(r.status);
      expect(await balance()).toBe(0n);
      expect(await balance(user, token)).toBe(0n);
    });
  }
  const second = evmAddress();
  it("goes to review when the observers are on different forks, and recovers when they agree", async () => {
    const tx = chain.send(address, 5000n);
    const fork = new SimulatedChain(chain.chainId);
    fork.blocks = structuredClone(chain.blocks);
    chain.mine(3);
    fork.send(address, 5000n, null, true, tx);
    fork.mine(3);
    await scan(worker, chain);
    await scan(verifier, fork);
    await settle();
    expect(await deposit(tx)).toMatchObject({ status: "UNDER_REVIEW", reason: "SOURCES_DISAGREE" });
    chain.mine(1);
    await both(chain);
    await settle();
    expect(await deposit(tx)).toMatchObject({ status: "CREDITED" });
    expect(await balance()).toBe(5000n);
  });
  it("goes to review when they agree on everything but which token moved", async () => {
    const contract2 = `0x${randomBytes(20).toString("hex")}`;
    const a = await one("insert into assets(symbol,name,active) values ($1,'T',true) returning id", [
      `A${randomBytes(5).toString("hex")}`,
    ]);
    await owner.query(
      "insert into asset_networks(asset_id,network_id,contract_address,decimals,required_confirmations) values ($1,$2,$3,8,3)",
      [a.id, network.id, contract2],
    );
    const tx = chain.send(address, 5000n, contract);
    chain.mine(5);
    const lie = new SimulatedChain(chain.chainId);
    lie.blocks = structuredClone(chain.blocks);
    for (const t of lie.blocks.flatMap((b) => b.txs)) t.contract = contract2;
    await scan(worker);
    await scan(verifier, lie);
    await settle();
    expect(await deposit(tx)).toMatchObject({ status: "UNDER_REVIEW", reason: "SOURCES_DISAGREE" });
    expect(await balance(user, token)).toBe(0n);
  });
  for (const [ahead, first, second2] of [
    ["worker", () => worker, () => verifier],
    ["verifier", () => verifier, () => worker],
  ] as const) {
    it(`confirmations follow the slower observer when the ${ahead} is ahead`, async () => {
      const tx = chain.send(address, 5000n);
      chain.mine(1);
      await both();
      chain.mine(6);
      await scan(first());
      await settle();
      expect(await deposit(tx)).toMatchObject({ status: "CONFIRMING", confirmations: 1 });
      await scan(second2());
      await settle();
      expect(await deposit(tx)).toMatchObject({ status: "CREDITED" });
    });
  }
  it("the ledger itself counts confirmations from the observers, not from the record", async () => {
    const tx = chain.send(address, 5000n);
    chain.mine(2);
    await both();
    const d = await one("select id from deposit_addresses where user_id = $1", [user]);
    const e = await one(
      "insert into chain_events(deposit_address_id,asset_network_id,network_id,txid,output_index,amount,confirmations) values ($1,$2,$3,$4,1000000000,5000,99) returning id",
      [d.id, pair, network.id, tx],
    );
    await expect(owner.query("select ledger_credit_deposit($1)", [e.id])).rejects.toThrow(/two independent observers/);
    chain.mine(1);
    await both();
    await owner.query("select ledger_credit_deposit($1)", [e.id]);
    expect(await balance()).toBe(5000n);
  });
  it("counts only blocks both have read, not a tip they were told about", async () => {
    const tx = chain.send(address, 5000n);
    chain.mine(1);
    await both();
    await worker.query("select chain_tip($1,'h',999999)", [network.id]);
    await verifier.query("select chain_tip($1,'h',999999)", [network.id]);
    await settle();
    expect(await deposit(tx)).toMatchObject({ status: "CONFIRMING", confirmations: 1 });
  });
  it("in production two observers on the same node count as one", async () => {
    const tx = chain.send(address, 5000n);
    chain.mine(5);
    await both();
    const c = await superuser.connect();
    const agreed = async () =>
      (await c.query("select confirmations::int n from chain_agreed($1,$2,1000000000)", [network.id, tx])).rows[0].n;
    try {
      await c.query("begin");
      await c.query("update platform_environment set name = 'production'");
      expect(await agreed()).toBe(5);
      await c.query("update chain_cursors set host = 'same' where network_id = $1", [network.id]);
      expect(await agreed()).toBe(0);
    } finally {
      await c.query("rollback");
      c.release();
    }
  });
  it("the ledger itself refuses a credit that bypasses the deposit process", async () => {
    const d = await one("select id from deposit_addresses where user_id = $1", [user]);
    const e = await one(
      "insert into chain_events(deposit_address_id,asset_network_id,network_id,txid,output_index,amount,confirmations) values ($1,$2,$3,$4,0,5000,99) returning id",
      [d.id, pair, network.id, hex32()],
    );
    await expect(owner.query("select ledger_credit_deposit($1)", [e.id])).rejects.toThrow(/two independent observers/);
  });
  it("the ledger refuses a credit whose amount, asset or address differs from what was observed", async () => {
    const tx = chain.send(address, 5000n);
    chain.mine(5);
    await both();
    const other = await makeCustomer();
    const otherAddress = evmAddress();
    await giveAddress(other, pair, otherAddress);
    await giveAddress(user, token, address);
    const addr = async (u: string, unit: string) =>
      (await one("select id from deposit_addresses where user_id = $1 and asset_network_id = $2", [u, unit])).id;
    for (const [a, unit, amount] of [
      [await addr(user, pair), pair, 5001],
      [await addr(other, pair), pair, 5000],
      [await addr(user, token), token, 5000],
    ]) {
      const c = await owner.connect();
      try {
        await c.query("begin");
        const { rows } = await c.query(
          "insert into chain_events(deposit_address_id,asset_network_id,network_id,txid,output_index,amount,confirmations) values ($1,$2,$3,$4,1000000000,$5,99) returning id",
          [a, unit, network.id, tx, amount],
        );
        await c.query("select ledger_credit_deposit($1)", [rows[0].id]);
        await expect(c.query("commit"), `${unit} ${amount}`).rejects.toThrow(/two independent observers/);
      } finally {
        await c.query("rollback").catch(() => {});
        c.release();
      }
    }
  });
});

describe("reorganizations", () => {
  it("an unconfirmed deposit that leaves the chain is not credited, and is credited if it returns", async () => {
    const tx = chain.send(address, 5000n);
    chain.mine(2);
    await both();
    await settle();
    chain.reorg(2);
    chain.mine(4);
    await both();
    await settle();
    expect(await deposit(tx)).toMatchObject({ status: "PENDING", reason: "NOT_ON_CHAIN" });
    chain.send(address, 5000n, null, true, tx);
    chain.mine(3);
    await both();
    await settle();
    expect(await deposit(tx)).toMatchObject({ status: "CREDITED" });
    expect(await balance()).toBe(5000n);
  });
  it("a credited deposit that leaves the chain goes to review and can then be reversed; one that returns is restored", async () => {
    const tx = await complete(5000n);
    const before = structuredClone(chain.blocks);
    chain.reorg(3);
    chain.mine(4);
    await both();
    await settle();
    expect(await deposit(tx)).toMatchObject({ status: "UNDER_REVIEW", reason: "ORPHANED" });
    expect(await balance()).toBe(5000n);
    expect((await one("select orphaned from chain_events where txid = $1", [tx])).orphaned).toBe(true);
    chain.blocks = before;
    chain.mine(4);
    await both();
    await settle();
    expect(await deposit(tx)).toMatchObject({ status: "CREDITED" });
    expect((await one("select orphaned from chain_events where txid = $1", [tx])).orphaned).toBe(false);
    expect(await balance()).toBe(5000n);
  });
  it("after a reversal the deposit is closed, and a later return is flagged but never credited twice", async () => {
    const tx = await complete(5000n);
    chain.reorg(3);
    chain.mine(4);
    await both();
    await settle();
    const t = await one(
      "select t.id from ledger_transactions t join chain_events e on e.id = t.chain_event_id where e.txid = $1",
      [tx],
    );
    const r = (
      await admin.query("select approval_request($1,'LEDGER_REVERSAL',$2,$3) v", [
        await person("FINANCE"),
        JSON.stringify({ transactionId: t.id }),
        REASON,
      ])
    ).rows[0].v;
    for (const role of ["FINANCE", "SUPER_ADMIN"])
      await admin.query("select approval_vote($1,$2,true,'')", [await person(role), r]);
    expect(await balance()).toBe(0n);
    await settle();
    expect(await deposit(tx)).toMatchObject({ status: "FAILED", reason: "REVERSED" });
    chain.send(address, 5000n, null, true, tx);
    chain.mine(4);
    await both();
    await settle();
    expect(await balance()).toBe(0n);
  });
  it("a transaction whose content changes in a reorganization is reviewed, not credited", async () => {
    const tx = chain.send(address, 5000n);
    chain.mine(1);
    await both();
    await settle();
    chain.reorg(1);
    chain.send(address, 9000n, null, true, tx);
    chain.mine(4);
    await both();
    await settle();
    expect(await deposit(tx)).toMatchObject({ status: "UNDER_REVIEW", reason: "CHANGED" });
    expect(await balance()).toBe(0n);
  });
  it("a node that is merely behind is not mistaken for a reorganization", async () => {
    await complete(5000n);
    const behind = new SimulatedChain(chain.chainId);
    behind.blocks = chain.blocks.slice(0, 2);
    const before = await one("select height from chain_cursors where network_id = $1 and source = 'cp_worker'", [
      network.id,
    ]);
    expect(await scan(worker, behind)).toEqual({ blocks: 0, undone: 0 });
    expect(
      await one("select height from chain_cursors where network_id = $1 and source = 'cp_worker'", [network.id]),
    ).toEqual(before);
  });
  it("refuses to unwind past its recorded history", async () => {
    const other = new SimulatedChain(chain.chainId);
    other.mine(30);
    await expect(scan(worker, other)).rejects.toThrow(/deeper than the recorded history/);
  });
  it("blocks must be in order and connected, and are recorded all or nothing", async () => {
    const c = await one("select height::int h from chain_cursors where network_id = $1 and source = 'cp_worker'", [
      network.id,
    ]);
    const hash = (
      await one("select hash from chain_blocks where network_id = $1 and source = 'cp_worker' and height = $2", [
        network.id,
        c.h,
      ])
    ).hash;
    const put = (h: number, parent: string, transfers: object[] = []) =>
      worker.query("select chain_observe($1,'h',$2,$3,$4,$5,$6)", [
        network.id,
        h,
        hex32(),
        parent,
        h,
        JSON.stringify(transfers),
      ]);
    await expect(put(c.h + 2, hash)).rejects.toThrow(/out of order/);
    await expect(put(c.h, hash)).rejects.toThrow(/out of order/);
    await expect(put(c.h + 1, hex32())).rejects.toThrow(/does not connect/);
    const good = { txid: hex32(), index: 0, to: address, contract: null, amount: "5" };
    for (const bad of [
      { amount: "-5" },
      { amount: "0" },
      { amount: "NaN" },
      { amount: "x" },
      { txid: "short" },
      { index: -1 },
    ]) {
      await expect(
        put(c.h + 1, hash, [good, { ...good, txid: hex32(), ...bad }]),
        JSON.stringify(bad),
      ).rejects.toThrow();
    }
    await expect(put(c.h + 1, hash, [good, good])).rejects.toThrow(/chain_observations_live/);
    expect((await one("select count(*)::int n from chain_observations where network_id = $1", [network.id])).n).toBe(0);
  });
  it("observations cannot be altered or deleted, even by the owner role", async () => {
    await complete(5000n);
    await expect(
      owner.query("update chain_observations set amount = 9 where network_id = $1", [network.id]),
    ).rejects.toThrow(/permanent/);
    await expect(owner.query("delete from chain_observations where network_id = $1", [network.id])).rejects.toThrow(
      /permanent/,
    );
  });
});

describe("review", () => {
  it("waits for screening, and is never credited without it", async () => {
    const tx = chain.send(address, 5000n);
    chain.mine(5);
    await both();
    expect((await settle(null)).failed).toBe(1);
    expect(await deposit(tx)).toMatchObject({ status: "CONFIRMED", reason: "SCREENING" });
    const broken: AmlProvider = {
      name: "TEST",
      screen: async () => {
        throw new Error("down");
      },
    };
    expect((await settle(broken)).failed).toBe(1);
    expect(await balance()).toBe(0n);
    await settle();
    expect(await balance()).toBe(5000n);
  });
  const reasons: [string, () => Promise<unknown>, AmlProvider, bigint, () => Promise<unknown>][] = [
    ["SCREENING_FLAGGED", async () => {}, { name: "TEST", screen: async () => ["SANCTIONS"] }, 5000n, async () => {}],
    ["BELOW_MINIMUM", async () => {}, clear, 99n, async () => {}],
    [
      "NOT_ELIGIBLE_IDENTITY",
      () => owner.query("update kyc_records set expires_at = now() where user_id = $1", [user]),
      clear,
      5000n,
      async () => {},
    ],
    [
      "NOT_ELIGIBLE_ACCOUNT",
      () => owner.query("update users set status = 'SUSPENDED' where id = $1", [user]),
      clear,
      5000n,
      async () => {},
    ],
    [
      "NOT_ELIGIBLE_ASSET",
      () => owner.query("update asset_networks set deposits_enabled = false where id = $1", [pair]),
      clear,
      5000n,
      async () => {},
    ],
    [
      "NOT_ELIGIBLE_COUNTRY",
      () => owner.query("update jurisdictions set deposits_enabled = false where code = 'FI'"),
      clear,
      5000n,
      () => owner.query("update jurisdictions set deposits_enabled = true where code = 'FI'"),
    ],
  ];
  for (const [reason, before, aml, amount, after] of reasons) {
    it(`${reason}: held, then released only by two people`, async () => {
      try {
        await before();
        const tx = chain.send(address, amount);
        chain.mine(5);
        await both();
        await settle(aml);
        const d = await deposit(tx);
        expect(d).toMatchObject({ status: "UNDER_REVIEW", reason });
        await settle(aml);
        expect(await balance()).toBe(0n);
        expect((await subjects()).filter((s) => s === "Deposit under review")).toHaveLength(1);
        const a = await person("COMPLIANCE");
        const r = (
          await admin.query("select approval_request($1,'DEPOSIT_RELEASE',$2,$3) v", [
            a,
            JSON.stringify({ depositId: d.id, reason }),
            REASON,
          ])
        ).rows[0].v;
        await expect(admin.query("select approval_vote($1,$2,true,'')", [a, r])).rejects.toThrow("SELF_APPROVAL");
        await expect(admin.query("select approval_vote($1,$2,true,'')", [await person("FINANCE"), r])).rejects.toThrow(
          "FORBIDDEN",
        );
        expect(await balance()).toBe(0n);
        await admin.query("select approval_vote($1,$2,true,'')", [await person("COMPLIANCE"), r]);
        expect(await balance()).toBe(amount);
        expect(await deposit(tx)).toMatchObject({ status: "CREDITED" });
      } finally {
        await after();
      }
    });
  }
  it("exactly the minimum is accepted", async () => {
    await complete(100n);
    expect(await balance()).toBe(100n);
  });
  it("people cannot overrule the blockchain", async () => {
    const tx = await complete(5000n);
    chain.reorg(3);
    chain.mine(4);
    await both();
    await settle();
    const d = await deposit(tx);
    await expect(decide("DEPOSIT_RELEASE", { depositId: d.id, reason: "ORPHANED" })).rejects.toThrow("STALE");
    const tx2 = chain.send(address, 6000n);
    chain.mine(5);
    const lie = new SimulatedChain(chain.chainId);
    lie.blocks = structuredClone(chain.blocks);
    for (const t of lie.blocks.flatMap((b) => b.txs)) if (t.hash === tx2) t.value = 1n;
    await scan(worker);
    await scan(verifier, lie);
    await settle();
    const d2 = await deposit(tx2);
    expect(d2).toMatchObject({ status: "UNDER_REVIEW", reason: "SOURCES_DISAGREE" });
    await expect(decide("DEPOSIT_RELEASE", { depositId: d2.id, reason: "SOURCES_DISAGREE" })).rejects.toThrow(
      "INVALID_INPUT",
    );
    expect(await balance()).toBe(5000n);
  });
  it("a release already approved still cannot credit without both observers and confirmations", async () => {
    await owner.query("update asset_networks set required_confirmations = 8 where id = $1", [pair]);
    const tx = chain.send(address, 5000n);
    chain.mine(3);
    await both();
    await settle();
    await owner.query("update deposits set released = true where txid = $1", [tx]);
    await settle();
    expect(await deposit(tx)).toMatchObject({ status: "CONFIRMING" });
    expect(await balance()).toBe(0n);
  });
  it("a decision applies only to the reason that was reviewed", async () => {
    const tx = chain.send(address, 99n);
    chain.mine(5);
    await both();
    await settle();
    const d = await deposit(tx);
    await expect(decide("DEPOSIT_RELEASE", { depositId: d.id, reason: "SCREENING_FLAGGED" })).rejects.toThrow("STALE");
    await expect(decide("DEPOSIT_RELEASE", { depositId: d.id })).rejects.toThrow("STALE");
    await expect(decide("DEPOSIT_RELEASE", { depositId: randomUUID(), reason: "BELOW_MINIMUM" })).rejects.toThrow(
      "STALE",
    );
  });
  it("the launch gate cannot be released past", async () => {
    const { id } = await one(
      "insert into deposits(user_id,network_id,txid,output_index,asset_network_id,amount,status,reason) values ($1,$2,$3,0,$4,5000,'UNDER_REVIEW','NOT_ELIGIBLE_LAUNCH') returning id",
      [user, network.id, hex32(), pair],
    );
    await expect(decide("DEPOSIT_RELEASE", { depositId: id, reason: "NOT_ELIGIBLE_LAUNCH" })).rejects.toThrow(
      "INVALID_INPUT",
    );
  });
  it("rejection needs a message, tells the customer, and is final", async () => {
    const tx = chain.send(address, 99n);
    chain.mine(5);
    await both();
    await settle();
    const { id } = await deposit(tx);
    await expect(
      decide("DEPOSIT_REJECT", { depositId: id, reason: "BELOW_MINIMUM", message: "short" }),
    ).rejects.toThrow("INVALID_INPUT");
    await decide("DEPOSIT_REJECT", {
      depositId: id,
      reason: "BELOW_MINIMUM",
      message: "This deposit is below the minimum.",
    });
    expect((await subjects()).at(-1)).toBe("Deposit not credited");
    await owner.query("update asset_networks set min_deposit = 0 where id = $1", [pair]);
    await both();
    await settle();
    expect(await deposit(tx)).toMatchObject({ status: "FAILED", reason: "REJECTED" });
    expect(await balance()).toBe(0n);
  });
  it("a rejected deposit stays rejected even when processed directly", async () => {
    const tx = chain.send(address, 99n);
    chain.mine(5);
    await both();
    await settle();
    const { id } = await deposit(tx);
    await decide("DEPOSIT_REJECT", {
      depositId: id,
      reason: "BELOW_MINIMUM",
      message: "This deposit is below the minimum.",
    });
    await owner.query("update asset_networks set min_deposit = 0 where id = $1", [pair]);
    expect((await worker.query("select deposit_advance($1) s", [id])).rows[0].s).toBe("FAILED");
    expect(await balance()).toBe(0n);
  });
  it("a screening result is permanent: the first one counts", async () => {
    const tx = chain.send(address, 5000n);
    chain.mine(5);
    await both();
    await settle({ name: "TEST", screen: async () => ["SANCTIONS"] });
    const { id } = await deposit(tx);
    await worker.query("select deposit_screened($1,'TEST','{}')", [id]);
    await settle();
    expect(await deposit(tx)).toMatchObject({ status: "UNDER_REVIEW", reason: "SCREENING_FLAGGED" });
    await expect(owner.query("update deposit_screenings set flags = '{}' where deposit_id = $1", [id])).rejects.toThrow(
      /append-only/,
    );
  });
  it("customers cannot see the review reason or screening", async () => {
    await expect(web.query("select reason from deposits")).rejects.toThrow(/permission denied/);
    await expect(web.query("select * from deposit_screenings")).rejects.toThrow(/permission denied/);
    await web.query("select status, confirmations from deposits");
  });
  it("sandbox screening flags as documented, in development only", async () => {
    expect(await sandboxAml("development").screen({ txid: "", network: "", amount: "1013" })).toEqual(["SANDBOX_FLAG"]);
    expect(await sandboxAml("development").screen({ txid: "", network: "", amount: "1000" })).toEqual([]);
    expect(() => sandboxAml("production")).toThrow();
  });
});

// Each run reconciles every vault in the shared test database, which grows with every earlier test file.
describe("reconciliation", { timeout: 120_000 }, () => {
  const run = (held: bigint | null | Error) =>
    reconcileAll(worker, async () => {
      if (held instanceof Error) throw held;
      return held;
    });
  const last = async () =>
    one(
      "select status, custody::text, ledger::text, liabilities::text, uncredited::text from reconciliation_runs where asset_network_id = $1 order by id desc limit 1",
      [pair],
    );
  const backed = async () => (await web.query("select unit_backed($1) v", [pair])).rows[0].v;
  it("compares custody with what customers are owed", async () => {
    expect(await backed()).toBe(false); // never reconciled
    await complete(5000n);
    for (const [held, status, ok] of [
      [5000n, "OK", true],
      [4999n, "SHORTFALL", false],
      [5001n, "SURPLUS", true],
      [0n, "SHORTFALL", false],
      [null, "UNAVAILABLE", false],
      [new Error("down"), "UNAVAILABLE", false],
    ] as const) {
      await run(held);
      expect((await last()).status, String(held)).toBe(status);
      expect(await backed(), String(held)).toBe(ok);
    }
  });
  it("counts received but uncredited coins as explained", async () => {
    await complete(5000n);
    chain.send(address, 50n);
    chain.mine(3);
    await both();
    await settle();
    await run(5050n);
    expect(await last()).toMatchObject({ status: "OK", ledger: "5000", liabilities: "5000", uncredited: "50" });
  });
  it("a stale result does not count as backed", async () => {
    await complete(5000n);
    await owner.query(
      "insert into reconciliation_runs(asset_network_id,at,custody,ledger,liabilities,uncredited,status) values ($1,now() - interval '61 minutes',5000,5000,5000,0,'OK')",
      [pair],
    );
    expect(await backed()).toBe(false);
  });
  it("a shortfall is recorded, emailed to super administrators once, and cannot be erased", async () => {
    const { id } = await one("insert into admin_users(email,status) values ($1,'ACTIVE') returning id, email", [
      `${randomUUID()}@a.invalid`,
    ]);
    await owner.query("insert into admin_user_roles values ($1,'SUPER_ADMIN')", [id]);
    await complete(5000n);
    await run(1n);
    await run(1n);
    const { rows } = await owner.query(
      "select 1 from email_outbox where recipient = (select email from admin_users where id = $1) and subject like 'URGENT%'",
      [id],
    );
    expect(rows).toHaveLength(1);
    expect(
      (
        await one("select count(*)::int n from audit_logs where action = 'reconciliation.shortfall' and target = $1", [
          pair,
        ])
      ).n,
    ).toBe(2);
    await expect(
      owner.query("update reconciliation_runs set status = 'OK' where asset_network_id = $1", [pair]),
    ).rejects.toThrow(/append-only/);
  });
});

describe("node answers are not trusted blindly", () => {
  const reader = (change: (method: string, result: never) => unknown) =>
    evmReader("http://n.test", BigInt(chain.chainId), async (_, init) => {
      const b = JSON.parse(String(init.body));
      const result = change(b.method, structuredClone(chain.answer(b.method, b.params)) as never);
      return new Response(JSON.stringify({ result }));
    });
  const watched = () => new Set([address.toLowerCase()]);
  it("refuses a node of another chain", async () => {
    await expect(evmReader("http://n.test", 1n, reply(chain)).check()).rejects.toThrow(/different chain/);
  });
  const cases: [string, (m: string, r: never) => unknown][] = [
    ["the wrong block", (m, r) => (m === "eth_getBlockByNumber" ? { ...(r as object), number: "0x99" } : r)],
    ["a malformed hash", (m, r) => (m === "eth_getBlockByNumber" ? { ...(r as object), hash: "0x12" } : r)],
    [
      "a receipt from another block",
      (m, r) => (m === "eth_getTransactionReceipt" ? { ...(r as object), blockHash: `0x${hex32()}` } : r),
    ],
    [
      "a log from another block",
      (m, r) => (m === "eth_getLogs" ? (r as object[]).map((l) => ({ ...l, blockHash: `0x${hex32()}` })) : r),
    ],
    ["a malformed amount", (m, r) => (m === "eth_getLogs" ? (r as object[]).map((l) => ({ ...l, data: "0x" })) : r)],
    ["no answer", (m, r) => (m === "eth_getLogs" ? null : r)],
    ["something that is not a list", (m, r) => (m === "eth_getLogs" ? {} : r)],
  ];
  for (const [name, change] of cases) {
    it(`refuses ${name}`, async () => {
      chain.send(address, 5n);
      chain.send(address, 5n, contract);
      chain.mine();
      const h = chain.blocks.length - 1;
      expect(
        (await evmReader("http://n.test", BigInt(chain.chainId), reply(chain)).block(h, watched())).transfers,
      ).toHaveLength(2);
      await expect(reader(change).block(h, watched())).rejects.toThrow(/Node|belongs/);
    });
  }
  it("ignores removed logs, look-alike events and malformed recipients", async () => {
    chain.send(address, 5n, contract);
    chain.mine();
    const h = chain.blocks.length - 1;
    for (const patch of [
      { removed: true },
      { topics: ["0x1", "0x2"] },
      { topics: ["a", "b", `0x1${"0".repeat(23)}${address.slice(2).toLowerCase()}`] },
      { topics: ["a", "b", "c", "d"] },
    ]) {
      const b = await reader((m, r) =>
        m === "eth_getLogs" ? (r as object[]).map((l) => ({ ...l, ...patch })) : r,
      ).block(h, watched());
      expect(b.transfers, JSON.stringify(patch)).toEqual([]);
    }
  });
  it("returns only transfers to watched addresses", async () => {
    chain.send(evmAddress(), 5n);
    chain.send(evmAddress(), 5n, contract);
    chain.mine();
    const r = evmReader("http://n.test", BigInt(chain.chainId), reply(chain));
    expect((await r.block(chain.blocks.length - 1, watched())).transfers).toEqual([]);
  });
  it("never reveals the node URL or its key in an error", async () => {
    const url = "https://user:SECRETPASS@node.test/v2/SECRETKEY";
    for (const f of [
      async () => {
        throw new Error(`fetch ${url} failed`);
      },
      async () => new Response("no", { status: 401 }),
      async () => new Response("{}"),
    ]) {
      const e = await evmReader(url, 1n, f as never)
        .tip()
        .catch((x) => String(x));
      expect(e).toMatch(/Node/);
      expect(e).not.toMatch(/SECRET|node\.test/);
    }
  });
  it("sends URL credentials as a header, not in the URL", async () => {
    let seen: [string, RequestInit] | undefined;
    await evmReader("https://u:p@node.test/x", 1n, async (u, i) => {
      seen = [u, i];
      return new Response(JSON.stringify({ result: "0x1" }));
    }).check();
    expect(seen?.[0]).toBe("https://node.test/x");
    expect((seen?.[1]?.headers as Record<string, string> | undefined)?.authorization).toBe(
      `Basic ${Buffer.from("u:p").toString("base64")}`,
    );
  });
  it("a network without a node is reported, and one failing network does not stop others", async () => {
    await expect(scanAll(worker, new Map())).rejects.toThrow(`${network.code}: no node configured`);
    const server = await chain.listen(0);
    const good = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const bad = await one(
      "insert into networks(code,name,family,chain_id,is_test,active) values ($1,'B','EVM',$2,true,true) returning code",
      [`A${randomBytes(5).toString("hex").toUpperCase()}`, randomBytes(4).readUInt32BE() + 1],
    );
    const tx = chain.send(address, 5000n);
    chain.mine();
    await expect(
      scanAll(
        worker,
        new Map([
          [network.code, good],
          [bad.code, good],
        ]),
      ),
    ).rejects.toThrow(`${bad.code}: Node serves a different chain`);
    expect((await one("select count(*)::int n from chain_observations where txid = $1", [tx])).n).toBe(1);
    server.close();
  });
  it("reads node settings by prefix", () => {
    expect([...nodeUrls({ RPC_URL_A: "x", RPC_URL_B: "", VERIFIER_RPC_URL_A: "y", OTHER: "z" }, "RPC_URL_")]).toEqual([
      ["A", "x"],
    ]);
  });
});

describe("Bitcoin", () => {
  const H = "ab".repeat(32);
  const block = {
    hash: H,
    height: 7,
    previousblockhash: "cd".repeat(32),
    tx: [
      {
        txid: "ef".repeat(32),
        vout: [
          { n: 0, value: 0.1, scriptPubKey: { address: "tb1mine" } },
          { n: 1, value: 20999999.9769, scriptPubKey: { address: "tb1mine" } },
          { n: 2, value: 5, scriptPubKey: { address: "other" } },
          { n: 3, value: 0, scriptPubKey: { address: "tb1mine" } },
          { n: 4, value: 1, scriptPubKey: {} },
        ],
      },
    ],
  };
  const node = (over: object = {}, genesis = "11".repeat(32)) =>
    bitcoinReader("http://n.test", true, async (_, init) => {
      const { method, params } = JSON.parse(String(init.body));
      const result =
        method === "getblockhash" ? (params[0] === 0 ? genesis : H) : method === "getblock" ? { ...block, ...over } : 9;
      return new Response(JSON.stringify({ result }));
    });
  it("reads each output separately and exactly", async () => {
    const b = await node().block(7, new Set(["tb1mine"]));
    expect(b.transfers).toEqual([
      { txid: "ef".repeat(32), index: 0, to: "tb1mine", contract: null, amount: "10000000" },
      { txid: "ef".repeat(32), index: 1, to: "tb1mine", contract: null, amount: "2099999997690000" },
    ]);
    expect(await node().tip()).toBe(9);
  });
  it("tells main and test networks apart", async () => {
    const main = "000000000019d6689c085ae165831e934ff763ae46a2a6c172b3f1b60a8ce26f";
    await node().check();
    await expect(node({}, main).check()).rejects.toThrow(/different chain/);
  });
  it("refuses a mismatched block and bad amounts", async () => {
    await expect(node({ hash: "00".repeat(32) }).block(7, new Set())).rejects.toThrow(/wrong block/);
    await expect(node({ height: 8 }).block(7, new Set())).rejects.toThrow(/wrong block/);
    for (const bad of [-1, Number.NaN, "x", null, 1e9, 1e21]) expect(() => toSatoshi(bad), String(bad)).toThrow();
    for (const [v, s] of [
      [0.00000001, 1n],
      [0.29, 29000000n],
      [1.1, 110000000n],
      ["0.12345678", 12345678n],
    ] as const)
      expect(toSatoshi(v)).toBe(s);
  });
});

describe("TRON", () => {
  const to = "41a614f803b6fd780986a42c78ec9c7f77e6ded13c";
  const mine = "TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t"; // the Base58Check form of `to`
  const T = "ddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
  const transfer = (over: object = {}, ret = "SUCCESS", type = "TransferContract") => ({
    txID: "ef".repeat(32),
    ret: [{ contractRet: ret }],
    raw_data: { contract: [{ type, parameter: { value: { to_address: to, amount: 2500000, ...over } } }] },
  });
  const log = (over: object = {}) => ({
    address: to.slice(2),
    topics: [T, "00".repeat(32), `${"0".repeat(24)}${to.slice(2)}`],
    data: 77n.toString(16).padStart(64, "0"),
    ...over,
  });
  const node = (transactions: object[], infos: object[], over: object = {}) =>
    tronReader("http://n.test", true, async (u, init) => {
      const { num } = JSON.parse(String(init.body));
      if (u.endsWith("getnowblock"))
        return new Response(JSON.stringify({ block_header: { raw_data: { number: 12 } } }));
      if (u.endsWith("gettransactioninfobyblocknum")) return new Response(JSON.stringify(infos));
      return new Response(
        JSON.stringify({
          blockID: "ab".repeat(32),
          block_header: { raw_data: { number: num, parentHash: "cd".repeat(32), ...over } },
          transactions,
        }),
      );
    });
  const read = (t: object[], i: object[], over?: object) => node(t, i, over).block(7, new Set([mine]));
  it("reads coin and token transfers", async () => {
    const b = await read(
      [transfer()],
      [{ id: "ee".repeat(32), blockNumber: 7, receipt: { result: "SUCCESS" }, log: [log()] }],
    );
    expect(b).toEqual({
      height: 7,
      hash: "ab".repeat(32),
      parent: "cd".repeat(32),
      transfers: [
        { txid: "ef".repeat(32), index: 1_000_000_000, to: mine, contract: null, amount: "2500000" },
        { txid: "ee".repeat(32), index: 0, to: mine, contract: mine, amount: "77" },
      ],
    });
    expect(await node([], []).tip()).toBe(12);
  });
  it("ignores failed, foreign and look-alike transfers", async () => {
    const ok = { id: "ee".repeat(32), blockNumber: 7, receipt: { result: "SUCCESS" } };
    const b = await read(
      [
        transfer({}, "REVERT"),
        transfer({}, "SUCCESS", "TransferAssetContract"),
        transfer({ to_address: `41${"11".repeat(20)}` }),
      ],
      [
        { ...ok, receipt: { result: "OUT_OF_ENERGY" }, log: [log()] },
        {
          ...ok,
          log: [log({ topics: ["11".repeat(32), "", ""] }), log({ data: "0".repeat(64) }), log({ topics: [T] })],
        },
      ],
    );
    expect(b.transfers).toEqual([]);
  });
  it("ignores every event but a transfer, even one with the same shape", async () => {
    const ok = { id: "ee".repeat(32), blockNumber: 7, receipt: { result: "SUCCESS" } };
    const wrong = log();
    expect((await read([], [{ ...ok, log: [wrong] }])).transfers).toHaveLength(1);
    wrong.topics[0] = "11".repeat(32);
    expect((await read([], [{ ...ok, log: [wrong] }])).transfers).toEqual([]);
  });
  it("refuses mismatched blocks, receipts and amounts", async () => {
    await expect(read([], [], { number: 8 })).rejects.toThrow(/wrong block/);
    await expect(
      read([], [{ id: "ee".repeat(32), blockNumber: 8, receipt: { result: "SUCCESS" }, log: [log()] }]),
    ).rejects.toThrow(/another block/);
    for (const amount of [-1, 0, 1.5, "5", 2 ** 60])
      await expect(read([transfer({ amount })], []), String(amount)).rejects.toThrow(/amount/);
    await expect(read([transfer({ to_address: "zz" })], [])).rejects.toThrow(/address/);
  });
  it("tells main and test networks apart", async () => {
    const main = tronReader(
      "http://n.test",
      true,
      async () =>
        new Response(JSON.stringify({ blockID: "00000000000000001ebf88508a03865c71d452e25f4d51194196a1d22b6653dc" })),
    );
    await expect(main.check()).rejects.toThrow(/different chain/);
    await node([], []).check();
  });
});

it("leaves the ledger and audit chains intact", async () => {
  expect(await verify(worker)).toEqual([]);
});
