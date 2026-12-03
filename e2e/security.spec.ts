import { randomBytes } from "node:crypto";
import { type APIResponse, expect, test } from "@playwright/test";

// What every response from both sites must carry, whatever produced it: a page, a redirect, a file, a missing page.
const WEB = "http://127.0.0.1:3100";
const ADMIN = "http://127.0.0.1:3101";
const ip = () => ({ "x-forwarded-for": `10.${[...randomBytes(3)].join(".")}` });

function secured(r: APIResponse, where: string) {
  const h = r.headers();
  const csp = h["content-security-policy"] ?? "";
  for (const part of [
    "default-src 'self'",
    "object-src 'none'",
    "base-uri 'none'",
    "frame-ancestors 'none'",
    "form-action 'self'",
  ]) {
    expect(csp, `${where}: ${part}`).toContain(part);
  }
  expect(csp, where).toMatch(/script-src 'self' 'nonce-[A-Za-z0-9+/=]+' 'strict-dynamic'/);
  expect(csp, `${where}: no unsafe-inline scripts`).not.toMatch(/script-src[^;]*unsafe-inline/);
  expect(h, where).toMatchObject({
    "x-frame-options": "DENY",
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
    "cross-origin-opener-policy": "same-origin",
  });
  expect(h["permissions-policy"], where).toContain("camera=()");
  expect(h["x-powered-by"], where).toBeUndefined();
  expect(h.server ?? "", where).not.toMatch(/next|node|express/i);
}

test("every kind of response from both sites carries the security headers", async ({ playwright }) => {
  const web = await playwright.request.newContext({ baseURL: WEB, extraHTTPHeaders: ip() });
  const admin = await playwright.request.newContext({ baseURL: ADMIN, extraHTTPHeaders: ip() });
  const cases: [string, Promise<APIResponse>, number][] = [
    ["web home", web.get("/"), 200],
    ["web login", web.get("/login"), 200],
    ["web help", web.get("/help"), 200],
    ["web transparency", web.get("/transparency"), 200],
    ["web missing page", web.get(`/no-such-page-${randomBytes(3).toString("hex")}`), 404],
    ["web signed-out app page", web.get("/app", { maxRedirects: 0 }), 307],
    [
      "web signed-out file",
      web.get("/app/documents/statement?from=2026-01-01&to=2026-01-31", { maxRedirects: 0 }),
      303,
    ],
    ["web referral link", web.get("/r/ABCDEFGH", { maxRedirects: 0 }), 303],
    ["admin login", admin.get("/login"), 200],
    ["admin signed-out page", admin.get("/", { maxRedirects: 0 }), 307],
    ["admin missing page", admin.get(`/no-such-page-${randomBytes(3).toString("hex")}`), 404],
    ["admin export by GET", admin.get("/reports/export"), 405],
  ];
  for (const [where, response, status] of cases) {
    const r = await response;
    expect(r.status(), where).toBe(status);
    secured(r, where);
  }
  await web.dispose();
  await admin.dispose();
});

test("each page gets its own script nonce", async ({ playwright }) => {
  const web = await playwright.request.newContext({ baseURL: WEB, extraHTTPHeaders: ip() });
  const nonce = async () =>
    /'nonce-([^']+)'/.exec((await web.get("/login")).headers()["content-security-policy"] ?? "")?.[1];
  const [a, b] = [await nonce(), await nonce()];
  expect(a).toBeTruthy();
  expect(a).not.toBe(b);
  await web.dispose();
});

test("pages refuse to be framed by another site", async ({ page }) => {
  await page.setContent(
    `<iframe src="${WEB}/login" title="x"></iframe><iframe src="${ADMIN}/login" title="y"></iframe>`,
  );
  await page.waitForTimeout(1500);
  for (const frame of page.frames().slice(1)) {
    const text = await frame.evaluate(() => document.body?.textContent ?? "").catch(() => "");
    expect(text).not.toContain("Sign in");
  }
});

test("an unknown server action is refused without revealing anything about the server", async ({ playwright }) => {
  const web = await playwright.request.newContext({ baseURL: WEB, extraHTTPHeaders: ip() });
  const r = await web.post("/login", {
    headers: {
      origin: "https://evil.example",
      "next-action": "0".repeat(40),
      "content-type": "text/plain;charset=UTF-8",
    },
    data: "[]",
    maxRedirects: 0,
  });
  expect(r.status()).toBeGreaterThanOrEqual(400);
  expect(await r.text()).not.toMatch(/at \w+ \(|node_modules|\.ts:\d+/);
  await web.dispose();
});
