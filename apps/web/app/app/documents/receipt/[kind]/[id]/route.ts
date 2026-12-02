import { depositReceipt, ReportError, receiptPdf, withdrawalReceipt } from "@platform/reports";
import { brand } from "@/brand";
import { documentResponse, sandbox } from "@/lib/documents";
import { services } from "@/lib/server";

const MAKERS = new Map([
  ["deposit", depositReceipt],
  ["withdrawal", withdrawalReceipt],
]);

export async function GET(
  _: Request,
  { params }: { params: Promise<{ kind: string; id: string }> },
): Promise<Response> {
  const { kind, id } = await params;
  return documentResponse(async (s) => {
    const make = MAKERS.get(kind);
    if (!make) throw new ReportError("NOT_FOUND");
    const r = await make(services().pool, s.userId, id);
    return { name: `${kind}-receipt-${id.slice(0, 8)}`, type: "pdf", data: receiptPdf(r, brand.name, sandbox()) };
  });
}
