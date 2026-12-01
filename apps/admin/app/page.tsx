import { AdminPage, Scroll, when, words } from "@/components/ui";
import { units } from "@/lib/format";
import { requireAdmin, services } from "@/lib/session";

export default async function Overview() {
  const me = await requireAdmin();
  if (!me.permissions.includes("users.read")) {
    return (
      <AdminPage title="Overview">
        <p>You are signed in. Use the menu to open the pages for your role.</p>
      </AdminPage>
    );
  }
  const { counts, jobs, custody } = await services().admin.overview(me.token);
  const facts = [
    ["Customers", counts.users],
    ["Verified customers", counts.verified],
    ["Restricted customers", counts.suspended],
    ["Identity results waiting", counts.kyc_waiting],
    ["Approvals waiting", counts.approvals],
    ["Restriction reviews overdue", counts.overdue],
  ];
  return (
    <AdminPage title="Overview">
      <dl className="grid max-w-3xl gap-x-10 sm:grid-cols-2">
        {facts.map(([k, v]) => (
          <div key={k} className="flex justify-between gap-4 border-b border-line py-3">
            <dt>{k}</dt>
            <dd className="font-semibold" data-testid={k}>
              {v}
            </dd>
          </div>
        ))}
      </dl>
      <section className="grid gap-3">
        <h2>Ledger totals</h2>
        {custody.length === 0 ? (
          <p className="text-muted">No ledger accounts yet.</p>
        ) : (
          <Scroll label="Ledger totals">
            <table>
              <thead>
                <tr>
                  <th scope="col">Asset</th>
                  <th scope="col">Network</th>
                  <th scope="col">Account</th>
                  <th scope="col" className="num">
                    Total
                  </th>
                </tr>
              </thead>
              <tbody>
                {custody.map((c) => (
                  <tr key={`${c.symbol} ${c.network} ${c.kind}`}>
                    <td>{c.symbol}</td>
                    <td>{c.network}</td>
                    <td>{words(c.kind)}</td>
                    <td className="num">{units(c.amount, c.decimals)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </Scroll>
        )}
      </section>
      <section className="grid gap-3">
        <h2>Background jobs</h2>
        {jobs.length === 0 ? (
          <p>The worker has never run. Email is not being sent.</p>
        ) : (
          <Scroll label="Background jobs">
            <table>
              <thead>
                <tr>
                  <th scope="col">Job</th>
                  <th scope="col">Last success</th>
                  <th scope="col">State</th>
                </tr>
              </thead>
              <tbody>
                {jobs.map((j) => (
                  <tr key={j.name}>
                    <td>{j.name}</td>
                    <td>{when(j.last_ok_at)}</td>
                    <td>{j.failures > 0 ? `Failing (${j.failures} in a row): ${j.last_error}` : "Working"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </Scroll>
        )}
      </section>
    </AdminPage>
  );
}
