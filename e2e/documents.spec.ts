import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import AxeBuilder from "@axe-core/playwright";
import { type Browser, type Download, expect, type Page, test } from "@playwright/test";
import * as OTPAuth from "otpauth";
import pg from "pg";
import { encrypt, hashPassword } from "../packages/auth/src/crypto.ts";
import { observed } from "../packages/db/test/support.ts";

process.loadEnvFile(".env");
const onTest = (name: string) => {
  const url = new URL(process.env[name] ?? "");
  url.pathname = "/crypto_test";
  return url.toString();
};
const PASSWORD = "long staple battery horse";
const owner = new pg.Pool({ connectionString: onTest("DATABASE_URL_MIGRATE"), max: 3 });
const worker = new pg.Pool({ connectionString: onTest("DATABASE_URL_WORKER"), max: 2 });
const adminKey = Buffer.from(process.env.FIELD_ENCRYPTION_KEY_ADMIN ?? "", "hex");
const one = async (text: string, params: unknown[] = []) => (await owner.query(text, params)).rows[0];
const ip = () => ({ "x-forwarded-for": `10.${[...randomBytes(3)].join(".")}` });
const today = () => new Date().toISOString().slice(0, 10);
test.use({ baseURL: "http://127.0.0.1:3100" });
let hash = "";
test.beforeAll(async () => {
  hash = await hashPassword(PASSWORD);
});
test.beforeEach(() => worker.query("select ledger_check_run()"));

async function customer() {
  const email = `${randomUUID()}@test.invalid`;
  const { id } = await one("insert into users(email,email_verified_at) values ($1,now()) returning id", [email]);
  await owner.query("insert into user_credentials(user_id,password_hash) values ($1,$2)", [id, hash]);
  await owner.query("insert into user_profiles values ($1,'Ada','Obi','1990-05-01','+442079460018','GB','UTC')", [id]);
  const symbol = `D${randomBytes(3).toString("hex").toUpperCase()}`;
  const a = await one("insert into assets(symbol,name,active) values ($1,'Test',true) returning id", [symbol]);
  const n = await one(
    "insert into networks(code,name,family,chain_id,is_test,active) values ($1,$2,'EVM',$3,true,true) returning id",
    [symbol, `Net ${symbol}`, randomBytes(4).readUInt32BE() + 1],
  );
  const p = await one(
    "insert into asset_networks(asset_id,network_id,decimals,required_confirmations) values ($1,$2,8,1) returning id",
    [a.id, n.id],
  );
  const d = await one(
    "insert into deposit_addresses(user_id,asset_network_id,address) values ($1,$2,$3) returning id",
    [id, p.id, `0x${randomBytes(20).toString("hex")}`],
  );
  const txid = randomBytes(32).toString("hex");
  const e = await one(
    "insert into chain_events(deposit_address_id,asset_network_id,network_id,txid,output_index,amount,confirmations) values ($1,$2,$3,$4,0,150000000,9) returning id",
    [d.id, p.id, n.id, txid],
  );
  await observed(owner, e.id);
  await owner.query("select ledger_credit_deposit($1)", [e.id]);
  const r = await one(
    "insert into deposits(user_id,network_id,txid,output_index,asset_network_id,amount,status,chain_event_id) values ($1,$2,$3,0,$4,150000000,'CREDITED',$5) returning id",
    [id, n.id, txid, p.id, e.id],
  );
  return { id, email, symbol, txid, deposit: r.id as string };
}
async function signIn(page: Page, c: { email: string }) {
  await page.context().setExtraHTTPHeaders(ip());
  await page.goto("/login");
  await page.getByLabel("Email address").fill(c.email);
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.waitForURL("**/app");
}
async function adminPage(browser: Browser, role: string): Promise<{ page: Page; id: string }> {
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
  return { page, id };
}
const content = async (d: Download) => readFileSync(await d.path());
const pdfText = (b: Buffer) =>
  [...b.toString("latin1").matchAll(/\(((?:\\.|[^\\)])*)\) Tj/g)].map((m) => m[1]).join("");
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

