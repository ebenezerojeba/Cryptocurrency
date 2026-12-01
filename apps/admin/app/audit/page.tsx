import { AdminPage, Scroll, when } from "@/components/ui";
import { requireAdmin, services } from "@/lib/session";

export default async function Audit() {
  const me = await requireAdmin("audit.read");
  const rows = await services().admin.auditLog(me.token, 200);
  return (
    <AdminPage title="Audit log">
      <p>The newest 200 records. Records cannot be changed.</p>
      <Scroll label="Audit log">
        <table>
          <thead>
            <tr>
              <th scope="col">No.</th>
              <th scope="col">Time</th>
              <th scope="col">Who</th>
              <th scope="col">Action</th>
              <th scope="col">Target</th>
              <th scope="col">Detail</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.seq}>
                <td>{r.seq}</td>
                <td className="whitespace-nowrap">{when(r.at)}</td>
                <td>{r.actor_email ?? r.actor_type.toLowerCase()}</td>
                <td>{r.action}</td>
                <td className="break-all">{r.target}</td>
                <td className="min-w-64 wrap-anywhere">{JSON.stringify(r.detail)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </Scroll>
    </AdminPage>
  );
}
