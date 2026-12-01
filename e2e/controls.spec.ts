import { randomBytes, randomUUID } from "node:crypto";
import AxeBuilder from "@axe-core/playwright";
import { type Browser, expect, type Page, test } from "@playwright/test";
import * as OTPAuth from "otpauth";
import pg from "pg";
import { encrypt, hashPassword } from "../packages/auth/src/crypto.ts";
import { observed } from "../packages/db/test/support.ts";
import { toChecksum } from "../packages/wallet/src/address.ts";
import { sandboxScreener, screenWithdrawals } from "../packages/withdrawals/src/index.ts";

process.loadEnvFile(".env");
const onTest = (name: string) => {
  const url = new URL(process.env[name] ?? "");
  url.pathname = "/crypto_test";
  return url.toString();
};
const PASSWORD = "long staple battery horse";
const REASON = "Checked for this browser test";
const owner = new pg.Pool({ connectionString: onTest("DATABASE_URL_MIGRATE"), max: 3 });
const worker = new pg.Pool({ connectionString: onTest("DATABASE_URL_WORKER"), max: 2 });
const adminKey = Buffer.from(process.env.FIELD_ENCRYPTION_KEY_ADMIN ?? "", "hex");
const webKey = Buffer.from(process.env.FIELD_ENCRYPTION_KEY_WEB ?? "", "hex");
const one = async (text: string, params: unknown[] = []) => (await owner.query(text, params)).rows[0];
const ip = () => ({ "x-forwarded-for": `10.${[...randomBytes(3)].join(".")}` });
const evm = () => toChecksum(`0x${randomBytes(20).toString("hex")}`);
let hash = "";
test.use({ baseURL: "http://127.0.0.1:3100" });
test.beforeAll(async () => {
  hash = await hashPassword(PASSWORD);
});

interface Customer {
  id: string;
  email: string;
  code: () => Promise<string>;
}
async function setup(): Promise<{ c: Customer; pair: string; network: string; symbol: string; name: string }> {
  const symbol = `W${randomBytes(3).toString("hex").toUpperCase()}`;
  const name = `Net ${symbol}`;
  const a = await one("insert into assets(symbol,name,active) values ($1,'Test',true) returning id", [symbol]);
  const n = await one(
    "insert into networks(code,name,family,chain_id,is_test,active) values ($1,$2,'EVM',$3,true,true) returning id",
    [symbol, name, randomBytes(4).readUInt32BE() + 1],
  );
  const p = await one(
    "insert into asset_networks(asset_id,network_id,decimals,required_confirmations,withdrawals_enabled,min_withdrawal,withdrawal_fee,high_value) values ($1,$2,8,1,true,10000000,1000000,500000000) returning id",
    [a.id, n.id],
  );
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
  const d = await one(
    "insert into deposit_addresses(user_id,asset_network_id,address) values ($1,$2,$3) returning id",
    [u.id, p.id, evm()],
  );
  const e = await one(
    "insert into chain_events(deposit_address_id,asset_network_id,network_id,txid,output_index,amount,confirmations) values ($1,$2,$3,$4,0,1000000000,9) returning id",
    [d.id, p.id, n.id, randomBytes(32).toString("hex")],
  );
  await observed(owner, e.id);
  await owner.query("select ledger_credit_deposit($1)", [e.id]);
  await owner.query(
    "insert into reconciliation_runs(asset_network_id,custody,ledger,liabilities,uncredited,status) values ($1,1,1,1,0,'OK')",
    [p.id],
  );
  const code = async () => {
    await owner.query("update user_credentials set totp_last_step = 0 where user_id = $1", [u.id]); // a code works once; let tests reuse it
    return new OTPAuth.TOTP({ secret }).generate();
  };
  return { c: { id: u.id, email, code }, pair: p.id, network: n.id, symbol, name };
}
const saved = async (c: Customer, network: string, address = evm()) =>
  (await one(
    "insert into withdrawal_addresses(user_id,network_id,address,address_key,label,created_at,usable_at) values ($1,$2,$3,$4,'My wallet',now() - interval '9 days',now() - interval '8 days') returning id, address",
    [c.id, network, address, address.toLowerCase()],
  )) as { id: string; address: string };
