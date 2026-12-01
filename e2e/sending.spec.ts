import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import AxeBuilder from "@axe-core/playwright";
import { type Browser, expect, type Page, test } from "@playwright/test";
import * as OTPAuth from "otpauth";
import pg from "pg";
import { encrypt, hashPassword, hashToken } from "../packages/auth/src/crypto.ts";
import { evmReader, SimulatedChain, scanNetwork } from "../packages/chain/src/index.ts";
import { toChecksum } from "../packages/wallet/src/address.ts";
import {
  completeWithdrawals,
  requestWithdrawal,
  sandboxScreener,
  screenWithdrawals,
} from "../packages/withdrawals/src/index.ts";

// The real signer process, on the simulated chain, from approval to settlement.
process.loadEnvFile(".env");
const onTest = (name: string) => {
  const url = new URL(process.env[name] ?? "");
  url.pathname = "/crypto_test";
  return url.toString();
};
const PASSWORD = "long staple battery horse";
const REASON = "Checked for this browser test";
const pool = (name: string) => new pg.Pool({ connectionString: onTest(`DATABASE_URL_${name}`), max: 2 });
const owner = pool("MIGRATE");
const web = pool("WEB");
const worker = pool("WORKER");
const verifier = pool("VERIFIER");
const admin = pool("ADMIN");
const adminKey = Buffer.from(process.env.FIELD_ENCRYPTION_KEY_ADMIN ?? "", "hex");
const webKey = Buffer.from(process.env.FIELD_ENCRYPTION_KEY_WEB ?? "", "hex");
const one = async (text: string, params: unknown[] = []) => (await owner.query(text, params)).rows[0];
const ip = () => ({ "x-forwarded-for": `10.${[...randomBytes(3)].join(".")}` });
const evm = () => toChecksum(`0x${randomBytes(20).toString("hex")}`);
test.use({ baseURL: "http://127.0.0.1:3100" });
let hash = "";
test.beforeAll(async () => {
  hash = await hashPassword(PASSWORD);
});

