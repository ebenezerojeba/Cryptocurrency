import { period } from "@platform/reports";
import { getSession, services } from "@/lib/session";

const EXPECTED = [
  "UNAUTHENTICATED",
  "REAUTH_REQUIRED",
  "FORBIDDEN",
  "INVALID_INPUT",
  "INVALID_PERIOD",
  "UNVERIFIED",
  "TOO_LARGE",
];

/** A form post, because an export is recorded and needs fresh 2FA. */
export async function POST(req: Request): Promise<Response> {
  const to = (path: string) => new Response(null, { status: 303, headers: { location: path } });
  // The session cookie is SameSite=Strict. This refuses everything but our own form as well.
  if (req.headers.get("sec-fetch-site") !== "same-origin") return new Response("Refused", { status: 403 });
  const f = await req.formData();
  const kind = String(f.get("kind") ?? "");
  let p: { from: string; to: string } | undefined;
  try {
    p = period(f.get("from"), f.get("to"));
    const data = await services().admin.exportReport(await getSession(), kind, p);
    return new Response(new Uint8Array(data), {
      headers: {
        "content-type": "text/csv; charset=utf-8",
        "content-disposition": `attachment; filename="${kind.toLowerCase()}-${p.from}-${p.to}.csv"`,
        "cache-control": "no-store",
      },
    });
  } catch (e) {
    // By code, not by class: the services may come from another bundle, with its own copy of the classes.
    const code = e instanceof Error && "code" in e ? String(e.code) : "";
    if (!EXPECTED.includes(code)) throw e;
    if (code === "UNAUTHENTICATED") return to("/login");
    if (code === "REAUTH_REQUIRED") return to("/confirm?from=/reports");
    return to(`/reports?error=${code}${p ? `&from=${p.from}&to=${p.to}` : ""}`);
  }
}
