import { ActionForm } from "@platform/ui/forms";
import { AdminPage, Area, country, Panel, when, words } from "@/components/ui";
import { draftLegal, requestPublish } from "@/lib/actions";
import { requireAdmin, services } from "@/lib/session";

export default async function Legal() {
  const me = await requireAdmin("legal.manage");
  const [rows, countries] = await Promise.all([
    services().admin.listLegal(me.token),
    services().admin.listJurisdictions(me.token),
  ]);
  return (
    <AdminPage title="Legal documents">
      <Panel title="Write a new version">
        <ActionForm action={draftLegal} submit="Save draft">
          <div className="grid gap-1">
            <label htmlFor="kind" className="font-medium">
              Document
            </label>
            <select id="kind" name="kind" className="field">
              <option value="TERMS">Terms</option>
              <option value="RISK">Risk disclosure</option>
              <option value="PRIVACY">Privacy notice</option>
            </select>
          </div>
          <div className="grid gap-1">
            <label htmlFor="code" className="font-medium">
              Country
            </label>
            <select id="code" name="code" className="field">
              {countries.map((c) => (
                <option key={c.code} value={c.code}>
                  {country(c.code)}
                </option>
              ))}
            </select>
          </div>
          <Area label="Text" name="body" rows={10} />
        </ActionForm>
      </Panel>
      {rows.length === 0 && <p>No documents yet.</p>}
      {rows.map((d) => (
        <article key={d.id} className="sheet grid max-w-3xl gap-2" data-testid="document">
          <h2>
            {words(d.kind)}, {country(d.jurisdiction)}, version {d.version}
          </h2>
          <p>{d.published_at ? `Published ${when(d.published_at)}. It can no longer be changed.` : "Draft"}</p>
          <details>
            <summary className="min-h-8 cursor-pointer">Read the text</summary>
            <p className="whitespace-pre-wrap wrap-anywhere">{d.body}</p>
          </details>
          {!d.published_at && (
            <Panel title="Request publication">
              <ActionForm action={requestPublish} submit="Request approval">
                <input type="hidden" name="documentId" value={d.id} />
                <Area label="Reason" name="reason" id={`reason-${d.id}`} />
              </ActionForm>
            </Panel>
          )}
        </article>
      ))}
    </AdminPage>
  );
}