async function adminPage(browser: Browser, role: string): Promise<Page> {
  const email = `${randomUUID()}@admin.invalid`;
  const { id } = await one("insert into admin_users(email,name,status) values ($1,'Test','ACTIVE') returning id", [
    email,
  ]);
  const secret = new OTPAuth.Secret({ size: 20 });
  await owner.query("insert into admin_credentials values ($1,$2,$3,0)", [
    id,
    hash,
    encrypt(adminKey, `admin-totp:${id}`, secret.base32),
  ]);
  await owner.query("insert into admin_user_roles values ($1,$2)", [id, role]);
  const page = await (await browser.newContext({ baseURL: "http://127.0.0.1:3101", extraHTTPHeaders: ip() })).newPage();
  await page.goto("/login");
  await page.getByLabel("Email address").fill(email);
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByLabel("6-digit code").fill(new OTPAuth.TOTP({ secret }).generate());
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.waitForURL("http://127.0.0.1:3101/");
  return page;
}
const check = async (page: Page) => {
  const { violations } = await new AxeBuilder({ page })
    .withTags(["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"])
    .analyze();
  expect(violations.map((v) => `${v.id}: ${v.nodes[0]?.html}`)).toEqual([]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBe(
    0,
  );
};

test("an approved withdrawal is sent by the signer, confirmed by both observers and settled; an unexplained one is resolved by two people", async ({
  page,
  browser,
}, info) => {
  test.setTimeout(240_000);
  const chain = new SimulatedChain(randomBytes(4).readUInt32BE() + 1);
  const server: Server = await chain.listen(0);
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const symbol = `S${randomBytes(3).toString("hex").toUpperCase()}`;
  const a = await one("insert into assets(symbol,name,active) values ($1,'Test',true) returning id", [symbol]);
  const n = await one(
    "insert into networks(code,name,family,chain_id,is_test,active) values ($1,$2,'EVM',$3,true,true) returning id, code, family, chain_id::text, is_test",
    [symbol, `Net ${symbol}`, chain.chainId],
  );
  const v = await one(
    "insert into custody_vaults(provider,external_ref,kind,label) values ('SANDBOX',$1,'CUSTOMER','T') returning id",
    [symbol],
  );
  const p = await one(
    "insert into asset_networks(asset_id,network_id,decimals,required_confirmations,vault_id,withdrawals_enabled,withdrawal_fee,high_value) values ($1,$2,8,2,$3,true,1000000,900000000) returning id",
    [a.id, n.id, v.id],
  );
  const observe = async () => {
    for (const [db, host] of [
      [worker, "a"],
      [verifier, "b"],
    ] as const) {
      const ask = (_: unknown, init?: RequestInit) => fetch(url, init as RequestInit);
      await scanNetwork(db, n, evmReader(`http://${host}.test`, BigInt(chain.chainId), ask as typeof fetch), 500);
    }
  };
  // A customer with 10 coins, deposited and seen by both observers.
  const email = `${randomUUID()}@test.invalid`;
  const u = await one("insert into users(email,email_verified_at) values ($1,now()) returning id", [email]);
  const secret = new OTPAuth.Secret({ size: 20 });
  await owner.query(
    "insert into user_credentials(user_id,password_hash,totp_secret,totp_enabled_at) values ($1,$2,$3,now() - interval '30 days')",
    [u.id, hash, encrypt(webKey, `totp:${u.id}`, secret.base32)],
  );
  await owner.query("insert into user_profiles values ($1,'Ada','Obi','1990-05-01','+442079460018','GB','UTC')", [
    u.id,
  ]);
  await owner.query(
    "insert into kyc_records(user_id,provider,provider_ref,status,result_version,documents,expires_at) values ($1,'SANDBOX',$2,'APPROVED',1,'{PASSPORT,NATIONAL_ID,PROOF_OF_ADDRESS}','2040-01-01')",
    [u.id, randomUUID()],
  );
  const deposit = evm();
  const d = await one(
    "insert into deposit_addresses(user_id,asset_network_id,address) values ($1,$2,$3) returning id",
    [u.id, p.id, deposit],
  );
  await observe();
  const tx = chain.send(deposit, 1_000_000_000n);
  chain.mine(2);
  await observe();
  const e = await one(
    "insert into chain_events(deposit_address_id,asset_network_id,network_id,txid,output_index,amount,confirmations) select $1,$2,$3,txid,output_index,amount,2 from chain_observations where txid = $4 and source = 'cp_worker' returning id",
    [d.id, p.id, n.id, tx],
  );
  await owner.query("select ledger_credit_deposit($1)", [e.id]);
  await owner.query(
    "insert into reconciliation_runs(asset_network_id,custody,ledger,liabilities,uncredited,status) values ($1,1,1,1,0,'OK')",
    [p.id],
  );
  const address = evm();
  const w = await one(
    "insert into withdrawal_addresses(user_id,network_id,address,address_key,label,created_at,usable_at) values ($1,$2,$3,$4,'M',now() - interval '9 days',now() - interval '8 days') returning id",
    [u.id, n.id, address, address.toLowerCase()],
  );
  const device = await one(
    "insert into devices(user_id,token_hash,user_agent,first_seen_at,last_seen_at) values ($1,$2,'t',now() - interval '9 days',now()) returning id",
    [u.id, randomBytes(32)],
  );
  const session = randomUUID();
  await owner.query(
    "insert into user_sessions(user_id,device_id,token_hash,ip,created_at,last_seen_at,reauth_at,expires_at) values ($1,$2,$3,'t',now(),now(),now(),now() + interval '12 hours')",
    [u.id, device.id, hashToken(session)],
  );
  const approver = await one("insert into admin_users(email,name,status) values ($1,'Test','ACTIVE') returning id", [
    `${randomUUID()}@admin.invalid`,
  ]);
  await owner.query("insert into admin_user_roles values ($1,'WITHDRAWAL_APPROVER')", [approver.id]);
  const token = hashToken(randomUUID());
  await owner.query("insert into admin_sessions(admin_id,token_hash,ip,user_agent) values ($1,$2,'t','t')", [
    approver.id,
    token,
  ]);
  await owner.query("update admin_sessions set reauth_at = now() where admin_id = $1", [approver.id]);
  const approved = async (amount: bigint): Promise<string> => {
    const id = await requestWithdrawal(web, session, { pairId: p.id, addressId: w.id, amount, key: randomUUID() });
    await screenWithdrawals(worker, sandboxScreener("development"));
    await admin.query("select withdrawal_take($1,$2)", [token, id]);
    const { t } = await one("select withdrawal_terms(w) t from withdrawals w where id = $1", [id]);
    await admin.query("select withdrawal_approve($1,$2,$3,'Checked the request')", [token, id, t]);
    return id;
  };
  const status = async (id: string) => (await one("select status from withdrawals where id = $1", [id])).status;

  // Nothing may be sent until finance people set an hourly limit.
  const finance = await adminPage(browser, "FINANCE");
  const finance2 = await adminPage(browser, "FINANCE");
  await finance.goto("/assets");
  const card = finance.locator("article", { hasText: symbol });
  await card.locator("summary", { hasText: "hourly sending limit" }).click();
  const form = card.locator("form", { has: finance.getByLabel("Hourly limit") });
  await card.getByLabel("Hourly limit").fill("9");
  await form.getByLabel("Reason").fill(REASON);
  await form.getByRole("button", { name: "Request approval" }).click();
  await expect(finance.getByText(/approv/i).first()).toBeVisible();
  await expect
    .poll(
      async () =>
        (
          await one(
            "select count(*)::int c from approval_requests where kind = 'EXECUTION_LIMIT' and payload->>'pairId' = $1",
            [p.id],
          )
        ).c,
    )
    .toBe(1);
  await finance2.goto("/approvals");
  const ask = finance2.locator("article", { hasText: symbol }).first();
  await expect(ask).toContainText("Change the hourly sending limit");
  await ask.getByRole("button", { name: "Approve" }).click();
  await expect
    .poll(async () => (await one("select hourly_limit::text l from asset_networks where id = $1", [p.id])).l)
    .toBe("900000000");

  const id = await approved(400_000_000n);
  let signer: ChildProcess | undefined;
  try {
    let output = "";
    signer = spawn(process.execPath, ["scripts/app.ts", "signer"], {
      env: {
        ...process.env,
        APP_ENV: "development",
        DATABASE_URL_SIGNER: onTest("DATABASE_URL_SIGNER"),
        CUSTODY_PROVIDER: "SANDBOX",
        CUSTODY_SANDBOX_NODE: url,
      },
    });
    for (const s of [signer.stdout, signer.stderr]) s?.on("data", (b) => (output += b));
    await expect.poll(() => output, { timeout: 30_000 }).toContain("signer: active");
    await expect.poll(() => status(id), { timeout: 30_000 }).toBe("PROCESSING");
    await page.context().setExtraHTTPHeaders(ip());
    await page.goto("/login");
    await page.getByLabel("Email address").fill(email);
    await page.getByLabel("Password").fill(PASSWORD);
    await page.getByRole("button", { name: "Sign in" }).click();
    await page.getByLabel("6-digit code or recovery code").fill(new OTPAuth.TOTP({ secret }).generate());
    await page.getByRole("button", { name: "Sign in" }).click();
    await page.waitForURL("**/app");
    chain.mine(2);
    await expect.poll(() => status(id), { timeout: 30_000 }).toBe("BROADCAST");
    const sent = (await one("select txid from withdrawal_executions where withdrawal_id = $1", [id])).txid as string;
    await page.goto("/app/withdrawals");
    await expect(page.getByTestId("withdrawal")).toContainText(sent);
    await expect(page.getByTestId("withdrawal")).not.toContainText("$1");
    await page.screenshot({ path: info.outputPath("customer.png"), fullPage: true });
    await check(page);
    await observe();
    await completeWithdrawals(worker);
    expect(await status(id)).toBe("COMPLETED");
    await page.goto("/app/withdrawals");
    await expect(page.getByTestId("withdrawal")).toContainText("Completed");
    expect(chain.received(null)).toBe(601_000_000n);
    expect(output).not.toMatch(/postgres:|password/i);
  } finally {
    // On Windows a launcher's child would otherwise be left running.
    if (process.platform === "win32") spawnSync("taskkill", ["/pid", String(signer?.pid), "/t", "/f"]);
    else signer?.kill();
    server.close();
  }

  // The provider cannot be reached any more, and the outcome of the next one stays unknown.
  await expect
    .poll(
      async () =>
        (
          await one(
            "select count(*)::int c from pg_stat_activity where usename = 'cp_signer' and datname = 'crypto_test'",
          )
        ).c,
      { timeout: 20_000 },
    )
    .toBe(0);
  const stuck = await approved(100_000_000n);
  const signerDb = pool("SIGNER");
  let i: { id: string; key: string } | null;
  do i = (await signerDb.query("select withdrawal_claim() i")).rows[0].i;
  while (i && i.id !== stuck);
  await signerDb.query("select withdrawal_presubmit($1,'SANDBOX')", [i?.key]);
  await signerDb.end();
  const treasury = await adminPage(browser, "TREASURY");
  await treasury.goto(`/withdrawals/${stuck}`);
  const box = treasury.getByTestId("execution");
  await expect(box).toContainText(/submitting/i);
  await box.locator("summary", { hasText: "not sent" }).click();
  await treasury.screenshot({ path: info.outputPath("admin.png"), fullPage: true });
  await check(treasury);
  await box.getByLabel("Evidence from the provider").fill(REASON);
  await box.getByRole("button", { name: "Request approval" }).click();
  await expect
    .poll(
      async () =>
        (
          await one(
            "select count(*)::int c from approval_requests where kind = 'EXECUTION_NOT_SENT' and payload->>'executionKey' = $1",
            [i?.key],
          )
        ).c,
    )
    .toBe(1);
  const treasury2 = await adminPage(browser, "TREASURY");
  await treasury2.goto("/approvals");
  const decide = treasury2.locator("article", { hasText: email }).first();
  await expect(decide).toContainText("Record that a withdrawal was NOT sent");
  await decide.getByRole("button", { name: "Approve" }).click();
  await expect(treasury2.getByText("Wait 24 hours from its last change")).toBeVisible();
  expect(await status(stuck)).toBe("PROCESSING");

  for (const role of ["FINANCE", "WITHDRAWAL_APPROVER"]) {
    const other = await adminPage(browser, role);
    await other.goto(`/withdrawals/${stuck}`);
    await expect(other.getByTestId("execution")).toBeVisible();
    await expect(other.locator("summary", { hasText: "was not sent" })).toHaveCount(0);
  }
});
