import { randomBytes, randomUUID } from "node:crypto";
import AxeBuilder from "@axe-core/playwright";
import { type Browser, expect, type Page, test } from "@playwright/test";
import * as OTPAuth from "otpauth";
import pg from "pg";
import { encrypt, hashPassword } from "../packages/auth/src/crypto.ts";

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
test.use({ baseURL: "http://127.0.0.1:3100" });
let hash = "";
test.beforeAll(async () => {
  hash = await hashPassword(PASSWORD);
});

interface Customer {
  id: string;
  email: string;
  code: () => Promise<string>;
}
async function customer(): Promise<Customer> {
  const email = `${randomUUID()}@test.invalid`;
  const { id } = await one("insert into users(email,email_verified_at) values ($1,now()) returning id", [email]);
  const secret = new OTPAuth.Secret({ size: 20 });
  await owner.query(
    "insert into user_credentials(user_id,password_hash,totp_secret,totp_enabled_at) values ($1,$2,$3,now() - interval '30 days')",
    [id, hash, encrypt(webKey, `totp:${id}`, secret.base32)],
  );
  await owner.query("insert into user_profiles values ($1,'Ada','Obi','1990-05-01','+442079460018','GB','UTC')", [id]);
  const code = async () => {
    await owner.query("update user_credentials set totp_last_step = 0 where user_id = $1", [id]); // let tests reuse a code
    return new OTPAuth.TOTP({ secret }).generate();
  };
  return { id, email, code };
}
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
const send = (c: Customer, subject: string, body: string) =>
  owner.query(
    "insert into email_outbox(recipient,subject,body,created_at,next_attempt_at) values ($1,$2,$3,now(),now())",
    [c.email, subject, body],
  );
