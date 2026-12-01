import { randomBytes, randomUUID } from "node:crypto";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { hashToken } from "@platform/auth/crypto";
import { evmReader, type Network, reconcileAll, SimulatedChain, scanNetwork } from "@platform/chain";
import { verify } from "@platform/ledger";
import { toChecksum } from "@platform/wallet";
import { completeWithdrawals, requestWithdrawal, screenWithdrawals } from "@platform/withdrawals";
import pg from "pg";
import { afterAll, afterEach, beforeEach, describe, expect, inject, it } from "vitest";
import {
  type CustodySigner,
  followUp,
  type Instruction,
  type Report,
  refusal,
  sandboxSigner,
  sendNext,
  termsOf,
} from "../src/index.ts";

const urls = inject("urls");
const owner = new pg.Pool({ connectionString: urls.migrate });
const web = new pg.Pool({ connectionString: urls.web });
const worker = new pg.Pool({ connectionString: urls.worker });
const verifier = new pg.Pool({ connectionString: urls.verifier });
const signerDb = new pg.Pool({ connectionString: urls.signer, max: 12 });
const admin = new pg.Pool({ connectionString: urls.admin });
const superuser = new pg.Pool({ connectionString: urls.superuser });
const one = async (text: string, params: unknown[] = []) => (await owner.query(text, params)).rows[0];
const REASON = "Reason for this test";
const NOTE = "Checked the request";
const evm = () => toChecksum(`0x${randomBytes(20).toString("hex")}`);
const hex32 = () => randomBytes(32).toString("hex");

let chain: SimulatedChain;
let server: Server;
let url: string;
let signer: CustodySigner;
let network: Network;
let pair: string;
let token: string;
let contract: string;
let vault: string;

interface Admin {
  id: string;
  token: Buffer;
  email: string;
}
async function person(role: string): Promise<Admin> {
  const email = `${randomUUID()}@a.invalid`;
  const { id } = await one("insert into admin_users(email,status) values ($1,'ACTIVE') returning id", [email]);
  await owner.query("insert into admin_user_roles values ($1,$2)", [id, role]);
  const t = hashToken(randomUUID());
  await owner.query("insert into admin_sessions(admin_id,token_hash,ip,user_agent) values ($1,$2,'t','t')", [id, t]);
  return { id, token: t, email };
}
const run = async (a: Admin, fn: string, ...args: unknown[]) =>
  (await admin.query(`select ${fn}(${["$1", ...args.map((_, i) => `$${i + 2}`)].join(",")}) v`, [a.token, ...args]))
    .rows[0].v;
let approver: Admin;
let approver2: Admin;

async function addPair(c: string | null): Promise<string> {
  const a = await one("insert into assets(symbol,name,active) values ($1,'T',true) returning id", [randomUUID()]);
  const p = await one(
    "insert into asset_networks(asset_id,network_id,contract_address,decimals,required_confirmations,vault_id,withdrawals_enabled,withdrawal_fee,high_value,hourly_limit) values ($1,$2,$3,8,2,$4,true,5,500,100000) returning id",
    [a.id, network.id, c, vault],
  );
  return p.id;
}
interface Customer {
  id: string;
  session: string;
  email: string;
  address: string;
  addressId: string;
}
async function customer(amount = 1000n, unit = pair): Promise<Customer> {
  const email = `${randomUUID()}@t.invalid`;
  const { id } = await one("insert into users(email,email_verified_at) values ($1,now()) returning id", [email]);
  await owner.query("insert into user_profiles values ($1,'A','B','1990-01-01','+442079460018','AT','UTC')", [id]);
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
  await fund(id, amount, unit);
  const address = evm();
  const { id: addressId } = await one(
    "insert into withdrawal_addresses(user_id,network_id,address,address_key,label,created_at,usable_at) values ($1,$2,$3,$4,'M',now() - interval '9 days',now() - interval '8 days') returning id",
    [id, network.id, address, address.toLowerCase()],
  );
  return { id, session, email, address, addressId };
}
/** Credits a customer, and puts the same coins into the simulated custody. */
async function fund(userId: string, amount: bigint, unit = pair): Promise<void> {
  const text = evm();
  const a = await one(
    "insert into deposit_addresses(user_id,asset_network_id,address) values ($1,$2,$3) returning id",
    [userId, unit, text],
  );
  const c = (await one("select contract_address c from asset_networks where id = $1", [unit])).c;
  const tx = chain.send(evm(), amount, c); // custody's books; the deposit itself is recorded below
  chain.mine(2);
  await both();
  const e = await one(
    "insert into chain_events(deposit_address_id,asset_network_id,network_id,txid,output_index,amount,confirmations) values ($1,$2,$3,$4,7,$5,9) returning id",
    [a.id, unit, network.id, tx, amount.toString()],
  );
  for (const s of ["cp_worker", "cp_verifier"]) {
    await owner.query(
      "insert into chain_observations(source,network_id,txid,output_index,asset_network_id,address_key,amount,height,block_hash) values ($1,$2,$3,7,$4,$5,$6,0,'test')",
      [s, network.id, tx, unit, text.toLowerCase(), amount.toString()],
    );
  }
  await owner.query("select ledger_credit_deposit($1)", [e.id]);
}
const scan = (db: pg.Pool, c = chain) =>
  scanNetwork(
    db,
    network,
    evmReader(db === worker ? "http://a.test" : "http://b.test", BigInt(chain.chainId), async (_, init) => {
      const b = JSON.parse(String(init.body));
      return new Response(JSON.stringify({ result: c.answer(b.method, b.params) }));
    }),
    500,
  );
const both = async () => {
  await scan(worker);
  await scan(verifier);
};
const finish = () => completeWithdrawals(worker);
const send = (s = signer) => sendNext(signerDb, s, "development");
const follow = (s = signer) => followUp(signerDb, s);
async function approved(c: Customer, amount = 100n, unit = pair): Promise<string> {
  const id = await requestWithdrawal(web, c.session, {
    pairId: unit,
    addressId: c.addressId,
    amount,
    key: randomUUID(),
  });
  await screenWithdrawals(worker, { name: "T", screenAddress: async () => [] });
  await run(approver, "withdrawal_take", id);
  const { t, n } = await one("select withdrawal_terms(w) t, approvals_needed n from withdrawals w where id = $1", [id]);
  await run(approver, "withdrawal_approve", id, t, NOTE);
  if (n === 2) await run(approver2, "withdrawal_approve", id, t, NOTE);
  return id;
}
const status = async (id: string) => (await one("select status from withdrawals where id = $1", [id])).status;
const execution = (id: string) =>
  one(
    "select *, network_fee::int as nf from withdrawal_executions where withdrawal_id = $1 order by claimed_at desc limit 1",
    [id],
  );
