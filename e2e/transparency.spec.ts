import { createHash, randomBytes, randomUUID } from "node:crypto";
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
/** A second administrator approving from the database; the approvals page is tested elsewhere. */
async function approve(requestId: string) {
  const { id } = await one("insert into admin_users(email,status) values ($1,'ACTIVE') returning id", [
    `${randomUUID()}@admin.invalid`,
  ]);
  await owner.query("insert into admin_user_roles values ($1,'SUPER_ADMIN')", [id]);
  const token = hashToken(randomUUID());
  await owner.query("insert into admin_sessions(admin_id,token_hash,ip,user_agent) values ($1,$2,'t','t')", [
    id,
    token,
  ]);
  await owner.query("select approval_vote($1,$2,true,'')", [token, requestId]);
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

test("a report is requested, shown only once its document matches, and can be checked by anyone", async ({
  page,
  browser,
}, info) => {
  test.setTimeout(180_000);
  const title = `Reserves ${randomBytes(3).toString("hex")}`;
  const sha = createHash("sha256").update(title).digest("hex");
  await page.goto("/transparency");
  await check(page);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Transparency");
  await expect(page.getByTestId("availability")).toBeVisible();

  const compliance = await adminPage(browser, "COMPLIANCE");
  await compliance.goto("/transparency");
  await check(compliance);
  await compliance.getByLabel("Kind").selectOption("PROOF_OF_RESERVES");
  await compliance.getByLabel("Title").fill(title);
  await compliance.getByLabel("Issued by").fill("Example Assurance LLP");
  await compliance.getByLabel("Period ending").fill("2026-10-31");
  await compliance.getByLabel("Summary").fill("Customer liabilities compared with assets held.");
  await compliance.getByLabel("Document address").fill(`https://reports.example.com/${randomUUID()}.pdf`);
  await compliance.getByLabel("SHA-256 fingerprint").fill(sha);
  await compliance.getByLabel("Reason").first().fill(REASON);
  await compliance.getByRole("button", { name: "Request approval" }).click();
  await expect(compliance.getByText("Requested. Someone else must approve it")).toBeVisible();
  const req = await one(
    "select id from approval_requests where kind = 'TRANSPARENCY_PUBLISH' and payload->>'title' = $1",
    [title],
  );
  await approve(req.id);
  await compliance.reload();
  const card = compliance.getByTestId("report").filter({ hasText: title });
  await expect(card.getByTestId("state")).toContainText("Not shown yet");
  await page.reload();
  await expect(page.getByText(title)).toHaveCount(0);

  // The worker downloaded it and the fingerprint matched.
  const { id } = await one("select id from transparency_reports where request_id = $1", [req.id]);
  await owner.query("select transparency_checked($1, true, '')", [id]);
  await page.reload();
  const shown = page.getByTestId("report").filter({ hasText: title });
  await expect(shown).toContainText("By Example Assurance LLP");
  await expect(shown).toContainText(sha);
  await expect(shown.getByRole("link", { name: "Open the document" })).toHaveAttribute("rel", "noopener noreferrer");
  await page.screenshot({ path: info.outputPath("transparency.png"), fullPage: true });
  await check(page);
  await compliance.reload();
  await expect(card.getByTestId("state")).toContainText("Shown");
  await check(compliance);

  await card.locator("summary", { hasText: "Take back" }).click();
  await card.getByLabel("Reason").fill(REASON);
  await card.getByRole("button", { name: "Take back" }).click();
  await expect(card.getByTestId("state")).toContainText("Taken back");
  await page.reload();
  await expect(page.getByText(title)).toHaveCount(0);

  const support = await adminPage(browser, "SUPPORT");
  for (const path of ["/transparency", "/loyalty"]) {
    await support.goto(path);
    await expect(support.getByRole("heading", { level: 1 }), path).toHaveText("Not allowed");
  }
});

test("membership levels are set by two people and shown without any promise of returns", async ({
  page,
  browser,
}, info) => {
  test.setTimeout(180_000);
  const admin = await adminPage(browser, "COMPLIANCE");
  await admin.goto("/loyalty");
  await check(admin);
  // A benefit that speaks of returns is refused when approved.
  await admin.getByLabel("Use this level").first().selectOption("yes");
  await admin.getByLabel("Other benefits").first().fill("Higher returns");
  await admin.getByLabel("Reason").fill(REASON);
  await admin.getByRole("button", { name: "Request approval" }).click();
  await expect(admin.getByText("Requested. Someone else must approve it")).toBeVisible();
  const bad = await one(
    "select id from approval_requests where kind = 'LOYALTY_LEVELS' and payload::text like '%Higher returns%' order by created_at desc limit 1",
  );
  await expect(approve(bad.id)).rejects.toThrow(/INVALID_INPUT/);

  // Levels as two people approved them: Bronze for every verified customer, Silver after one credited deposit.
  const levels = [
    { level: "BRONZE", minDays: 0, minDeposits: 0, prioritySupport: false, benefits: ["Learning resources"] },
    { level: "SILVER", minDays: 0, minDeposits: 1, prioritySupport: true, benefits: [] },
  ];
  const { id: requester } = await one("insert into admin_users(email,status) values ($1,'ACTIVE') returning id", [
    `${randomUUID()}@admin.invalid`,
  ]);
  await owner.query("insert into admin_user_roles values ($1,'COMPLIANCE')", [requester]);
  const token = hashToken(randomUUID());
  await owner.query("insert into admin_sessions(admin_id,token_hash,ip,user_agent) values ($1,$2,'t','t')", [
    requester,
    token,
  ]);
  const { v } = await one("select approval_request($1,'LOYALTY_LEVELS',$2,$3) v", [
    token,
    JSON.stringify({ levels }),
    REASON,
  ]);
  await approve(v);
  await admin.reload();
  await expect(admin.getByTestId("level")).toHaveCount(2);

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
  await page.goto("/app/membership");
  await expect(page.getByTestId("level")).toHaveText("No level yet");
  await expect(page.getByText("Verify your identity to start.")).toBeVisible();
  await expect(page.getByText("never change what an investment earns")).toBeVisible();
  const docs = (await one("select kyc_documents from jurisdictions where code = 'GB'")).kyc_documents;
  await owner.query(
    "insert into kyc_records(user_id,provider,provider_ref,status,result_version,documents,expires_at,decided_at) values ($1,'SANDBOX',$2,'APPROVED',1,$3,'2040-01-01',now())",
    [id, randomUUID(), docs],
  );
  await page.reload();
  await expect(page.getByTestId("level")).toHaveText("Bronze");
  await expect(page.getByTestId("next")).toContainText(
    "Silver needs 0 days as a verified customer and 1 credited deposit",
  );
  await expect(page.getByText("Priority support: your requests are answered first")).toBeVisible();
  await page.screenshot({ path: info.outputPath("membership.png"), fullPage: true });
  await check(page);
});
