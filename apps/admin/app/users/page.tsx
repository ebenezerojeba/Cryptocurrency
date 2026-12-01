import Link from "next/link";
import { AdminPage, country, Scroll, words } from "@/components/ui";
import { requireAdmin, services } from "@/lib/session";

const one = (v: string | string[] | undefined) => (typeof v === "string" && v ? v : undefined);

export default async function Users({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const me = await requireAdmin("users.read");
  const q = await searchParams;
  const text = one(q.text);
  const status = one(q.status);
  const [users, overdue] = await Promise.all([
    services().admin.searchUsers(me.token, { ...(text ? { text } : {}), ...(status ? { status } : {}) }),
    services().admin.overdueReviews(me.token),
  ]);
  return (
    <AdminPage title="Customers">
      {overdue.length > 0 && (
        <section className="border-s-4 border-copper ps-3">
          <h2>Restriction reviews overdue</h2>
          <ul>
            {overdue.map((r) => (
              <li key={r.id}>
                <Link className="link" href={`/users/${r.user_id}`}>
                  Review due {r.review_at.toISOString().slice(0, 10)}
                </Link>
              </li>
            ))}
          </ul>
        </section>
      )}
      <form method="get" className="flex flex-wrap items-end gap-4">
        <div className="grid gap-1">
          <label htmlFor="text" className="font-medium">
            Name or email
          </label>
          <input id="text" name="text" className="field" defaultValue={text} />
        </div>
        <div className="grid gap-1">
          <label htmlFor="status" className="font-medium">
            Status
          </label>
          <select id="status" name="status" className="field" defaultValue={status ?? ""}>
            <option value="">All</option>
            <option value="ACTIVE">Active</option>
            <option value="SUSPENDED">Restricted</option>
          </select>
        </div>
        <button type="submit" className="btn">
          Search
        </button>
      </form>
      {users.length === 0 ? (
        <p>No customers match.</p>
      ) : (
        <Scroll label="Customers">
          <table>
            <thead>
              <tr>
                <th scope="col">Email</th>
                <th scope="col">Name</th>
                <th scope="col">Country</th>
                <th scope="col">Status</th>
                <th scope="col">Identity</th>
              </tr>
            </thead>
            <tbody>
              {users.map((u) => (
                <tr key={u.id}>
                  <td>
                    <Link href={`/users/${u.id}`} className="link">
                      {u.email}
                    </Link>
                  </td>
                  <td>
                    {u.first_name} {u.last_name}
                  </td>
                  <td>{u.country ? country(u.country) : ""}</td>
                  <td>{u.status === "SUSPENDED" ? "Restricted" : words(u.status)}</td>
                  <td>{u.kyc_approved ? "Verified" : "Not verified"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </Scroll>
      )}
      <p className="text-sm text-muted">Shows the newest 50 matches.</p>
    </AdminPage>
  );
}