const ledger = async (c: Customer, unit = pair) => {
  const { rows } = await owner.query(
    "select kind, balance::int b from ledger_accounts where asset_network_id = $1 and (user_id = $2 or user_id is null)",
    [unit, c.id],
  );
  const get = (k: string) => rows.find((r) => r.kind === k)?.b ?? 0;
  return [get("CUSTOMER_AVAILABLE"), get("CUSTOMER_WITHDRAWAL_HOLD"), get("CUSTODY"), get("FEE_REVENUE")];
};
const subjects = async (email: string) =>
  (
    await owner.query("select subject from email_outbox where recipient = $1 order by created_at, ctid", [email])
  ).rows.map((r) => r.subject);
const backed = (unit = pair) =>
  owner.query(
    "insert into reconciliation_runs(asset_network_id,custody,ledger,liabilities,uncredited,status) values ($1,1,1,1,0,'OK')",
    [unit],
  );
/** A provider whose answers the test controls, and which counts what it was really asked to pay. */
function scripted(answers: { submit?: () => Promise<Report>; status?: () => Promise<Report> }) {
  const calls = { submit: [] as string[], status: [] as string[] };
  const s: CustodySigner = {
    name: "SANDBOX",
    submit: async (i) => {
      calls.submit.push(i.key);
      return (answers.submit ?? (async () => ({ state: "UNKNOWN" })))();
    },
    status: async (k) => {
      calls.status.push(k);
      return (answers.status ?? (async () => ({ state: "UNKNOWN" })))();
    },
  };
  return { s, calls };
}

beforeEach(async () => {
  approver ??= await person("WITHDRAWAL_APPROVER");
  approver2 ??= await person("WITHDRAWAL_APPROVER");
  await owner.query(
    "update jurisdictions set registration_enabled = true, legal_evidence = 'TEST ONLY evidence' where code = 'AT'",
  );
  await owner.query("update admin_sessions set last_seen_at = now(), reauth_at = now()");
  // Earlier tests' approved requests must not be picked up by this one.
  await owner.query("update asset_networks set hourly_limit = null");
  chain = new SimulatedChain(randomBytes(4).readUInt32BE() + 1);
  server = await chain.listen(0);
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  signer = sandboxSigner("development", url);
  const code = randomUUID();
  network = await one(
    "insert into networks(code,name,family,chain_id,is_test,active) values ($1,'S','EVM',$2,true,true) returning id, code, family, chain_id::text, is_test",
    [code, chain.chainId],
  );
  vault = (
    await one(
      "insert into custody_vaults(provider,external_ref,kind,label) values ('SANDBOX',$1,'CUSTOMER','T') returning id",
      [code],
    )
  ).id;
  contract = `0x${randomBytes(20).toString("hex")}`;
  pair = await addPair(null);
  token = await addPair(contract);
  await both();
  await backed();
  await backed(token);
});
afterEach(() => {
  server.close();
});
afterAll(async () => {
  await owner.query("update jurisdictions set registration_enabled = false where code = 'AT'");
  await Promise.all([owner, web, worker, verifier, signerDb, admin, superuser].map((p) => p.end()));
});

describe("ordinary sending", () => {
  it("approved, sent once, seen by both observers, settled, and every balance adds up", async () => {
    const c = await customer();
    const id = await approved(c);
    expect(await ledger(c)).toEqual([900, 100, 1000, 0]);
    expect(await send()).toBe(true);
    expect(await status(id)).toBe("PROCESSING");
    expect(await send()).toBe(false);
    chain.mine(1);
    await follow();
    expect(await status(id)).toBe("BROADCAST");
    const { txid } = await execution(id);
    await finish();
    expect(await status(id)).toBe("BROADCAST");
    await both();
    await finish();
    expect(await status(id)).toBe("BROADCAST"); // one confirmation of two
    chain.mine(1);
    await both();
    await finish();
    expect(await status(id)).toBe("COMPLETED");
    expect(await ledger(c)).toEqual([900, 0, 905, 5]);
    expect(chain.received(null)).toBe(905n);
    expect(await subjects(c.email)).toEqual([
      "Withdrawal requested",
      "Withdrawal under review",
      "Withdrawal approved",
      "Withdrawal sent",
      "Withdrawal completed",
    ]);
    const tx = chain.blocks.flatMap((b) => b.txs).find((t) => t.hash === txid);
    expect(tx).toMatchObject({ to: c.address.toLowerCase(), value: 95n, contract: null });
    await finish();
    expect(await ledger(c)).toEqual([900, 0, 905, 5]);
  });
  it("records the real network fee, out of the fee the customer paid", async () => {
    chain.networkFee = 3n;
    const c = await customer();
    const id = await approved(c);
    await send();
    chain.mine(2);
    await follow();
    await both();
    await finish();
    expect(await status(id)).toBe("COMPLETED");
    expect(await ledger(c)).toEqual([900, 0, 902, 2]);
    expect(chain.received(null)).toBe(902n);
  });
  it("never pays a network fee above what the customer was told", async () => {
    chain.networkFee = 6n;
    const c = await customer();
    const id = await approved(c);
    await send();
    expect(await status(id)).toBe("FAILED");
    expect(await ledger(c)).toEqual([1000, 0, 1000, 0]);
    expect(chain.received(null)).toBe(1000n);
  });
  it("sends tokens by contract, with no network fee from the token", async () => {
    const c = await customer(1000n, token);
    const id = await approved(c, 100n, token);
    await send();
    chain.mine(2);
    await follow();
    await both();
    await finish();
    expect(await status(id)).toBe("COMPLETED");
    expect(await ledger(c, token)).toEqual([900, 0, 905, 5]);
    expect(chain.received(contract)).toBe(905n);
  });
  it("two approvals are both required and both enough for a high amount", async () => {
    const c = await customer();
    const id = await approved(c, 600n);
    await send();
    chain.mine(2);
    await follow();
    await both();
    await finish();
    expect(await ledger(c)).toEqual([400, 0, 405, 5]);
    expect(await status(id)).toBe("COMPLETED");
  });
  it("parallel signers send each withdrawal exactly once", async () => {
    const people: Customer[] = [];
    for (let n = 0; n < 5; n++) people.push(await customer());
    const ids = [];
    for (const c of people) ids.push(await approved(c));
    await Promise.all(Array.from({ length: 12 }, () => send()));
    for (let i = 0; i < 4; i++) await send();
    chain.mine(2);
    await Promise.all([follow(), follow()]);
    const out = chain.blocks.flatMap((b) => b.txs).filter((t) => t.key);
    expect(out).toHaveLength(5);
    expect(new Set(out.map((t) => t.to)).size).toBe(5);
    await both();
    await Promise.all([finish(), finish(), finish()]);
    for (const id of ids) expect(await status(id)).toBe("COMPLETED");
    expect(chain.received(null)).toBe(5000n - 5n * 95n);
  });
});

