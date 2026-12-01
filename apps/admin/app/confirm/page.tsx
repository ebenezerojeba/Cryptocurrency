import { localPath } from "@platform/http";
import { ActionForm } from "@platform/ui/forms";
import { AdminPage, Field } from "@/components/ui";
import { confirm } from "@/lib/actions";
import { requireAdmin } from "@/lib/session";

export default async function Confirm({ searchParams }: { searchParams: Promise<{ from?: string | string[] }> }) {
  await requireAdmin();
  return (
    <AdminPage title="Confirm it is you">
      <p>
        This action needs your password and a new code. Nothing has been changed yet, and you will need to fill in the
        form again.
      </p>
      <section className="max-w-lg">
        <ActionForm action={confirm} submit="Confirm">
          <input type="hidden" name="from" value={localPath((await searchParams).from)} />
          <Field label="Password" name="password" type="password" autoComplete="current-password" required />
          <Field label="6-digit code" name="code" inputMode="numeric" autoComplete="one-time-code" required />
        </ActionForm>
      </section>
    </AdminPage>
  );
}
