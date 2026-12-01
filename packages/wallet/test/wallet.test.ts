import { randomBytes, randomUUID } from "node:crypto";
import { secp256k1 } from "@noble/curves/secp256k1.js";
import { keccak_256 } from "@noble/hashes/sha3.js";
import { hashToken } from "@platform/auth/crypto";
import { verify } from "@platform/ledger";
import { bech32, bech32m, hex } from "@scure/base";
import pg from "pg";
import { afterAll, beforeEach, describe, expect, inject, it } from "vitest";
import { type Family, toChecksum, validAddress } from "../src/address.ts";
import { type CustodyProvider, issueAddresses, sandboxCustody } from "../src/custody.ts";
import { beginWallet, completeWallet, listWallets, recoverSigner, removeWallet } from "../src/external.ts";

const urls = inject("urls");
const owner = new pg.Pool({ connectionString: urls.migrate });
const web = new pg.Pool({ connectionString: urls.web, max: 20 });
const worker = new pg.Pool({ connectionString: urls.worker });
const admin = new pg.Pool({ connectionString: urls.admin });
const superuser = new pg.Pool({ connectionString: urls.superuser });
afterAll(() => Promise.all([owner, web, worker, admin, superuser].map((p) => p.end())));

const one = async (text: string, params: unknown[] = []) => (await owner.query(text, params)).rows[0];
const REASON = "Reason for this test";

