import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import AxeBuilder from "@axe-core/playwright";
import { secp256k1 } from "@noble/curves/secp256k1.js";
import { keccak_256 } from "@noble/hashes/sha3.js";
import { type Browser, test as base, expect, type Page } from "@playwright/test";
import { hex } from "@scure/base";
import * as OTPAuth from "otpauth";
import pg from "pg";
import { encrypt, hashPassword } from "../packages/auth/src/crypto.ts";
import { toChecksum, validAddress } from "../packages/wallet/src/address.ts";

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
test.use({ baseURL: WEB });
test.beforeAll(async () => {
  hash = await hashPassword(PASSWORD);
  await owner.query(
    "update jurisdictions set deposits_enabled = true, deposits_evidence = 'TEST ONLY evidence' where code = 'GB'",
  );
});
const ip = () => ({ "x-forwarded-for": `10.${[...randomBytes(3)].join(".")}` });
const one = async (text: string, params: unknown[] = []) => (await owner.query(text, params)).rows[0];
const tag = () => randomBytes(3).toString("hex").toUpperCase();

async function adminPage(browser: Browser, role: string): Promise<Page> {
  const email = `${randomUUID()}@admin.invalid`;
  const { id } = await one("insert into admin_users(email,name,status) values ($1,'Test','ACTIVE') returning id", [
    email,
  ]);
  const secret = new OTPAuth.Secret({ size: 20 });
  await owner.query("insert into admin_credentials values ($1,$2,$3,0)", [
    id,
    hash,
    encrypt(key, `admin-totp:${id}`, secret.base32),
  ]);
  await owner.query("insert into admin_user_roles values ($1,$2)", [id, role]);
  const page = await (await browser.newContext({ baseURL: ADMIN, extraHTTPHeaders: ip() })).newPage();
  await page.goto("/login");
  await page.getByLabel("Email address").fill(email);
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByLabel("6-digit code").fill(new OTPAuth.TOTP({ secret }).generate());
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.waitForURL(`${ADMIN}/`);
  return page;
}
async function customer(verified = true): Promise<{ id: string; email: string }> {
  const email = `${randomUUID()}@test.invalid`;
  const { id } = await one("insert into users(email,email_verified_at) values ($1,now()) returning id", [email]);
  await owner.query("insert into user_credentials(user_id,password_hash) values ($1,$2)", [id, hash]);
  await owner.query("insert into user_profiles values ($1,'Ada','Obi','1990-05-01','+442079460018','GB','UTC')", [id]);
  if (verified) {
    await owner.query(
      "insert into kyc_records(user_id,provider,provider_ref,status,result_version,documents,expires_at) values ($1,'SANDBOX',$2,'APPROVED',1,'{PASSPORT,NATIONAL_ID,PROOF_OF_ADDRESS}','2040-01-01')",
      [id, randomUUID()],
    );
  }
  return { id, email };
}
async function signIn(page: Page, email: string): Promise<void> {
  await page.context().setExtraHTTPHeaders(ip());
  await page.goto("/login");
  await page.getByLabel("Email address").fill(email);
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.waitForURL("**/app");
}
/** An open pair, created directly. The browser path is covered by the first test. */
async function openPair(family = "EVM"): Promise<{ id: string; symbol: string; network: string; chainId: number }> {
  const [symbol, network] = [`S${tag()}`, `Testnet ${tag()}`];
  const chainId = randomBytes(4).readUInt32BE() + 1;
  const a = await one("insert into assets(symbol,name,active) values ($1,'Test asset',true) returning id", [symbol]);
  const n = await one(
    "insert into networks(code,name,family,chain_id,is_test,active) values ($1,$2,$3,$4,true,true) returning id",
    [tag() + tag(), network, family, family === "EVM" ? chainId : null],
  );
  const v = await one(
    "insert into custody_vaults(provider,external_ref,kind,label) values ('SANDBOX',$1,'CUSTOMER','Test') returning id",
    [randomUUID()],
  );
  const p = await one(
    "insert into asset_networks(asset_id,network_id,decimals,required_confirmations,min_deposit,vault_id,deposits_enabled) values ($1,$2,8,3,50000000,$3,true) returning id",
    [a.id, n.id, v.id],
  );
  return { id: p.id, symbol, network, chainId };
}
async function withWorker(run: () => Promise<void>): Promise<void> {
  const child = spawn(process.execPath, ["scripts/app.ts", "worker"], {
    env: {
      ...process.env,
      APP_ENV: "development",
      DATABASE_URL_WORKER: onTest("DATABASE_URL_WORKER"),
      MARKET_DATA: "off",
      CUSTODY_PROVIDER: "SANDBOX",
      MAIL_FOLDER: ".local/e2e-mail",
    },
    stdio: "ignore",
  });
  try {
    await run();
  } finally {
    if (process.platform === "win32") spawn("taskkill", ["/pid", String(child.pid), "/t", "/f"], { stdio: "ignore" });
    else child.kill("SIGTERM");
  }
}
const open = (page: Page, title: string) => page.locator("summary", { hasText: title }).first().click();

