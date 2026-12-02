import { period, statement, statementCsv, statementPdf } from "@platform/reports";
import { brand } from "@/brand";
import { documentResponse, sandbox } from "@/lib/documents";
import { services } from "@/lib/server";

export async function GET(req: Request): Promise<Response> {
  const q = new URL(req.url).searchParams;
  return documentResponse(async (s) => {
    const p = period(q.get("from"), q.get("to"));
    const data = await statement(services().pool, s.userId, p);
    const name = `statement-${p.from}-${p.to}`;
    return q.get("format") === "csv"
      ? { name: name.replace("statement", "transactions"), type: "csv", data: statementCsv(data) }
      : { name, type: "pdf", data: statementPdf(data, brand.name, sandbox()) };
  });
}
