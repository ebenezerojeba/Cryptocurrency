import { CODE } from "@platform/referrals";
import { setCookie } from "@/lib/session";

/** A referral link: remembers the code for 30 days, then opens registration. Nothing else is recorded. */
export async function GET(_: Request, { params }: { params: Promise<{ code: string }> }): Promise<Response> {
  const code = (await params).code.toUpperCase();
  if (CODE.test(code)) await setCookie("referral", code);
  return new Response(null, { status: 303, headers: { location: "/register", "cache-control": "no-store" } });
}