test("two administrators add an asset, a customer gets an address, and a pause takes effect at once", async ({
  page,
  browser,
}) => {
  test.setTimeout(240_000);
  const maker = await adminPage(browser, "FINANCE");
  const checker = await adminPage(browser, "FINANCE");
  const [symbol, net, vault] = [`S${tag()}`, `Testnet ${tag()}`, `Vault ${tag()}`];
  const approve = async (about: string) => {
    await expect(maker.getByText("Someone else must approve it").last()).toBeVisible();
    await checker.goto("/approvals");
    const card = checker.getByTestId("approval").filter({ hasText: "Waiting for" }).filter({ hasText: about }).first();
    const text = (await card.textContent()) ?? "";
    await card.getByRole("button", { name: "Approve" }).click();
    await expect(
      checker.getByTestId("approval").filter({ hasText: "Waiting for" }).filter({ hasText: about }),
    ).toHaveCount(0);
    await maker.goto("/assets");
    return text;
  };
  await maker.goto("/assets");
  await open(maker, "Request a new asset");
  await maker.getByLabel("Symbol").fill(symbol.toLowerCase());
  await maker.locator("#asset-name").fill("Test asset");
  await maker.locator("#asset-reason").fill(REASON);
  await maker
    .locator("form", { has: maker.locator("#asset-reason") })
    .getByRole("button")
    .click();
  await approve(symbol);
  await open(maker, "Request a new network");
  await maker.getByLabel("Code").fill(`N${tag()}${tag()}`);
  await maker.locator("#network-name").fill(net);
  await maker.getByLabel("Type").selectOption("EVM");
  await maker.getByLabel("Chain ID").fill(String(randomBytes(4).readUInt32BE() + 1));
  await maker.locator("#network-reason").fill(REASON);
  await maker
    .locator("form", { has: maker.locator("#network-reason") })
    .getByRole("button")
    .click();
  await approve(net);
  await open(maker, "Request a new vault");
  await maker.getByLabel("Label").fill(vault);
  await maker.getByLabel("Provider", { exact: true }).fill("sandbox");
  await maker.getByLabel("Provider's vault reference").fill(randomUUID());
  await maker.locator("#vault-reason").fill(REASON);
  await maker
    .locator("form", { has: maker.locator("#vault-reason") })
    .getByRole("button")
    .click();
  await approve(vault);
  await open(maker, "Request a new pair");
  const pairForm = maker.locator("form", { has: maker.locator("#pair-reason") });
  await pairForm.getByLabel("Asset").selectOption({ label: symbol });
  await pairForm.getByLabel("Network").selectOption({ label: `${net} (test)` });
  await pairForm.getByLabel("Decimals").fill("8");
  await pairForm.getByLabel("Confirmations").fill("3");
  await pairForm.getByLabel("Custody vault").selectOption({ label: `${vault} (SANDBOX)` });
  await pairForm.locator("#pair-reason").fill(REASON);
  await pairForm.getByRole("button").click();
  const summary = await approve(symbol);
  expect(summary).toContain(`${symbol} on ${net} (test)`);
  for (const card of [`asset ${symbol}`, `network ${net}`]) {
    const c = maker.getByTestId(card);
    await c.locator("summary", { hasText: "Request a change" }).click();
    await c.getByLabel("Active").selectOption("yes");
    await c.getByLabel("Reason").fill(REASON);
    await c.getByRole("button", { name: "Request approval" }).click();
    await approve(card.startsWith("asset") ? symbol : net);
  }
  const pair = maker.getByTestId(`${symbol} on ${net}`);
  await pair.locator("summary", { hasText: "Request a settings change" }).click();
  await pair.getByLabel("Minimum deposit").fill("0.123456789");
  await pair.getByLabel("Deposits enabled").selectOption("yes");
  await pair.getByLabel("Reason").first().fill(REASON);
  await pair.getByRole("button", { name: "Request approval" }).click();
  await expect(pair.getByText("at most 8 decimals")).toBeVisible();
  await pair.getByLabel("Minimum deposit").fill("0.5");
  await pair.getByRole("button", { name: "Request approval" }).click();
  expect(await approve(symbol)).toContain(`0.5 ${symbol}`);
  await expect(pair).toContainText("Deposits enabled");

  const c = await customer();
  await signIn(page, c.email);
  await page.goto("/app/deposits");
  await page.getByRole("link", { name: `Deposit ${symbol} on ${net}` }).click();
  await expect(page.getByText("TEST ONLY. This is not a real deposit address.")).toBeVisible();
  await page.getByRole("button", { name: "Create my deposit address" }).click();
  await expect(page.getByText("Your address is being created")).toBeVisible();
  await withWorker(async () => {
    await expect(page.getByTestId("deposit-address")).toBeVisible({ timeout: 30_000 });
  });
  const address = (await page.getByTestId("deposit-address").textContent()) ?? "";
  expect(validAddress("EVM", address, true)).toBe(true);
  await expect(page.getByAltText(`QR code of your ${symbol} address on ${net}`)).toBeVisible();
  await expect(page.getByText(`Send only ${symbol}, and only on ${net}.`)).toBeVisible();
  await expect(page.getByText(`0.5 ${symbol}`)).toBeVisible();
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"], { origin: WEB });
  await page.getByRole("button", { name: "Copy address" }).click();
  await expect(page.getByText("Address copied")).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(address);

  await maker.goto("/assets");
  await pair.locator("summary", { hasText: "Pause deposits now" }).click();
  await pair.getByLabel("Reason").last().fill(REASON);
  await pair.getByRole("button", { name: "Pause deposits" }).click();
  await expect(pair).toContainText("Deposits paused");
  await page.reload();
  await expect(page.getByTestId("deposit-address")).toHaveCount(0);
  expect(await page.content()).not.toContain(address);
  await maker.context().close();
  await checker.context().close();
});