describe("what is never sent", () => {
  it("an instruction that was stopped does not use up the hourly limit", async () => {
    await owner.query("update asset_networks set hourly_limit = 100 where id = $1", [pair]);
    const c = await customer();
    const id = await approved(c);
    await send({ ...scripted({}).s, name: "OTHER" });
    expect(await status(id)).toBe("PENDING_REVIEW");
    const id2 = await approved(await customer());
    await send();
    expect(await status(id2)).toBe("PROCESSING");
  });
  it("a token's withdrawal allows no network fee", async () => {
    const c = await customer(1000n, token);
    await approved(c, 100n, token);
    const { i } = (await signerDb.query("select withdrawal_claim() i")).rows[0];
    expect(i.maxNetworkFee).toBe("0");
  });
  it("anything not approved", async () => {
    const c = await customer();
    for (const s of ["REQUESTED", "PENDING_REVIEW", "UNDER_REVIEW"]) {
      const id = await requestWithdrawal(web, c.session, {
        pairId: pair,
        addressId: c.addressId,
        amount: 10n,
        key: randomUUID(),
      });
      if (s !== "REQUESTED") await screenWithdrawals(worker, { name: "T", screenAddress: async () => [] });
      if (s === "UNDER_REVIEW") await run(approver, "withdrawal_take", id);
    }
    expect(await send()).toBe(false);
  });
  const back: [string, (c: Customer) => Promise<unknown>][] = [
    ["ACCOUNT", (c) => owner.query("update users set status = 'SUSPENDED' where id = $1", [c.id])],
    ["TWO_FACTOR", (c) => owner.query("update user_credentials set totp_enabled_at = null where user_id = $1", [c.id])],
    ["IDENTITY", (c) => owner.query("update kyc_records set expires_at = now() where user_id = $1", [c.id])],
    [
      "SECURITY_HOLD",
      (c) => owner.query("insert into user_security_holds values ($1, now() + interval '1 hour', 'x')", [c.id]),
    ],
    ["ASSET", () => owner.query("update asset_networks set withdrawals_enabled = false where id = $1", [pair])],
    [
      "ADDRESS_REMOVED",
      (c) => owner.query("update withdrawal_addresses set removed_at = now() where id = $1", [c.addressId]),
    ],
    [
      "APPROVALS",
      async () => {
        const temp = approver;
        await owner.query("update admin_users set status = 'DISABLED' where id = $1", [temp.id]);
        approver = await person("WITHDRAWAL_APPROVER");
      },
    ],
  ];
  for (const [why, change] of back) {
    it(`one whose circumstances changed goes back to review: ${why}`, async () => {
      const c = await customer();
      const id = await approved(c);
      await change(c);
      expect(await send()).toBe(false);
      expect(await one("select status, round from withdrawals where id = $1", [id])).toEqual({
        status: "PENDING_REVIEW",
        round: 2,
      });
      expect(
        (await one("select note from withdrawal_events where withdrawal_id = $1 order by id desc limit 1", [id])).note,
      ).toBe(`Not sent: ${why}`);
      expect(await ledger(c)).toEqual([900, 100, 1000, 0]);
    });
  }
  const wait: [string, () => Promise<unknown>][] = [
    [
      "custody is not reconciled",
      () =>
        owner.query(
          "insert into reconciliation_runs(asset_network_id,ledger,liabilities,uncredited,status) values ($1,1,1,0,'SHORTFALL')",
          [pair],
        ),
    ],
    [
      "no hourly limit is set",
      () => owner.query("update asset_networks set hourly_limit = null where id = $1", [pair]),
    ],
    [
      "the hourly limit would be passed",
      () => owner.query("update asset_networks set hourly_limit = 99 where id = $1", [pair]),
    ],
  ];
  for (const [why, change] of wait) {
    it(`waits, still approved, while ${why}`, async () => {
      const c = await customer();
      const id = await approved(c);
      await change();
      expect(await send()).toBe(false);
      expect(await status(id)).toBe("APPROVED");
    });
  }
  it("more than the hourly limit, also with signers in parallel", async () => {
    await owner.query("update asset_networks set hourly_limit = 250 where id = $1", [pair]);
    const people: Customer[] = [];
    for (let n = 0; n < 4; n++) people.push(await customer());
    for (const c of people) await approved(c);
    await Promise.all(Array.from({ length: 10 }, () => send()));
    expect(
      (
        await one(
          "select count(*)::int n from withdrawal_executions e join withdrawals w on w.id = e.withdrawal_id where w.asset_network_id = $1",
          [pair],
        )
      ).n,
    ).toBe(2);
    await owner.query("update withdrawal_executions set status = status"); // touching does not reset the window
    expect(await send()).toBe(false);
  });
  it("while anything is paused", async () => {
    const c = await customer();
    const id = await approved(c);
    const root = await person("SUPER_ADMIN");
    const p = await run(
      root,
      "withdrawals_pause",
      "EMERGENCY",
      "",
      "SECURITY",
      "Withdrawals are stopped for a check.",
      REASON,
      new Date(Date.now() + 86_400_000),
    );
    expect(await send()).toBe(false);
    expect(await status(id)).toBe("PENDING_REVIEW");
    await endPause(p);
  });
  it("in production, anything in a sandbox, on a test network, or before the launch gate", async () => {
    const c = await customer();
    await approved(c);
    const s = await superuser.connect();
    const claim = async () => (await s.query("select withdrawal_claim() i")).rows[0].i;
    try {
      await s.query("begin");
      await s.query("update platform_environment set name = 'production'");
      expect(await claim()).toBeNull();
      await s.query("set local session_replication_role = replica");
      await s.query("update custody_vaults set provider = 'REAL' where id = $1", [vault]);
      await s.query("update networks set is_test = false where id = $1", [network.id]);
      expect(await claim()).toBeNull(); // only the launch gate is missing
      await s.query("update launch_items set evidence = 'TEST ONLY evidence', approved_at = now()");
      await s.query("update networks set is_test = true where id = $1", [network.id]);
      expect(await claim()).toBeNull();
      await s.query("update networks set is_test = false where id = $1", [network.id]);
      await s.query("update custody_vaults set provider = 'SANDBOX' where id = $1", [vault]);
      expect(await claim()).toBeNull();
      await s.query("update custody_vaults set provider = 'REAL' where id = $1", [vault]);
      expect(await claim()).not.toBeNull();
    } finally {
      await s.query("rollback");
      s.release();
    }
  });
});
/** Ends a pause between steps of a test only, without its approval. */
async function endPause(id: string): Promise<void> {
  const s = await superuser.connect();
  await s.query("set session_replication_role = replica");
  await s.query("delete from withdrawal_pauses where id = $1", [id]);
  await s.query("set session_replication_role = origin");
  s.release();
}