async function signIn(page: Page, c: Customer) {
  await page.context().setExtraHTTPHeaders(ip());
  await page.goto("/login");
  await page.getByLabel("Email address").fill(c.email);
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.getByLabel("6-digit code or recovery code").fill(await c.code());
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.waitForURL("**/app");
}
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
async function request(page: Page, s: Awaited<ReturnType<typeof setup>>, amount: string) {
  await page.goto("/app/withdrawals");
  await page.getByRole("link", { name: `Withdraw ${s.symbol}` }).click();
  await page.getByLabel(`Amount (${s.symbol})`).fill(amount);
  await page.getByRole("button", { name: "Review withdrawal" }).click();
  await expect(page.getByRole("heading", { name: "Check your withdrawal" })).toBeVisible();
  await page.getByLabel("Your password").fill(PASSWORD);
  await page.getByLabel("Two-factor code").fill(await s.c.code());
  await page.getByRole("button", { name: "Request withdrawal" }).click();
  await page.waitForURL("**/app/withdrawals?requested=yes");
  return (await one("select id from withdrawals where user_id = $1 order by created_at desc limit 1", [s.c.id]))
    .id as string;
}
const screen = () => screenWithdrawals(worker, sandboxScreener("development"));
const open = (page: Page, title: string) => page.locator("summary", { hasText: title }).first().click();
const available = async (s: Awaited<ReturnType<typeof setup>>) =>
  (
    await one(
      "select balance::text b from ledger_accounts where user_id = $1 and asset_network_id = $2 and kind = 'CUSTOMER_AVAILABLE'",
      [s.c.id, s.pair],
    )
  ).b;

test.beforeEach(async () => {
  // Between tests only: ends every pause without its approvals, so one test cannot block another.
  const c = new pg.Client({ connectionString: onTest("DATABASE_URL_SUPERUSER") });
  await c.connect();
  await c.query("set session_replication_role = replica");
  await c.query("delete from withdrawal_pauses");
  await c.end();
});
test.afterAll(async () => {
  const c = new pg.Client({ connectionString: onTest("DATABASE_URL_SUPERUSER") });
  await c.connect();
  await c.query("set session_replication_role = replica");
  await c.query("delete from withdrawal_pauses");
  await c.end();
});

async function pause(admin: Page, title: string, scope: string, message: string) {
  await open(admin, title);
  await admin.locator(`#m-${scope}`).fill(message);
  await admin.locator(`#r-${scope}`).fill("Internal reason, not for customers");
  await admin
    .locator("form", { has: admin.locator(`#r-${scope}`) })
    .getByRole("button")
    .click();
}

