import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import AxeBuilder from "@axe-core/playwright";
import { type Browser, test as base, expect, type Page } from "@playwright/test";
import * as OTPAuth from "otpauth";
import pg from "pg";
import { encrypt, hashPassword } from "../packages/auth/src/crypto.ts";

process.loadEnvFile(".env");
const onTest = (name: string) => {
  const url = new URL(process.env[name] ?? "");
  url.pathname = "/crypto_test";
  return url.toString();
};
const ADMIN = "http://127.0.0.1:3101";
const WEB = "http://127.0.0.1:3100";
const PASSWORD = "long staple battery horse";
const REASON = "Reason given for this browser test";
const owner = new pg.Pool({ connectionString: onTest("DATABASE_URL_MIGRATE"), max: 4 });
const key = Buffer.from(process.env.FIELD_ENCRYPTION_KEY_ADMIN ?? "", "hex");
let hash = "";

const test = base.extend<{ problems: string[] }>({
  problems: [
    async ({ page }, use) => {
      const problems: string[] = [];
      page.on("pageerror", (e) => problems.push(String(e)));
      page.on("console", (m) => {
        if (m.type() === "error" && !/status of 404/.test(m.text())) problems.push(m.text());
      });
      await use(problems);
      expect(problems, "browser console errors").toEqual([]);
    },
    { auto: true },
  ],
});
test.use({ baseURL: ADMIN });
test.beforeAll(async () => {
  hash = await hashPassword(PASSWORD);
});

const address = () => `10.${[...randomBytes(3)].join(".")}`;
interface Person {
  id: string;
  email: string;
  secret: string;
}
const code = (secret: string) =>
  new OTPAuth.TOTP({ secret: OTPAuth.Secret.fromBase32(secret) }).generate({ timestamp: Date.now() });

async function person(...roles: string[]): Promise<Person> {
  const email = `${randomUUID()}@admin.invalid`;
  const { rows } = await owner.query(
    "insert into admin_users(email,name,status) values ($1,'Test','ACTIVE') returning id",
    [email],
  );
  const id = rows[0].id;
  const secret = new OTPAuth.Secret({ size: 20 }).base32;
  await owner.query("insert into admin_credentials values ($1,$2,$3,0)", [
    id,
    hash,
    encrypt(key, `admin-totp:${id}`, secret),
  ]);
  for (const r of roles) await owner.query("insert into admin_user_roles values ($1,$2)", [id, r]);
  return { id, email, secret };
}
async function signIn(page: Page, p: Person): Promise<void> {
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": address() });
  await page.goto("/login");
  await page.getByLabel("Email address").fill(p.email);
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByLabel("6-digit code").fill(code(p.secret));
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.waitForURL(`${ADMIN}/`);
}
/** A second administrator in their own browser. */
async function another(browser: Browser, p: Person): Promise<Page> {
  const context = await browser.newContext({ baseURL: ADMIN });
  const page = await context.newPage();
  await signIn(page, p);
  return page;
}
async function customer(): Promise<{ id: string; email: string }> {
  const email = `${randomUUID()}@test.invalid`;
  const { rows } = await owner.query("insert into users(email,email_verified_at) values ($1,now()) returning id", [
    email,
  ]);
  await owner.query("insert into user_credentials(user_id,password_hash) values ($1,$2)", [rows[0].id, hash]);
  await owner.query("insert into user_profiles values ($1,'Ada','Obi','1990-05-01','+442079460018','GB','UTC')", [
    rows[0].id,
  ]);
  return { id: rows[0].id, email };
}
const open = (page: Page, title: string) => page.locator("summary", { hasText: title }).first().click();
const status = async (id: string) => (await owner.query("select status from users where id = $1", [id])).rows[0].status;
const PAGES: [string, string, string | null][] = [
  ["/", "Overview", null],
  ["/users", "Customers", "users.read"],
  ["/kyc", "Identity", "kyc.review"],
  ["/reports", "Reports", "reports.read"],
  ["/approvals", "Approvals", "approvals.read"],
  ["/withdrawals", "Withdrawals", "withdrawals.read"],
  ["/controls", "Control center", "controls.read"],
  ["/security", "Security", "security.read"],
  ["/support", "Support", "support.read"],
  ["/deposits", "Deposits", "deposits.read"],
  ["/assets", "Assets", "assets.manage"],
  ["/countries", "Countries", "jurisdictions.manage"],
  ["/launch", "Launch gate", "launch.manage"],
  ["/announcements", "Announcements", "announcements.manage"],
  ["/content", "Help centre and academy", "content.manage"],
  ["/transparency", "Transparency reports", "transparency.manage"],
  ["/loyalty", "Membership levels", "loyalty.manage"],
  ["/referrals", "Referrals", "referrals.read"],
  ["/legal", "Legal documents", "legal.manage"],
  ["/admins", "Administrators", "admins.manage"],
  ["/audit", "Audit log", "audit.read"],
];