/** An administrator with a live, fresh session. */
async function person(role: string): Promise<{ id: string; token: Buffer }> {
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
type Person = Awaited<ReturnType<typeof person>>;
const request = async (p: Person, kind: string, payload: object): Promise<string> =>
  (await admin.query("select approval_request($1,$2,$3,$4) v", [p.token, kind, JSON.stringify(payload), REASON]))
    .rows[0].v;
const vote = async (p: Person, id: string): Promise<string> =>
  (await admin.query("select approval_vote($1,$2,true,'') v", [p.token, id])).rows[0].v;
let root1: Person;
let root2: Person;
let root3: Person;
const approved = async (kind: string, payload: object) => vote(root2, await request(root1, kind, payload));

let code: string;
let symbol: string;
async function setup(family: Family = "EVM", isTest = true) {
  code = `N${randomBytes(5).toString("hex").toUpperCase()}`;
  symbol = `S${randomBytes(4).toString("hex").toUpperCase()}`;
  const chainId = family === "EVM" ? String(randomBytes(4).readUInt32BE() + 1) : "";
  await approved("ASSET_CREATE", { symbol, name: "Asset", priceId: "" });
  await approved("NETWORK_CREATE", { code, name: "Network", family, chainId, isTest });
  await approved("VAULT_REGISTER", { provider: "SANDBOX", reference: code, kind: "CUSTOMER", label: "Customers" });
  const asset = (await one("select id from assets where symbol = $1", [symbol])).id;
  const network = (await one("select id from networks where code = $1", [code])).id;
  const vault = (await one("select id from custody_vaults where external_ref = $1", [code])).id;
  return { asset, network, vault, chainId: Number(chainId) };
}
async function pair(s: Awaited<ReturnType<typeof setup>>, extra: object = {}) {
  await approved("PAIR_CREATE", {
    assetId: s.asset,
    networkId: s.network,
    contract: "",
    decimals: 18,
    confirmations: 12,
    vaultId: s.vault,
    ...extra,
  });
  return (await one("select id from asset_networks where asset_id = $1 and network_id = $2", [s.asset, s.network]))
    .id as string;
}
const SET = {
  confirmations: 12,
  minDeposit: "5",
  minWithdrawal: "7",
  withdrawalFee: "1",
  depositsEnabled: true,
  withdrawalsEnabled: false,
  vaultId: "",
};
async function enabled(family: Family = "EVM") {
  const s = await setup(family);
  const unit = await pair(s);
  await approved("ASSET_SET", { assetId: s.asset, name: "Asset", priceId: "", active: true });
  await approved("NETWORK_SET", { networkId: s.network, name: "Network", active: true });
  await approved("PAIR_SET", { ...SET, pairId: unit, version: 1 });
  return { ...s, unit };
}
async function customer(): Promise<string> {
  const { id } = await one("insert into users(email,email_verified_at) values ($1,now()) returning id", [
    `${randomUUID()}@t.invalid`,
  ]);
  await owner.query("insert into user_profiles values ($1,'Ada','Obi','1990-01-01','+442079460018','NO','UTC')", [id]);
  await owner.query(
    "insert into kyc_records(user_id,provider,provider_ref,status,result_version,documents,expires_at) values ($1,'SANDBOX',$2,'APPROVED',1,'{PASSPORT,PROOF_OF_ADDRESS}','2040-01-01')",
    [id, randomUUID()],
  );
  return id;
}
const block = async (u: string, unit: string) =>
  (await web.query("select deposit_block_reason($1,$2) v", [u, unit])).rows[0].v;
const ask = async (u: string, unit: string) =>
  (await web.query("select deposit_address_request($1,$2) v", [u, unit])).rows[0].v;
const addressOf = async (u: string, unit: string) =>
  (await web.query("select address from deposit_addresses where user_id = $1 and asset_network_id = $2", [u, unit]))
    .rows[0]?.address;
const sandbox = sandboxCustody("development");

beforeEach(async () => {
  root1 ??= await person("SUPER_ADMIN");
  root2 ??= await person("SUPER_ADMIN");
  root3 ??= await person("SUPER_ADMIN");
  await owner.query(
    "update jurisdictions set registration_enabled = true, legal_evidence = 'TEST ONLY evidence', deposits_enabled = true, deposits_evidence = 'TEST ONLY evidence' where code = 'NO'",
  );
  await owner.query("update deposit_address_requests set status = 'DONE' where status = 'PENDING'");
});

describe("address validation", () => {
  const good: [Family, string, boolean][] = [
    ["EVM", "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed", false],
    ["EVM", "0xfB6916095ca1df60bB79Ce92cE3Ea74c37c5d359", false],
    ["BITCOIN", "1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa", false],
    ["BITCOIN", "3J98t1WpEZ73CNmQviecrnyiWrnqRhWNLy", false],
    ["BITCOIN", "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4", false],
    ["BITCOIN", "bc1p0xlxvlhemja6c4dqv22uapctqupfhlxm9h8z3k2e72q4k9hcz7vqzk5jj0", false],
    ["BITCOIN", "tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx", true],
    ["TRON", "TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t", false],
  ];
  for (const [family, address, test] of good) {
    it(`accepts ${family} ${address}`, () => expect(validAddress(family, address, test)).toBe(true));
    it(`rejects any one-character change of ${address}`, () => {
      const alphabet =
        family === "EVM" ? "0123456789abcdefABCDEF" : "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz0";
      let accepted = 0;
      let tried = 0;
      for (let i = 0; i < address.length; i++) {
        for (const c of alphabet) {
          if (c === address[i]) continue;
          tried++;
          if (validAddress(family, address.slice(0, i) + c + address.slice(i + 1), test)) accepted++;
        }
      }
      expect(tried).toBeGreaterThan(500);
      // EIP-55 is a weaker, probabilistic checksum; the others detect every single change.
      expect(accepted).toBeLessThanOrEqual(family === "EVM" ? tried * 0.01 : 0);
    });
  }
  const bad: [Family, string, boolean][] = [
    ["EVM", "0x5aaeb6053f3e94c9b9a09f33669435e7ef1beaed", false], // no checksum
    ["EVM", "TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t", false],
    ["EVM", "", false],
    ["TRON", "1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa", false],
    ["BITCOIN", "TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t", false],
    ["BITCOIN", "tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx", false], // test address on mainnet
    ["BITCOIN", "bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4", true], // mainnet address on test
    ["BITCOIN", "1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa", true],
    ["BITCOIN", "BC1QW508D6QEJXTDG4Y5R3ZARVARY0C5XW7KV8F3T4", false],
  ];
  for (const [family, address, test] of bad) {
    it(`rejects ${family} ${address || "(empty)"} test=${test}`, () =>
      expect(validAddress(family, address, test)).toBe(false));
  }
});

describe("Bitcoin encodings", () => {
  const program = new Uint8Array(32).fill(7);
  const make = (codec: typeof bech32 | typeof bech32m, prefix: string, version: number, data = program) =>
    codec.encode(prefix, [version, ...codec.toWords(data)], 90);
  it("accepts each version only in its own encoding", () => {
    expect(validAddress("BITCOIN", make(bech32, "bc", 0), false)).toBe(true);
    expect(validAddress("BITCOIN", make(bech32m, "bc", 1), false)).toBe(true);
    // Intact checksums, wrong encoding: the exact mix-up that has lost coins in practice.
    expect(validAddress("BITCOIN", make(bech32m, "bc", 0), false)).toBe(false);
    expect(validAddress("BITCOIN", make(bech32, "bc", 1), false)).toBe(false);
  });
  it("rejects unknown versions, wrong lengths and look-alike prefixes with intact checksums", () => {
    expect(validAddress("BITCOIN", make(bech32m, "bc", 17), false)).toBe(false);
    expect(validAddress("BITCOIN", make(bech32m, "bc", 31), false)).toBe(false);
    expect(validAddress("BITCOIN", make(bech32, "bc", 0, program.slice(0, 25)), false)).toBe(false);
    expect(validAddress("BITCOIN", make(bech32m, "bc", 1, program.slice(0, 20)), false)).toBe(false);
    expect(validAddress("BITCOIN", make(bech32, "bc1x", 0), false)).toBe(false);
    expect(validAddress("BITCOIN", make(bech32, "ltc", 0), false)).toBe(false);
  });
});

describe("asset administration", () => {
  it("takes effect only after a second person approves, and starts disabled", async () => {
    symbol = `S${randomBytes(4).toString("hex").toUpperCase()}`;
    const r = await request(root1, "ASSET_CREATE", { symbol, name: "Asset", priceId: "" });
    expect(await one("select 1 from assets where symbol = $1", [symbol])).toBeUndefined();
    await expect(vote(root1, r)).rejects.toThrow("SELF_APPROVAL");
    expect(await vote(root2, r)).toBe("EXECUTED");
    expect((await one("select active from assets where symbol = $1", [symbol])).active).toBe(false);
    const s = await setup();
    const unit = await pair(s);
    expect(
      await one("select deposits_enabled, withdrawals_enabled, version from asset_networks where id = $1", [unit]),
    ).toEqual({
      deposits_enabled: false,
      withdrawals_enabled: false,
      version: 1,
    });
    expect((await one("select active from networks where id = $1", [s.network])).active).toBe(false);
  });
  for (const [kind, payload] of [
    ["ASSET_CREATE", { symbol: "btc", name: "x" }],
    ["ASSET_CREATE", { name: "x" }],
    ["ASSET_CREATE", { symbol: "OKAY1" }],
    ["NETWORK_CREATE", { code: "X Y", name: "x", family: "EVM", chainId: "1", isTest: true }],
    ["NETWORK_CREATE", { code: "EVMNOCHAIN", name: "x", family: "EVM", chainId: "", isTest: true }],
    ["NETWORK_CREATE", { code: "BTCCHAIN", name: "x", family: "BITCOIN", chainId: "1", isTest: true }],
    ["NETWORK_CREATE", { code: "SOLCHAIN", name: "x", family: "SOLANA", chainId: "", isTest: true }],
    ["NETWORK_CREATE", { code: "NOTEST", name: "x", family: "TRON", chainId: "" }],
    ["VAULT_REGISTER", { provider: "SANDBOX", reference: "r", kind: "SHARED", label: "x" }],
    ["VAULT_REGISTER", { provider: "", reference: "r", kind: "CUSTOMER", label: "x" }],
    ["LAUNCH_ITEM", { item: "LUNCH", evidence: "long enough evidence" }],
  ] as const) {
    it(`refuses ${kind} ${JSON.stringify(payload)}`, async () => {
      const r = await request(root1, kind, payload);
      if (kind === "LAUNCH_ITEM") await vote(root3, r);
      await expect(vote(root2, r)).rejects.toThrow(/INVALID_INPUT|violates/);
    });
  }
  for (const [family, contract, ok] of [
    ["EVM", "0xDAC17F958D2ee523a2206206994597C13D831ec7", true],
    ["EVM", "TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t", false],
    ["EVM", "0x123", false],
    ["TRON", "TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t", true],
    ["TRON", "0xdac17f958d2ee523a2206206994597c13d831ec7", false],
    ["BITCOIN", "0xdac17f958d2ee523a2206206994597c13d831ec7", false],
  ] as const) {
    it(`${ok ? "accepts" : "refuses"} contract ${contract} on ${family}`, async () => {
      const s = await setup(family);
      const r = pair(s, { contract });
      if (ok) await r;
      else await expect(r).rejects.toThrow("INVALID_INPUT: contract");
    });
  }
  it("one contract on one network is one asset, whatever its letter case", async () => {
    const s = await setup();
    const contract = `0x${randomBytes(20).toString("hex")}`;
    await pair(s, { contract });
    const second = `S${randomBytes(4).toString("hex").toUpperCase()}`;
    await approved("ASSET_CREATE", { symbol: second, name: "Copy", priceId: "" });
    const asset = (await one("select id from assets where symbol = $1", [second])).id;
    await expect(pair({ ...s, asset }, { contract: toChecksum(contract) })).rejects.toThrow(
      /asset_networks_contract_key/,
    );
  });
  it("sandbox custody can never serve a real network", async () => {
    const s = await setup("EVM", false);
    await expect(pair(s)).rejects.toThrow("SANDBOX_ON_REAL_NETWORK");
    const unit = await pair(s, { vaultId: "" });
    await expect(
      approved("PAIR_SET", { ...SET, pairId: unit, version: 1, depositsEnabled: false, vaultId: s.vault }),
    ).rejects.toThrow("SANDBOX_ON_REAL_NETWORK");
    await expect(owner.query("update networks set is_test = true where id = $1", [s.network])).rejects.toThrow(
      /identity is fixed/,
    );
  });
  it("customer coins cannot use a company vault, and a vault cannot be swapped later", async () => {
    const s = await setup();
    const ref = randomUUID();
    await approved("VAULT_REGISTER", { provider: "SANDBOX", reference: ref, kind: "OPERATING", label: "Company" });
    const operating = (await one("select id from custody_vaults where external_ref = $1", [ref])).id;
    await expect(pair(s, { vaultId: operating })).rejects.toThrow("INVALID_INPUT: vault");
    const unit = await pair(s);
    const other = await setup();
    await expect(approved("PAIR_SET", { ...SET, pairId: unit, version: 1, vaultId: other.vault })).rejects.toThrow(
      "INVALID_INPUT: vault",
    );
    await expect(owner.query("update custody_vaults set kind = 'CUSTOMER' where id = $1", [operating])).rejects.toThrow(
      /append-only/,
    );
  });
  it("deposits cannot be enabled without a vault", async () => {
    const unit = await pair(await setup(), { vaultId: "" });
    await expect(approved("PAIR_SET", { ...SET, pairId: unit, version: 1 })).rejects.toThrow("INVALID_INPUT: vault");
  });
  it("identity of networks and pairs is fixed, even for the owner role", async () => {
    const s = await setup();
    const unit = await pair(s);
    for (const sql of ["decimals = 2", "contract_address = '0x0000000000000000000000000000000000000001'"]) {
      await expect(owner.query(`update asset_networks set ${sql} where id = $1`, [unit]), sql).rejects.toThrow(
        /identity is fixed/,
      );
    }
    for (const sql of ["chain_id = 424242424", "family = 'TRON'", "code = 'OTHER'"]) {
      await expect(owner.query(`update networks set ${sql} where id = $1`, [s.network]), sql).rejects.toThrow(
        /identity is fixed/,
      );
    }
  });
  it("a settings change is void if the settings changed after it was requested", async () => {
    const s = await enabled();
    const stale = await request(root1, "PAIR_SET", { ...SET, pairId: s.unit, version: 2, confirmations: 1 });
    await admin.query("select pause_deposits($1,$2,$3)", [root2.token, s.unit, REASON]);
    await expect(vote(root2, stale)).rejects.toThrow("STALE");
    expect(
      await one("select deposits_enabled, required_confirmations from asset_networks where id = $1", [s.unit]),
    ).toEqual({
      deposits_enabled: false,
      required_confirmations: 12,
    });
  });
  it("refuses negative, fractional-unit, missing and zero-confirmation settings", async () => {
    const s = await enabled();
    for (const bad of [
      { minDeposit: "-1" },
      { withdrawalFee: "-1" },
      { confirmations: 0 },
      { minDeposit: null },
      { depositsEnabled: null },
      { minDeposit: "NaN" },
      { minDeposit: "0.5" },
      { minWithdrawal: "1e3" },
      { withdrawalFee: "" },
    ]) {
      await expect(
        approved("PAIR_SET", { ...SET, pairId: s.unit, version: 2, ...bad }),
        JSON.stringify(bad),
      ).rejects.toThrow();
    }
  });
  it("pausing needs permission, a reason and fresh 2FA, and is audited", async () => {
    const s = await enabled();
    const support = await person("SUPPORT");
    const finance = await person("FINANCE");
    for (const fn of ["pause_deposits", "deactivate_asset", "deactivate_network"]) {
      const target = { pause_deposits: s.unit, deactivate_asset: s.asset, deactivate_network: s.network }[fn];
      const call = (p: Person, reason = REASON, id = target) =>
        admin.query(`select ${fn}($1,$2,$3)`, [p.token, id, reason]);
      await expect(call(support)).rejects.toThrow("FORBIDDEN");
      await expect(call(finance, "short")).rejects.toThrow("INVALID_INPUT");
      await expect(call(finance, REASON, randomUUID())).rejects.toThrow("NOT_FOUND");
      await call(finance);
    }
    await owner.query("update admin_sessions set reauth_at = now() - interval '6 minutes' where admin_id = $1", [
      finance.id,
    ]);
    await expect(admin.query("select pause_deposits($1,$2,$3)", [finance.token, s.unit, REASON])).rejects.toThrow(
      "REAUTH_REQUIRED",
    );
    const { rows } = await owner.query("select action from audit_logs where actor_id = $1 order by seq", [finance.id]);
    expect(rows.map((r) => r.action)).toEqual(["pair.deposits_paused", "asset.deactivated", "network.deactivated"]);
  });
});

describe("who may deposit", () => {
  it("only an eligible customer, on an enabled pair", async () => {
    const s = await enabled();
    const u = await customer();
    expect(await block(u, s.unit)).toBeNull();
    const cases: [string, string, string, unknown[]][] = [
      [
        "ACCOUNT",
        "update users set status = 'SUSPENDED' where id = $1",
        "update users set status = 'ACTIVE' where id = $1",
        [u],
      ],
      [
        "ACCOUNT",
        "update users set email_verified_at = null where id = $1",
        "update users set email_verified_at = now() where id = $1",
        [u],
      ],
      [
        "IDENTITY",
        "update kyc_records set expires_at = now() where user_id = $1",
        "update kyc_records set expires_at = '2040-01-01' where user_id = $1",
        [u],
      ],
      [
        "ASSET",
        "update assets set active = false where id = $1",
        "update assets set active = true where id = $1",
        [s.asset],
      ],
      [
        "ASSET",
        "update networks set active = false where id = $1",
        "update networks set active = true where id = $1",
        [s.network],
      ],
      [
        "ASSET",
        "update asset_networks set deposits_enabled = false where id = $1",
        "update asset_networks set deposits_enabled = true where id = $1",
        [s.unit],
      ],
      [
        "COUNTRY",
        "update jurisdictions set deposits_enabled = false where code = $1",
        "update jurisdictions set deposits_enabled = true where code = $1",
        ["NO"],
      ],
    ];
    for (const [reason, off, on, params] of cases) {
      await owner.query(off, params);
      expect(await block(u, s.unit), off).toBe(reason);
      expect(await ask(u, s.unit), off).toBe(reason);
      await owner.query(on, params);
    }
    expect(await block(u, randomUUID())).toBe("ASSET");
    expect(await block(randomUUID(), s.unit)).toBe("ACCOUNT");
    expect((await owner.query("select 1 from deposit_address_requests where user_id = $1", [u])).rowCount).toBe(0);
  });
  it("a country opens for deposits only with evidence and two people, and closes at once", async () => {
    const compliance = await person("COMPLIANCE");
    await owner.query("update jurisdictions set deposits_enabled = false where code = 'NO'");
    for (const evidence of [null, "short"]) {
      await expect(
        vote(root1, await request(compliance, "JURISDICTION_DEPOSITS", { code: "NO", evidence })),
      ).rejects.toThrow(/check/);
    }
    await vote(
      root1,
      await request(compliance, "JURISDICTION_DEPOSITS", { code: "NO", evidence: "TEST ONLY evidence" }),
    );
    expect((await one("select deposits_enabled v from jurisdictions where code = 'NO'")).v).toBe(true);
    await admin.query("select jurisdiction_close_deposits($1,'NO',$2)", [compliance.token, REASON]);
    expect((await one("select deposits_enabled v from jurisdictions where code = 'NO'")).v).toBe(false);
  });
  it("in production everything stays blocked until the launch gate is complete", async () => {
    const s = await enabled();
    const u = await customer();
    const c = await superuser.connect();
    const reason = async () => (await c.query("select deposit_block_reason($1,$2) v", [u, s.unit])).rows[0].v;
    try {
      await c.query("begin");
      await c.query("update platform_environment set name = 'production'");
      expect(await reason()).toBe("ASSET"); // sandbox custody and test network
      await c.query("set local session_replication_role = replica");
      await c.query("update networks set is_test = false where id = $1", [s.network]);
      expect(await reason()).toBe("ASSET"); // still sandbox custody
      await c.query("update custody_vaults set provider = 'REAL' where id = $1", [s.vault]);
      expect(await reason()).toBe("LAUNCH");
      await c.query(
        "update launch_items set evidence = 'TEST ONLY evidence', approved_at = now() where item <> 'CUSTODY_AGREEMENT'",
      );
      expect(await reason()).toBe("LAUNCH");
      await c.query("update launch_items set evidence = 'TEST ONLY evidence', approved_at = now()");
      expect(await reason()).toBeNull();
      await c.query("delete from launch_items where item = 'PUBLISHED_TERMS'");
      expect(await reason()).toBe("LAUNCH");
      await c.query("delete from platform_environment");
      expect(await reason()).toBe("LAUNCH"); // unknown environment is treated as production
    } finally {
      await c.query("rollback");
      c.release();
    }
  });
  it("launch items need a requester and two more super administrators, with evidence", async () => {
    const r = await request(root1, "LAUNCH_ITEM", { item: "CUSTODY_AGREEMENT", evidence: "TEST ONLY evidence" });
    expect(await vote(root2, r)).toBe("PENDING");
    expect((await one("select approved_at v from launch_items where item = 'CUSTODY_AGREEMENT'")).v).toBeNull();
    expect(await vote(root3, r)).toBe("EXECUTED");
    const finance = await person("FINANCE");
    await expect(
      request(finance, "LAUNCH_ITEM", { item: "PUBLISHED_TERMS", evidence: "TEST ONLY evidence" }),
    ).rejects.toThrow("FORBIDDEN");
    for (const evidence of [null, "short"]) {
      const bad = await request(root1, "LAUNCH_ITEM", { item: "PUBLISHED_TERMS", evidence });
      await vote(root2, bad);
      await expect(vote(root3, bad)).rejects.toThrow();
    }
  });
});

describe("deposit addresses", () => {
  for (const family of ["EVM", "TRON", "BITCOIN"] as const) {
    it(`are issued once per customer and pair on ${family}, and pass validation`, async () => {
      const s = await enabled(family);
      const [a, b] = [await customer(), await customer()];
      await Promise.all([ask(a, s.unit), ask(a, s.unit), ask(a, s.unit), ask(b, s.unit)]);
      expect(await issueAddresses(worker, sandbox)).toEqual({ done: 2, failed: 0 });
      expect(await issueAddresses(worker, sandbox)).toEqual({ done: 0, failed: 0 });
      const [x, y] = [await addressOf(a, s.unit), await addressOf(b, s.unit)];
      expect(x).not.toBe(y);
      expect(validAddress(family, x, true)).toBe(true);
      await ask(a, s.unit);
      expect((await owner.query("select 1 from deposit_addresses where user_id = $1", [a])).rowCount).toBe(1);
    });
  }
  it("parallel workers and a crash before recording still give one address", async () => {
    const s = await enabled();
    const u = await customer();
    await ask(u, s.unit);
    const seen: string[] = [];
    const crashing: CustodyProvider = {
      ...sandbox,
      name: "SANDBOX",
      async createAddress(r) {
        seen.push((await sandbox.createAddress(r)).address);
        throw new Error("connection lost");
      },
    };
    expect(await issueAddresses(worker, crashing)).toEqual({ done: 0, failed: 1 });
    expect((await one("select last_error from deposit_address_requests where user_id = $1", [u])).last_error).toBe(
      "connection lost",
    );
    await Promise.all([
      issueAddresses(worker, sandbox),
      issueAddresses(worker, sandbox),
      issueAddresses(worker, sandbox),
    ]);
    expect((await owner.query("select address from deposit_addresses where user_id = $1", [u])).rows).toEqual([
      { address: seen[0] },
    ]);
  });
  it("rejects an invalid address from custody, and does not block other requests", async () => {
    const s = await enabled();
    const [a, b] = [await customer(), await customer()];
    await ask(a, s.unit);
    await ask(b, s.unit);
    let first = true;
    const flaky: CustodyProvider = {
      ...sandbox,
      name: "SANDBOX",
      async createAddress(r) {
        const good = await sandbox.createAddress(r);
        if (!first) return good;
        first = false;
        return { ...good, address: good.address.toLowerCase() };
      },
    };
    expect(await issueAddresses(worker, flaky)).toEqual({ done: 1, failed: 1 });
    expect(await addressOf(a, s.unit)).toBeUndefined();
    expect(await addressOf(b, s.unit)).toBeDefined();
  });
  it("one address never serves two customers, across assets and letter case", async () => {
    const s = await enabled();
    const [a, b] = [await customer(), await customer()];
    await ask(a, s.unit);
    await issueAddresses(worker, sandbox);
    const address = await addressOf(a, s.unit);
    const asset2 = `S${randomBytes(4).toString("hex").toUpperCase()}`;
    await approved("ASSET_CREATE", { symbol: asset2, name: "Second", priceId: "" });
    const other = await pair(
      { ...s, asset: (await one("select id from assets where symbol = $1", [asset2])).id },
      { contract: `0x${randomBytes(20).toString("hex")}` },
    );
    const add = (u: string, text: string) =>
      owner.query("insert into deposit_addresses(user_id,asset_network_id,address) values ($1,$2,$3)", [
        u,
        other,
        text,
      ]);
    await expect(add(b, address)).rejects.toThrow(/another customer/);
    await expect(add(b, address.toLowerCase())).rejects.toThrow(/another customer/);
    await add(a, address);
  });
  it("are permanent, and no service can write them directly", async () => {
    const s = await enabled();
    const u = await customer();
    await ask(u, s.unit);
    await issueAddresses(worker, sandbox);
    for (const sql of [
      "update deposit_addresses set user_id = gen_random_uuid()",
      "delete from deposit_addresses",
      "truncate deposit_addresses cascade",
      "update address_owners set user_id = gen_random_uuid()",
      "delete from address_owners",
    ]) {
      await expect(owner.query(sql), sql).rejects.toThrow(/append-only/);
    }
    for (const pool of [web, worker, admin]) {
      for (const sql of [
        "insert into deposit_addresses(user_id,asset_network_id,address) values (gen_random_uuid(),gen_random_uuid(),'x')",
        "insert into deposit_address_requests(user_id,asset_network_id) values (gen_random_uuid(),gen_random_uuid())",
        "update deposit_address_requests set status = 'PENDING'",
        "update asset_networks set deposits_enabled = true",
        "insert into custody_vaults(provider,external_ref,kind,label) values ('a','b','CUSTOMER','c')",
        "update launch_items set evidence = 'xxxxxxxxxx', approved_at = now()",
        "update platform_environment set name = 'development'",
        "update jurisdictions set deposits_enabled = true",
        "update assets set active = true",
        "update networks set active = true",
      ]) {
        await expect(pool.query(sql), sql).rejects.toThrow(/permission denied/);
      }
    }
    for (const pool of [web, admin]) {
      await expect(pool.query("select deposit_address_record(gen_random_uuid(),'x','y')")).rejects.toThrow(
        /permission denied/,
      );
    }
  });
  it("a recorded request cannot be given a different address", async () => {
    const s = await enabled();
    const u = await customer();
    await ask(u, s.unit);
    await issueAddresses(worker, sandbox);
    const { id } = await one("select id from deposit_address_requests where user_id = $1", [u]);
    await expect(
      worker.query("select deposit_address_record($1,$2,'r')", [id, "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed"]),
    ).rejects.toThrow(/different address/);
  });
  it("the sandbox refuses real networks and every environment but development", async () => {
    expect(() => sandboxCustody("production")).toThrow();
    expect(() => sandboxCustody("staging")).toThrow();
    expect(() => sandboxCustody(undefined)).toThrow();
    await expect(
      sandbox.createAddress({ key: "k", vaultRef: "v", network: "n", family: "EVM", test: false }),
    ).rejects.toThrow(/real networks/);
  });
});

describe("external wallets", () => {
  const ORIGIN = "https://app.test";
  function wallet() {
    const secret = secp256k1.utils.randomSecretKey();
    const address = toChecksum(`0x${hex.encode(keccak_256(secp256k1.getPublicKey(secret, false).slice(1)).slice(12))}`);
    const sign = (message: string): string => {
      const text = new TextEncoder().encode(message);
      const digest = keccak_256(
        new Uint8Array([...new TextEncoder().encode(`\x19Ethereum Signed Message:\n${text.length}`), ...text]),
      );
      const s = secp256k1.sign(digest, secret, { prehash: false, format: "recovered" });
      return `0x${hex.encode(s.slice(1))}${(27 + (s[0] ?? 0)).toString(16)}`;
    };
    return { address, sign };
  }
  let chainId: number;
  let alice: string;
  let bob: string;
  beforeEach(async () => {
    const s = await enabled();
    chainId = s.chainId;
    alice = await customer();
    bob = await customer();
  });
  const begin = (userId: string, address: string, chain = chainId, now?: Date) =>
    beginWallet(web, { userId, address, chainId: chain, origin: ORIGIN }, now);
  async function connect(userId: string, w = wallet()) {
    const ch = await begin(userId, w.address);
    return completeWallet(web, { userId, challengeId: ch.id, signature: w.sign(ch.message) });
  }

  it("recovers the signer of a published test vector", () => {
    expect(
      recoverSigner(
        "Some data",
        "0xb91467e570a6466aa9e9876cbcd013baba02900b8979d43fe208a4a4f339f5fd6007e74cd82e037b800186422fc2da167c747ef045e5d18a5f5d4300f8e1a0291c",
      ),
    ).toBe("0x2c7536e3605d9c16a7a3d7b1898e529396a65c23");
  });
  it("connects after a valid signature, and tells the customer", async () => {
    const w = wallet();
    await connect(alice, w);
    expect((await listWallets(web, alice)).map((x) => x.address)).toEqual([w.address]);
    expect(await listWallets(web, bob)).toEqual([]);
    const { subject, body } = await one(
      "select subject, body from email_outbox where recipient = (select email from users where id = $1)",
      [alice],
    );
    expect(subject).toBe("A wallet was connected");
    expect(body).toContain(w.address);
  });
  it("a connection never creates a balance", async () => {
    await connect(alice);
    expect((await owner.query("select 1 from ledger_accounts where user_id = $1", [alice])).rowCount).toBe(0);
  });
  it("the message names this site, address, chain, nonce and expiry, and cannot be chosen by the caller", async () => {
    const w = wallet();
    const { message } = await begin(alice, w.address.toLowerCase(), chainId, new Date("2031-01-01T00:00:00Z"));
    expect(message.startsWith(`app.test wants you to sign in with your Ethereum account:\n${w.address}\n`)).toBe(true);
    expect(message).toContain(`Chain ID: ${chainId}\n`);
    expect(message).toMatch(/Nonce: [0-9a-f]{32}\n/);
    expect(message).toContain("Expiration Time: 2031-01-01T00:10:00.000Z");
    expect(message).toContain("does not move funds");
  });
  it("rejects another key, another message, and malformed or altered signatures", async () => {
    const w = wallet();
    for (const make of [
      (m: string) => wallet().sign(m),
      () => w.sign("something else"),
      () => "",
      () => "0x00",
      () => `0x${"00".repeat(65)}`,
      (m: string) => `${w.sign(m).slice(0, -2)}${w.sign(m).endsWith("1b") ? "1c" : "1b"}`,
      (m: string) => `${w.sign(m).slice(0, -2)}1d`,
    ]) {
      const ch = await begin(alice, w.address);
      await expect(
        completeWallet(web, { userId: alice, challengeId: ch.id, signature: make(ch.message) }),
      ).rejects.toThrow("INVALID_SIGNATURE");
    }
    expect(await listWallets(web, alice)).toEqual([]);
  });
  it("rejects a mirrored (high-S) signature", async () => {
    const w = wallet();
    const ch = await begin(alice, w.address);
    const s = w.sign(ch.message);
    const order = secp256k1.Point.Fn.ORDER;
    const high = (order - BigInt(`0x${s.slice(66, 130)}`)).toString(16).padStart(64, "0");
    const flipped = `0x${s.slice(2, 66)}${high}${s.endsWith("1b") ? "1c" : "1b"}`;
    await expect(completeWallet(web, { userId: alice, challengeId: ch.id, signature: flipped })).rejects.toThrow(
      "INVALID_SIGNATURE",
    );
  });
  it("a challenge works once, only for its customer, and expires", async () => {
    const w = wallet();
    const ch = await begin(alice, w.address);
    const signature = w.sign(ch.message);
    await expect(completeWallet(web, { userId: bob, challengeId: ch.id, signature })).rejects.toThrow("EXPIRED");
    const tries = await Promise.allSettled(
      [1, 2, 3].map(() => completeWallet(web, { userId: alice, challengeId: ch.id, signature })),
    );
    expect(tries.filter((t) => t.status === "fulfilled")).toHaveLength(1);
    const late = await begin(alice, wallet().address);
    await expect(
      completeWallet(web, { userId: alice, challengeId: late.id, signature }, new Date(Date.now() + 10 * 60_000)),
    ).rejects.toThrow("EXPIRED");
    await expect(completeWallet(web, { userId: alice, challengeId: "x", signature })).rejects.toThrow("EXPIRED");
  });
  it("an old signature cannot reconnect a wallet after it is removed", async () => {
    const w = wallet();
    const ch = await begin(alice, w.address);
    const signature = w.sign(ch.message);
    const id = await completeWallet(web, { userId: alice, challengeId: ch.id, signature });
    await removeWallet(web, alice, id);
    await expect(completeWallet(web, { userId: alice, challengeId: ch.id, signature })).rejects.toThrow("EXPIRED");
    expect(await listWallets(web, alice)).toEqual([]);
  });
  it("one wallet belongs to one customer until it is removed", async () => {
    const w = wallet();
    const id = await connect(alice, w);
    await expect(connect(bob, w)).rejects.toThrow("IN_USE");
    await removeWallet(web, bob, id);
    await expect(connect(bob, w)).rejects.toThrow("IN_USE");
    await removeWallet(web, alice, id);
    await connect(bob, w);
  });
  it("two customers connecting the same wallet at once: one wins", async () => {
    const w = wallet();
    const r = await Promise.allSettled([connect(alice, w), connect(bob, w)]);
    expect(r.filter((x) => x.status === "fulfilled")).toHaveLength(1);
  });
  it("limits wallets per customer, also in parallel", async () => {
    const r = await Promise.allSettled(Array.from({ length: 9 }, () => connect(alice)));
    expect(r.filter((x) => x.status === "fulfilled")).toHaveLength(5);
    expect(await listWallets(web, alice)).toHaveLength(5);
  });
  it("limits open challenges", async () => {
    const w = wallet();
    for (let i = 0; i < 20; i++) await begin(alice, w.address);
    await expect(begin(alice, w.address)).rejects.toThrow("LIMIT");
    await begin(bob, w.address);
  });
  it("rejects bad addresses, and networks that are unknown, inactive or not EVM", async () => {
    await expect(begin(alice, "0x123")).rejects.toThrow("INVALID_ADDRESS");
    await expect(begin(alice, wallet().address, 999_999_999_999)).rejects.toThrow("UNSUPPORTED_NETWORK");
    await expect(begin(alice, wallet().address, Number.NaN)).rejects.toThrow("UNSUPPORTED_NETWORK");
    await owner.query("update networks set active = false where chain_id = $1", [chainId]);
    await expect(begin(alice, wallet().address)).rejects.toThrow("UNSUPPORTED_NETWORK");
  });
  it("the customer service cannot rewrite a challenge or a connection", async () => {
    for (const sql of [
      "update wallet_challenges set message = 'x'",
      "update wallet_challenges set expires_at = now()",
      "update wallet_connections set address = address",
      "delete from wallet_connections",
    ]) {
      await expect(web.query(sql), sql).rejects.toThrow(/permission denied/);
    }
  });
});

it("no money column accepts NaN, even from the owner role", async () => {
  const s = await enabled();
  for (const column of ["min_deposit", "min_withdrawal", "withdrawal_fee"]) {
    await expect(
      owner.query(`update asset_networks set ${column} = 'NaN' where id = $1`, [s.unit]),
      column,
    ).rejects.toThrow(/check/);
  }
  const u = await customer();
  await ask(u, s.unit);
  await issueAddresses(worker, sandbox);
  const addr = await one("select id from deposit_addresses where user_id = $1", [u]);
  await expect(
    owner.query(
      "insert into chain_events(deposit_address_id,asset_network_id,network_id,txid,output_index,amount) values ($1,$2,$3,'nan',0,'NaN')",
      [addr.id, s.unit, s.network],
    ),
  ).rejects.toThrow(/check/);
  for (const [table, column] of [
    ["ledger_entries", "amount"],
    ["ledger_accounts", "balance"],
    ["portfolio_snapshots", "usd"],
  ]) {
    const { rows } = await superuser.query(
      "select 1 from pg_constraint where conrelid = $1::regclass and contype = 'c' and pg_get_constraintdef(oid) like '%' || $2 || ' <> ''NaN''%'",
      [table, column],
    );
    expect(rows, `${table}.${column}`).toHaveLength(1);
  }
});

it("leaves the ledger and audit chains intact", async () => {
  expect(await verify(worker)).toEqual([]);
});
