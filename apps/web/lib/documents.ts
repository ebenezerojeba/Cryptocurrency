import "server-only";
import type { Session } from "@platform/auth";
import { limitDocuments, ReportError } from "@platform/reports";
import { services } from "./server";
import { currentSession } from "./session";

/** Runs for a signed-in customer only, and answers with a file or a clear message on the documents page. */
export async function documentResponse(
  make: (s: Session) => Promise<{ name: string; type: "pdf" | "csv"; data: Buffer }>,
): Promise<Response> {
  const to = (path: string) => new Response(null, { status: 303, headers: { location: path } });
  const s = await currentSession();
  if (!s) return to("/login");
  try {
    await limitDocuments(services().pool, s.userId);
    const d = await make(s);
    return new Response(new Uint8Array(d.data), {
      headers: {
        "content-type": d.type === "pdf" ? "application/pdf" : "text/csv; charset=utf-8",
        "content-disposition": `attachment; filename="${d.name}.${d.type}"`,
        "cache-control": "no-store",
      },
    });
  } catch (e) {
    if (!(e instanceof ReportError)) throw e;
    return to(`/app/documents?error=${e.code}`);
  }
}
export const sandbox = () => services().config.appEnv !== "production";
