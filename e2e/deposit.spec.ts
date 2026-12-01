import { type ChildProcess, spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import AxeBuilder from "@axe-core/playwright";
import { type Browser, expect, type Page, test } from "@playwright/test";
import * as OTPAuth from "otpauth";
import pg from "pg";
import { encrypt, hashPassword } from "../packages/auth/src/crypto.ts";
import { SimulatedChain } from "../packages/chain/src/simulator.ts";
import { toChecksum } from "../packages/wallet/src/address.ts";

process.loadEnvFile(".env");
const onTest = (name: string) => {
  const url = new URL(process.env[name] ?? "");
  url.pathname = "/crypto_test";
  return url.toString();
};
const PASSWORD = "long staple battery horse";
const owner = new pg.Pool({ connectionString: onTest("DATABASE_URL_MIGRATE"), max: 3 });
const key = Buffer.from(process.env.FIELD_ENCRYPTION_KEY_ADMIN ?? "", "hex");
const one = async (text: string, params: unknown[] = []) => (await owner.query(text, params)).rows[0];
const ip = () => ({ "x-forwarded-for": `10.${[...randomBytes(3)].join(".")}` });
test.use({ baseURL: "http://127.0.0.1:3100" });

async function adminPage(browser: Browser, role: string): Promise<Page> {
  const email = `${randomUUID()}@admin.invalid`;
  const { id } = await one("insert into admin_users(email,name,status) values ($1,'Test','ACTIVE') returning id", [
    email,
  ]);
  const secret = new OTPAuth.Secret({ size: 20 });
  await owner.query("insert into admin_credentials values ($1,$2,$3,0)", [
    id,
    await hashPassword(PASSWORD),
    encrypt(key, `admin-totp:${id}`, secret.base32),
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
async function setup(chainId: number) {
  await owner.query("update networks set active = false");
  await owner.query(
    "update jurisdictions set deposits_enabled = true, deposits_evidence = 'TEST ONLY evidence' where code = 'GB'",
  );
  const code = `E${randomBytes(6).toString("hex").toUpperCase()}`;
  const symbol = `D${randomBytes(3).toString("hex").toUpperCase()}`;
  const n = await one(
    "insert into networks(code,name,family,chain_id,is_test,active) values ($1,$2,'EVM',$3,true,true) returning id",
    [code, `Sim ${symbol}`, chainId],
  );
  const a = await one("insert into assets(symbol,name,active) values ($1,'Test',true) returning id", [symbol]);
  const v = await one(
    "insert into custody_vaults(provider,external_ref,kind,label) values ('SANDBOX',$1,'CUSTOMER','T') returning id",
    [code],
  );
  const p = await one(
    "insert into asset_networks(asset_id,network_id,decimals,required_confirmations,min_deposit,vault_id,deposits_enabled) values ($1,$2,8,3,100,$3,true) returning id",
    [a.id, n.id, v.id],
  );
  const email = `${randomUUID()}@test.invalid`;
  const u = await one("insert into users(email,email_verified_at) values ($1,now()) returning id", [email]);
  await owner.query("insert into user_credentials(user_id,password_hash) values ($1,$2)", [
    u.id,
    await hashPassword(PASSWORD),
  ]);
  await owner.query("insert into user_profiles values ($1,'Ada','Obi','1990-05-01','+442079460018','GB','UTC')", [
    u.id,
  ]);
  await owner.query(
    "insert into kyc_records(user_id,provider,provider_ref,status,result_version,documents,expires_at) values ($1,'SANDBOX',$2,'APPROVED',1,'{PASSPORT,NATIONAL_ID,PROOF_OF_ADDRESS}','2040-01-01')",
    [u.id, randomUUID()],
  );
  const address = toChecksum(`0x${randomBytes(20).toString("hex")}`);
  await owner.query("insert into deposit_addresses(user_id,asset_network_id,address) values ($1,$2,$3)", [
    u.id,
    p.id,
    address,
  ]);
  return { code, symbol, email, address, userId: u.id as string, pair: p.id as string };
}
async function signIn(page: Page, email: string) {
  await page.context().setExtraHTTPHeaders(ip());
  await page.goto("/login");
  await page.getByLabel("Email address").fill(email);
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.waitForURL("**/app");
}
const kill = (c: ChildProcess) => {
  if (process.platform === "win32") spawn("taskkill", ["/pid", String(c.pid), "/t", "/f"], { stdio: "ignore" });
  else c.kill("SIGTERM");
};

test("real processes detect, confirm, credit and review deposits", async ({ page, browser }) => {
  test.setTimeout(240_000);
  const chain = new SimulatedChain(randomBytes(4).readUInt32BE() + 1);
  const server = await chain.listen(0);
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const s = await setup(chain.chainId);
  const run = (app: string, extra: object) =>
    spawn(process.execPath, ["scripts/app.ts", app], {
      env: { ...process.env, APP_ENV: "development", ...extra },
      stdio: "ignore",
    });
  const children = [
    run("worker", {
      DATABASE_URL_WORKER: onTest("DATABASE_URL_WORKER"),
      MARKET_DATA: "off",
      MAIL_FOLDER: ".local/e2e-mail",
      AML_PROVIDER: "SANDBOX",
      [`RPC_URL_${s.code}`]: url,
      CUSTODY_PROVIDER: "SANDBOX",
      CUSTODY_SANDBOX_NODE: url,
    }),
  ];
  try {
    await signIn(page, s.email);
    await page.goto("/app/deposits");
    await expect(page.getByText("No deposits have been detected yet.")).toBeVisible();
    await expect
      .poll(
        async () =>
          (
            await one(
              "select count(*)::int n from chain_cursors c join networks w on w.id = c.network_id where w.code = $1",
              [s.code],
            )
          ).n,
        { timeout: 30_000 },
      )
      .toBe(1);
    const tx = chain.send(s.address, 150_000_000n);
    chain.mine(4);
    const row = page.getByTestId("deposit").filter({ hasText: tx });
    // Without reloading: a customer waiting on the page must see it arrive.
    await expect(row).toContainText("Pending: seen on the network", { timeout: 30_000 });
    await page.waitForTimeout(6000); // the first observer alone must never credit it
    await page.reload();
    await expect(row).toContainText("Pending: seen on the network");

    children.push(
      run("verifier", { DATABASE_URL_VERIFIER: onTest("DATABASE_URL_VERIFIER"), [`VERIFIER_RPC_URL_${s.code}`]: url }),
    );
    await expect(row).toContainText("Credited to your balance", { timeout: 40_000 });
    await page.goto("/app/wallets");
    await expect(page.getByRole("row", { name: new RegExp(s.symbol) })).toContainText("1.5");
    await page.goto("/app/transactions");
    await expect(page.getByText(tx)).toBeVisible();

    // A flagged deposit (the sandbox flags amounts ending in 13) is held until two people release it.
    const flagged = chain.send(s.address, 200_000_013n);
    chain.mine(4);
    await page.goto("/app/deposits");
    await expect(async () => {
      await page.reload();
      await expect(page.getByTestId("deposit").filter({ hasText: flagged })).toContainText("Under review by our team", {
        timeout: 1000,
      });
    }).toPass({ timeout: 40_000 });
    expect(await page.content()).not.toContain("SANDBOX_FLAG");
    const first = await adminPage(browser, "COMPLIANCE");
    await first.goto("/deposits");
    const card = first.getByTestId("review").filter({ hasText: flagged });
    await expect(card).toContainText("Flagged by screening");
    await card.locator("summary", { hasText: "Request release" }).click();
    await card.getByLabel("Reason").first().fill("Checked: false positive");
    await card.getByRole("button", { name: "Request approval" }).first().click();
    await expect(card.getByText("Someone else must approve it")).toBeVisible();
    const second = await adminPage(browser, "COMPLIANCE");
    await second.goto("/approvals");
    const request = second.getByTestId("approval").filter({ hasText: s.email }).first();
    await expect(request).toContainText(`${s.symbol} on Sim ${s.symbol}`);
    await request.getByRole("button", { name: "Approve" }).click();
    await expect(request).toContainText("Executed");
    await page.goto("/app/wallets");
    await expect(page.getByRole("row", { name: new RegExp(s.symbol) })).toContainText("3.50000013");
    await first.goto("/deposits");
    await expect(first.getByRole("row", { name: new RegExp(`Sim ${s.symbol} First`) })).toBeVisible();
    await expect(first.getByRole("row", { name: new RegExp(`Sim ${s.symbol} Second`) })).toBeVisible();
    await first.context().close();
    await second.context().close();
  } finally {
    for (const c of children) kill(c);
    server.close();
  }
});

test("a reported transaction hash is noted but never becomes a deposit", async ({ page }) => {
  const s = await setup(randomBytes(4).readUInt32BE() + 1);
  await signIn(page, s.email);
  await page.goto("/app/deposits");
  await page.getByLabel("Transaction hash").fill("0x1234");
  await page.getByRole("button", { name: "Report transaction" }).click();
  await expect(page.getByText("Enter the full transaction hash")).toBeVisible();
  const tx = randomBytes(32).toString("hex");
  await page.getByLabel("Transaction hash").fill(`0x${tx}`);
  await page.getByRole("button", { name: "Report transaction" }).click();
  await expect(page.getByText("Reported. We will look for this transaction.")).toBeVisible();
  await expect(page.getByTestId("claim")).toContainText(tx);
  await expect(page.getByTestId("deposit")).toHaveCount(0);
  await owner.query("update deposit_claims set created_at = now() - interval '25 hours' where user_id = $1", [
    s.userId,
  ]);
  await page.reload();
  await expect(page.getByTestId("claim")).toContainText("Not found on this network");
});

test("a customer sees only their own deposits, and never the internal reason", async ({ page }) => {
  const [mine, theirs] = [
    await setup(randomBytes(4).readUInt32BE() + 1),
    await setup(randomBytes(4).readUInt32BE() + 1),
  ];
  const add = async (x: typeof mine, reason: string) => {
    const tx = randomBytes(32).toString("hex");
    await owner.query(
      "insert into deposits(user_id,network_id,txid,output_index,asset_network_id,amount,status,reason) select $1, network_id, $2, 0, id, 500, 'UNDER_REVIEW', $3 from asset_networks where id = $4",
      [x.userId, tx, reason, x.pair],
    );
    return tx;
  };
  const [a, b] = [await add(mine, "SCREENING_FLAGGED"), await add(theirs, "BELOW_MINIMUM")];
  await signIn(page, mine.email);
  await page.goto("/app/deposits");
  const html = await page.content();
  expect(html).toContain(a);
  expect(html).not.toContain(b);
  expect(html).not.toMatch(/SCREENING|FLAGGED/);
});

for (const colorScheme of ["light", "dark"] as const) {
  test(`deposit pages are accessible and fit the screen: ${colorScheme}`, async ({ page, browser }, info) => {
    test.setTimeout(120_000);
    const s = await setup(randomBytes(4).readUInt32BE() + 1);
    for (const status of ["PENDING", "CONFIRMING", "CONFIRMED", "UNDER_REVIEW", "FAILED"]) {
      await owner.query(
        "insert into deposits(user_id,network_id,txid,output_index,asset_network_id,amount,status,reason,confirmations) select $1, network_id, $2, 0, id, 123456789012345, $3, 'BELOW_MINIMUM', 2 from asset_networks where id = $4",
        [s.userId, randomBytes(32).toString("hex"), status, s.pair],
      );
    }
    await owner.query(
      "insert into reconciliation_runs(asset_network_id,custody,ledger,liabilities,uncredited,status) values ($1,1,2,2,0,'SHORTFALL')",
      [s.pair],
    );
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
        await p.screenshot({ path: `${process.env.SHOTS}/p5-${info.project.name}-${colorScheme}-${name}.png` });
    };
    await signIn(page, s.email);
    await check(page, "/app/deposits", "customer");
    const admin = await adminPage(browser, "COMPLIANCE");
    await check(admin, "/deposits", "admin");
    await admin.context().close();
  });
}
