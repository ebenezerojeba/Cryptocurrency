/**
 * Checks a production environment before anything starts. Reports problems by setting name only: a value is never
 * repeated, so the report can be pasted into a ticket.
 */
export interface Preflight {
  ok: boolean;
  problems: string[];
}

const SERVICES = ["web", "admin", "worker", "verifier", "signer"] as const;
const HEX64 = /^[0-9a-f]{64}$/i;

function dbUrl(env: Record<string, string | undefined>, name: string, problems: string[]): URL | null {
  const v = env[name];
  if (!v) {
    problems.push(`${name} is not set`);
    return null;
  }
  try {
    const u = new URL(v);
    if (!/^postgres(ql)?:$/.test(u.protocol)) problems.push(`${name} is not a PostgreSQL address`);
    if (!["require", "verify-ca", "verify-full"].includes(u.searchParams.get("sslmode") ?? "")) {
      problems.push(`${name} must use TLS (sslmode=require or stricter)`);
    }
    if (!u.password || u.password.length < 20)
      problems.push(`${name} needs a generated password of at least 20 characters`);
    return u;
  } catch {
    problems.push(`${name} is not a valid address`);
    return null;
  }
}

export function preflight(env: Record<string, string | undefined>): Preflight {
  const problems: string[] = [];
  if (env.APP_ENV !== "production") problems.push("APP_ENV must be production");

  // Sites
  const origins: URL[] = [];
  for (const name of ["WEB_ORIGIN", "ADMIN_ORIGIN"]) {
    try {
      const u = new URL(env[name] ?? "");
      if (u.protocol !== "https:") problems.push(`${name} must use https`);
      if (u.pathname !== "/" || u.search || u.hash) problems.push(`${name} must be an origin only, without a path`);
      origins.push(u);
    } catch {
      problems.push(`${name} is not set to an https origin`);
    }
  }
  if (origins.length === 2 && origins[0]?.hostname === origins[1]?.hostname) {
    problems.push("WEB_ORIGIN and ADMIN_ORIGIN must be different host names, so their cookies stay apart");
  }
  if (!/^[1-9]$/.test(env.TRUSTED_PROXY_HOPS ?? "")) {
    problems.push("TRUSTED_PROXY_HOPS must be the number of proxies in front of the sites (1 to 9)");
  }

  // One database login per service, none of them the owner
  const users = new Map<string, string>();
  for (const s of SERVICES) {
    const u = dbUrl(env, `DATABASE_URL_${s.toUpperCase()}`, problems);
    if (u) users.set(s, decodeURIComponent(u.username));
  }
  if (new Set(users.values()).size !== users.size) problems.push("each service must use its own database login");
  for (const [s, user] of users) {
    if (user !== `cp_${s}`) problems.push(`DATABASE_URL_${s.toUpperCase()} must use the login cp_${s}`);
  }
  for (const name of ["DATABASE_URL_MIGRATE", "DATABASE_URL_SUPERUSER"]) {
    if (env[name])
      problems.push(`${name} belongs to deployment only and must not be in the running services' settings`);
  }

  // Encryption keys
  const keys = ["FIELD_ENCRYPTION_KEY_WEB", "FIELD_ENCRYPTION_KEY_ADMIN"];
  for (const k of keys) if (!HEX64.test(env[k] ?? "")) problems.push(`${k} must be 64 hexadecimal characters`);
  if (env[keys[0] ?? ""] && env[keys[0] ?? ""] === env[keys[1] ?? ""])
    problems.push("the two field encryption keys must differ");

  // Providers: nothing simulated in production
  for (const p of ["KYC_PROVIDER", "CUSTODY_PROVIDER", "AML_PROVIDER"]) {
    if (!env[p]) problems.push(`${p} is not set`);
    else if (env[p]?.toUpperCase() === "SANDBOX") problems.push(`${p} must not be the sandbox in production`);
  }
  if (env.CUSTODY_SANDBOX_NODE) problems.push("CUSTODY_SANDBOX_NODE must not be set in production");
  for (const s of ["KYC_WEBHOOK_SECRET", "CUSTODY_WEBHOOK_SECRET"]) {
    if ((env[s] ?? "").length < 32) problems.push(`${s} must be at least 32 characters`);
  }
  for (const k of [
    "KYC_API_KEY",
    "AML_API_KEY",
    "CUSTODY_READ_API_KEY",
    "CUSTODY_SIGN_API_KEY",
    "CUSTODY_SIGN_SECRET_REF",
  ]) {
    if (!env[k]) problems.push(`${k} is not set`);
  }
  if (env.CUSTODY_READ_API_KEY && env.CUSTODY_READ_API_KEY === env.CUSTODY_SIGN_API_KEY) {
    problems.push("the custody read key and signing key must be different credentials");
  }

  // Mail and data
  if (!/^smtps?:\/\//.test(env.SMTP_URL ?? "")) problems.push("SMTP_URL must be an smtp:// or smtps:// address");
  if (env.MAIL_FOLDER) problems.push("MAIL_FOLDER writes mail to disk and must not be set in production");
  if (!/^[^@\s]+@[^@\s]+$/.test((env.MAIL_FROM ?? "").replace(/^.*<|>$/g, "")))
    problems.push("MAIL_FROM is not an address");
  if (env.MARKET_DATA === "off") problems.push("MARKET_DATA is off: customers would see no values");
  if (env.CHAT_URL && !env.CHAT_URL.startsWith("https://")) problems.push("CHAT_URL must use https");

  return { ok: problems.length === 0, problems };
}