test("emergency stop: immediate, visible to customers, and lifted only by two people", async ({ page, browser }) => {
  test.setTimeout(240_000);
  const s = await setup();
  await saved(s.c, s.network);
  await signIn(page, s.c);
  const id = await request(page, s, "2");
  await screen();
  const approver = await adminPage(browser, "WITHDRAWAL_APPROVER");
  await approver.goto(`/withdrawals/${id}`);
  await approver.getByRole("button", { name: "Start review" }).click();
  const root = await adminPage(browser, "SUPER_ADMIN");
  await root.goto("/controls");
  await expect(root.getByTestId("state")).toHaveText("Withdrawals are enabled.");
  await pause(root, "Emergency stop", "EMERGENCY", "Withdrawals are stopped while we check a concern.");
  await expect(root.getByTestId("state")).toHaveText("EMERGENCY STOP. All withdrawals are stopped.");
  await expect(root.locator("summary", { hasText: "Emergency stop" })).toHaveCount(0);

  await approver.reload();
  await expect(approver.getByTestId("facts")).toContainText("Pending review");
  await expect(approver.getByTestId("facts")).toContainText("No: Paused");
  await approver.getByRole("button", { name: "Start review" }).click();
  await open(approver, "Approve");
  await approver.getByLabel("What you checked").fill(REASON);
  await approver.getByRole("button", { name: "Approve withdrawal" }).click();
  await expect(approver.getByText("Withdrawals are paused. See the Control center.")).toBeVisible();

  for (const path of ["/app", "/app/withdrawals"]) {
    await page.goto(path);
    await expect(page.getByTestId("notices")).toContainText(
      "Withdrawals are stopped while we check a concern. Review due by",
    );
    expect(await page.content()).not.toContain("Internal reason");
  }
  await expect(page.getByRole("link", { name: `Withdraw ${s.symbol}` })).toHaveCount(0);
  await page.goto(`/app/withdrawals/${s.pair}?amount=1`);
  await expect(page.getByText("Withdrawals are paused. Your balance is safe.")).toBeVisible();
  await page.goto("/app/withdrawals");
  await page.getByRole("button", { name: "Cancel withdrawal" }).click();
  await expect(page.getByTestId("withdrawal")).toContainText("Cancelled by you");
  expect(await available(s)).toBe("1000000000");

  await open(root, "Request to resume");
  await root.getByLabel("What was resolved").fill(REASON);
  await root.getByRole("button", { name: "Request approval" }).click();
  await expect(root.getByText("Someone else must approve it")).toBeVisible();
  await root.goto("/approvals");
  await expect(root.getByTestId("approval").first().getByRole("button", { name: "Approve" })).toHaveCount(0);
  const root2 = await adminPage(browser, "SUPER_ADMIN");
  await root2.goto("/approvals");
  const card = root2.getByTestId("approval").filter({ hasText: "Resume ALL withdrawals" }).first();
  await expect(card).toContainText("Resume ALL withdrawals");
  await expect(card).toContainText("Paused because: Internal reason, not for customers");
  await card.getByRole("button", { name: "Approve" }).click();
  await expect(card).toContainText("Executed");
  await root.goto("/controls");
  await expect(root.getByTestId("state")).toHaveText("Withdrawals are enabled.");
  await page.goto("/app/withdrawals");
  await expect(page.getByTestId("notices")).toHaveCount(0);
  await expect(page.getByRole("link", { name: `Withdraw ${s.symbol}` })).toBeVisible();
  for (const p of [approver, root, root2]) await p.context().close();
});

test("an asset, a network and one customer can be paused without stopping the rest", async ({ page, browser }) => {
  test.setTimeout(180_000);
  const [s, other] = [await setup(), await setup()];
  const admin = await adminPage(browser, "COMPLIANCE");
  await admin.goto("/controls");
  await expect(admin.locator("summary", { hasText: "Emergency stop" })).toHaveCount(0);
  await expect(admin.locator("summary", { hasText: "Disable all withdrawals" })).toHaveCount(0);
  await open(admin, "Pause an asset");
  await admin.locator("#t-ASSET").selectOption({ label: s.symbol });
  await admin.locator("#r-ASSET").fill("Internal reason, not for customers");
  await admin.getByRole("button", { name: "Pause asset" }).click();
  await expect(admin.getByTestId("pause")).toContainText(`Asset: ${s.symbol}`);
  await expect(admin.getByTestId("state")).toHaveText("Withdrawals are enabled, with the exceptions below.");
  await signIn(page, s.c);
  await page.goto("/app/withdrawals");
  await expect(page.getByTestId("notices")).toContainText(`${s.symbol}: `);
  await page.context().clearCookies();
  await signIn(page, other.c);
  await page.goto("/app/withdrawals");
  await expect(page.getByTestId("notices")).toHaveCount(0);
  await expect(page.getByRole("link", { name: `Withdraw ${other.symbol}` })).toBeVisible();
  await admin.goto(`/users/${other.c.id}`);
  await pause(admin, "Pause this customer's withdrawals", "USER", "We are completing a check on your account.");
  await expect(admin.getByText("Withdrawals are paused. Customers with open requests were emailed.")).toBeVisible();
  await page.reload();
  await expect(page.getByTestId("notices")).toContainText("We are completing a check on your account.");
  await expect(page.getByRole("link", { name: `Withdraw ${other.symbol}` })).toHaveCount(0);
  await admin.goto("/controls");
  await expect(admin.getByTestId("pause").filter({ hasText: other.c.email })).toContainText("Customer:");
  await expect(admin.locator("summary", { hasText: "Change the review date" })).toHaveCount(0); // own pauses
  await admin.context().close();
});