async function check(page: Page) {
  await expect(page).toHaveTitle(/./); // a page refreshing after an action has none for a moment
  const { violations } = await new AxeBuilder({ page })
    .withTags(["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"])
    .analyze();
  expect(violations.map((v) => `${v.id}: ${v.nodes[0]?.html}`)).toEqual([]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBe(
    0,
  );
}
const list = (page: Page) => page.getByTestId("notification");

test("a customer reads, filters and pages notifications, and chooses which are emailed", async ({ page }, info) => {
  test.setTimeout(120_000);
  const [c, other] = [await customer(), await customer()];
  await send(other, "Withdrawal approved", "Not for you");
  await send(c, "Deposit credited", "Your deposit <b>is</b> here");
  await send(c, "New device signed in", "x".repeat(300));
  await signIn(page, c);
  await expect(page.getByText("3 unread").first()).toBeAttached();
  await page.goto("/app/notifications");
  await expect(list(page)).toHaveCount(3);
  await expect(page.getByText("Not for you")).toHaveCount(0);
  await expect(page.getByText("Your deposit <b>is</b> here")).toBeVisible();
  await page.screenshot({ path: info.outputPath("notifications.png"), fullPage: true });
  await check(page);
  await page.getByRole("link", { name: "Deposits", exact: true }).last().click();
  await page.goto("/app/notifications?category=DEPOSIT");
  await expect(list(page)).toHaveCount(1);
  await page.goto("/app/notifications?category=ADMIN&before=x'");
  await expect(list(page)).toHaveCount(3);
  const { id } = await one("select id from user_notifications where user_id = $1", [other.id]);
  await page.goto(`/app/notifications?before=${id}`);
  await expect(page.getByText("Not for you")).toHaveCount(0);
  await page.goto("/app/notifications");
  await page.getByRole("button", { name: "Mark all as read (3)" }).click();
  await expect(page.getByText("New", { exact: true })).toHaveCount(0);
  await expect(page.getByText(/unread/)).toHaveCount(0);
  expect(
    (await one("select count(*)::int n from user_notifications where user_id = $1 and read_at is null", [other.id])).n,
  ).toBe(2);

  await expect(page.getByLabel("Email me platform announcements")).not.toBeChecked();
  await page.getByLabel("Email me when a deposit is detected or credited").uncheck();
  await page.getByLabel("Email me platform announcements").check();
  await page.getByRole("button", { name: "Save preferences" }).click();
  await expect(page.getByText("Your preferences are saved.")).toBeVisible();
  await page.reload();
  await expect(page.getByLabel("Email me when a deposit is detected or credited")).not.toBeChecked();
  await expect(page.getByLabel("Email me platform announcements")).toBeChecked();
  await expect(page.getByLabel("Email me about withdrawal review progress")).toBeChecked();

  for (let i = 0; i < 55; i++) await send(c, "Email verified", `Number ${i}`);
  await page.goto("/app/notifications");
  await expect(list(page)).toHaveCount(50);
  await page.getByRole("link", { name: "Older notifications" }).click();
  await expect(list(page)).toHaveCount(8);
  await expect(page.getByText("Account created", { exact: true })).toBeVisible();
});

test("the security page: protection summary, locking withdrawals, replacing recovery codes", async ({ page }, info) => {
  const c = await customer();
  await signIn(page, c);
  await page.goto("/app/security");
  const box = page.getByTestId("protection");
  await expect(box).toContainText("Two-factor authenticationOn");
  await expect(box).toContainText("Recovery codes left0");
  await expect(box).toContainText("WithdrawalsNot locked");
  await page.getByLabel("Lock for").selectOption({ label: "3 days" });
  await page.getByRole("button", { name: "Lock withdrawals" }).click();
  await expect(page.getByText("Your withdrawals are locked.")).toBeVisible();
  await expect(box).toContainText("WithdrawalsLocked until");
  const open = () => page.locator("summary", { hasText: "Replace recovery codes" }).click();
  await open();
  await page.getByLabel("Current 6-digit code").fill("000000");
  await page.getByRole("button", { name: "Make new codes" }).click();
  await expect(page.getByText("That code is not right")).toBeVisible();
  await page.screenshot({ path: info.outputPath("security.png"), fullPage: true });
  await check(page);
  await page.getByLabel("Current 6-digit code").fill(await c.code());
  await page.getByRole("button", { name: "Make new codes" }).click();
  await expect(page.getByTestId("recovery-codes").getByRole("listitem")).toHaveCount(10);
  await page.getByRole("link", { name: "I saved them" }).click();
  await expect(box).toContainText("Recovery codes left10");
  await expect(page.getByText("Your recovery codes were replaced")).toBeVisible();
  await owner.query("update user_sessions set reauth_at = now() - interval '11 minutes' where user_id = $1", [c.id]);
  await open();
  await page.getByLabel("Current 6-digit code").fill(await c.code());
  await page.getByRole("button", { name: "Make new codes" }).click();
  await page.waitForURL("**/app/security/confirm");
});

test("an announcement needs two people, reaches customers, and can be taken back", async ({ page, browser }, info) => {
  test.setTimeout(120_000);
  const c = await customer();
  const title = `Planned work ${randomBytes(4).toString("hex")}`;
  const [a, b] = [await adminPage(browser, "COMPLIANCE"), await adminPage(browser, "COMPLIANCE")];
  await a.goto("/announcements");
  await a.getByLabel("Kind").selectOption({ label: "Important maintenance" });
  await a.getByLabel("Title").fill(title);
  await a.getByLabel("Message").fill("The site will be read-only on Sunday.");
  await a.getByLabel("Reason").first().fill(REASON);
  await a.getByRole("button", { name: "Request approval" }).click();
  await expect(a.getByText("Someone else must approve it before it takes effect.")).toBeVisible();
  await check(a);
  await b.goto("/approvals");
  const card = b.getByTestId("approval").filter({ hasText: title });
  await expect(card).toContainText("Publish an announcement");
  await expect(card).toContainText("The site will be read-only on Sunday.");
  await card.getByRole("button", { name: "Approve" }).click();
  await expect
    .poll(async () => (await one("select count(*)::int n from announcements where title = $1", [title])).n)
    .toBe(1);
  await worker.query("select notifications_fanout()");
  await signIn(page, c);
  await page.goto("/app/notifications?category=MAINTENANCE");
  await expect(list(page).filter({ hasText: title })).toHaveCount(1);
  await a.goto("/announcements");
  const item = a.getByTestId("announcement").filter({ hasText: title });
  await item.locator("summary", { hasText: "Take back" }).click();
  await a.screenshot({ path: info.outputPath("announcements.png"), fullPage: true });
  await check(a);
  await item.getByLabel("Reason").fill(REASON);
  await item.getByRole("button", { name: "Take back" }).click();
  await expect(item).toContainText("Taken back");
  await page.reload();
  await expect(list(page).filter({ hasText: title })).toHaveCount(0);
});

test("a security alert is shown, closed with a note, and only readable to an auditor", async ({ browser }, info) => {
  test.setTimeout(120_000);
  const c = await customer();
  for (let i = 0; i < 5; i++)
    await owner.query(
      "insert into login_events(user_id,outcome,ip,user_agent,at) values ($1,'WRONG_PASSWORD',$2,'t',now())",
      [c.id, randomUUID()],
    );
  await worker.query("select security_scan()");
  const job = `job-${randomBytes(4).toString("hex")}`;
  await worker.query("insert into worker_jobs(name,last_error,failures) values ($1,'provider down',3)", [job]);
  await worker.query("select services_check()");
  const [auditor, admin] = [await adminPage(browser, "AUDITOR"), await adminPage(browser, "COMPLIANCE")];
  for (const p of [auditor, admin]) {
    await p.goto("/security");
    await expect(p.getByTestId("alert").filter({ hasText: c.email })).toContainText(
      "Repeated wrong passwords for one customer",
    );
    await expect(p.getByTestId("incident").filter({ hasText: job })).toContainText("still broken");
    await check(p);
  }
  await expect(auditor.getByTestId("alert").filter({ hasText: c.email }).locator("summary")).toHaveCount(0);
  await admin.screenshot({ path: info.outputPath("alerts.png"), fullPage: true });
  const card = admin.getByTestId("alert").filter({ hasText: c.email });
  await card.locator("summary", { hasText: "Close this alert" }).click();
  await card.getByLabel("What you found and did").fill("The customer confirmed it was them.");
  await card.getByRole("button", { name: "Close alert" }).click();
  await expect(card).toHaveCount(0);
  await expect(admin.getByRole("listitem").filter({ hasText: c.email })).toContainText(
    "The customer confirmed it was them.",
  );
  await worker.query("update worker_jobs set failures = 0 where name = $1", [job]);
  await worker.query("select services_check()");
});