describe("a pause during sending", () => {
  const claim = async () => (await signerDb.query("select withdrawal_claim() i")).rows[0].i as Instruction;
  const changes: [string, (c: Customer) => Promise<unknown>][] = [
    [
      "ADDRESS_REMOVED",
      (c) => owner.query("update withdrawal_addresses set removed_at = now() where id = $1", [c.addressId]),
    ],
    [
      "APPROVALS",
      async () => {
        await owner.query("update admin_users set status = 'DISABLED' where id = $1", [approver.id]);
        approver = await person("WITHDRAWAL_APPROVER");
      },
    ],
  ];
  for (const [why, change] of changes) {
    it(`stopped before submission too: ${why}`, async () => {
      const c = await customer();
      const id = await approved(c);
      const i = await claim();
      await change(c);
      expect(await pre(i.key)).toBe(false);
      expect(await status(id)).toBe("PENDING_REVIEW");
      expect((await execution(id)).last_error).toBe(why);
    });
  }
  const pre = async (k: string) =>
    (await signerDb.query("select withdrawal_presubmit($1,'SANDBOX') go", [k])).rows[0].go;
  it("between claiming and submitting stops it before the provider is contacted", async () => {
    const c = await customer();
    const id = await approved(c);
    const i = await claim();
    const compliance = await person("COMPLIANCE");
    const p = await run(
      compliance,
      "withdrawals_pause",
      "PAIR",
      pair,
      "SECURITY",
      "Withdrawals are paused for a check.",
      REASON,
      new Date(Date.now() + 86_400_000),
    );
    expect(await pre(i.key)).toBe(false);
    expect(await status(id)).toBe("PENDING_REVIEW");
    expect((await execution(id)).status).toBe("ABORTED");
    await endPause(p);
    expect(await pre(i.key)).toBe(false); // an aborted instruction stays dead
    expect(await ledger(c)).toEqual([900, 100, 1000, 0]);
  });
  it("after submitting leaves it to finish, and nothing claims otherwise", async () => {
    const c = await customer();
    const id = await approved(c);
    await send();
    const compliance = await person("COMPLIANCE");
    const p = await run(
      compliance,
      "withdrawals_pause",
      "PAIR",
      pair,
      "SECURITY",
      "Withdrawals are paused for a check.",
      REASON,
      new Date(Date.now() + 86_400_000),
    );
    chain.mine(2);
    await follow();
    await both();
    await finish();
    expect(await status(id)).toBe("COMPLETED");
    await endPause(p);
  });
  it("a submission waits for a pause in progress", async () => {
    const c = await customer();
    await approved(c);
    const i = await claim();
    const x = await owner.connect();
    try {
      await x.query("begin");
      await x.query("select pg_advisory_xact_lock(7500)");
      let done = false;
      const p = pre(i.key).finally(() => {
        done = true;
      });
      await new Promise((r) => setTimeout(r, 500));
      expect(done).toBe(false);
      await x.query("commit");
      expect(await p).toBe(true);
    } finally {
      await x.query("rollback");
      x.release();
    }
  });
  it("an instruction older than five minutes is not submitted, and a crashed signer's is returned to review", async () => {
    const c = await customer();
    const id = await approved(c);
    const i = await claim();
    await follow(); // still fresh: left alone
    expect((await execution(id)).status).toBe("CLAIMED");
    await aged(i.key, "6 minutes");
    expect(await pre(i.key)).toBe(false);
    expect(await status(id)).toBe("PENDING_REVIEW");
    const c2 = await customer();
    const id2 = await approved(c2);
    const i2 = await claim();
    await aged(i2.key, "6 minutes");
    await follow();
    expect(await status(id2)).toBe("PENDING_REVIEW");
    expect((await execution(id2)).status).toBe("ABORTED");
    expect(await send()).toBe(false);
  });
  it("when told not to send, the provider is never contacted", async () => {
    const c = await customer();
    const id = await approved(c);
    const { s, calls } = scripted({});
    const between = {
      query: async (text: string, params?: unknown[]) => {
        if (text.includes("presubmit"))
          await owner.query("update users set status = 'SUSPENDED' where id = $1", [c.id]);
        return signerDb.query(text, params);
      },
    } as unknown as pg.Pool;
    await sendNext(between, s, "development");
    expect(calls.submit).toEqual([]);
    expect(await status(id)).toBe("PENDING_REVIEW");
  });
  it("a signer for one provider never asks about another's", async () => {
    await approved(await customer());
    await send(scripted({}).s);
    const { s, calls } = scripted({});
    await follow({ ...s, name: "OTHER" });
    expect(calls.status).toEqual([]);
  });
  it("presubmit works once", async () => {
    const c = await customer();
    await approved(c);
    const i = await claim();
    const r = await Promise.all([pre(i.key), pre(i.key), pre(i.key)]);
    expect(r.filter(Boolean)).toHaveLength(1);
    expect(await pre(randomUUID())).toBe(false);
  });
});
async function aged(key: string, by: string): Promise<void> {
  const s = await superuser.connect();
  await s.query("set session_replication_role = replica");
  await s.query(
    "update withdrawal_executions set claimed_at = claimed_at - $2::interval, updated_at = updated_at - $2::interval where key = $1",
    [key, by],
  );
  await s.query("set session_replication_role = origin");
  s.release();
}