test("tells each customer why they cannot deposit, and shows no address", async ({ page }) => {
  const p = await openPair();
  const c = await customer(false);
  await signIn(page, c.email);
  await page.goto("/app/deposits");
  await expect(page.getByText("Verify your identity before depositing.")).toBeVisible();
  await page.goto(`/app/deposits/${p.id}`);
  await expect(page.getByText("Verify your identity before depositing.")).toBeVisible();
  await expect(page.getByRole("button", { name: "Create my deposit address" })).toHaveCount(0);
  await owner.query("insert into deposit_addresses(user_id,asset_network_id,address) values ($1,$2,$3)", [
    c.id,
    p.id,
    "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed",
  ]);
  await page.reload();
  expect(await page.content()).not.toContain("0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed");
});

test("a customer cannot see another's address or open an unknown pair", async ({ page }) => {
  const p = await openPair();
  const theirs = toChecksum(`0x${randomBytes(20).toString("hex")}`);
  const other = await customer();
  await owner.query("insert into deposit_addresses(user_id,asset_network_id,address) values ($1,$2,$3)", [
    other.id,
    p.id,
    theirs,
  ]);
  await signIn(page, (await customer()).email);
  for (const path of ["/app/deposits", `/app/deposits/${p.id}`, "/app/wallets"]) {
    await page.goto(path);
    expect(await page.content()).not.toContain(theirs);
  }
  for (const bad of [randomUUID(), "x"]) {
    await page.goto(`/app/deposits/${bad}`);
    await expect(page.getByRole("heading", { name: "Page not found" })).toBeVisible();
  }
});

