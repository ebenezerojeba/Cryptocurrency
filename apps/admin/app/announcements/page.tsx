import { ActionForm } from "@platform/ui/forms";
import { AdminPage, Area, country, Field, Panel, Select, when } from "@/components/ui";
import { requestAnnouncement, retractAnnouncement } from "@/lib/actions";
import { requireAdmin, services } from "@/lib/session";

export default async function Announcements() {
  const me = await requireAdmin("announcements.manage");
  const rows = await services().admin.announcements(me.token);
  return (
    <AdminPage title="Announcements">
      <section className="grid max-w-xl gap-3">
        <h2>Request an announcement</h2>
        <p>
          Someone else must approve it. Every verified customer then sees it on the site. Maintenance notices are also
          emailed to all of them, announcements only to those who asked for them.
        </p>
        <ActionForm action={requestAnnouncement} submit="Request approval">
          <Select
            label="Kind"
            name="kind"
            options={[
              ["ANNOUNCEMENT", "Announcement"],
              ["MAINTENANCE", "Important maintenance"],
            ]}
          />
          <Field label="Title" name="title" minLength={5} maxLength={120} required />
          <Area label="Message" name="body" rows={6} />
          <Field
            label="Countries (optional)"
            name="countries"
            hint="Two-letter codes of the countries where customers live, separated by spaces, such as GB IE. Leave empty for every country."
          />
          <Area label="Reason" name="reason" />
        </ActionForm>
      </section>
      <section className="grid gap-3">
        <h2>Published</h2>
        {rows.length === 0 && <p>Nothing published yet.</p>}
        {rows.map((a) => (
          <article key={a.id} className="sheet grid max-w-3xl gap-2" data-testid="announcement">
            <h3 className="font-semibold wrap-anywhere">{a.title}</h3>
            <p className="whitespace-pre-wrap wrap-anywhere">{a.body}</p>
            <p className="text-muted">
              {a.kind === "MAINTENANCE" ? "Maintenance" : "Announcement"}, published {when(a.published_at)}, for{" "}
              {a.countries ? a.countries.map(country).join(", ") : "every country"}.{" "}
              {a.delivered_at
                ? `Delivered ${when(a.delivered_at)}.`
                : a.retracted_at
                  ? "Never delivered."
                  : "Being delivered."}
              {a.retracted_at ? ` Taken back ${when(a.retracted_at)} by ${a.retracted_by_email}.` : ""}
            </p>
            {!a.retracted_at && (
              <Panel title="Take back">
                <p>It disappears from the site at once. Emails already sent cannot be recalled.</p>
                <ActionForm action={retractAnnouncement} submit="Take back" quiet>
                  <input type="hidden" name="id" value={a.id} />
                  <Area label="Reason" name="reason" id={`r-${a.id}`} />
                </ActionForm>
              </Panel>
            )}
          </article>
        ))}
      </section>
    </AdminPage>
  );
}
