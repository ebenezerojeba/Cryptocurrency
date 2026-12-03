import { createHash, randomBytes, randomUUID } from "node:crypto";
import AxeBuilder from "@axe-core/playwright";
import { type BrowserContext, test as base, expect, type Page } from "@playwright/test";
import * as OTPAuth from "otpauth";
import pg from "pg";
import { hashPassword } from "../packages/auth/src/crypto.ts";
import { observed } from "../packages/db/test/support.ts";
import { creditDeposit } from "../packages/ledger/src/index.ts";

process.loadEnvFile(".env");
const onTest = (name: string) => {
  const url = new URL(process.env[name] ?? "");
  url.pathname = "/crypto_test";
  return url.toString();
};
const owner = new pg.Pool({ connectionString: onTest("DATABASE_URL_MIGRATE"), max: 4 });
const PASSWORD = "correct horse battery";

// Each test comes from its own address, so rate limits do not leak between tests.
const test = base.extend<{ problems: string[] }>({
  context: async ({ context }, use) => {
    const [a, b, c] = randomBytes(3);
    await context.setExtraHTTPHeaders({ "x-forwarded-for": `10.${a}.${b}.${c}` });
    await use(context);
  },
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
let passwordHash = "";
test.beforeAll(async () => {
  passwordHash = await hashPassword(PASSWORD);
});

interface Customer {
  id: string;
  email: string;
}
async function customer(): Promise<Customer> {
  const email = `${randomUUID()}@test.invalid`;
  const { rows } = await owner.query("insert into users(email, email_verified_at) values ($1, now()) returning id", [
    email,
  ]);
  const id = rows[0].id;
  await owner.query("insert into user_credentials(user_id, password_hash) values ($1,$2)", [id, passwordHash]);
  await owner.query(
    "insert into user_profiles values ($1,'Ada','Obi','1990-05-01','+442079460018','GB','Asia/Tokyo')",
    [id],
  );
  return { id, email };
}
async function signIn(page: Page, c: Customer): Promise<void> {
  await page.goto("/login");
  await page.getByLabel("Email address").fill(c.email);
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.waitForURL("**/app");
}
async function fund(c: Customer, symbol: string, decimals: number, amount: string, usd: number | null) {
  const q = async (text: string, params: unknown[]) => (await owner.query(text, params)).rows[0].id as string;
  const asset = await q("insert into assets(symbol,name,active) values ($1,'Test asset',true) returning id", [symbol]);
  const net = await q("insert into networks(code,name,active) values ($1,'Test network',true) returning id", [symbol]);
  const unit = await q(
    "insert into asset_networks(asset_id,network_id,decimals,required_confirmations) values ($1,$2,$3,1) returning id",
    [asset, net, decimals],
  );
  const addr = await q(
    "insert into deposit_addresses(user_id,asset_network_id,address) values ($1,$2,$3) returning id",
    [c.id, unit, randomUUID()],
  );
  const event = await q(
    "insert into chain_events(deposit_address_id,asset_network_id,network_id,txid,output_index,amount,confirmations) values ($1,$2,$3,$4,0,$5,1) returning id",
    [addr, unit, net, txOf(symbol), amount],
  );
  await observed(owner, event);
  await creditDeposit(owner, event);
  if (usd !== null) {
    await owner.query("insert into price_snapshots values ($1,$2,'TEST',now() - interval '1 minute')", [asset, usd]);
  }
}
const txOf = (symbol: string) => createHash("sha256").update(symbol).digest("hex");
const sym = () => `T${randomBytes(3).toString("hex").toUpperCase()}`;
async function lastLink(email: string): Promise<string> {
  const { rows } = await owner.query(
    "select body from email_outbox where recipient = $1 and body like '%#token=%' order by created_at desc limit 1",
    [email],
  );
  const url = new URL(/https?:\S+#token=\S+/.exec(rows[0].body)?.[0] ?? "");
  return url.pathname + url.hash;
}
const cookie = async (c: BrowserContext, name: string) => (await c.cookies()).find((x) => x.name === name);

async function checkPage(page: Page, where: string) {
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(overflow, `${where}: sideways scroll`).toBeLessThanOrEqual(0);
  const { violations } = await new AxeBuilder({ page })
    .withTags(["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"])
    .analyze();
  expect(
    violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.html.slice(0, 120)).join(" | ")}`),
    where,
  ).toEqual([]);
}

const APP_PAGES = [
  "",
  "/wallets",
  "/deposits",
  "/investments",
  "/withdrawals",
  "/transactions",
  "/identity",
  "/documents",
  "/documents?error=UNVERIFIED",
  "/support",
  "/membership",
  "/referrals",
  "/notifications",
  "/notifications?category=SECURITY",
  "/profile",
  "/security",
  "/security/confirm",
].map((p) => `/app${p}`);

test("a visitor registers, verifies, signs in, turns on 2FA and signs back in with it", async ({ page, context }) => {
  const email = `${randomUUID()}@test.invalid`;
  await page.goto("/register");
  await page.getByLabel("Country of residence").selectOption({ label: "United Kingdom" });
  await page.getByRole("button", { name: "Continue" }).click();
  await page.getByLabel("First name").fill("Ada");
  await page.getByLabel("Last name").fill("Obi");
  await page.getByLabel("Date of birth").fill("1990-05-01");
  await page.getByLabel("Phone number").fill("12345");
  await page.getByLabel("Email address").fill(email);
  await page.getByLabel("Password").fill(PASSWORD);
  for (const box of await page.getByRole("checkbox").all()) await box.check();
  await page.getByRole("button", { name: "Create account" }).click();
  await expect(page.getByText("Enter a valid phone number")).toBeVisible();
  await expect(page.getByLabel("First name")).toHaveValue("Ada");
  await expect(page.getByLabel("Password")).toHaveValue("");
  await page.getByLabel("Phone number").fill("+442079460018");
  await page.getByLabel("Password").fill(PASSWORD);
  for (const box of await page.getByRole("checkbox").all()) await box.check();
  await page.getByRole("button", { name: "Create account" }).click();
  await expect(page.getByText("Check your email")).toBeVisible();

  await page.goto("/login");
  await page.getByLabel("Email address").fill(email);
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByText("Verify your email address first")).toBeVisible();

  await page.goto(await lastLink(email));
  await page.getByRole("button", { name: "Verify email address" }).click();
  await expect(page.getByText("Your email address is verified")).toBeVisible();
  expect(page.url()).not.toContain("token");

  await signIn(page, { id: "", email });
  await expect(page.getByText("You have no holdings yet")).toBeVisible();
  await page.goto("/app/security");
  await page.getByRole("button", { name: "Set up two-factor" }).click();
  await expect(page.getByAltText("QR code for your authenticator app")).toBeVisible();
  const secret = (await page.getByTestId("totp-secret").textContent()) ?? "";
  const code = (at = Date.now()) =>
    new OTPAuth.TOTP({ secret: OTPAuth.Secret.fromBase32(secret) }).generate({ timestamp: at });
  await page.getByLabel("6-digit code").fill(code());
  await page.getByRole("button", { name: "Turn on two-factor" }).click();
  await expect(page.getByTestId("recovery-codes").getByRole("listitem")).toHaveCount(10);
  const recovery = (await page.getByTestId("recovery-codes").getByRole("listitem").first().textContent()) ?? "";
  await page.getByRole("link", { name: "I saved them" }).click();
  await expect(page.getByTestId("two-factor")).toHaveText("On");

  await page.getByRole("button", { name: "Sign out", exact: true }).locator("visible=true").first().click();
  await page.waitForURL("**/login");
  expect(await cookie(context, "session")).toBeUndefined();
  await page.getByLabel("Email address").fill(email);
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.waitForURL("**/login/code");
  await page.getByLabel("6-digit code or recovery code").fill("000000");
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByText("That code is not right")).toBeVisible();
  await page.getByLabel("6-digit code or recovery code").fill(recovery);
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.waitForURL("**/app");
  await expect(page.getByText("Withdrawals are paused until")).toBeVisible();
});

test("a country without published documents cannot register", async ({ page }) => {
  await page.goto("/register?country=DE");
  await expect(page.getByText("its terms are not published")).toBeVisible();
  await page.goto("/register?country=FR");
  await expect(page.getByLabel("Country of residence")).toBeVisible();
  await expect(page.getByRole("option")).toHaveText(["Germany", "United Kingdom"]);
});

test("password reset from the emailed link", async ({ page }) => {
  const c = await customer();
  await page.goto("/forgot");
  await page.getByLabel("Email address").fill(c.email);
  await page.getByRole("button", { name: "Send reset link" }).click();
  await expect(page.getByText("If that address has an account")).toBeVisible();
  const link = await lastLink(c.email);
  await page.goto(link);
  await page.getByLabel("New password").fill("brand new staple phrase");
  await page.getByRole("button", { name: "Save new password" }).click();
  await expect(page.getByText("Your password is saved")).toBeVisible();
  await page.goto("/");
  await page.goto(link);
  await page.getByLabel("New password").fill("brand new staple phrase");
  await page.getByRole("button", { name: "Save new password" }).click();
  await expect(page.getByText("expired or was already used")).toBeVisible();
});

test("an unknown account and a wrong password look the same", async ({ page }) => {
  const c = await customer();
  for (const email of [c.email, "nobody@test.invalid"]) {
    await page.goto("/login");
    await page.getByLabel("Email address").fill(email);
    await page.getByLabel("Password").fill("not the password");
    await page.getByRole("button", { name: "Sign in" }).click();
    await expect(page.getByText("The email address or password is not right.")).toBeVisible();
  }
});

test("a restricted customer is told why, and only after the right password", async ({ page }) => {
  const c = await customer();
  await owner.query("update users set status = 'SUSPENDED' where id = $1", [c.id]);
  const admin = await owner.query("insert into admin_users(email) values ($1) returning id", [
    `${randomUUID()}@a.invalid`,
  ]);
  await owner.query(
    "insert into user_restrictions(user_id,category,customer_message,internal_note,review_at,created_by) values ($1,'SECURITY','We are checking a sign-in.','INTERNAL SECRET',now() + interval '5 days',$2)",
    [c.id, admin.rows[0].id],
  );
  const submit = async (password: string) => {
    await page.goto("/login");
    await page.getByLabel("Email address").fill(c.email);
    await page.getByLabel("Password").fill(password);
    await page.getByRole("button", { name: "Sign in" }).click();
  };
  await submit("not the password");
  await expect(page.getByText("The email address or password is not right.")).toBeVisible();
  await submit(PASSWORD);
  await expect(page.getByText("We are checking a sign-in. Your balances are unchanged.")).toBeVisible();
  expect(await page.content()).not.toContain("INTERNAL SECRET");
});

test("every signed-in page turns away a visitor, a revoked session and a forged cookie", async ({ page, context }) => {
  const c = await customer();
  for (const path of APP_PAGES) {
    await page.goto(path);
    expect(new URL(page.url()).pathname, path).toBe("/login");
  }
  await signIn(page, c);
  await owner.query("update user_sessions set revoked_at = now() where user_id = $1", [c.id]);
  for (const path of APP_PAGES) {
    await page.goto(path);
    expect(new URL(page.url()).pathname, path).toBe("/login");
  }
  await context.addCookies([{ name: "session", value: "forged", url: "http://127.0.0.1:3100" }]);
  await page.goto("/app");
  expect(new URL(page.url()).pathname).toBe("/login");
});

test("no signed-in page leaks data in the response before redirecting", async ({ request }) => {
  for (const path of APP_PAGES) {
    for (const headers of [{}, { rsc: "1" }] as Record<string, string>[]) {
      const r = await request.get(path, { maxRedirects: 0, headers });
      expect(await r.text(), path).not.toMatch(/Portfolio value|Active sessions|Date of birth/);
    }
  }
});

test("shows exact holdings, value with timestamps, and only this customer's records", async ({ page }) => {
  const c = await customer();
  const other = await customer();
  const [btc, eth, odd, theirs] = [sym(), sym(), sym(), sym()];
  await fund(c, btc, 8, "150000000", 100000);
  await fund(c, eth, 18, "2000000000000000001", 3000.25);
  await fund(c, odd, 6, "1234567890000", null);
  await fund(other, theirs, 8, "900000000", 5);
  await owner.query("update user_profiles set fiat = 'EUR' where user_id = $1", [c.id]);
  await owner.query(
    "insert into portfolio_snapshots values ($1,'2026-01-01',100),($1,'2026-01-02',250.5),($1,'2026-01-09',180)",
    [c.id],
  );
  await signIn(page, c);
  await expect(page.getByTestId("portfolio-value")).toHaveText("€78,000.25");
  await expect(page.getByText("1 holding has no current price and is not included.")).toBeVisible();
  await expect(page.getByText(/Display only\. Prices from .+, exchange rate from/)).toBeVisible();
  const chart = page.getByRole("slider");
  await chart.focus();
  await page.keyboard.press("ArrowLeft");
  await expect(chart).toHaveAttribute("aria-valuetext", "Jan 2, 2026: $250.50");
  await page.goto("/app/wallets");
  await expect(page.getByRole("row", { name: new RegExp(eth) })).toContainText("2.000000000000000001");
  await expect(page.getByRole("row", { name: new RegExp(odd) })).toContainText("1,234,567.89");
  await page.goto("/app/transactions");
  await expect(page.getByText(txOf(btc))).toBeVisible();
  for (const path of ["/app", "/app/wallets", "/app/transactions"]) {
    await page.goto(path);
    expect(await page.content()).not.toContain(theirs);
  }
  // The amount must be on screen without sideways scrolling, whatever the width.
  const right = await page
    .getByRole("cell", { name: /^(Change to available )?1.5$/ })
    .evaluate((e) => e.getBoundingClientRect().right);
  expect(right).toBeLessThanOrEqual(page.viewportSize()?.width ?? 0);
  await checkPage(page, "transactions with data");
  await page.goto("/app");
  await page.getByText("Show as a table").click();
  await checkPage(page, "overview with data");
});

test("dates follow the customer's time zone", async ({ page }) => {
  const c = await customer();
  await owner.query("insert into user_security_holds values ($1,'2035-01-01T20:00:00Z','Password changed')", [c.id]);
  await signIn(page, c);
  await expect(page.getByText("Withdrawals are paused until Jan 2, 2035, 5:00")).toBeVisible();
});

test("sensitive changes ask for confirmation when the sign-in is old", async ({ page }) => {
  const c = await customer();
  await signIn(page, c);
  await owner.query("update user_sessions set reauth_at = now() - interval '11 minutes' where user_id = $1", [c.id]);
  await page.goto("/app/security");
  await page.getByLabel("New password").fill("brand new staple phrase");
  await page.getByRole("button", { name: "Change password" }).click();
  await page.waitForURL("**/app/security/confirm");
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Confirm" }).click();
  await page.waitForURL("**/app/security");
  await page.getByLabel("New password").fill("brand new staple phrase");
  await page.getByRole("button", { name: "Change password" }).click();
  await expect(page.getByText("Your password is changed")).toBeVisible();
});

test("a customer can end another session and edit preferences", async ({ page, browser }) => {
  const c = await customer();
  await signIn(page, c);
  const second = await browser.newContext({
    baseURL: "http://127.0.0.1:3100",
    extraHTTPHeaders: { "x-forwarded-for": "10.250.1.1" },
  });
  const other = await second.newPage();
  await signIn(other, c);
  await page.goto("/app/security");
  await page.getByRole("listitem").getByRole("button", { name: "Sign out" }).click();
  await expect(page.getByRole("button", { name: "Sign out all other sessions" })).toHaveCount(0);
  await other.goto("/app");
  expect(new URL(other.url()).pathname).toBe("/login");
  await second.close();
  await page.goto("/app/profile");
  await page.getByLabel("Display currency").selectOption("NGN");
  await page.getByRole("button", { name: "Save changes" }).click();
  await expect(page.getByText("Changes saved.")).toBeVisible();
  await page.goto("/app");
  await expect(page.getByTestId("portfolio-value")).toHaveText("NGN 0.00");
});

test("actions sent from another site are refused", async ({ page, context, problems }) => {
  const c = await customer();
  await signIn(page, c);
  await page.goto("/app/profile");
  let captured: { url: string; headers: Record<string, string>; body: Buffer } | undefined;
  await page.route("**/app/profile", async (route) => {
    const r = route.request();
    if (r.method() !== "POST") return route.continue();
    captured = { url: r.url(), headers: await r.allHeaders(), body: r.postDataBuffer() ?? Buffer.alloc(0) };
    await route.abort();
  });
  await page.getByLabel("Display currency").selectOption("GBP");
  await page.getByRole("button", { name: "Save changes" }).click();
  await expect.poll(() => captured !== undefined).toBe(true);
  if (!captured) throw new Error("no request captured");
  const fiat = async () =>
    (await owner.query("select fiat from user_profiles where user_id = $1", [c.id])).rows[0].fiat;
  const session = (await cookie(context, "session"))?.value;
  const replay = (origin: string) =>
    fetch(captured?.url ?? "", {
      method: "POST",
      headers: {
        "content-type": captured?.headers["content-type"] ?? "",
        "next-action": captured?.headers["next-action"] ?? "",
        cookie: `session=${session}`,
        origin,
      },
      body: new Uint8Array(captured?.body ?? []),
    });
  await replay("https://evil.example");
  expect(await fiat()).toBe("USD");
  await replay("http://127.0.0.1:3100");
  expect(await fiat()).toBe("GBP"); // proves the replay itself was valid
  // The aborted request reports two errors, in either order and possibly late. Wait for both, then expect no others.
  await expect.poll(() => problems.filter((p) => /Failed to fetch|ERR_FAILED/.test(p)).length).toBe(2);
  expect(problems).toHaveLength(2);
  problems.length = 0;
});

// The aborted request above and refused scripts log console errors by design.
test.describe("with expected console errors", () => {
  test("injected scripts do not run", async ({ page, problems }) => {
    await page.goto("/login");
    await page.evaluate(() => {
      const s = document.createElement("div");
      s.innerHTML = "<img src=x onerror='window.hacked=1'>";
      document.body.append(s);
    });
    await page.waitForTimeout(300);
    expect(await page.evaluate(() => (window as unknown as { hacked?: number }).hacked)).toBeUndefined();
    expect(problems.join()).toMatch(/Content Security Policy/);
    problems.length = 0;
  });
});

test("security headers and cookie attributes", async ({ page, context, request }) => {
  const r = await request.get("/login");
  const h = r.headers();
  const csp = h["content-security-policy"] ?? "";
  expect(csp).toMatch(/script-src 'self' 'nonce-[^']+' 'strict-dynamic';/);
  expect(csp).not.toMatch(/unsafe/);
  expect(csp).toContain("frame-ancestors 'none'");
  expect(h).toMatchObject({
    "x-frame-options": "DENY",
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
  });
  expect(h["cache-control"]).toContain("no-store");
  expect(h["x-powered-by"]).toBeUndefined();
  const again = (await request.get("/login")).headers()["content-security-policy"];
  expect(again).not.toBe(csp);
  await signIn(page, await customer());
  expect(await cookie(context, "session")).toMatchObject({ httpOnly: true, sameSite: "Lax", path: "/" });
});

for (const theme of ["light", "dark"] as const) {
  test(`every page is accessible and fits the screen: ${theme}`, async ({ page, context }) => {
    test.setTimeout(240_000);
    await context.addCookies([{ name: "theme", value: theme, url: "http://127.0.0.1:3100" }]);
    await page.emulateMedia({ reducedMotion: "reduce" });
    for (const path of [
      "/",
      "/register",
      "/register?country=GB",
      "/login",
      "/verify-email",
      "/resend",
      "/forgot",
      "/reset-password#token=x",
      "/help",
      "/help?q=nothing-matches-this",
      "/academy",
      "/transparency",
      "/no-such-page",
    ]) {
      await page.goto(path);
      await checkPage(page, path);
    }
    await signIn(page, await customer());
    for (const path of APP_PAGES) {
      await page.goto(path);
      await checkPage(page, path);
    }
  });
}

const SHOTS = process.env.SHOTS;
(SHOTS ? test : test.skip)("screenshots", async ({ page, context }, info) => {
  const c = await customer();
  await fund(c, sym(), 8, "150000000", 100000);
  await owner.query(
    "insert into portfolio_snapshots select $1, date '2026-01-01' + n, 100000 + 9000 * sin(n / 5.0) + n * 900 from generate_series(0, 60) n",
    [c.id],
  );
  for (const theme of ["light", "dark"]) {
    await context.addCookies([{ name: "theme", value: theme, url: "http://127.0.0.1:3100" }]);
    const shot = async (path: string, name: string) => {
      await page.goto(path);
      await page.waitForTimeout(2600);
      await page.screenshot({ path: `${SHOTS}/${info.project.name}-${theme}-${name}.png`, fullPage: true });
    };
    await context.clearCookies({ name: "session" });
    await shot("/", "home");
    await shot("/register?country=GB", "register");
    await signIn(page, c);
    await shot("/app", "overview");
    await shot("/app/security", "security");
  }
});

test("the theme switch works and is remembered", async ({ page }) => {
  await page.goto("/login");
  await page.getByRole("button", { name: "Dark" }).click();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await page.reload();
  await expect(page.getByRole("button", { name: "Dark" })).toHaveAttribute("aria-pressed", "true");
});

test("every destination can be reached from the navigation", async ({ page }) => {
  await signIn(page, await customer());
  const wide = (page.viewportSize()?.width ?? 0) >= 1024;
  for (const name of [
    "Wallets",
    "Deposits",
    "Investments",
    "Withdrawals",
    "Transactions",
    "Documents",
    "Identity",
    "Profile",
    "Security",
  ]) {
    const link = page.getByRole("link", { name, exact: true }).locator("visible=true");
    if (!wide && (await link.count()) === 0) await page.locator("summary", { hasText: "More" }).click();
    await link.first().click();
    await expect(page.getByRole("heading", { level: 1, name })).toBeVisible();
  }
});

test("the home page shows no invented figures", async ({ page }) => {
  await fund(await customer(), sym(), 8, "1", 5);
  await page.goto("/");
  await expect(page.getByText("Source: TEST.")).toBeVisible();
  await expect(page.getByText("Illustration only. These are not real holdings or results.")).toBeVisible();
  await expect(page.getByText("No plans are open yet.", { exact: false })).toBeVisible();
  expect(await page.locator("main").textContent()).not.toMatch(/\d\s*%|users|trusted by|testimonial/i);
});