test.describe("external wallet", () => {
  function wallet() {
    const secret = secp256k1.utils.randomSecretKey();
    const address = `0x${hex.encode(keccak_256(secp256k1.getPublicKey(secret, false).slice(1)).slice(12))}`;
    const sign = (data: string): string => {
      const text = hex.decode(data.slice(2));
      const digest = keccak_256(
        new Uint8Array([...new TextEncoder().encode(`\x19Ethereum Signed Message:\n${text.length}`), ...text]),
      );
      const s = secp256k1.sign(digest, secret, { prehash: false, format: "recovered" });
      return `0x${hex.encode(s.slice(1))}${(27 + (s[0] ?? 0)).toString(16)}`;
    };
    return { address, sign };
  }
  /** Installs a wallet in the page that answers like a real extension and records every request. */
  async function install(page: Page, chainId: number) {
    const state = { mode: "ok" as "ok" | "decline" | "wrong", calls: [] as string[], message: "", w: wallet() };
    await page.exposeFunction("walletCall", (method: string, params: string[]) => {
      state.calls.push(method);
      if (method === "eth_requestAccounts") return [state.w.address];
      if (method === "eth_chainId") return `0x${chainId.toString(16)}`;
      if (method === "personal_sign") {
        if (state.mode === "decline") return null;
        state.message = Buffer.from(String(params[0]).slice(2), "hex").toString("utf8");
        return (state.mode === "wrong" ? wallet() : state.w).sign(String(params[0]));
      }
      throw new Error(`unexpected ${method}`);
    });
    await page.addInitScript(() => {
      const provider = {
        async request({ method, params }: { method: string; params?: unknown[] }) {
          const r = await (window as unknown as { walletCall(m: string, p: unknown[]): Promise<unknown> }).walletCall(
            method,
            params ?? [],
          );
          if (r === null) throw new Error("User rejected");
          return r;
        },
      };
      const announce = () =>
        window.dispatchEvent(
          new CustomEvent("eip6963:announceProvider", {
            detail: { info: { uuid: "t", name: "Test Wallet" }, provider },
          }),
        );
      window.addEventListener("eip6963:requestProvider", announce);
    });
    return state;
  }
  test("connects by signature only, is not a balance, and can be removed", async ({ page }) => {
    const p = await openPair();
    const state = await install(page, p.chainId);
    await signIn(page, (await customer()).email);
    await page.goto("/app/wallets");
    const connect = page.getByRole("button", { name: "Connect Test Wallet" });
    state.mode = "decline";
    await connect.click();
    await expect(page.getByText("The wallet declined the request")).toBeVisible();
    state.mode = "wrong";
    await connect.click();
    await expect(page.getByText("The signature does not match that wallet.")).toBeVisible();
    await expect(page.getByTestId("wallet")).toHaveCount(0);
    state.mode = "ok";
    await connect.click();
    await expect(page.getByTestId("wallet")).toContainText(toChecksum(state.w.address));
    expect(state.message).toContain("127.0.0.1:3100 wants you to sign in");
    expect(state.message).toContain("does not move funds");
    // The whole point: nothing but identity requests ever reaches the wallet.
    expect([...new Set(state.calls)].sort()).toEqual(["eth_chainId", "eth_requestAccounts", "personal_sign"]);
    await expect(page.getByText("You have no holdings yet.")).toBeVisible();
    await page.getByRole("button", { name: "Remove" }).click();
    await expect(page.getByTestId("wallet")).toHaveCount(0);
  });
  test("refuses an unsupported network and a wallet used by someone else", async ({ page }) => {
    const state = await install(page, 987_654_321_987);
    await signIn(page, (await customer()).email);
    await page.goto("/app/wallets");
    await page.getByRole("button", { name: "Connect Test Wallet" }).click();
    await expect(page.getByText("The network selected in your wallet is not supported.")).toBeVisible();
    expect(state.calls).not.toContain("personal_sign");
    const other = await customer();
    await owner.query("insert into wallet_connections(user_id,address,chain_id,verified_at) values ($1,$2,1,now())", [
      other.id,
      state.w.address,
    ]);
    await owner.query(
      "insert into networks(code,name,family,chain_id,active) values ($1,'T','EVM',987654321987,true) on conflict (chain_id) where chain_id is not null do update set active = true",
      [tag() + tag()],
    );
    await page.getByRole("button", { name: "Connect Test Wallet" }).click();
    await expect(page.getByText("already connected to an account")).toBeVisible();
    await owner.query("update networks set active = false where chain_id = 987654321987");
  });
  test("says so when no wallet is installed", async ({ page }) => {
    await signIn(page, (await customer()).email);
    await page.goto("/app/wallets");
    await expect(page.getByText("No wallet was found in this browser.")).toBeVisible();
  });
});

