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

test("request, two approvals, freeze, return to review, and approval again", async ({ page, browser }) => {
  test.setTimeout(240_000);
  const s = await setup();
  const a = await saved(s.c, s.network);
  await signIn(page, s.c);
  await page.goto("/app/withdrawals");
  await page.getByRole("link", { name: `Withdraw ${s.symbol}` }).click();
  for (const [bad, message] of [
    ["0.123456789", "plain number"],
    ["11", "more than your available balance"],
    ["0.05", "less than the minimum"],
    ["-1", "plain number"],
  ] as const) {
    await page.getByLabel(`Amount (${s.symbol})`).fill(bad);
    await page.getByRole("button", { name: "Review withdrawal" }).click();
    await expect(page.getByText(message)).toBeVisible();
  }
  await page.getByLabel(`Amount (${s.symbol})`).fill("6");
  await page.getByRole("button", { name: "Review withdrawal" }).click();
  const review = page.getByTestId("review");
  await expect(review).toContainText(a.address);
  await expect(review).toContainText(`Fee0.01 ${s.symbol}`);
  await expect(review).toContainText(`You receive5.99 ${s.symbol}`);
  await page.getByLabel("Your password").fill("not the password");
  await page.getByLabel("Two-factor code").fill(await s.c.code());
  await page.getByRole("button", { name: "Request withdrawal" }).click();
  await expect(page.getByText("email address or password is not right")).toBeVisible();
  await page.getByLabel("Your password").fill(PASSWORD);
  await page.getByLabel("Two-factor code").fill("000000");
  await page.getByRole("button", { name: "Request withdrawal" }).click();
  await expect(page.getByText("That code is not right")).toBeVisible();
  expect(await available(s)).toBe("1000000000");
  await page.getByLabel("Your password").fill(PASSWORD);
  await page.getByLabel("Two-factor code").fill(await s.c.code());
  await page.getByRole("button", { name: "Request withdrawal" }).click();
  await page.waitForURL("**/app/withdrawals?requested=yes");
  await expect(page.getByTestId("withdrawal")).toContainText("Requested: being checked");
  expect(await available(s)).toBe("400000000");
  await screen();

  const first = await adminPage(browser, "WITHDRAWAL_APPROVER");
  await first.goto(`/withdrawals?text=${encodeURIComponent(s.c.email)}&minimum=5.5&asset=${s.symbol}`);
  await first
    .getByRole("row", { name: new RegExp(s.c.email) })
    .getByRole("link")
    .click();
  await expect(first.getByTestId("facts")).toContainText(a.address);
  await expect(first.getByTestId("facts")).toContainText("First withdrawal");
  await expect(first.locator("summary", { hasText: "Approve" })).toHaveCount(0);
  await first.getByRole("button", { name: "Start review" }).click();
  await open(first, "Approve");
  await expect(first.getByText(`You approve exactly 5.99 ${s.symbol} to ${a.address} on ${s.name}.`)).toBeVisible();
  await first.getByLabel("What you checked").fill(REASON);
  await first.getByRole("button", { name: "Approve withdrawal" }).click();
  await expect(first.getByTestId("facts")).toContainText("1 of 2");
  await expect(first.locator("summary", { hasText: "Approve" })).toHaveCount(0);

  const compliance = await adminPage(browser, "COMPLIANCE");
  await compliance.goto(first.url());
  await expect(compliance.getByRole("button", { name: "Approve withdrawal" })).toHaveCount(0);
  await open(compliance, "Freeze");
  await compliance.getByLabel("Message to the customer").fill("We are checking this request.");
  await compliance.getByLabel("Internal note").fill("Internal detail only");
  await compliance.getByRole("button", { name: "Freeze withdrawal" }).click();
  await expect(compliance.getByText("Frozen. Review by")).toBeVisible();
  await page.goto("/app/withdrawals");
  await expect(page.getByTestId("withdrawal")).toContainText("On hold. The amount stays reserved for you");
  await expect(page.getByTestId("withdrawal")).toContainText("We are checking this request. Review due by");
  expect(await page.content()).not.toContain("Internal detail only");
  await expect(page.getByRole("button", { name: "Cancel withdrawal" })).toHaveCount(0);
  await open(compliance, "Return to review");
  await compliance.getByLabel("Outcome").fill(REASON);
  await compliance.getByRole("button", { name: "Return to review" }).click();
  await expect(compliance.getByText("Someone else must approve this.")).toBeVisible();

  const second = await adminPage(browser, "WITHDRAWAL_APPROVER");
  await second.goto(first.url());
  await open(second, "Return to review");
  await second.getByLabel("Outcome").fill(REASON);
  await second.getByRole("button", { name: "Return to review" }).click();
  await second.getByRole("button", { name: "Start review" }).click();
  await expect(second.getByTestId("facts")).toContainText("0 of 2");
  for (const p of [second, first]) {
    await p.reload();
    await open(p, "Approve");
    await p.getByLabel("What you checked").fill(REASON);
    await p.getByRole("button", { name: "Approve withdrawal" }).click();
    await expect(p.locator("summary", { hasText: "Approve" })).toHaveCount(0);
  }
  await expect(first.getByTestId("facts")).toContainText("Approved");
  await page.reload();
  await expect(page.getByTestId("withdrawal")).toContainText("Approved: waiting to be sent");
  expect(await available(s)).toBe("400000000");
  for (const p of [first, second, compliance]) await p.context().close();
});

