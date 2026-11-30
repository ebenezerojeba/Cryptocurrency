import "server-only";
import { createAuth } from "@platform/auth";
import pg from "pg";
import { brand } from "../brand";
import { type Config, readConfig } from "./config";

interface Services {
  config: Config;
  pool: pg.Pool;
  auth: ReturnType<typeof createAuth>;
}

// Survives hot reloads in development, so each reload does not open another pool.
const holder = globalThis as unknown as { platformServices?: Services };

export function services(): Services {
  if (!holder.platformServices) {
    const config = readConfig(process.env);
    const pool = new pg.Pool({ connectionString: config.databaseUrl, max: 10 });
    const auth = createAuth({
      pool,
      encryptionKey: config.encryptionKey,
      origin: config.origin,
      issuer: brand.name,
    });
    holder.platformServices = { config, pool, auth };
  }
  return holder.platformServices;
}