describe("an unknown outcome", () => {
  it("is never sent again: only its status is asked for", async () => {
    const c = await customer();
    const id = await approved(c);
    const { s, calls } = scripted({
      submit: async () => {
        throw new Error("connection reset");
      },
    });
    await send(s);
    expect((await execution(id)).status).toBe("SUBMITTING");
    for (let n = 0; n < 5; n++) {
      await send(s);
      await follow(s);
    }
    expect(calls.submit).toHaveLength(1);
    expect(calls.status.filter((k) => k === calls.submit[0])).toHaveLength(5);
    expect(await status(id)).toBe("PROCESSING");
    expect(await ledger(c)).toEqual([900, 100, 1000, 0]);
    expect((await execution(id)).last_error).toBeTruthy();
  });
  it("turns out to have been sent: it is followed to completion, and paid once", async () => {
    const c = await customer();
    const id = await approved(c);
    const lossy: CustodySigner = {
      ...signer,
      submit: async (i) => {
        await signer.submit(i);
        throw new Error("timeout after sending");
      },
    };
    await send(lossy);
    expect((await execution(id)).status).toBe("SUBMITTING");
    chain.mine(2);
    await follow();
    await both();
    await finish();
    expect(await status(id)).toBe("COMPLETED");
    expect(chain.received(null)).toBe(905n);
  });
  it("a failing status check changes nothing", async () => {
    const c = await customer();
    const id = await approved(c);
    const { s } = scripted({
      status: async () => {
        throw new Error("down");
      },
    });
    await send(s);
    expect((await follow(s)).failed).toBeGreaterThan(0);
    expect((await execution(id)).status).toBe("SUBMITTING");
  });
  it("only a definite rejection returns the money", async () => {
    const c = await customer();
    const id = await approved(c);
    const { s } = scripted({ status: async () => ({ state: "REJECTED", error: "policy" }) });
    await send(s);
    expect(await ledger(c)).toEqual([900, 100, 1000, 0]);
    await follow(s);
    expect(await status(id)).toBe("FAILED");
    expect(await ledger(c)).toEqual([1000, 0, 1000, 0]);
    expect((await subjects(c.email)).at(-1)).toBe("Withdrawal could not be sent");
  });
  it("a provider that says 'not sent' is not believed once an observer saw it arrive", async () => {
    const c = await customer();
    const id = await approved(c);
    const { s } = scripted({ status: async () => ({ state: "REJECTED" }) });
    await send(s);
    chain.send(c.address, 95n);
    chain.mine(1);
    await scan(worker); // one observer is enough to doubt it
    await follow(s);
    expect(await status(id)).toBe("PROCESSING");
    expect(await ledger(c)).toEqual([900, 100, 1000, 0]);
  });
  it("a rejection after broadcast is not believed either", async () => {
    const c = await customer();
    const id = await approved(c);
    await send();
    chain.mine(1);
    await follow();
    const { key } = await execution(id);
    await signerDb.query("select withdrawal_report($1,'REJECTED',null,null,null,'x')", [key]);
    expect(await status(id)).toBe("BROADCAST");
  });
  it("malformed reports are refused", async () => {
    const c = await customer();
    const id = await approved(c);
    const { s } = scripted({});
    await send(s);
    const { key } = await execution(id);
    for (const tx of [null, "", "0x12", "zz".repeat(32)]) {
      await expect(
        signerDb.query("select withdrawal_report($1,'BROADCAST',null,$2,0,null)", [key, tx]),
        String(tx),
      ).rejects.toThrow("INVALID_INPUT");
    }
    await signerDb.query("select withdrawal_report($1,'COMPLETED',null,$2,0,null)", [key, hex32()]);
    expect(await status(id)).toBe("PROCESSING");
  });
  it("a reported network fee above the limit is not booked, and raises the alarm", async () => {
    const treasury = await person("TREASURY");
    const c = await customer();
    const id = await approved(c);
    const { s } = scripted({ submit: async () => ({ state: "BROADCAST", txid: hex32(), networkFee: 6n }) });
    await send(s);
    expect(await execution(id)).toMatchObject({ status: "BROADCAST", nf: 0, last_error: "NETWORK_FEE_ABOVE_LIMIT" });
    expect((await worker.query("select executions_stuck() n")).rows[0].n).toBeGreaterThan(0);
    expect(await subjects(treasury.email)).toContain("URGENT: withdrawals need attention");
    await signerDb.query("select withdrawal_report($1,'PENDING',null,null,0,null)", [(await execution(id)).key]);
  });
});

describe("completion comes from the blockchain, not the provider", () => {
  const broadcast = async (txid: string, c?: Customer) => {
    const who = c ?? (await customer());
    const id = await approved(who);
    const { s } = scripted({ submit: async () => ({ state: "BROADCAST", txid }) });
    await send(s);
    expect(await status(id)).toBe("BROADCAST");
    return { c: who, id };
  };
  const stays = async (id: string, c: Customer) => {
    await finish();
    expect(await status(id)).toBe("BROADCAST");
    expect(await ledger(c)).toEqual([900, 100, 1000, 0]);
  };
  it("a transaction that does not exist never completes", async () => {
    const { c, id } = await broadcast(hex32());
    chain.mine(9);
    await both();
    await stays(id, c);
  });
  const wrong: [string, (c: Customer, tx: string) => void][] = [
    ["amount", (c, tx) => chain.send(c.address, 94n, null, true, tx)],
    ["address", (_, tx) => chain.send(evm(), 95n, null, true, tx)],
    ["asset", (c, tx) => chain.send(c.address, 95n, contract, true, tx)],
    ["transaction", (c) => chain.send(c.address, 95n)],
    ["outcome", (c, tx) => chain.send(c.address, 95n, null, false, tx)],
  ];
  for (const [what, make] of wrong) {
    it(`a transaction with the wrong ${what} never completes`, async () => {
      const tx = hex32();
      const { c, id } = await broadcast(tx);
      make(c, tx);
      chain.mine(5);
      await both();
      await stays(id, c);
    });
  }
  for (const [name, db] of [
    ["worker", () => worker],
    ["verifier", () => verifier],
  ] as const) {
    it(`what only the ${name} saw never completes`, async () => {
      const tx = hex32();
      const { c, id } = await broadcast(tx);
      chain.send(c.address, 95n, null, true, tx);
      chain.mine(5);
      await scan(db());
      await stays(id, c);
      await both();
      await finish();
      expect(await status(id)).toBe("COMPLETED");
    });
  }
  it("observers that disagree never complete it", async () => {
    const tx = hex32();
    const { c, id } = await broadcast(tx);
    chain.send(c.address, 95n, null, true, tx);
    chain.mine(3);
    const lie = new SimulatedChain(chain.chainId);
    lie.blocks = structuredClone(chain.blocks);
    for (const t of lie.blocks.flatMap((b) => b.txs)) if (t.hash === tx) t.value = 96n;
    await scan(worker, lie);
    await scan(verifier);
    await stays(id, c);
  });
  it("the same with the other observer wrong", async () => {
    const tx = hex32();
    const { c, id } = await broadcast(tx);
    chain.send(c.address, 95n, null, true, tx);
    chain.mine(3);
    const lie = new SimulatedChain(chain.chainId);
    lie.blocks = structuredClone(chain.blocks);
    for (const t of lie.blocks.flatMap((b) => b.txs)) if (t.hash === tx) t.value = 96n;
    await scan(worker);
    await scan(verifier, lie);
    await stays(id, c);
  });
  for (const [name, db] of [
    ["worker", () => worker],
    ["verifier", () => verifier],
  ] as const) {
    it(`a transaction the ${name} saw leave the chain never completes, even if the other still sees it`, async () => {
      const tx = hex32();
      const { c, id } = await broadcast(tx);
      chain.send(c.address, 95n, null, true, tx);
      chain.mine(2);
      await both();
      const fork = new SimulatedChain(chain.chainId);
      fork.blocks = structuredClone(chain.blocks);
      fork.reorg(2);
      fork.mine(8);
      await scan(db(), fork);
      await stays(id, c);
    });
  }
  it("a transaction that pays another withdrawal's address or asset never completes this one", async () => {
    const c = await customer();
    await fund(c.id, 1000n, token);
    const other = await customer();
    for (const wrong of ["asset", "address"]) {
      const tx = hex32();
      const { s } = scripted({ submit: async () => ({ state: "BROADCAST", txid: tx }) });
      const id = await approved(c);
      await send(s);
      const second = await approved(wrong === "asset" ? c : other, 100n, wrong === "asset" ? token : pair);
      await send(scripted({}).s);
      expect([await status(id), await status(second)]).toEqual(["BROADCAST", "PROCESSING"]);
      chain.send(wrong === "asset" ? c.address : other.address, 95n, wrong === "asset" ? contract : null, true, tx);
      chain.mine(3);
      await both();
      await finish();
      expect(await status(id), wrong).toBe("BROADCAST");
    }
  });
  it("waits for the slower observer's confirmations, and forgets a transaction that leaves the chain", async () => {
    const tx = hex32();
    const { c, id } = await broadcast(tx);
    chain.send(c.address, 95n, null, true, tx);
    chain.mine(1);
    await both();
    chain.mine(5);
    await scan(worker);
    await stays(id, c);
    chain.reorg(6);
    chain.mine(8);
    await both();
    await stays(id, c);
    chain.send(c.address, 95n, null, true, tx);
    chain.mine(2);
    await both();
    await finish();
    expect(await status(id)).toBe("COMPLETED");
  });
  it("one transaction cannot complete two withdrawals", async () => {
    const c = await customer();
    const tx = hex32();
    await broadcast(tx, c);
    const id2 = await approved(c);
    const { s } = scripted({ submit: async () => ({ state: "BROADCAST", txid: tx }) });
    await expect(send(s)).rejects.toThrow(/withdrawal_executions_txid/);
    expect(await status(id2)).toBe("PROCESSING");
  });
  it("two identical withdrawals to the same address each need their own transaction", async () => {
    const c = await customer();
    const [a, b] = [await approved(c), await approved(c)];
    await send();
    await send();
    chain.mine(2);
    await follow();
    await both();
    await finish();
    expect([await status(a), await status(b)]).toEqual(["COMPLETED", "COMPLETED"]);
    expect(await ledger(c)).toEqual([800, 0, 810, 10]);
  });
  it("an identical earlier payment does not stop a later one from being returned", async () => {
    const c = await customer();
    await approved(c);
    await send();
    chain.mine(2);
    await follow();
    await both();
    await finish();
    const id = await approved(c);
    const { s } = scripted({ submit: async () => ({ state: "REJECTED" }) });
    await send(s);
    expect(await status(id)).toBe("FAILED");
    expect(await ledger(c)).toEqual([900, 0, 905, 5]);
  });
  it("in production, two observers on the same node count as none", async () => {
    const tx = hex32();
    const { c, id } = await broadcast(tx);
    chain.send(c.address, 95n, null, true, tx);
    chain.mine(3);
    await both();
    const s = await superuser.connect();
    const seen = async () =>
      Number((await s.query("select withdrawal_seen(w,$2) n from withdrawals w where id = $1", [id, tx])).rows[0].n);
    try {
      await s.query("begin");
      await s.query("update platform_environment set name = 'production'");
      expect(await seen()).toBe(3);
      await s.query("update chain_cursors set host = 'same' where network_id = $1", [network.id]);
      expect(await seen()).toBe(0);
    } finally {
      await s.query("rollback");
      s.release();
    }
  });
});

