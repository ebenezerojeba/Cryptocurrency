import { securityHeaders } from "@platform/http/headers";
import { type NextRequest, NextResponse } from "next/server";

/** Security headers only. Authorization happens in each page and action, never here. */
export function proxy(req: NextRequest) {
  const nonce = btoa(crypto.randomUUID());
  const https = process.env.ADMIN_ORIGIN?.startsWith("https:") ?? false;
  const secure = securityHeaders(nonce, process.env.NODE_ENV === "development", https);
  const headers = new Headers(req.headers);
  headers.set("x-nonce", nonce);
  headers.set("content-security-policy", secure["content-security-policy"] ?? "");
  const res = NextResponse.next({ request: { headers } });
  for (const [name, value] of Object.entries(secure)) res.headers.set(name, value);
  return res;
}

export const config = { matcher: ["/((?!_next/static|_next/image|favicon.ico).*)"] };