test("a pause needs its reason, and everyone else can only look", async ({ browser }) => {
  const root = await adminPage(browser, "SUPER_ADMIN");
  await root.goto("/controls");
  await open(root, "Disable all withdrawals");
  await root.locator("#r-GLOBAL").fill("short");
  await root.getByRole("button", { name: "Disable all withdrawals" }).click();
  await expect(root.getByText("Check every field.")).toBeVisible();
  await expect(root.getByTestId("state")).toHaveText("Withdrawals are enabled.");
  await root.locator("#r-GLOBAL").fill("Planned maintenance of custody");
  await root.getByRole("button", { name: "Disable all withdrawals" }).click();
  await expect(root.getByTestId("state")).toHaveText("All withdrawals are disabled.");
  for (const role of ["WITHDRAWAL_APPROVER", "TREASURY", "SUPPORT"]) {
    const p = await adminPage(browser, role);
    await p.goto("/controls");
    await expect(p.getByTestId("state")).toHaveText("All withdrawals are disabled.");
    await expect(p.locator("main form")).toHaveCount(0);
    await p.context().close();
  }
  await root.context().close();
});

for (const colorScheme of ["light", "dark"] as const) {
  test(`control center and notices are accessible and fit the screen: ${colorScheme}`, async ({
    page,
    browser,
  }, info) => {
    test.setTimeout(180_000);
    const s = await setup();
    await signIn(page, s.c);
    const root = await person_();
    for (const [scope, target] of [
      ["EMERGENCY", ""],
      ["PAIR", s.pair],
    ] as const) {
      await owner.query(
        "insert into withdrawal_pauses(scope,target,category,customer_message,reason,review_at,started_by) values ($1,$2,'SECURITY','Paused while we check something.','Internal reason text',now() - interval '1 day',$3)",
        [scope, target, root],
      );
    }
    const check = async (p: Page, path: string, name: string) => {
      await p.emulateMedia({ colorScheme });
      await p.goto(path);
      await p.evaluate(() => {
        for (const d of document.querySelectorAll("details")) d.open = true;
      });
      expect(
        await p.evaluate(() => document.documentElement.scrollWidth - window.innerWidth),
        name,
      ).toBeLessThanOrEqual(0);
      const { violations } = await new AxeBuilder({ page: p })
        .withTags(["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"])
        .analyze();
      expect(
        violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.html.slice(0, 140)).join(" | ")}`),
        name,
      ).toEqual([]);
      if (process.env.SHOTS)
        await p.screenshot({
          path: `${process.env.SHOTS}/p8-${info.project.name}-${colorScheme}-${name}.png`,
          fullPage: true,
        });
    };
    await check(page, "/app", "notices");
    await check(page, "/app/withdrawals", "paused");
    const admin = await adminPage(browser, "SUPER_ADMIN");
    await check(admin, "/controls", "controls");
    await check(admin, `/users/${s.c.id}`, "user");
    await admin.context().close();
  });
}

async function person_(): Promise<string> {
  return (
    await one("insert into admin_users(email,status) values ($1,'ACTIVE') returning id", [`${randomUUID()}@a.invalid`])
  ).id;
}
