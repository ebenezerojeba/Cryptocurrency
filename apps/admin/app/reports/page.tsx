import { period, ReportError } from "@platform/reports";
import { AdminPage, Field, Scroll, Select, when, words } from "@/components/ui";
import { units } from "@/lib/format";
import { requireAdmin, services } from "@/lib/session";

const ERRORS: Record<string, string> = {
  INVALID_PERIOD: "Choose a period of at most one year that does not end in the future.",
  UNVERIFIED:
    "The ledger has not been verified in the last two hours, or verification failed. Nothing is exported until it passes.",
  TOO_LARGE: "That period holds too many records. Choose a shorter one.",
  FORBIDDEN: "Your role does not allow this.",
  INVALID_INPUT: "Choose a report.",
};
const day = (d: Date) => d.toISOString().slice(0, 10);

export default async function Reports({
  searchParams,
}: {
  searchParams: Promise<{ from?: string; to?: string; error?: string }>;
}) {
  const me = await requireAdmin("reports.read");
  const q = await searchParams;
  const now = new Date();
  const month = { from: `${day(now).slice(0, 8)}01`, to: day(now) };
  let p = month;
  let problem = typeof q.error === "string" ? ERRORS[q.error] : undefined;
  if (q.from || q.to) {
    try {
      p = period(q.from, q.to, now);
    } catch (e) {
      if (!(e instanceof ReportError)) throw e;
      problem = ERRORS[e.code];
    }
  }
  const { check, report } = await services().admin.report(me.token, p);
  return (
    <AdminPage title="Reports">
      {problem && (
        <p role="alert" className="border-s-4 border-danger ps-3 text-danger">
          {problem}
        </p>
      )}
      <p data-testid="verification">
        {check
          ? `Ledger and audit log last verified ${when(check.at)}, up to entry ${check.ledger_seq}: ${check.problems === 0 ? "no problems" : `${check.problems} PROBLEM(S). ${check.detail}`}.`
          : "The ledger has never been verified. The worker does this every 30 minutes."}
      </p>
      <form method="get" className="flex flex-wrap items-end gap-4">
        <Field label="From" name="from" type="date" defaultValue={p.from} required />
        <Field label="To" name="to" type="date" defaultValue={p.to} required />
        <button type="submit" className="btn btn-quiet">
          Show
        </button>
      </form>
      {!report ? (
        <p role="alert" className="border-s-4 border-danger ps-3 text-danger">
          {ERRORS.UNVERIFIED}
        </p>
      ) : (
        <>
          <section className="grid gap-3">
            <h2>Position at the end of {p.to} (UTC)</h2>
            {report.positions.length === 0 ? (
              <p>No ledger entries by then.</p>
            ) : (
              <Scroll label="Position">
                <table>
                  <thead>
                    <tr>
                      <th scope="col">Asset</th>
                      <th scope="col" className="num">
                        Custody, per the books
                      </th>
                      <th scope="col" className="num">
                        Owed to customers
                      </th>
                      <th scope="col" className="num">
                        Fee revenue
                      </th>
                      <th scope="col" className="num">
                        Difference
                      </th>
                      <th scope="col">Last reconciliation</th>
                    </tr>
                  </thead>
                  <tbody>
                    {report.positions.map((x) => (
                      <tr key={`${x.symbol} ${x.network}`}>
                        <td>
                          {x.symbol} on {x.network}
                        </td>
                        {[x.custody, x.customers, x.fees, x.difference].map((v, i) => (
                          // biome-ignore lint/suspicious/noArrayIndexKey: four fixed columns
                          <td key={i} className="num">
                            {units(v.toString(), x.decimals)}
                          </td>
                        ))}
                        <td>{x.reconciled ? `${words(x.reconciled)}, ${when(x.reconciledAt)}` : "Never"}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </Scroll>
            )}
          </section>
          <section className="grid gap-3">
            <h2>
              Movements, {p.from} to {p.to}
            </h2>
            {report.movements.length === 0 ? (
              <p>None in this period.</p>
            ) : (
              <Scroll label="Movements">
                <table>
                  <thead>
                    <tr>
                      <th scope="col">Asset</th>
                      <th scope="col">Kind</th>
                      <th scope="col" className="num">
                        Count
                      </th>
                      <th scope="col" className="num">
                        Total
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {report.movements.map((m) => (
                      <tr key={`${m.symbol} ${m.network} ${m.kind}`}>
                        <td>
                          {m.symbol} on {m.network}
                        </td>
                        <td>{words(m.kind)}</td>
                        <td className="num">{m.count}</td>
                        <td className="num">{units(m.total.toString(), m.decimals)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </Scroll>
            )}
          </section>
        </>
      )}
      {me.permissions.includes("reports.export") && (
        <section className="grid max-w-xl gap-3">
          <h2>Export</h2>
          <p>CSV, for the period above. Every export is recorded in the audit log with your name.</p>
          <form method="post" action="/reports/export" className="grid gap-4">
            <input type="hidden" name="from" value={p.from} />
            <input type="hidden" name="to" value={p.to} />
            <Select
              label="Report"
              name="kind"
              options={[
                ["POSITION", "Position at the end of the period"],
                ["MOVEMENTS", "Movements by kind"],
                ["LEDGER", "Every ledger entry"],
              ]}
            />
            <button type="submit" className="btn justify-self-start">
              Export CSV
            </button>
          </form>
        </section>
      )}
    </AdminPage>
  );
}
