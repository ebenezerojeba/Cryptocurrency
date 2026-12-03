import "server-only";
import { AuthError, type Request, type Session } from "@platform/auth";
import { cookies, headers } from "next/headers";
import { redirect } from "next/navigation";
import { cache } from "react";
import { clientIp } from "./config";
import { services } from "./server";

export type CookieName = "session" | "device" | "challenge" | "referral";
const MAX_AGE: Record<CookieName, number> = {
  session: 12 * 3600,
  device: 365 * 86400,
  challenge: 300,
  referral: 30 * 86400,
};

// The __Host- prefix makes browsers refuse the cookie unless it is Secure and bound to this exact host.
const named = (name: CookieName) => (services().config.secure ? `__Host-${name}` : name);

export async function setCookie(name: CookieName, value: string): Promise<void> {
  (await cookies()).set(named(name), value, {
    httpOnly: true,
    secure: services().config.secure,
    sameSite: "lax",
    path: "/",
    maxAge: MAX_AGE[name],
  });
}
export const getCookie = async (name: CookieName): Promise<string> => (await cookies()).get(named(name))?.value ?? "";
export async function clearCookie(name: CookieName): Promise<void> {
  (await cookies()).set(named(name), "", { httpOnly: true, secure: services().config.secure, path: "/", maxAge: 0 });
}

export async function request(): Promise<Request> {
  const h = await headers();
  return {
    ip: clientIp(h.get("x-forwarded-for"), services().config.proxyHops),
    userAgent: h.get("user-agent") ?? "unknown",
    deviceToken: (await getCookie("device")) || undefined,
  };
}

/** Once per request, however many components ask. */
export const currentSession = cache(async (): Promise<Session | null> => {
  const token = await getCookie("session");
  if (!token) return null;
  try {
    return await services().auth.authenticate(token);
  } catch (e) {
    if (e instanceof AuthError && e.code === "UNAUTHENTICATED") return null;
    throw e;
  }
});

/** Every signed-in page and action calls this itself. No layout or proxy stands in for it. */
export async function requireSession(): Promise<Session> {
  const s = await currentSession();
  if (!s) redirect("/login");
  return s;
}
