import { randomBytes, randomUUID } from "node:crypto";
import AxeBuilder from "@axe-core/playwright";
import { type Browser, expect, type Page, test } from "@playwright/test";
import * as OTPAuth from "otpauth";
import pg from "pg";
import { encrypt, hashPassword, hashToken } from "../packages/auth/src/crypto.ts";

process.loadEnvFile(".env");
const onTest = (name: string) => {
  const url = new URL(process.env[name] ?? "");
  url.pathname = "/crypto_test";
  return url.toString();
};
const PASSWORD = "long staple battery horse";
const owner = new pg.Pool({ connectionString: onTest("DATABASE_URL_MIGRATE"), max: 3 });
const adminKey = Buffer.from(process.env.FIELD_ENCRYPTION_KEY_ADMIN ?? "", "hex");
const one = async (text: string, params: unknown[] = []) => (await owner.query(text, params)).rows[0];
const ip = () => ({ "x-forwarded-for": `10.${[...randomBytes(3)].join(".")}` });
const REASON = "Reason for this test";
test.use({ baseURL: "http://127.0.0.1:3100" });
let hash = "";
test.beforeAll(async () => {
  hash = await hashPassword(PASSWORD);
});

async function staffToken(role: string): Promise<Buffer> {
  const { id } = await one("insert into admin_users(email,status) values ($1,'ACTIVE') returning id", [
    `${randomUUID()}@admin.invalid`,
  ]);
  await owner.query("insert into admin_user_roles values ($1,$2)", [id, role]);
  const token = hashToken(randomUUID());
  await owner.query("insert into admin_sessions(admin_id,token_hash,ip,user_agent) values ($1,$2,'t','t')", [
    id,
    token,
  ]);
  return token;
}
/** Requested by one member of finance and approved by another, as the approvals page would. */
async function approved(kind: string, payload: object) {
  const { v } = await one("select approval_request($1,$2,$3,$4) v", [
    await staffToken("FINANCE"),
    kind,
    JSON.stringify(payload),
    REASON,
  ]);
  await owner.query("select approval_vote($1,$2,true,'')", [await staffToken("SUPER_ADMIN"), v]);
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
async function check(page: Page) {
  await expect(page).toHaveTitle(/./);
  const { violations } = await new AxeBuilder({ page })
    .withTags(["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"])
    .analyze();
  expect(violations.map((v) => `${v.id}: ${v.nodes[0]?.html}`)).toEqual([]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBe(
    0,
  );
}

test("a customer invites someone by link, sees the invitation, and finance can stop it", async ({
  page,
  browser,
}, info) => {
  test.setTimeout(180_000);
  // An asset to reward in, and an open programme.
  const symbol = `R${randomBytes(3).toString("hex").toUpperCase()}`;
  const a = await one("insert into assets(symbol,name,active) values ($1,'Test',true) returning id", [symbol]);
  const n = await one(
    "insert into networks(code,name,family,chain_id,is_test,active) values ($1,$2,'EVM',$3,true,true) returning id",
    [symbol, `Net ${symbol}`, randomBytes(4).readUInt32BE() + 1],
  );
  const pair = await one(
    "insert into asset_networks(asset_id,network_id,decimals,required_confirmations) values ($1,$2,8,1) returning id",
    [a.id, n.id],
  );
  await approved("REFERRAL_PROGRAMME", { active: false });

  // The referrer.
  const email = `${randomUUID()}@test.invalid`;
  const { id } = await one("insert into users(email,email_verified_at) values ($1,now()) returning id", [email]);
  await owner.query("insert into user_credentials(user_id,password_hash) values ($1,$2)", [id, hash]);
  await owner.query("insert into user_profiles values ($1,'Ada','Obi','1990-05-01','+442079460018','GB','UTC')", [id]);
  await page.context().setExtraHTTPHeaders(ip());
  await page.goto("/login");
  await page.getByLabel("Email address").fill(email);
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.waitForURL("**/app");
  await page.goto("/app/referrals");
  await expect(page.getByText("Referrals are not open at the moment.")).toBeVisible();
  await expect(page.getByTestId("code")).toHaveCount(0);
  await check(page);

  await approved("REFERRAL_PROGRAMME", {
    active: true,
    pairId: pair.id,
    reward: "1000000",
    minDeposit: "50000000",
    withinDays: 30,
    holdDays: 14,
    monthlyCap: 3,
  });
  await page.reload();
  await expect(page.getByText(`you receive 0.01 ${symbol}, 14 days later`)).toBeVisible();
  const code = (await page.getByTestId("code").textContent()) ?? "";
  expect(code).toMatch(/^[A-HJ-NP-Z2-9]{8}$/);
  await expect(page.getByTestId("link")).toHaveText(`http://127.0.0.1:3100/r/${code}`);
  await page.screenshot({ path: info.outputPath("referrals.png"), fullPage: true });
  await check(page);

  // Someone follows the link and registers.
  const visitor = await browser.newContext({ baseURL: "http://127.0.0.1:3100", extraHTTPHeaders: ip() });
  const v = await visitor.newPage();
  await v.goto(`/r/${code.toLowerCase()}`);
  await v.waitForURL("**/register");
  const invited = `${randomUUID()}@test.invalid`;
  await v.getByLabel("Country of residence").selectOption({ label: "United Kingdom" });
  await v.getByRole("button", { name: "Continue" }).click();
  await v.getByLabel("First name").fill("Grace");
  await v.getByLabel("Last name").fill("Hopper");
  await v.getByLabel("Date of birth").fill("1985-12-09");
  await v.getByLabel("Phone number").fill("+442079460999");
  await v.getByLabel("Email address").fill(invited);
  await v.getByLabel("Password").fill(PASSWORD);
  for (const box of await v.getByRole("checkbox").all()) await box.check();
  await v.getByRole("button", { name: "Create account" }).click();
  await expect(v.getByText("Check your email")).toBeVisible();
  expect((await visitor.cookies()).filter((c) => c.name.endsWith("referral"))).toEqual([]);
  await visitor.close();
  const link = await one(
    "select f.referrer_id from referrals f join users u on u.id = f.referred_id where u.email = $1",
    [invited],
  );
  expect(link.referrer_id).toBe(id);

  // A link with a code that is not one does nothing, and registration still opens.
  const stranger = await browser.newContext({ baseURL: "http://127.0.0.1:3100", extraHTTPHeaders: ip() });
  const r = await stranger.request.get("/r/NOT-A-CODE", { maxRedirects: 0 });
  expect([r.status(), r.headers().location, r.headers()["set-cookie"] ?? ""]).toEqual([303, "/register", ""]);
  await stranger.close();

  await page.reload();
  const row = page.getByTestId("referral");
  await expect(row).toHaveCount(1);
  await expect(row).toContainText("Waiting for identity verification and deposits.");
  await expect(page.getByText(invited)).toHaveCount(0);

  // Finance sees both customers, and stops it.
  const finance = await adminPage(browser, "FINANCE");
  await finance.goto("/referrals");
  await check(finance);
  const item = finance.getByTestId("referral").filter({ hasText: invited });
  await expect(item).toContainText(`${email} invited ${invited}`);
  await item.locator("summary", { hasText: "Stop this referral" }).click();
  await item.getByLabel("Note").fill(REASON);
  await item.getByRole("button", { name: "Reject" }).click();
  await expect(item).toContainText("Rejected (stopped by staff)");
  await page.reload();
  await expect(row).toContainText("Not eligible. Stopped after a review.");

  const support = await adminPage(browser, "SUPPORT");
  await support.goto("/referrals");
  await expect(support.getByRole("heading", { level: 1 })).toHaveText("Not allowed");
  await approved("REFERRAL_PROGRAMME", { active: false });
});