test("a customer downloads a statement, transactions and a receipt, and nobody else's", async ({
  page,
  browser,
}, info) => {
  const [c, other] = [await customer(), await customer()];
  await signIn(page, c);
  await page.goto("/app/documents");
  await page.screenshot({ path: info.outputPath("documents.png"), fullPage: true });
  await check(page);
  await page.getByLabel("To", { exact: true }).fill(today());
  const get = async (name: string) => {
    const wait = page.waitForEvent("download");
    await page.getByRole("button", { name }).click();
    return wait;
  };
  const pdf = await get("Download statement (PDF)");
  expect(pdf.suggestedFilename()).toMatch(/^statement-20\d\d-\d\d-\d\d-20\d\d-\d\d-\d\d\.pdf$/);
  const bytes = await content(pdf);
  expect(bytes.subarray(0, 5).toString()).toBe("%PDF-");
  for (const part of [c.email, "+1.5", c.txid, "TEST ENVIRONMENT"]) expect(pdfText(bytes)).toContain(part);
  expect(pdfText(bytes)).not.toContain(other.txid);
  await pdf.saveAs(info.outputPath("statement.pdf"));
  const file = await get("Download transactions (CSV)");
  expect((await content(file)).toString("utf8")).toContain(
    `${c.symbol},Net ${c.symbol},Deposit credited,1.5,0,${c.txid}`,
  );

  await page.goto("/app/deposits");
  const wait = page.waitForEvent("download");
  await page.getByRole("link", { name: "Download receipt" }).click();
  const receipt = await wait;
  expect(pdfText(await content(receipt))).toContain(`1.5 ${c.symbol}`);
  await receipt.saveAs(info.outputPath("receipt.pdf"));

  const headers = (await page.request.get(`/app/documents/receipt/deposit/${c.deposit}`)).headers();
  expect(headers).toMatchObject({
    "content-type": "application/pdf",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  for (const path of [
    `receipt/deposit/${other.deposit}`,
    `receipt/withdrawal/${c.deposit}`,
    `receipt/constructor/${c.deposit}`,
    "receipt/deposit/x",
  ]) {
    await page.goto(`/app/documents/${path}`);
    await expect(page.getByText("There is no such document in your account."), path).toBeVisible();
  }
  for (const q of ["", "?from=2026-01-01", "?from=2027-01-01&to=2099-01-01", "?from=x&to=y&format=csv"]) {
    await page.goto(`/app/documents/statement${q}`);
    await expect(page.getByText("Choose a period of at most one year"), q).toBeVisible();
  }
  const stranger = await browser.newContext({ baseURL: "http://127.0.0.1:3100", extraHTTPHeaders: ip() });
  for (const path of [`receipt/deposit/${c.deposit}`, `statement?from=${today()}&to=${today()}`]) {
    const r = await stranger.request.get(`/app/documents/${path}`, { maxRedirects: 0 });
    expect([r.status(), r.headers().location], path).toEqual([303, "/login"]);
  }
  await stranger.close();
});

test("nothing is produced from an unverified ledger", async ({ page, browser }) => {
  const c = await customer();
  await signIn(page, c);
  await owner.query("insert into ledger_checks(ledger_seq,problems,detail) values (1,1,'altered transaction 7')");
  for (const path of [`statement?from=${today()}&to=${today()}`, `receipt/deposit/${c.deposit}`]) {
    await page.goto(`/app/documents/${path}`);
    await expect(page.getByText("Documents are not available right now")).toBeVisible();
    await expect(page.getByText("altered transaction")).toHaveCount(0);
  }
  const { page: admin } = await adminPage(browser, "AUDITOR");
  await admin.goto("/reports");
  await expect(admin.getByTestId("verification")).toContainText("1 PROBLEM(S). altered transaction 7");
  await expect(admin.getByRole("heading", { name: "Position" })).toHaveCount(0);
  await admin.getByRole("button", { name: "Export CSV" }).click();
  await expect(admin.getByText("Nothing is exported until it passes.").first()).toBeVisible();
});

test("staff see the position and movements, and every export is recorded", async ({ browser }, info) => {
  const c = await customer();
  const { page, id } = await adminPage(browser, "FINANCE");
  await page.goto("/reports");
  await expect(page.getByTestId("verification")).toContainText("no problems");
  const row = page.getByRole("region", { name: "Position" }).getByRole("row").filter({ hasText: c.symbol });
  await expect(row).toContainText("1.5");
  await page.screenshot({ path: info.outputPath("reports.png"), fullPage: true });
  await check(page);
  await page.getByLabel("Report").selectOption("LEDGER");
  const wait = page.waitForEvent("download");
  await page.getByRole("button", { name: "Export CSV" }).click();
  const text = (await content(await wait)).toString("utf8");
  expect(text).toContain(c.txid);
  expect(text).not.toContain("@");
  const exports = async () =>
    (await one("select count(*)::int n from audit_logs where action = 'report.exported' and actor_id = $1", [id])).n;
  expect(await exports()).toBe(1);
  await page.goto("/reports?from=2026-01-05&to=2026-01-01");
  await expect(page.getByText("Choose a period of at most one year")).toBeVisible();
  await page.goto("/reports?error=<script>");
  await expect(page.getByRole("heading", { name: "Reports" })).toBeVisible();

  const form = { kind: "LEDGER", from: today(), to: today() };
  for (const site of ["cross-site", "same-site", "none", ""]) {
    const r = await page.request.post("/reports/export", {
      form,
      headers: { "sec-fetch-site": site },
      maxRedirects: 0,
    });
    expect(r.status(), site).toBe(403);
  }
  expect((await page.request.get("/reports/export")).status()).toBe(405);
  await owner.query("update admin_sessions set reauth_at = now() - interval '6 minutes' where admin_id = $1", [id]);
  await page.goto("/reports");
  await page.getByRole("button", { name: "Export CSV" }).click();
  await page.waitForURL("**/confirm?from=/reports");
  expect(await exports()).toBe(1);

  for (const role of ["SUPPORT", "COMPLIANCE"]) {
    const { page: other } = await adminPage(browser, role);
    const r = await other.request.post("/reports/export", {
      form,
      headers: { "sec-fetch-site": "same-origin" },
      maxRedirects: 0,
    });
    expect(r.headers().location, role).toContain("error=FORBIDDEN");
  }
  const stranger = await browser.newContext({ baseURL: "http://127.0.0.1:3101" });
  const r = await stranger.request.post("/reports/export", {
    form,
    headers: { "sec-fetch-site": "same-origin" },
    maxRedirects: 0,
  });
  expect(r.headers().location).toBe("/login");
  await stranger.close();
});
