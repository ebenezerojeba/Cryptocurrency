import Link from "next/link";
import { AdminPage, Scroll, when, words } from "@/components/ui";
import { requireAdmin, services } from "@/lib/session";

const VIEWS = [
  ["OPEN", "Waiting for support"],
  ["MINE", "Assigned to me"],
  ["ANSWERED", "Waiting for the customer"],
  ["CLOSED", "Closed"],
] as const;

export default async function Support({ searchParams }: { searchParams: Promise<{ view?: string; q?: string }> }) {
  const me = await requireAdmin("support.read");
  const p = await searchParams;
  const view = VIEWS.find(([v]) => v === p.view)?.[0] ?? "OPEN";
  const q = typeof p.q === "string" ? p.q.slice(0, 100) : "";
  const rows = await services().admin.tickets(me.token, view, q);
  const href = (v: string) => `/support?${new URLSearchParams({ view: v, ...(q && { q }) })}`;
  return (
    <AdminPage title="Support">
      <p className="max-w-2xl">
        Security requests come first, then whoever has waited longest. Never ask a customer for a password, a two-factor
        code, a recovery code or a recovery phrase.
      </p>
      <nav aria-label="Requests" className="flex flex-wrap gap-x-5">
        {VIEWS.map(([v, label]) => (
          <Link
            key={v}
            href={href(v)}
            aria-current={v === view ? "true" : undefined}
            className="inline-flex min-h-11 items-center aria-[current]:font-semibold aria-[current]:underline"
          >
            {label}
          </Link>
        ))}
      </nav>
      <search>
        <form method="get" action="/support" className="flex max-w-xl flex-wrap items-end gap-3">
          <input type="hidden" name="view" value={view} />
          <div className="grid min-w-0 flex-1 gap-1">
            <label htmlFor="q" className="font-medium">
              Email, subject or request number
            </label>
            <input id="q" name="q" type="search" defaultValue={q} maxLength={100} className="field" />
          </div>
          <button type="submit" className="btn">
            Search
          </button>
        </form>
      </search>
      {rows.length === 0 ? (
        <p>No requests here.</p>
      ) : (
        <Scroll label="Support requests">
          <table>
            <thead>
              <tr>
                <th scope="col">Request</th>
                <th scope="col">Customer</th>
                <th scope="col">Topic</th>
                <th scope="col">Assigned to</th>
                <th scope="col">Updated</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.id} data-testid="ticket-row">
                  <td className="min-w-48">
                    <Link href={`/support/${r.id}`} className="link wrap-anywhere">
                      #{r.number} {r.subject}
                    </Link>
                  </td>
                  <td className="wrap-anywhere">{r.email}</td>
                  <td>{words(r.category)}</td>
                  <td className="wrap-anywhere">{r.assigned_email ?? "Nobody"}</td>
                  <td className="whitespace-nowrap">{when(r.updated_at)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </Scroll>
      )}
    </AdminPage>
  );
}