test("rejection and cancellation return the full amount", async ({ page, browser }) => {
  test.setTimeout(150_000);
  const s = await setup();
  await saved(s.c, s.network);
  await signIn(page, s.c);
  await request(page, s, "2");
  await page.getByRole("button", { name: "Cancel withdrawal" }).click();
  await expect(page.getByTestId("withdrawal")).toContainText("Cancelled by you");
  expect(await available(s)).toBe("1000000000");
  const id = await request(page, s, "3");
  await screen();
  const admin = await adminPage(browser, "WITHDRAWAL_APPROVER");
  await admin.goto(`/withdrawals/${id}`);
  await admin.getByRole("button", { name: "Start review" }).click();
  await open(admin, "Reject");
  await admin.locator("#reject-message").fill("We could not approve this request.");
  await admin.locator("#reject-note").fill("Internal detail only");
  await admin.getByRole("button", { name: "Reject withdrawal" }).click();
  await expect(admin.getByTestId("facts")).toContainText("Rejected");
  await page.goto("/app/withdrawals");
  await expect(page.getByTestId("withdrawal").first()).toContainText(
    "Not approved. The amount was returned to your balance",
  );
  await expect(page.getByTestId("withdrawal").first()).toContainText("We could not approve this request.");
  expect(await page.content()).not.toContain("Internal detail only");
  expect(await available(s)).toBe("1000000000");
  await admin.context().close();
});

test("a new address is checked, waits 24 hours, and can be removed", async ({ page }) => {
  const s = await setup();
  await signIn(page, s.c);
  await page.goto(`/app/withdrawals/${s.pair}`);
  await expect(page.getByText(`You have no saved address on ${s.name}`)).toBeVisible();
  await page.goto("/app/withdrawals");
  await open(page, "Add an address");
  const good = evm();
  const add = async (address: string) => {
    await page.getByLabel("Network").selectOption({ label: s.name });
    await page.getByLabel("Wallet address").fill(address);
    await page.getByLabel("Name for this address").fill("My wallet");
    await page.getByLabel("Your password").fill(PASSWORD);
    await page.getByLabel("Two-factor code").fill(await s.c.code());
    await page.getByRole("button", { name: "Save address" }).click();
  };
  await add(good.toLowerCase());
  await expect(page.getByText("That is not a valid address on this network.")).toBeVisible();
  await add((await one("select address from deposit_addresses where user_id = $1", [s.c.id])).address);
  await expect(page.getByText("That is one of our own deposit addresses.")).toBeVisible();
  await add(good);
  await expect(page.getByTestId("address")).toContainText("Can be used from");
  await page.goto(`/app/withdrawals/${s.pair}`);
  await expect(page.getByText(`You have no saved address on ${s.name}`)).toBeVisible();
  await page.goto("/app/withdrawals");
  await page.getByRole("button", { name: "Remove" }).click();
  await expect(page.getByTestId("address")).toHaveCount(0);
});

