import { ActionForm } from "@platform/ui/forms";
import Link from "next/link";
import { AdminPage, Area, Panel, when } from "@/components/ui";
import { resolveAlert } from "@/lib/actions";
import { requireAdmin, services } from "@/lib/session";

const KINDS: Record<string, string> = {
  PASSWORD_GUESSING: "Repeated wrong passwords for one customer",
  CODE_GUESSING: "Right password, repeated wrong two-factor codes",
  GUESSING_THEN_SIGN_IN: "Signed in after repeated failures",
  ACCOUNT_SWEEP: "One address tried many customers",
  ADMIN_GUESSING: "Repeated failed administrator sign-ins",
  ADMIN_SWEEP: "One address tried administrator sign-in many times",
  ADMIN_DENIED: "An administrator was repeatedly refused",
};

export default async function Security() {
  const me = await requireAdmin("security.read");
  const { open, past, incidents } = await services().admin.security(me.token);
  return (
    <AdminPage title="Security">
      <section className="grid gap-3">
        <h2>Open alerts</h2>
        {open.length === 0 && <p>No open alerts.</p>}
        {open.map((a) => (
          <article key={a.id} className="sheet grid max-w-3xl gap-2" data-testid="alert">
            <h3 className="font-semibold">{KINDS[a.kind]}</h3>
            <p className="wrap-anywhere">
              {a.user_id && me.permissions.includes("users.read") ? (
                <Link href={`/users/${a.user_id}`} className="link">
                  {a.user_email}
                </Link>
              ) : (
                (a.user_email ?? a.admin_email ?? `IP address ${a.subject}`)
              )}
            </p>
            <p>
              {a.events} event(s). Raised {when(a.created_at)}, last event {when(a.last_at)}.
            </p>
            {me.permissions.includes("security.resolve") && a.admin_id !== me.adminId && (
              <Panel title="Close this alert">
                <ActionForm action={resolveAlert} submit="Close alert">
                  <input type="hidden" name="id" value={a.id} />
                  <Area label="What you found and did" name="note" id={`n-${a.id}`} />
                </ActionForm>
              </Panel>
            )}
          </article>
        ))}
      </section>
      <section className="grid gap-3">
        <h2>Services, last 7 days</h2>
        {incidents.length === 0 && <p>No problems recorded.</p>}
        <ul className="grid gap-2">
          {incidents.map((i) => (
            <li key={i.id} className="wrap-anywhere" data-testid="incident">
              <span className={i.ended_at ? "" : "font-semibold text-danger"}>{i.name}</span>. {i.detail}. From{" "}
              {when(i.started_at)}, {i.ended_at ? `until ${when(i.ended_at)}` : "still broken"}.
            </li>
          ))}
        </ul>
      </section>
      <section className="grid gap-3">
        <h2>Closed alerts</h2>
        {past.length === 0 && <p className="text-muted">None yet.</p>}
        <ul className="grid gap-2">
          {past.map((a) => (
            <li key={a.id} className="wrap-anywhere">
              {KINDS[a.kind]}: {a.user_email ?? a.admin_email ?? a.subject}. Closed {when(a.resolved_at)} by{" "}
              {a.resolver}: {a.note}
            </li>
          ))}
        </ul>
      </section>
    </AdminPage>
  );
}