test("from closed country to signed-in customer, across both sites and the worker", async ({ page, browser }) => {
  test.setTimeout(240_000);
  const [first, second] = [await person("COMPLIANCE"), await person("COMPLIANCE")];
  await signIn(page, first);
  const reviewer = await another(browser, second);
  const code2 = { phone: "NZ", tablet: "IE", desktop: "SG" }[test.info().project.name] ?? "NZ";
  const name = { NZ: "New Zealand", IE: "Ireland", SG: "Singapore" }[code2] ?? "";

  const visitor = await (
    await browser.newContext({ baseURL: WEB, extraHTTPHeaders: { "x-forwarded-for": address() } })
  ).newPage();
  await visitor.goto(`/register?country=${code2}`);
  await expect(visitor.getByLabel("First name")).toHaveCount(0);

  await page.goto("/countries");
  await open(page, "Request to open a country");
  await page.getByLabel("Country", { exact: true }).selectOption(code2);
  await page.locator("#evidence").fill("short");
  await page.getByLabel("Passport").check();
  await page.locator("#reason").fill(REASON);
  await page.getByRole("button", { name: "Request approval" }).click();
  await expect(page.getByText("Someone else must approve it")).toBeVisible();

  // Weak evidence is refused when it is approved, and nothing changes.
  await reviewer.goto("/approvals");
  await reviewer.getByTestId("approval").first().getByRole("button", { name: "Approve" }).click();
  await expect(reviewer.getByText("Check every field")).toBeVisible();
  await reviewer.getByTestId("approval").first().getByRole("button", { name: "Reject" }).click();
  await expect(reviewer.getByTestId("approval").filter({ hasText: second.email }).first()).toContainText("Rejected");

  await page.goto("/countries");
  await open(page, "Request to open a country");
  await page.getByLabel("Country", { exact: true }).selectOption(code2);
  await page.locator("#evidence").fill("TEST ONLY: licence reference 123");
  await page.getByLabel("Passport").check();
  await page.locator("#reason").fill(REASON);
  await page.getByRole("button", { name: "Request approval" }).click();
  await expect(page.getByText("Someone else must approve it")).toBeVisible();
  for (const kind of ["TERMS", "RISK", "PRIVACY"]) {
    await page.goto("/legal");
    await open(page, "Write a new version");
    await page.getByLabel("Document").selectOption(kind);
    await page.getByLabel("Country").selectOption(code2);
    await page.getByLabel("Text").fill(`TEST ONLY ${kind} text`);
    await page.getByRole("button", { name: "Save draft" }).click();
    await expect(page.getByText("Draft saved")).toBeVisible();
  }
  for (let i = 0; i < 3; i++) {
    await page.goto("/legal");
    const doc = page.getByTestId("document").filter({ hasText: name }).nth(i);
    await doc.locator("summary", { hasText: "Request publication" }).click();
    await doc.getByLabel("Reason").fill(REASON);
    await doc.getByRole("button", { name: "Request approval" }).click();
    await expect(doc.getByText("Someone else must approve it")).toBeVisible();
  }
  // The requester is offered no vote. The reviewer sees the text they are approving.
  await page.goto("/approvals");
  await expect(
    page
      .getByTestId("approval")
      .filter({ hasText: "Waiting for" })
      .filter({ hasText: first.email })
      .getByRole("button", { name: "Approve" }),
  ).toHaveCount(0);
  const waiting = () =>
    reviewer.getByTestId("approval").filter({ hasText: "Waiting for" }).filter({ hasText: first.email });
  await reviewer.goto("/approvals");
  await expect(waiting()).toHaveCount(4);
  await expect(waiting().getByText("TEST ONLY RISK text")).toBeVisible();
  for (let left = 4; left > 0; left--) {
    await waiting().first().getByRole("button", { name: "Approve" }).click();
    await expect(waiting()).toHaveCount(left - 1);
  }

  const email = `${randomUUID()}@test.invalid`;
  await visitor.goto("/register");
  await visitor.getByLabel("Country of residence").selectOption({ label: name });
  await visitor.getByRole("button", { name: "Continue" }).click();
  await visitor.getByLabel("First name").fill("Ada");
  await visitor.getByLabel("Last name").fill("Obi");
  await visitor.getByLabel("Date of birth").fill("1990-05-01");
  await visitor.getByLabel("Phone number").fill("+442079460018");
  await visitor.getByLabel("Email address").fill(email);
  await visitor.getByLabel("Password").fill(PASSWORD);
  for (const box of await visitor.getByRole("checkbox").all()) await box.check();
  await visitor.getByRole("button", { name: "Create account" }).click();
  await expect(visitor.getByText("Check your email")).toBeVisible();

  const folder = mkdtempSync(join(tmpdir(), "e2e-mail-"));
  const worker = spawn(process.execPath, ["scripts/app.ts", "worker"], {
    env: {
      ...process.env,
      APP_ENV: "development",
      DATABASE_URL_WORKER: onTest("DATABASE_URL_WORKER"),
      MAIL_FOLDER: folder,
      MARKET_DATA: "off",
    },
    stdio: "ignore",
  });
  let link = "";
  try {
    await expect
      .poll(
        () => {
          for (const f of readdirSync(folder)) {
            const m = readFileSync(join(folder, f), "utf8");
            if (m.startsWith(`To: ${email}`)) link = /(\/verify-email#token=\S+)/.exec(m)?.[1] ?? "";
          }
          return link;
        },
        { timeout: 30_000 },
      )
      .not.toBe("");
    await page.goto("/");
    await expect(page.getByRole("row", { name: /^mail .* Working/ })).toBeVisible();
  } finally {
    // The launcher starts the worker as a child, so end the whole tree.
    if (process.platform === "win32") spawn("taskkill", ["/pid", String(worker.pid), "/t", "/f"], { stdio: "ignore" });
    else worker.kill("SIGTERM");
  }
  await visitor.goto(link);
  await visitor.getByRole("button", { name: "Verify email address" }).click();
  await expect(visitor.getByText("Your email address is verified")).toBeVisible();
  await visitor.goto("/login");
  await visitor.getByLabel("Email address").fill(email);
  await visitor.getByLabel("Password").fill(PASSWORD);
  await visitor.getByRole("button", { name: "Sign in" }).click();
  await visitor.waitForURL("**/app");

  await page.goto(`/users?text=${encodeURIComponent(email)}`);
  await expect(page.getByRole("row", { name: new RegExp(email) })).toContainText(name);
  await page.goto("/countries");
  await page.getByTestId(`open-${code2}`).locator("summary", { hasText: "Close to new registrations" }).click();
  await page.locator(`#close-${code2}`).fill(REASON);
  await page.getByTestId(`open-${code2}`).getByRole("button", { name: "Close country" }).click();
  await expect(page.getByTestId(`open-${code2}`)).toHaveCount(0);
  await visitor.goto("/app");
  await expect(visitor.getByRole("heading", { name: "Overview" })).toBeVisible();
  await reviewer.context().close();
  await visitor.context().close();
});

test("a new administrator is requested, approved, invited and enrolled", async ({ page, browser }) => {
  const [root1, root2] = [await person("SUPER_ADMIN"), await person("SUPER_ADMIN")];
  await signIn(page, root1);
  const other = await another(browser, root2);
  const email = `${randomUUID()}@admin.invalid`;
  await page.goto("/admins");
  await open(page, "Request a new administrator");
  const form = page.locator("form").filter({ hasText: "Email address" });
  await form.getByLabel("Email address").fill(email);
  await form.getByLabel("Name").fill("New Person");
  await form.getByLabel("Support").check();
  await form.getByLabel("Reason").fill("short");
  await form.getByRole("button", { name: "Request approval" }).click();
  await expect(form.getByText("at least 10 characters")).toBeVisible();
  await expect(form.getByLabel("Support")).toBeChecked();
  await expect(form.getByLabel("Reason")).toHaveValue("short");
  await form.getByLabel("Reason").fill(REASON);
  await form.getByRole("button", { name: "Request approval" }).click();
  await expect(form.getByText("Someone else must approve it")).toBeVisible();
  await expect(page.getByTestId(email)).toHaveCount(0);

  await other.goto("/approvals");
  await other.getByTestId("approval").filter({ hasText: email }).getByRole("button", { name: "Approve" }).click();
  await expect(other.getByTestId("approval").filter({ hasText: email })).toContainText("Executed");
  await page.goto("/admins");
  await page.getByTestId(email).getByRole("button", { name: "Send invitation" }).click();
  await expect(page.getByText("Invitation sent by email")).toBeVisible();

  const { rows } = await owner.query("select body from email_outbox where recipient = $1", [email]);
  const token = /#token=([\w-]+)/.exec(rows[0].body)?.[1];
  const context = await browser.newContext({ baseURL: ADMIN, extraHTTPHeaders: { "x-forwarded-for": address() } });
  const fresh = await context.newPage();
  await fresh.goto(`/enroll#token=${token}`);
  await fresh.getByRole("button", { name: "Start" }).click();
  const secret = (await fresh.getByTestId("totp-secret").textContent()) ?? "";
  expect(fresh.url()).not.toContain("token");
  await fresh.getByLabel("Password").fill(PASSWORD);
  await fresh.getByLabel("6-digit code").fill(code(secret));
  await fresh.getByRole("button", { name: "Finish setup" }).click();
  await expect(fresh.getByText("Your account is ready")).toBeVisible();
  await owner.query(
    "update admin_credentials set totp_last_step = 0 where admin_id = (select id from admin_users where email = $1)",
    [email],
  );
  await fresh.getByRole("link", { name: "Sign in" }).click();
  await fresh.getByLabel("Email address").fill(email);
  await fresh.getByLabel("Password").fill(PASSWORD);
  await fresh.getByLabel("6-digit code").fill(code(secret));
  await fresh.getByRole("button", { name: "Sign in" }).click();
  await fresh.waitForURL(`${ADMIN}/`);
  await expect(fresh.getByRole("link", { name: "Customers" })).toBeVisible();
  await expect(fresh.getByRole("link", { name: "Administrators" })).toHaveCount(0);

  await page.goto("/admins");
  await page.getByTestId(email).locator("summary", { hasText: "Disable now" }).click();
  await page.getByTestId(email).getByLabel("Reason").last().fill(REASON);
  await page.getByRole("button", { name: "Disable administrator" }).locator("visible=true").click();
  await expect(page.getByTestId(email)).toContainText("Disabled");
  await fresh.goto("/");
  expect(new URL(fresh.url()).pathname).toBe("/login");
  await context.close();
  await other.context().close();
});

for (const role of [
  "SUPER_ADMIN",
  "COMPLIANCE",
  "SUPPORT",
  "FINANCE",
  "TREASURY",
  "WITHDRAWAL_APPROVER",
  "CONTENT",
  "AUDITOR",
]) {
  test(`${role} reaches only its own pages`, async ({ page }) => {
    await signIn(page, await person(role));
    const { rows } = await owner.query("select permission from admin_role_permissions where role = $1", [role]);
    const permissions = rows.map((r) => r.permission);
    const u = await customer();
    for (const [path, title, permission] of [...PAGES, [`/users/${u.id}`, u.email, "users.read"] as const]) {
      const allowed = !permission || permissions.includes(permission);
      await page.goto(path);
      await expect(page.getByRole("heading", { level: 1 }), `${role} ${path}`).toHaveText(
        allowed ? title : "Not allowed",
      );
      if (!path.startsWith("/users/")) {
        await expect(page.getByRole("navigation").getByRole("link", { name: title, exact: true })).toHaveCount(
          allowed ? 1 : 0,
        );
      }
    }
    await page.goto(`/users/${u.id}`);
    await expect(page.getByText("Restrict this account")).toHaveCount(role === "COMPLIANCE" ? 1 : 0);
  });
}

test("no page answers without a session, and no customer data leaks in the response", async ({
  page,
  request,
  context,
}) => {
  const u = await customer();
  for (const [path] of [...PAGES, [`/users/${u.id}`], ["/confirm"], ["/denied"]] as const) {
    await page.goto(path);
    expect(new URL(page.url()).pathname, path).toBe("/login");
    for (const headers of [{}, { rsc: "1" }] as Record<string, string>[]) {
      const r = await request.get(path, { maxRedirects: 0, headers });
      expect(await r.text(), path).not.toContain(u.email);
    }
  }
  await context.addCookies([{ name: "admin_session", value: "forged", url: ADMIN }]);
  await page.goto("/users");
  expect(new URL(page.url()).pathname).toBe("/login");
});

test("a customer session opens nothing here, and an administrator session opens nothing there", async ({
  page,
  context,
  browser,
}) => {
  const u = await customer();
  const customerContext = await browser.newContext({
    baseURL: WEB,
    extraHTTPHeaders: { "x-forwarded-for": address() },
  });
  const customerPage = await customerContext.newPage();
  await customerPage.goto("/login");
  await customerPage.getByLabel("Email address").fill(u.email);
  await customerPage.getByLabel("Password").fill(PASSWORD);
  await customerPage.getByRole("button", { name: "Sign in" }).click();
  await customerPage.waitForURL("**/app");
  const session = (await customerContext.cookies()).find((c) => c.name === "session")?.value ?? "";
  await context.addCookies([
    { name: "admin_session", value: session, url: ADMIN },
    { name: "session", value: session, url: ADMIN },
  ]);
  await page.goto("/users");
  expect(new URL(page.url()).pathname).toBe("/login");
  await context.clearCookies();
  await signIn(page, await person("SUPER_ADMIN"));
  const adminToken = (await context.cookies()).find((c) => c.name === "admin_session")?.value ?? "";
  await customerContext.clearCookies();
  await customerContext.addCookies([{ name: "session", value: adminToken, url: WEB }]);
  await customerPage.goto("/app");
  expect(new URL(customerPage.url()).pathname).toBe("/login");
  await customerContext.close();
});

test("restrict, change the review date, and restore a customer", async ({ page }) => {
  await signIn(page, await person("COMPLIANCE"));
  const u = await customer();
  await page.goto(`/users/${u.id}`);
  await open(page, "Restrict this account");
  await page.getByLabel("Message to the customer").fill("We are checking a recent sign-in.");
  await page.getByLabel("Internal note").fill("too short");
  await page.getByRole("button", { name: "Restrict account" }).click();
  await expect(page.getByText("Check every field")).toBeVisible();
  await expect(page.getByLabel("Message to the customer")).toHaveValue("We are checking a recent sign-in.");
  expect(await status(u.id)).toBe("ACTIVE");
  await page.getByLabel("Internal note").fill("Internal detail for the record");
  await page.getByRole("button", { name: "Restrict account" }).click();
  await expect(page.locator("summary", { hasText: "Restore access" })).toBeVisible();
  expect(await status(u.id)).toBe("SUSPENDED");
  await open(page, "Change the review date");
  await page.getByLabel("Why more time is needed").fill(REASON);
  await page.getByRole("button", { name: "Change review date" }).click();
  await expect(page.getByText("Review date changed")).toBeVisible();
  await open(page, "Restore access");
  await page.getByLabel("Outcome of the review").fill(REASON);
  await page.getByRole("button", { name: "Restore access" }).click();
  await expect(page.locator("summary", { hasText: "Restrict this account" })).toBeVisible();
  expect(await status(u.id)).toBe("ACTIVE");
  const { rows } = await owner.query("select subject from email_outbox where recipient = $1 order by created_at", [
    u.email,
  ]);
  expect(rows.map((r) => r.subject)).toEqual([
    "Your account is restricted",
    "Your account review was extended",
    "Your account is restored",
  ]);
});

test("identity review: clean needs one person, flagged needs two", async ({ page, browser }) => {
  const [first, second] = [await person("COMPLIANCE"), await person("COMPLIANCE")];
  await signIn(page, first);
  const record = async (flags: string) => {
    const u = await customer();
    await owner.query(
      "insert into kyc_records(user_id,provider,provider_ref,status,result_version,documents,flags,expires_at) values ($1,'SANDBOX',$2,'IN_REVIEW',1,'{PASSPORT,PROOF_OF_ADDRESS}',$3,'2040-01-01')",
      [u.id, randomUUID(), flags],
    );
    return u;
  };
  const verified = async (id: string) => (await owner.query("select user_kyc_approved($1) v", [id])).rows[0].v;
  const card = (p: Page, email: string) => p.getByTestId("kyc").filter({ hasText: email });
  const clean = await record("{}");
  const flagged = await record("{SANCTIONS}");
  const bad = await record("{}");
  await page.goto("/kyc");
  await expect(card(page, clean.email)).toContainText("verifies nobody");
  await card(page, clean.email).getByRole("button", { name: "Approve identity" }).click();
  await expect(card(page, clean.email)).toHaveCount(0);
  expect(await verified(clean.id)).toBe(true);

  await expect(card(page, flagged.email).getByRole("button", { name: "Approve identity" })).toHaveCount(0);
  await card(page, flagged.email).locator("summary", { hasText: "second reviewer" }).click();
  await card(page, flagged.email).getByLabel("Why this should be approved").fill(REASON);
  await card(page, flagged.email).getByRole("button", { name: "Request approval" }).click();
  await expect(card(page, flagged.email).getByText("Someone else must approve it")).toBeVisible();
  expect(await verified(flagged.id)).toBe(false);
  const other = await another(browser, second);
  await other.goto("/approvals");
  const request = other.getByTestId("approval").filter({ hasText: flagged.email });
  await expect(request).toContainText("SANCTIONS");
  await request.getByRole("button", { name: "Approve" }).click();
  await expect(request).toContainText("Executed");
  expect(await verified(flagged.id)).toBe(true);
  await other.context().close();

  await page.goto("/kyc");
  await card(page, bad.email).locator("summary", { hasText: "Reject" }).click();
  await card(page, bad.email).getByLabel("Message to the customer").fill("The document was unreadable.");
  await card(page, bad.email).getByLabel("Internal note").fill(REASON);
  await card(page, bad.email).getByRole("button", { name: "Reject identity" }).click();
  await expect(card(page, bad.email)).toHaveCount(0);
  expect(await verified(bad.id)).toBe(false);
});

test("sensitive actions ask for 2FA again, then return to the same page", async ({ page, context }) => {
  const p = await person("COMPLIANCE");
  await signIn(page, p);
  const u = await customer();
  await owner.query("update admin_sessions set reauth_at = now() - interval '6 minutes' where admin_id = $1", [p.id]);
  await page.goto(`/users/${u.id}`);
  await open(page, "Restrict this account");
  await page.getByLabel("Message to the customer").fill("We are checking a recent sign-in.");
  await page.getByLabel("Internal note").fill("Internal detail for the record");
  await page.getByRole("button", { name: "Restrict account" }).click();
  await page.waitForURL("**/confirm?from=*");
  expect(await status(u.id)).toBe("ACTIVE");
  const before = (await context.cookies()).find((c) => c.name === "admin_session")?.value;
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByLabel("6-digit code").fill("000000");
  await page.getByRole("button", { name: "Confirm" }).click();
  await expect(page.getByText("is not right")).toBeVisible();
  await owner.query("update admin_credentials set totp_last_step = 0 where admin_id = $1", [p.id]);
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByLabel("6-digit code").fill(code(p.secret));
  await page.getByRole("button", { name: "Confirm" }).click();
  await page.waitForURL(`**/users/${u.id}`);
  expect((await context.cookies()).find((c) => c.name === "admin_session")?.value).not.toBe(before);
});

test("the confirm page never sends anyone to another site", async ({ page }) => {
  const p = await person("SUPPORT");
  await signIn(page, p);
  await owner.query("update admin_credentials set totp_last_step = 0 where admin_id = $1", [p.id]);
  await page.goto("/confirm?from=//evil.example");
  // Also when the hidden field itself is altered, past the check made when the page is drawn.
  await page
    .locator("input[name=from]")
    .first()
    .evaluate((e) => e.setAttribute("value", "//evil.example"));
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByLabel("6-digit code").fill(code(p.secret));
  await page.getByRole("button", { name: "Confirm" }).click();
  await page.waitForURL(`${ADMIN}/`);
});

test("sign-in failures look the same, and sign-out ends the session", async ({ page, context }) => {
  const p = await person("SUPPORT");
  const submit = async (email: string, password: string, digits: string) => {
    await page.goto("/login");
    await page.getByLabel("Email address").fill(email);
    await page.getByLabel("Password").fill(password);
    await page.getByLabel("6-digit code").fill(digits);
    await page.getByRole("button", { name: "Sign in" }).click();
    await expect(page.getByText("The email address, password or code is not right.")).toBeVisible();
  };
  await context.setExtraHTTPHeaders({ "x-forwarded-for": address() });
  await submit(p.email, "wrong password here", code(p.secret));
  await submit(p.email, PASSWORD, "abcdef");
  await submit("nobody@admin.invalid", PASSWORD, "123456");
  await signIn(page, p);
  const token = (await context.cookies()).find((c) => c.name === "admin_session");
  expect(token).toMatchObject({ httpOnly: true, sameSite: "Strict", path: "/", expires: -1 });
  await page.getByRole("button", { name: "Sign out" }).click();
  await page.waitForURL("**/login");
  await context.addCookies([{ name: "admin_session", value: token?.value ?? "", url: ADMIN }]);
  await page.goto("/");
  expect(new URL(page.url()).pathname).toBe("/login");
});

test("actions sent from another site are refused", async ({ page, context, problems }) => {
  await signIn(page, await person("COMPLIANCE"));
  const u = await customer();
  await page.goto(`/users/${u.id}`);
  let captured: { headers: Record<string, string>; body: Buffer } | undefined;
  await page.route(`**/users/${u.id}`, async (route) => {
    const r = route.request();
    if (r.method() !== "POST") return route.continue();
    captured = { headers: await r.allHeaders(), body: r.postDataBuffer() ?? Buffer.alloc(0) };
    await route.abort();
  });
  await open(page, "Restrict this account");
  await page.getByLabel("Message to the customer").fill("We are checking a recent sign-in.");
  await page.getByLabel("Internal note").fill("Internal detail for the record");
  await page.getByRole("button", { name: "Restrict account" }).click();
  await expect.poll(() => captured !== undefined).toBe(true);
  const token = (await context.cookies()).find((c) => c.name === "admin_session")?.value;
  const replay = (origin: string) =>
    fetch(`${ADMIN}/users/${u.id}`, {
      method: "POST",
      headers: {
        "content-type": captured?.headers["content-type"] ?? "",
        "next-action": captured?.headers["next-action"] ?? "",
        cookie: `admin_session=${token}`,
        origin,
      },
      body: new Uint8Array(captured?.body ?? []),
    });
  await replay("https://evil.example");
  expect(await status(u.id)).toBe("ACTIVE");
  await replay(ADMIN);
  expect(await status(u.id)).toBe("SUSPENDED"); // proves the replay itself was valid
  // The aborted request reports two errors, in either order and possibly late. Wait for both, then expect no others.
  await expect.poll(() => problems.filter((p) => /Failed to fetch|ERR_FAILED/.test(p)).length).toBe(2);
  expect(problems).toHaveLength(2);
  problems.length = 0;
});

test("customer-supplied text is shown as text", async ({ page }) => {
  await signIn(page, await person("COMPLIANCE"));
  const u = await customer();
  await owner.query("update user_profiles set first_name = $2 where user_id = $1", [
    u.id,
    "<img src=x onerror=alert(1)>",
  ]);
  await page.goto(`/users/${u.id}`);
  await expect(page.getByText("<img src=x onerror=alert(1)>")).toBeVisible();
});

test("security headers", async ({ request }) => {
  const h = (await request.get("/login")).headers();
  expect(h["content-security-policy"]).toMatch(/script-src 'self' 'nonce-[^']+' 'strict-dynamic';/);
  expect(h["content-security-policy"]).not.toMatch(/unsafe/);
  expect(h).toMatchObject({ "x-frame-options": "DENY", "referrer-policy": "no-referrer" });
  expect(h["cache-control"]).toContain("no-store");
});

for (const colorScheme of ["light", "dark"] as const) {
  test(`every administrator page is accessible and fits the screen: ${colorScheme}`, async ({
    page,
    browser,
  }, info) => {
    test.setTimeout(240_000);
    await page.emulateMedia({ colorScheme });
    const u = await customer();
    await owner.query(
      "insert into kyc_records(user_id,provider,provider_ref,status,result_version,documents,flags,expires_at) values ($1,'SANDBOX',$2,'IN_REVIEW',1,'{PASSPORT}','{PEP}','2040-01-01')",
      [u.id, randomUUID()],
    );
    const check = async (p: Page, path: string) => {
      await p.goto(path);
      await p.evaluate(() => {
        for (const d of document.querySelectorAll("details")) d.open = true;
      });
      const overflow = await p.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      expect(overflow, `${path}: sideways scroll`).toBeLessThanOrEqual(0);
      const { violations } = await new AxeBuilder({ page: p })
        .withTags(["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"])
        .analyze();
      expect(
        violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.html.slice(0, 140)).join(" | ")}`),
        path,
      ).toEqual([]);
      if (process.env.SHOTS) {
        const name = path === "/" ? "overview" : path.split("/")[1];
        await p.screenshot({ path: `${process.env.SHOTS}/admin-${info.project.name}-${colorScheme}-${name}.png` });
      }
    };
    for (const path of ["/login", "/enroll#token=x", "/no-such-page"]) await check(page, path);
    await signIn(page, await person("COMPLIANCE"));
    for (const path of [
      "/",
      "/users",
      `/users/${u.id}`,
      "/kyc",
      "/approvals",
      "/countries",
      "/legal",
      "/confirm",
      "/denied",
    ])
      await check(page, path);
    await page.context().clearCookies();
    await signIn(page, await person("SUPER_ADMIN"));
    for (const path of ["/admins", "/audit"]) await check(page, path);
    expect(browser.isConnected()).toBe(true);
  });
}