describe("the ledger and records refuse shortcuts, even from the owner role", () => {
  const post = (kind: string, key: string, debit: string, credit: string, amount: number) =>
    owner.query("select ledger_post($1,$2,$3,$4,$5,null,null)", [key, kind, debit, credit, amount]);
  const accounts = async (c: Customer) => {
    const get = async (k: string, u: string | null) =>
      (await one("select ledger_account($1,$2,$3) id", [k, pair, u])).id;
    return {
      hold: await get("CUSTOMER_WITHDRAWAL_HOLD", c.id),
      custody: await get("CUSTODY", null),
      fees: await get("FEE_REVENUE", null),
      free: await get("CUSTOMER_AVAILABLE", c.id),
    };
  };
  it("a hold cannot be spent without a completed, observed withdrawal", async () => {
    const c = await customer();
    const id = await approved(c);
    const a = await accounts(c);
    for (const key of [`settle:${id}`, "settle:x", randomUUID()]) {
      await expect(post("WITHDRAWAL_SETTLE", key, a.hold, a.custody, 95), key).rejects.toThrow(
        /not backed by a confirmed withdrawal/,
      );
    }
    await expect(post("WITHDRAWAL_FEE", `fee:${id}`, a.hold, a.fees, 5)).rejects.toThrow(
      /not backed by a confirmed withdrawal/,
    );
    await expect(post("WITHDRAWAL_FEE", `fee:${id}`, a.free, a.fees, 5)).rejects.toThrow(/flow not allowed/);
    await expect(post("NETWORK_FEE", `network:${id}`, a.fees, a.custody, 1)).rejects.toThrow();
  });
  it("nor settled twice, for another amount, or for another customer", async () => {
    const c = await customer();
    const id = await approved(c);
    await send();
    chain.mine(2);
    await follow();
    await both();
    await finish();
    const other = await customer();
    await approved(other);
    const a = await accounts(other);
    for (const key of [`settle:${id}`, `fee:${id}`, `network:${id}`, `settle2:${id}`]) {
      await expect(post("WITHDRAWAL_SETTLE", key, a.hold, a.custody, 95), key).rejects.toThrow(/not backed|reused/);
    }
    await expect(post("NETWORK_FEE", `network:${id}`, a.fees, a.custody, 1)).rejects.toThrow(/not backed/);
    expect((await ledger(c))[3]).toBe(5);
  });
  it("a second settlement under another name is refused, even from the same customer's next hold", async () => {
    const c = await customer();
    const id = await approved(c);
    await send();
    chain.mine(2);
    await follow();
    await both();
    await finish();
    await approved(c);
    const a = await accounts(c);
    await expect(post("WITHDRAWAL_SETTLE", `again:${id}`, a.hold, a.custody, 95)).rejects.toThrow(/not backed/);
    await expect(post("WITHDRAWAL_FEE", `again:${id}`, a.hold, a.fees, 5)).rejects.toThrow(/not backed/);
  });
  it("a withdrawal being sent cannot be declared failed with its hold released", async () => {
    const c = await customer();
    const id = await approved(c);
    await send();
    const { hold_id } = await one("select hold_id from withdrawals where id = $1", [id]);
    const x = await owner.connect();
    try {
      await x.query("begin");
      await x.query("update withdrawals set status = 'FAILED' where id = $1", [id]);
      await x.query("select ledger_release_hold($1)", [hold_id]);
      await expect(x.query("commit")).rejects.toThrow(/not backed by its execution/);
    } finally {
      await x.query("rollback");
      x.release();
    }
  });
  it("statuses need their execution", async () => {
    const c = await customer();
    const id = await approved(c);
    await expect(owner.query("update withdrawals set status = 'PROCESSING' where id = $1", [id])).rejects.toThrow(
      /not backed by its execution/,
    );
    await send();
    for (const s of ["BROADCAST", "FAILED", "PENDING_REVIEW"]) {
      await expect(owner.query("update withdrawals set status = $2 where id = $1", [id, s]), s).rejects.toThrow(
        /not backed|hold does not match/,
      );
    }
    chain.mine(1);
    await follow();
    for (const s of ["COMPLETED", "FAILED"]) {
      await expect(owner.query("update withdrawals set status = $2 where id = $1", [id, s]), s).rejects.toThrow(
        /not backed|hold does not match/,
      );
    }
    const { hold_id } = await one("select hold_id from withdrawals where id = $1", [id]);
    await expect(owner.query("select ledger_release_hold($1)", [hold_id])).rejects.toThrow(/hold does not match/);
  });
  it("an execution cannot be altered, repeated or moved backwards", async () => {
    const c = await customer();
    const id = await approved(c);
    await send();
    chain.mine(1);
    await follow();
    const e = await execution(id);
    for (const set of [
      "key = gen_random_uuid()",
      "withdrawal_id = gen_random_uuid()",
      "round = 9",
      "terms = 'x'",
      `txid = '${hex32()}'`,
      "claimed_at = now()",
    ]) {
      await expect(owner.query(`update withdrawal_executions set ${set} where key = $1`, [e.key]), set).rejects.toThrow(
        /permanent/,
      );
    }
    for (const s of ["CLAIMED", "SUBMITTING", "SUBMITTED", "ABORTED"]) {
      await expect(
        owner.query("update withdrawal_executions set status = $2 where key = $1", [e.key, s]),
        s,
      ).rejects.toThrow(/cannot move/);
    }
    await expect(owner.query("delete from withdrawal_executions where key = $1", [e.key])).rejects.toThrow(/permanent/);
    await expect(
      owner.query("insert into withdrawal_executions(withdrawal_id,round,terms) values ($1,99,'x')", [id]),
    ).rejects.toThrow(/withdrawal_executions_one/);
    await expect(owner.query("truncate withdrawal_executions cascade")).rejects.toThrow(/append-only/);
    await both();
    await expect(owner.query("delete from outgoing_observations where network_id = $1", [network.id])).rejects.toThrow(
      /permanent/,
    );
  });
});

