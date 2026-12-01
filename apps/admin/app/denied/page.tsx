import { AdminPage } from "@/components/ui";
import { requireAdmin } from "@/lib/session";

export default async function Denied() {
  await requireAdmin();
  return (
    <AdminPage title="Not allowed">
      <p>Your role does not include this page. A super administrator can request a role change.</p>
    </AdminPage>
  );
}
