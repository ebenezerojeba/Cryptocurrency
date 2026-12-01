import { ActionForm } from "@platform/ui/forms";
import { AdminPage, Area, Choices, Field, Panel, words } from "@/components/ui";
import { disableAdmin, requestAdminReset, requestInvite, requestRoles, sendInvite } from "@/lib/actions";
import { requireAdmin, services } from "@/lib/session";

const ROLES = [
  "SUPER_ADMIN",
  "COMPLIANCE",
  "SUPPORT",
  "FINANCE",
  "TREASURY",
  "WITHDRAWAL_APPROVER",
  "CONTENT",
  "AUDITOR",
];

export default async function Admins() {
  const me = await requireAdmin("admins.manage");
  const rows = await services().admin.listAdmins(me.token);
  return (
    <AdminPage title="Administrators">
      <Panel title="Request a new administrator">
        <ActionForm action={requestInvite} submit="Request approval">
          <Field label="Email address" name="email" type="email" required />
          <Field label="Name" name="name" required />
          <Choices legend="Roles" name="roles" options={ROLES} />
          <Area label="Reason" name="reason" />
        </ActionForm>
      </Panel>
      {rows.map((a) => {
        const hidden = <input type="hidden" name="adminId" value={a.id} />;
        return (
          <article key={a.id} className="sheet grid max-w-3xl gap-2" data-testid={a.email}>
            <h2 className="wrap-anywhere">
              {a.email}
              {a.id === me.adminId ? " (you)" : ""}
            </h2>
            <p>
              {words(a.status)}. Roles: {a.roles.map(words).join(", ") || "none"}.
            </p>
            {a.status === "INVITED" && (
              <ActionForm action={sendInvite} submit="Send invitation">
                {hidden}
              </ActionForm>
            )}
            <Panel title="Request a role change">
              <ActionForm action={requestRoles} submit="Request approval">
                {hidden}
                <Choices legend="New roles (replaces current)" name="roles" options={ROLES} />
                <Area label="Reason" name="reason" id={`roles-${a.id}`} />
              </ActionForm>
            </Panel>
            {a.status !== "INVITED" && (
              <Panel title={a.status === "DISABLED" ? "Request to restore" : "Request a reset (lost authenticator)"}>
                <p>They must set up a new password and authenticator from a new invitation.</p>
                <ActionForm action={requestAdminReset} submit="Request approval">
                  {hidden}
                  <Area label="Reason" name="reason" id={`reset-${a.id}`} />
                </ActionForm>
              </Panel>
            )}
            {a.status !== "DISABLED" && (
              <Panel title="Disable now">
                <ActionForm action={disableAdmin} submit="Disable administrator" quiet>
                  {hidden}
                  <Area label="Reason" name="reason" id={`disable-${a.id}`} />
                </ActionForm>
              </Panel>
            )}
          </article>
        );
      })}
    </AdminPage>
  );
}