describe("the signer checks for itself", () => {
  const claim = async () => (await signerDb.query("select withdrawal_claim() i")).rows[0].i as Instruction;
  it("rebuilds the same terms the approvers saw", async () => {
    const c = await customer();
    const id = await approved(c);
    const i = await claim();
    expect(termsOf(i)).toBe(
      (await one("select encode(terms,'hex') t from withdrawal_votes where withdrawal_id = $1", [id])).t,
    );
    expect(refusal(i, signer, "development")).toBeNull();
  });
  const changes: [string, (i: Instruction) => Partial<Instruction>][] = [
    ["address", () => ({ address: evm() })],
    ["amount received", () => ({ net: "96" })],
    ["amount and fee together", () => ({ net: "96", fee: "4" })],
    ["amount taken", () => ({ amount: "101" })],
    ["withdrawal", () => ({ id: randomUUID() })],
    ["customer", () => ({ userId: randomUUID() })],
    ["asset", () => ({ pairId: randomUUID() })],
    ["round", () => ({ round: 2 })],
    [
      "address, with the terms recomputed to match",
      (i) => {
        const x = { ...i, address: evm() };
        return { address: x.address, terms: termsOf(x) };
      },
    ],
    ["approvals for other terms", () => ({ approvedTerms: [hex32()] })],
    ["mixed approvals", (i) => ({ approvedTerms: [...i.approvedTerms, hex32()] })],
    ["no approvals", () => ({ approvedTerms: [] })],
    ["too few approvals", () => ({ approvalsNeeded: 2 })],
    ["zero approvals needed and given", () => ({ approvals: 0, approvalsNeeded: 0 })],
    ["network fee limit above the fee", () => ({ maxNetworkFee: "6" })],
    ["malformed fee limit", () => ({ maxNetworkFee: "-1" })],
    ["provider", () => ({ provider: "OTHER" })],
    ["network, made real outside production", () => ({ isTest: false })],
  ];
  for (const [what, change] of changes) {
    it(`refuses an altered ${what}`, async () => {
      const c = await customer();
      await approved(c);
      const i = await claim();
      expect(refusal({ ...i, ...change(i) }, signer, "development")).not.toBeNull();
    });
  }
  it("refuses test instructions in production and malformed addresses", async () => {
    const c = await customer();
    await approved(c);
    const i = await claim();
    expect(refusal(i, signer, "production")).toContain("production");
    const x = { ...i, address: i.address.toLowerCase() };
    x.terms = termsOf(x);
    expect(refusal({ ...x, approvedTerms: [x.terms] }, signer, "development")).toBe("invalid address");
  });
  it("a refused withdrawal goes back to review with an alarm, and the provider is never contacted", async () => {
    const compliance = await person("COMPLIANCE");
    const c = await customer();
    const id = await approved(c);
    const { s, calls } = scripted({});
    await send({ ...s, name: "OTHER" });
    expect(calls.submit).toEqual([]);
    expect(await status(id)).toBe("PENDING_REVIEW");
    expect((await execution(id)).last_error).toBe("wrong custody provider");
    expect(await subjects(compliance.email)).toContain("URGENT: the signer refused a withdrawal");
    expect(await ledger(c)).toEqual([900, 100, 1000, 0]);
    const { key } = await execution(id);
    await expect(signerDb.query("select withdrawal_refuse($1,'x')", [key])).rejects.toThrow("STALE");
  });
  it("can do nothing but its narrow job", async () => {
    for (const t of [
      "users",
      "withdrawals",
      "withdrawal_executions",
      "withdrawal_votes",
      "ledger_accounts",
      "user_credentials",
      "admin_users",
      "custody_vaults",
      "audit_logs",
    ]) {
      await expect(signerDb.query(`select * from ${t}`), t).rejects.toThrow(/permission denied/);
    }
    for (const sql of [
      "select withdrawal_complete(gen_random_uuid())",
      "select withdrawal_approve('x',gen_random_uuid(),'x','x')",
      "select chain_observe(gen_random_uuid(),'h',1,'h','p',1,'[]')",
      "select ledger_release_hold(gen_random_uuid())",
      "select audit_append('SYSTEM',null,'x','x','{}')",
    ]) {
      await expect(signerDb.query(sql), sql).rejects.toThrow(/permission denied/);
    }
    for (const pool of [web, admin, worker, verifier]) {
      for (const sql of [
        "select withdrawal_claim()",
        "select withdrawal_presubmit(gen_random_uuid(),'x')",
        "select withdrawal_refuse(gen_random_uuid(),'x')",
        "select withdrawal_report(gen_random_uuid(),'REJECTED',null,null,0,null)",
        "select withdrawal_abandon()",
        "update withdrawal_executions set status = 'FAILED'",
        "insert into outgoing_observations(source,network_id,txid,output_index,asset_network_id,address_key,amount,height,block_hash) values ('cp_verifier',gen_random_uuid(),'x',0,gen_random_uuid(),'x',1,1,'x')",
        "select chain_observe_core(gen_random_uuid(),'h',1,'h','p',1,'[]')",
        "select chain_undo_block_core(gen_random_uuid())",
      ]) {
        await expect(pool.query(sql), sql).rejects.toThrow(/permission denied/);
      }
    }
    await expect(web.query("select key from withdrawal_executions")).rejects.toThrow(/permission denied/);
    await web.query("select withdrawal_id, status, txid from withdrawal_executions");
  });
  it("the sandbox refuses to run outside development, and pays once per key", async () => {
    expect(() => sandboxSigner("production", url)).toThrow();
    expect(() => sandboxSigner(undefined, url)).toThrow();
    const i = { key: randomUUID(), vault: "v", network: "n", contract: null, to: evm(), amount: 5n, maxNetworkFee: 0n };
    for (let n = 0; n < 4; n++) await signer.submit(i);
    chain.mine();
    expect(chain.blocks.flatMap((b) => b.txs).filter((t) => t.key === i.key)).toHaveLength(1);
  });
});