test("tells the customer why they cannot withdraw", async ({ page }) => {
  const s = await setup();
  await saved(s.c, s.network);
  await signIn(page, s.c);
  for (const [make, text] of [
    [
      "insert into user_security_holds values ($1, now() + interval '1 hour', 'Password changed')",
      "paused for 24 hours after a security change",
    ],
    ["update kyc_records set expires_at = now() where user_id = $1", "paused for 24 hours after a security change"],
  ] as const) {
    await owner.query(make, [s.c.id]);
    for (const path of ["/app/withdrawals", `/app/withdrawals/${s.pair}?amount=1`]) {
      await page.goto(path);
      await expect(page.getByText(text).first()).toBeVisible();
      await expect(page.getByRole("button", { name: "Request withdrawal" })).toHaveCount(0);
    }
  }
});

test("a customer cannot see or use another customer's addresses and withdrawals", async ({ page }) => {
  const [mine, theirs] = [await setup(), await setup()];
  const a = await saved(theirs.c, theirs.network);
  await saved(mine.c, mine.network);
  await signIn(page, mine.c);
  for (const path of ["/app/withdrawals", `/app/withdrawals/${mine.pair}?to=${a.id}&amount=1`]) {
    await page.goto(path);
    expect(await page.content()).not.toContain(a.address);
  }
  await expect(page.getByRole("heading", { name: "Check your withdrawal" })).toHaveCount(0);
  await page.goto(`/app/withdrawals/${theirs.pair}`);
  await expect(page.getByRole("heading", { name: "Page not found" })).toBeVisible();
  // Even with the hidden field altered on the review page.
  await page.goto("/app/withdrawals");
  await page.getByRole("link", { name: `Withdraw ${mine.symbol}` }).click();
  await page.getByLabel(`Amount (${mine.symbol})`).fill("1");
  await page.getByRole("button", { name: "Review withdrawal" }).click();
  await page.locator("input[name=address]").evaluate((e, id) => e.setAttribute("value", id), a.id);
  await page.getByLabel("Your password").fill(PASSWORD);
  await page.getByLabel("Two-factor code").fill(await mine.c.code());
  await page.getByRole("button", { name: "Request withdrawal" }).click();
  await expect(page.getByText("That address is no longer saved.")).toBeVisible();
  expect(await available(mine)).toBe("1000000000");
});

for (const colorScheme of ["light", "dark"] as const) {
  test(`withdrawal pages are accessible and fit the screen: ${colorScheme}`, async ({ page, browser }, info) => {
    test.setTimeout(180_000);
    const s = await setup();
    const a = await saved(s.c, s.network);
    await signIn(page, s.c);
    const id = await request(page, s, "6");
    await screen();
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
          path: `${process.env.SHOTS}/p7-${info.project.name}-${colorScheme}-${name}.png`,
          fullPage: true,
        });
    };
    await check(page, "/app/withdrawals", "list");
    await check(page, `/app/withdrawals/${s.pair}`, "form");
    await check(page, `/app/withdrawals/${s.pair}?to=${a.id}&amount=1`, "review");
    const admin = await adminPage(browser, "WITHDRAWAL_APPROVER");
    await check(admin, "/withdrawals", "admin-list");
    await check(admin, `/withdrawals/${id}`, "admin-one");
    await admin.context().close();
  });
}
