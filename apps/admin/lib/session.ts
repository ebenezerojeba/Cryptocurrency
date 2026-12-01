import "server-only";
import { AdminError, createAdmin } from "@platform/admin";
import { clientIp, readSiteConfig } from "@platform/http";
import { cookies, headers } from "next/headers";
import { redirect } from "next/navigation";
import pg from "pg";
import { cache } from "react";

interface Services {
  config: ReturnType<typeof readSiteConfig>;
  admin: ReturnType<typeof createAdmin>;
}
const holder = globalThis as unknown as { adminServices?: Services };

export function services(): Services {
  if (!holder.adminServices) {
    const config = readSiteConfig(process.env, "ADMIN");
    const pool = new pg.Pool({ connectionString: config.databaseUrl, max: 10 });
    holder.adminServices = {
      config,
      admin: createAdmin({
        pool,
        encryptionKey: config.encryptionKey,
        origin: config.origin,
        issuer: "Administration",
      }),
    };
  }
  return holder.adminServices;
}

const cookieName = () => (services().config.secure ? "__Host-admin_session" : "admin_session");

/** Strict: the cookie is not sent when arriving from any other site. No expiry: it ends with the browser. */
export async function setSession(token: string): Promise<void> {
  (await cookies()).set(cookieName(), token, {
    httpOnly: true,
    secure: services().config.secure,
    sameSite: "strict",
    path: "/",
  });
}
export const getSession = async (): Promise<string> => (await cookies()).get(cookieName())?.value ?? "";
export async function clearSession(): Promise<void> {
  (await cookies()).set(cookieName(), "", {
    httpOnly: true,
    secure: services().config.secure,
    sameSite: "strict",
    path: "/",
    maxAge: 0,
  });
}

export async function request(): Promise<{ ip: string; userAgent: string }> {
  const h = await headers();
  return {
    ip: clientIp(h.get("x-forwarded-for"), services().config.proxyHops),
    userAgent: h.get("user-agent") ?? "unknown",
  };
}

export interface Me {
  token: string;
  adminId: string;
  permissions: string[];
}

export const currentAdmin = cache(async (): Promise<Me | null> => {
  const token = await getSession();
  if (!token) return null;
  try {
    return { token, ...(await services().admin.me(token)) };
  } catch (e) {
    if (e instanceof AdminError && e.code === "UNAUTHENTICATED") return null;
    throw e;
  }
});

/** Called by every page. Missing permission is checked here for a clear page, and again by the database. */
export async function requireAdmin(permission?: string): Promise<Me> {
  const me = await currentAdmin();
  if (!me) redirect("/login");
  if (permission && !me.permissions.includes(permission)) redirect("/denied");
  return me;
}