describe("resolving what nobody can explain", () => {
  const request = async (a: Admin, key: string) =>
    run(a, "approval_request", "EXECUTION_NOT_SENT", JSON.stringify({ executionKey: key }), REASON);
  const vote = (a: Admin, r: string) => run(a, "approval_vote", r, true, "");
  async function stuck() {
    const c = await customer();
    const id = await approved(c);
    const { s } = scripted({});
    await send(s);
    const { key } = await execution(id);
    return { c, id, key };
  }
  it("needs two treasury people and a day's wait, and returns the money", async () => {
    const [a, b] = [await person("TREASURY"), await person("TREASURY")];
    const { c, id, key } = await stuck();
    const r = await request(a, key);
    await expect(vote(a, r)).rejects.toThrow("SELF_APPROVAL");
    await expect(vote(b, r)).rejects.toThrow("TOO_EARLY");
    await expect(vote(approver, r)).rejects.toThrow("FORBIDDEN");
    await expect(request(approver, key)).rejects.toThrow("FORBIDDEN");
    await aged(key, "25 hours");
    expect(await vote(b, r)).toBe("EXECUTED");
    expect(await status(id)).toBe("FAILED");
    expect(await ledger(c)).toEqual([1000, 0, 1000, 0]);
  });
  it("is impossible while an observer is behind, stopped or missing", async () => {
    const [a, b] = [await person("TREASURY"), await person("TREASURY")];
    const { key } = await stuck();
    await aged(key, "25 hours");
    const r = await request(a, key);
    const behind = () => expect(vote(b, r)).rejects.toThrow("OBSERVERS_BEHIND");
    for (const s of ["cp_worker", "cp_verifier"]) {
      await owner.query("update chain_cursors set tip = height + 1 where source = $1 and network_id = $2", [
        s,
        network.id,
      ]);
      await behind();
      await owner.query(
        "update chain_cursors set tip = height, updated_at = now() - interval '11 minutes' where source = $1 and network_id = $2",
        [s, network.id],
      );
      await behind();
      await owner.query("update chain_cursors set updated_at = now() where source = $1 and network_id = $2", [
        s,
        network.id,
      ]);
    }
    expect(await vote(b, r)).toBe("EXECUTED");
  });
  it("is impossible once either observer saw the payment", async () => {
    const [a, b] = [await person("TREASURY"), await person("TREASURY")];
    for (const db of [worker, verifier]) {
      const { c, id, key } = await stuck();
      chain.send(c.address, 95n);
      chain.mine(1);
      await scan(db);
      await aged(key, "25 hours");
      await expect(vote(b, await request(a, key))).rejects.toThrow("SEEN_ON_CHAIN");
      expect(await status(id)).toBe("PROCESSING");
      await both();
    }
  });
  it("is impossible before submission, after completion, or twice", async () => {
    const [a, b] = [await person("TREASURY"), await person("TREASURY")];
    const c = await customer();
    await approved(c);
    const i = (await signerDb.query("select withdrawal_claim() i")).rows[0].i as Instruction;
    await expect(vote(b, await request(a, i.key))).rejects.toThrow("STALE");
    const { key } = await stuck();
    const [r1, r2] = [await request(a, key), await request(a, key)];
    await aged(key, "25 hours");
    await vote(b, r1);
    await expect(vote(b, r2)).rejects.toThrow("STALE");
    await expect(vote(b, await request(a, randomUUID()))).rejects.toThrow("STALE");
  });
  it("stuck withdrawals alert treasury and super administrators, once in six hours", async () => {
    const root = await person("SUPER_ADMIN");
    const n = async () => (await worker.query("select executions_stuck() n")).rows[0].n as number;
    const { key } = await stuck();
    const before = await n();
    await aged(key, "16 minutes");
    expect(await n()).toBe(before + 1);
    await n();
    expect((await subjects(root.email)).filter((s) => s === "URGENT: withdrawals need attention")).toHaveLength(1);
  });
});

describe("limits and reconciliation", () => {
  it("the hourly limit changes only with two people", async () => {
    const [a, b] = [await person("FINANCE"), await person("FINANCE")];
    const set = async (hourlyLimit: unknown, version?: number) => {
      const v = version ?? (await one("select version from asset_networks where id = $1", [pair])).version;
      const r = await run(
        a,
        "approval_request",
        "EXECUTION_LIMIT",
        JSON.stringify({ pairId: pair, version: v, hourlyLimit }),
        REASON,
      );
      await expect(run(a, "approval_vote", r, true, "")).rejects.toThrow("SELF_APPROVAL");
      return run(b, "approval_vote", r, true, "");
    };
    const limit = async () => (await one("select hourly_limit::text v from asset_networks where id = $1", [pair])).v;
    await set("777");
    expect(await limit()).toBe("777");
    for (const bad of ["-1", "0.5", "x", "0"]) await expect(set(bad), bad).rejects.toThrow(/INVALID_INPUT|check/);
    await expect(set("1", 1)).rejects.toThrow("STALE");
    await set("");
    expect(await limit()).toBeNull();
  });
  it("coins on their way out are neither a shortfall nor an excuse for one", async () => {
    const c = await customer();
    const check = async (held: bigint) => {
      await reconcileAll(worker, async (p) => (p.vaultRef === network.code && p.contract === null ? held : null));
      return (
        await one("select status from reconciliation_runs where asset_network_id = $1 order by id desc limit 1", [pair])
      ).status;
    };
    expect(await check(1000n)).toBe("OK");
    const id = await approved(c);
    expect(await check(905n)).toBe("SHORTFALL"); // approved, but nothing has been sent
    expect(await check(1000n)).toBe("OK");
    await send();
    expect(await check(1000n)).toBe("OK");
    expect(await check(905n)).toBe("OK");
    expect(await check(899n)).toBe("SHORTFALL");
    chain.mine(2);
    await follow();
    await both();
    await finish();
    expect(await status(id)).toBe("COMPLETED");
    expect(await check(chain.received(null))).toBe("OK");
    expect(await check(904n)).toBe("SHORTFALL");
  });
});

it("leaves the ledger and audit chains intact", async () => {
  expect(await verify(worker)).toEqual([]);
});
