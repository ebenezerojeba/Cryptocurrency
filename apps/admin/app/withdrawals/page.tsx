import Link from "next/link";
import { AdminPage, Field, Scroll, Select, when, words } from "@/components/ui";
import { units } from "@/lib/format";
import { requireAdmin, services } from "@/lib/session";

const one = (v: string | string[] | undefined) => (typeof v === "string" && v.trim() ? v.trim() : undefined);
const STATUSES = [
  "REQUESTED",
  "PENDING_REVIEW",
  "UNDER_REVIEW",
  "APPROVED",
  "FROZEN",
  "REJECTED",
  "CANCELLED",
  "PROCESSING",
  "BROADCAST",
  "COMPLETED",
  "FAILED",
];

export default async function Withdrawals({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const me = await requireAdmin("withdrawals.read");
  const q = await searchParams;
  const minimum = one(q.minimum);
  const filter = {
    text: one(q.text),
    asset: one(q.asset),
    network: one(q.network),
    status: one(q.status),
    minimum: minimum && /^\d{1,30}(\.\d{1,30})?$/.test(minimum) ? minimum : undefined,
  };
  const rows = await services().admin.withdrawals(
    me.token,
    Object.fromEntries(Object.entries(filter).filter(([, v]) => v)),
  );
  const overdue = rows.filter((w) => w.status === "FROZEN" && w.review_at && w.review_at.getTime() < Date.now());
  return (
    <AdminPage title="Withdrawals">
      {overdue.length > 0 && (
        <p className="border-s-4 border-copper ps-3">
          {overdue.length} frozen withdrawal(s) are past their review date.
        </p>
      )}
      <form method="get" className="grid max-w-4xl gap-4 sm:grid-cols-3">
        <Field label="Customer, address or reference" name="text" defaultValue={filter.text} />
        <Field label="Asset" name="asset" defaultValue={filter.asset} />
        <Field label="Network" name="network" defaultValue={filter.network} />
        <Select
          label="Status"
          name="status"
          value={filter.status ?? ""}
          options={[["", "All"], ...STATUSES.map((s) => [s, words(s)] as const)]}
        />
        <Field label="At least this amount" name="minimum" inputMode="decimal" defaultValue={filter.minimum} />
        <div className="self-end">
          <button type="submit" className="btn">
            Search
          </button>
        </div>
      </form>
      {rows.length === 0 ? (
        <p>No withdrawals match.</p>
      ) : (
        <Scroll label="Withdrawals">
          <table>
            <thead>
              <tr>
                <th scope="col">Requested</th>
                <th scope="col">Customer</th>
                <th scope="col" className="num">
                  Amount
                </th>
                <th scope="col">Asset</th>
                <th scope="col">Status</th>
                <th scope="col">Risk alerts</th>
                <th scope="col">To</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((w) => (
                <tr key={w.id}>
                  <td className="whitespace-nowrap">
                    <Link href={`/withdrawals/${w.id}`} className="link">
                      {when(w.created_at)}
                    </Link>
                  </td>
                  <td className="break-all">{w.email}</td>
                  <td className="num">{units(w.amount, w.decimals)}</td>
                  <td>
                    {w.symbol} on {w.network}
                  </td>
                  <td>
                    {words(w.status)}
                    {w.approvals_needed === 2 ? " (two approvals)" : ""}
                  </td>
                  <td>{w.risks.map(words).join(", ")}</td>
                  <td className="min-w-40 break-all">{w.address}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </Scroll>
      )}
      <p className="text-sm text-muted">Shows up to 200, open ones first.</p>
    </AdminPage>
  );
}
