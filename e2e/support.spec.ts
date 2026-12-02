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

async function customer() {
  const email = `${randomUUID()}@test.invalid`;
  const { id } = await one("insert into users(email,email_verified_at) values ($1,now()) returning id", [email]);
  await owner.query("insert into user_credentials(user_id,password_hash) values ($1,$2)", [id, hash]);
  await owner.query("insert into user_profiles values ($1,'Ada','Obi','1990-05-01','+442079460018','GB','UTC')", [id]);
  return { id, email };
}
async function signIn(page: Page, c: { email: string }) {
  await page.context().setExtraHTTPHeaders(ip());
  await page.goto("/login");
  await page.getByLabel("Email address").fill(c.email);
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.waitForURL("**/app");
}
async function adminPage(browser: Browser, role: string): Promise<{ page: Page; id: string; email: string }> {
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
  return { page, id, email };
}
/** A second administrator who approves from the database, as the approvals page itself is tested elsewhere. */
async function approve(requestId: string) {
  const { id } = await one("insert into admin_users(email,status) values ($1,'ACTIVE') returning id", [
    `${randomUUID()}@admin.invalid`,
  ]);
  await owner.query("insert into admin_user_roles values ($1,'COMPLIANCE')", [id]);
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

test("a customer asks, support answers with a note only staff see, and nobody else can read it", async ({
  page,
  browser,
}, info) => {
  test.setTimeout(180_000);
  const [c, other] = [await customer(), await customer()];
  const subject = `Deposit question ${randomBytes(3).toString("hex")}`;
  await signIn(page, c);
  await page.goto("/app/support");
  await check(page);
  await expect(page.getByText("We will never ask for your password")).toBeVisible();
  await expect(page.getByRole("link", { name: "Chat with us" })).toHaveCount(0); // no chat provider configured
  await page.getByLabel("Topic").selectOption("DEPOSIT");
  await page.getByLabel("Message").fill("Where is my deposit?");
  await page.getByLabel("Subject").fill(subject);
  await page.getByRole("button", { name: "Send request" }).click();
  await page.waitForURL(/\/app\/support\/[0-9a-f-]{36}$/);
  const url = page.url();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(subject);
  await expect(page.getByTestId("status")).toHaveText("Waiting for support");
  await page.screenshot({ path: info.outputPath("customer-request.png"), fullPage: true });
  await check(page);

  const { page: desk, email: staff } = await adminPage(browser, "SUPPORT");
  await desk.goto(`/support?q=${encodeURIComponent(subject)}`);
  await check(desk);
  await desk.getByRole("link", { name: subject }).click();
  await desk.waitForURL(/\/support\/[0-9a-f-]{36}$/);
  await expect(desk.getByRole("heading", { level: 1 })).toContainText(subject);
  await expect(desk.getByText(c.email)).toBeVisible();
  await desk.getByRole("button", { name: "Assign to me" }).click();
  await expect(desk.getByRole("button", { name: "Assign to me" })).toHaveCount(0);
  await desk.getByLabel("Who sees it").selectOption("yes");
  await desk.getByLabel("Message").fill("Internal: the deposit is still unconfirmed on chain.");
  await desk.getByRole("button", { name: "Send" }).click();
  await expect(desk.getByText("Note saved")).toBeVisible();
  await desk.getByLabel("Who sees it").selectOption("no");
  await desk.getByLabel("Message").fill("It needs one more confirmation, then it is credited.");
  await desk.getByRole("button", { name: "Send" }).click();
  await expect(desk.getByText("Sent. The customer was emailed")).toBeVisible();
  await desk.reload();
  await expect(desk.getByTestId("status")).toHaveText("Waiting for the customer");
  await expect(desk.getByTestId("message")).toHaveCount(3);
  await desk.screenshot({ path: info.outputPath("admin-request.png"), fullPage: true });
  await check(desk);

  await page.reload();
  await expect(page.getByTestId("status")).toHaveText("Answered");
  await expect(page.getByText("It needs one more confirmation")).toBeVisible();
  await expect(page.getByText("Internal:")).toHaveCount(0);
  await expect(page.getByText(staff)).toHaveCount(0);
  const mail = await one("select body from email_outbox where recipient = $1 and subject = $2", [
    c.email,
    "Support replied to your request",
  ]);
  expect(mail.body).not.toContain("one more confirmation");
  await page.getByLabel("Message").fill("Thank you, it has arrived.");
  await page.getByRole("button", { name: "Send reply" }).click();
  await expect(page.getByText("Your reply is sent.")).toBeVisible();
  await page.getByRole("button", { name: "Close request" }).click();
  await expect(page.getByRole("button", { name: "Close request" })).toHaveCount(0);
  await page.reload();
  await expect(page.getByTestId("status")).toHaveText("Closed");
  await expect(page.getByText("Replying opens it again.")).toBeVisible();

  // Another customer, a stranger, and a role without support access.
  const intruder = await browser.newPage({ baseURL: "http://127.0.0.1:3100" });
  await signIn(intruder, other);
  await intruder.goto(url);
  await expect(intruder.getByRole("heading", { name: "Page not found" })).toBeVisible();
  await expect(intruder.getByText(subject)).toHaveCount(0);
  await intruder.goto("/app/support");
  await expect(intruder.getByText("You have no requests.")).toBeVisible();
  await intruder.close();
  const stranger = await browser.newContext({ baseURL: "http://127.0.0.1:3100", extraHTTPHeaders: ip() });
  const r = await stranger.request.get(new URL(url).pathname, { maxRedirects: 0 });
  expect([r.status(), r.headers().location]).toEqual([307, "/login"]);
  await stranger.close();
  const { page: finance } = await adminPage(browser, "FINANCE");
  await finance.goto(new URL(desk.url()).pathname);
  await expect(finance.getByRole("heading", { level: 1 })).toHaveText("Not allowed");
});

test("support must confirm 2FA before writing to a customer, but not for an internal note", async ({ browser }) => {
  const c = await customer();
  const { id } = await one(
    "insert into support_tickets(user_id,category,subject) values ($1,'SECURITY','Locked out of my account') returning id",
    [c.id],
  );
  await owner.query("insert into support_messages(ticket_id,body) values ($1,'Help please')", [id]);
  const { page, id: admin } = await adminPage(browser, "SUPPORT");
  await owner.query("update admin_sessions set reauth_at = now() - interval '6 minutes' where admin_id = $1", [admin]);
  await page.goto(`/support/${id}`);
  await expect(page.getByTestId("confirm-first")).toBeVisible();
  await expect(page.getByLabel("Who sees it")).toHaveValue("yes");
  await page.getByLabel("Message").fill("Checked the sign-in history.");
  await page.getByRole("button", { name: "Send" }).click();
  await expect(page.getByText("Note saved")).toBeVisible();
  await page.getByLabel("Who sees it").selectOption("no");
  await page.getByLabel("Message").fill("Please reset your password.");
  await page.getByRole("button", { name: "Send" }).click();
  await page.waitForURL(`**/confirm?from=${encodeURIComponent(`/support/${id}`)}`);
  const sent = await one("select count(*)::int n from support_messages where ticket_id = $1 and not internal", [id]);
  expect(sent.n).toBe(1);
});

test("an article is requested, approved, read by anyone, found by search, and taken back", async ({
  page,
  browser,
}, info) => {
  test.setTimeout(180_000);
  const slug = `test-${randomBytes(4).toString("hex")}`;
  const word = `zq${randomBytes(3).toString("hex")}`;
  const { page: editor } = await adminPage(browser, "CONTENT");
  await editor.goto("/content");
  await check(editor);
  const form = editor.locator("section").filter({
    has: editor.getByRole("heading", { name: "Request an article, or a new version" }),
  });
  await form.getByLabel("Where").selectOption("ACADEMY/RISK");
  await form.getByLabel("Address").fill(slug);
  await form.getByLabel("Title").fill(`Risk explained ${word}`);
  await form.getByLabel("Summary").fill("A short summary of the risks.");
  await form
    .getByLabel("Text")
    .fill(
      `## Prices move\n\nPrices can fall sharply.\n\n- Only invest what you can lose.\n- <b>Never</b> borrow.\n\nSearch word ${word}.`,
    );
  await form.getByLabel("Reason").fill(REASON);
  await form.getByRole("button", { name: "Request approval" }).click();
  await expect(form.getByText("Requested. Someone else must approve it")).toBeVisible();
  await page.goto(`/academy/${slug}`);
  await expect(page.getByRole("heading", { name: "Page not found" })).toBeVisible();

  const request = await one(
    "select id from approval_requests where kind = 'ARTICLE_PUBLISH' and payload->>'slug' = $1",
    [slug],
  );
  await approve(request.id);
  await page.goto("/academy");
  await check(page);
  await page.getByLabel("Search the academy").fill(word);
  await page.getByRole("button", { name: "Search" }).click();
  await expect(page.getByText("1 article matches.")).toBeVisible();
  await page.getByRole("link", { name: `Risk explained ${word}` }).click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(`Risk explained ${word}`);
  await expect(page).toHaveTitle(new RegExp(`Risk explained ${word}`));
  await expect(page.getByRole("heading", { level: 2, name: "Prices move" })).toBeVisible();
  await expect(page.getByRole("listitem").filter({ hasText: "<b>Never</b> borrow." })).toBeVisible();
  await expect(page.locator("b", { hasText: "Never" })).toHaveCount(0);
  await expect(page.getByText("not financial advice")).toBeVisible();
  await page.screenshot({ path: info.outputPath("article.png"), fullPage: true });
  await check(page);
  await page.goto("/help?q=%25");
  await expect(page.getByText("No articles match.")).toBeVisible();
  await check(page);

  await editor.goto("/content");
  const card = editor.getByTestId("article").filter({ hasText: `Risk explained ${word}` });
  await card.locator("summary", { hasText: "Take back" }).click();
  await card.getByLabel("Reason").fill(REASON);
  await card.getByRole("button", { name: "Take back" }).click();
  await expect(editor.getByText(`Taken back`).first()).toBeVisible();
  await page.goto(`/academy/${slug}`);
  await expect(page.getByRole("heading", { name: "Page not found" })).toBeVisible();

  const { page: support } = await adminPage(browser, "SUPPORT");
  await support.goto("/content");
  await expect(support.getByRole("heading", { level: 1 })).toHaveText("Not allowed");
});
