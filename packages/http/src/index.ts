export type AppEnv = "development" | "staging" | "production";
export interface SiteConfig {
  appEnv: AppEnv;
  databaseUrl: string;
  encryptionKey: Buffer;
  origin: string;
  secure: boolean;
  proxyHops: number;
}
type Env = Record<string, string | undefined>;

export function need(env: Env, name: string): string {
  const v = env[name];
  if (!v) throw new Error(`Missing environment variable ${name}`);
  return v;
}

export function readAppEnv(env: Env): AppEnv {
  const v = need(env, "APP_ENV");
  if (v !== "development" && v !== "staging" && v !== "production") {
    throw new Error("APP_ENV must be development, staging or production");
  }
  return v;
}

/** Fails loudly rather than starting half-configured. */
export function readSiteConfig(env: Env, site: "WEB" | "ADMIN"): SiteConfig {
  const appEnv = readAppEnv(env);
  const key = need(env, `FIELD_ENCRYPTION_KEY_${site}`);
  if (!/^[0-9a-f]{64}$/.test(key)) throw new Error(`FIELD_ENCRYPTION_KEY_${site} must be 64 hex characters`);
  const origin = new URL(need(env, `${site}_ORIGIN`));
  const secure = origin.protocol === "https:";
  const proxyHops = Number(env.TRUSTED_PROXY_HOPS ?? "0");
  if (!Number.isInteger(proxyHops) || proxyHops < 0) throw new Error("TRUSTED_PROXY_HOPS must be a whole number");
  if (appEnv !== "development") {
    if (!secure) throw new Error(`${site}_ORIGIN must use https outside development`);
    // Without a proxy we control, clients could forge their address and evade rate limits.
    if (proxyHops < 1) throw new Error("TRUSTED_PROXY_HOPS must be at least 1 outside development");
  }
  return {
    appEnv,
    databaseUrl: need(env, `DATABASE_URL_${site}`),
    encryptionKey: Buffer.from(key, "hex"),
    origin: origin.origin,
    secure,
    proxyHops,
  };
}

/** Stops a service that was pointed at the wrong database, such as development code at production data. */
export async function checkEnvironment(
  db: { query(text: string): Promise<{ rows: { name?: unknown }[] }> },
  appEnv: AppEnv,
): Promise<void> {
  const { rows } = await db.query("select name from platform_environment");
  if (rows[0]?.name !== appEnv) throw new Error(`APP_ENV is ${appEnv} but the database belongs to ${rows[0]?.name}`);
}

/** Each trusted proxy appends one address. Anything to the left of those was supplied by the client. */
export function clientIp(forwardedFor: string | null, hops: number): string {
  const parts = (forwardedFor ?? "")
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean);
  const ip = parts[parts.length - Math.max(hops, 1)];
  return ip && /^[0-9a-fA-F.:]{2,45}$/.test(ip) ? ip : "unknown";
}

/** A path on this site, or the home page. Never another site. */
export const localPath = (value: unknown): string =>
  typeof value === "string" && /^\/(?!\/)[A-Za-z0-9/_-]*$/.test(value) ? value : "/";