test("the launch gate shows what is missing", async ({ browser }) => {
  const page = await adminPage(browser, "SUPER_ADMIN");
  await page.goto("/launch");
  await expect(page.getByText("Not all items are recorded.")).toBeVisible();
  await expect(page.getByText("This is not the production system.")).toBeVisible();
  await page.context().close();
});

for (const colorScheme of ["light", "dark"] as const) {
  test(`Phase 4 pages are accessible and fit the screen: ${colorScheme}`, async ({ page, browser }, info) => {
    test.setTimeout(180_000);
    const check = async (p: Page, path: string, name: string) => {
      await p.emulateMedia({ colorScheme });
      await p.goto(path);
      await p.evaluate(() => {
        for (const d of document.querySelectorAll("details")) d.open = true;
      });
      const overflow = await p.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      expect(overflow, `${name}: sideways scroll`).toBeLessThanOrEqual(0);
      const { violations } = await new AxeBuilder({ page: p })
        .withTags(["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"])
        .analyze();
      expect(
        violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.html.slice(0, 140)).join(" | ")}`),
        name,
      ).toEqual([]);
      if (process.env.SHOTS)
        await p.screenshot({
          path: `${process.env.SHOTS}/p4-${info.project.name}-${colorScheme}-${name}.png`,
          fullPage: name !== "assets",
        });
    };
    const c = await customer();
    await signIn(page, c.email);
    const p = await openPair("BITCOIN");
    await check(page, "/app/deposits", "deposits");
    await check(page, `/app/deposits/${p.id}`, "create");
    await owner.query("insert into deposit_addresses(user_id,asset_network_id,address) values ($1,$2,$3)", [
      c.id,
      p.id,
      `tb1q${randomBytes(19).toString("hex")}`,
    ]);
    await check(page, `/app/deposits/${p.id}`, "address");
    await owner.query("insert into wallet_connections(user_id,address,chain_id,verified_at) values ($1,$2,1,now())", [
      c.id,
      `0x${randomBytes(20).toString("hex")}`,
    ]);
    await check(page, "/app/wallets", "wallets");
    const admin = await adminPage(browser, "SUPER_ADMIN");
    await check(admin, "/assets", "assets");
    await check(admin, "/launch", "launch");
    await admin.context().close();
  });
}
