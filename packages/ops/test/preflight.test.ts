import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { preflight } from "../src/preflight.ts";

const pw = () => randomBytes(18).toString("base64url");
const db = (login: string) => `postgresql://${login}:${pw()}@db.internal:5432/crypto?sslmode=verify-full`;
const GOOD = (): Record<string, string> => ({
  APP_ENV: "production",
  WEB_ORIGIN: "https://example.com",
  ADMIN_ORIGIN: "https://ops.example.com",
  TRUSTED_PROXY_HOPS: "1",
  DATABASE_URL_WEB: db("cp_web"),
  DATABASE_URL_ADMIN: db("cp_admin"),
  DATABASE_URL_WORKER: db("cp_worker"),
  DATABASE_URL_VERIFIER: db("cp_verifier"),
  DATABASE_URL_SIGNER: db("cp_signer"),
  FIELD_ENCRYPTION_KEY_WEB: randomBytes(32).toString("hex"),
  FIELD_ENCRYPTION_KEY_ADMIN: randomBytes(32).toString("hex"),
  KYC_PROVIDER: "ACME_KYC",
  CUSTODY_PROVIDER: "ACME_CUSTODY",
  AML_PROVIDER: "ACME_AML",
  KYC_WEBHOOK_SECRET: randomBytes(24).toString("hex"),
  CUSTODY_WEBHOOK_SECRET: randomBytes(24).toString("hex"),
  KYC_API_KEY: "k1",
  AML_API_KEY: "k2",
  CUSTODY_READ_API_KEY: "k3",
  CUSTODY_SIGN_API_KEY: "k4",
  CUSTODY_SIGN_SECRET_REF: "vault://signing",
  SMTP_URL: "smtps://mail.example.com:465",
  MAIL_FROM: "Example <no-reply@example.com>",
});

describe("production pre-flight", () => {
  it("passes a complete production setting", () => {
    expect(preflight(GOOD())).toEqual({ ok: true, problems: [] });
  });
  it("finds each kind of mistake, by setting name", () => {
    const cases: [string, (e: Record<string, string>) => void, RegExp][] = [
      ["not production", (e) => (e.APP_ENV = "staging"), /APP_ENV/],
      ["http origin", (e) => (e.WEB_ORIGIN = "http://example.com"), /WEB_ORIGIN must use https/],
      [
        "origin with a path",
        (e) => (e.ADMIN_ORIGIN = "https://ops.example.com/admin"),
        /ADMIN_ORIGIN must be an origin only/,
      ],
      ["one host", (e) => (e.ADMIN_ORIGIN = "https://example.com"), /different host names/],
      ["no proxy count", (e) => (e.TRUSTED_PROXY_HOPS = "0"), /TRUSTED_PROXY_HOPS/],
      [
        "no TLS",
        (e) => (e.DATABASE_URL_WEB = (e.DATABASE_URL_WEB ?? "").replace("verify-full", "disable")),
        /DATABASE_URL_WEB must use TLS/,
      ],
      [
        "weak password",
        (e) => (e.DATABASE_URL_SIGNER = "postgresql://cp_signer:short@db:5432/x?sslmode=require"),
        /DATABASE_URL_SIGNER needs a generated password/,
      ],
      ["shared login", (e) => (e.DATABASE_URL_ADMIN = db("cp_web")), /own database login/],
      [
        "owner login",
        (e) => (e.DATABASE_URL_WORKER = db("cp_migrate")),
        /DATABASE_URL_WORKER must use the login cp_worker/,
      ],
      [
        "deploy credential",
        (e) => (e.DATABASE_URL_MIGRATE = db("cp_migrate")),
        /DATABASE_URL_MIGRATE belongs to deployment only/,
      ],
      [
        "superuser",
        (e) => (e.DATABASE_URL_SUPERUSER = db("postgres")),
        /DATABASE_URL_SUPERUSER belongs to deployment only/,
      ],
      ["short key", (e) => (e.FIELD_ENCRYPTION_KEY_WEB = "abc"), /FIELD_ENCRYPTION_KEY_WEB must be 64/],
      ["same keys", (e) => (e.FIELD_ENCRYPTION_KEY_ADMIN = e.FIELD_ENCRYPTION_KEY_WEB ?? ""), /must differ/],
      ["sandbox custody", (e) => (e.CUSTODY_PROVIDER = "SANDBOX"), /CUSTODY_PROVIDER must not be the sandbox/],
      ["sandbox kyc", (e) => (e.KYC_PROVIDER = "sandbox"), /KYC_PROVIDER must not be the sandbox/],
      ["no aml", (e) => delete e.AML_PROVIDER, /AML_PROVIDER is not set/],
      ["sandbox node", (e) => (e.CUSTODY_SANDBOX_NODE = "http://127.0.0.1:8545"), /CUSTODY_SANDBOX_NODE/],
      ["short secret", (e) => (e.KYC_WEBHOOK_SECRET = "x"), /KYC_WEBHOOK_SECRET/],
      ["one custody key", (e) => (e.CUSTODY_SIGN_API_KEY = e.CUSTODY_READ_API_KEY ?? ""), /read key and signing key/],
      ["mail to disk", (e) => (e.MAIL_FOLDER = ".local/mail"), /MAIL_FOLDER/],
      ["no smtp", (e) => delete e.SMTP_URL, /SMTP_URL/],
      ["no market data", (e) => (e.MARKET_DATA = "off"), /MARKET_DATA/],
      ["http chat", (e) => (e.CHAT_URL = "http://chat.example.com"), /CHAT_URL must use https/],
    ];
    for (const [name, change, problem] of cases) {
      const env = GOOD();
      change(env);
      const r = preflight(env);
      expect(r.ok, name).toBe(false);
      expect(r.problems.join("\n"), name).toMatch(problem);
    }
  });
  it("never repeats a value, so a report can be shared", () => {
    const env = GOOD();
    env.DATABASE_URL_WEB = (env.DATABASE_URL_WEB ?? "").replace("verify-full", "disable");
    env.FIELD_ENCRYPTION_KEY_ADMIN = env.FIELD_ENCRYPTION_KEY_WEB ?? "";
    env.KYC_WEBHOOK_SECRET = "tiny-secret";
    const text = preflight(env).problems.join("\n");
    for (const v of Object.values(env)) if (v.length > 6) expect(text).not.toContain(v);
    expect(text).not.toContain("tiny-secret");
  });
  it("refuses everything when nothing is set", () => {
    const r = preflight({});
    expect(r.ok).toBe(false);
    expect(r.problems.length).toBeGreaterThan(15);
  });
});
