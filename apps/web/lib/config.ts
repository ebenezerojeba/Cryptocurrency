export interface Config {
  appEnv: "development" | "staging" | "production";
  databaseUrl: string;
  encryptionKey: Buffer;
  origin: string;
  secure: boolean;
  proxyHops: number;
}

/** Fails loudly rather than starting half-configured. */
export function readConfig(env: Record<string, string | undefined>): Config {
  const need = (name: string): string => {
    const v = env[name];
    if (!v) throw new Error(`Missing environment variable ${name}`);
    return v;
  };
  const appEnv = need("APP_ENV");
  if (appEnv !== "development" && appEnv !== "staging" && appEnv !== "production") {
    throw new Error("APP_ENV must be development, staging or production");
  }
  const key = need("FIELD_ENCRYPTION_KEY_WEB");
  if (!/^[0-9a-f]{64}$/.test(key)) throw new Error("FIELD_ENCRYPTION_KEY_WEB must be 64 hex characters");
  const origin = new URL(need("WEB_ORIGIN"));
  const secure = origin.protocol === "https:";
  const proxyHops = Number(env.TRUSTED_PROXY_HOPS ?? "0");
  if (!Number.isInteger(proxyHops) || proxyHops < 0) throw new Error("TRUSTED_PROXY_HOPS must be a whole number");
  if (appEnv !== "development") {
    if (!secure) throw new Error("WEB_ORIGIN must use https outside development");
    // Without a proxy we control, clients could forge their address and evade rate limits.
    if (proxyHops < 1) throw new Error("TRUSTED_PROXY_HOPS must be at least 1 outside development");
  }
  return {
    appEnv,
    databaseUrl: need("DATABASE_URL_WEB"),
    encryptionKey: Buffer.from(key, "hex"),
    origin: origin.origin,
    secure,
    proxyHops,
  };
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
