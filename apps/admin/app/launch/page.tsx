import { ActionForm } from "@platform/ui/forms";
import { AdminPage, Area, Panel, when, words } from "@/components/ui";
import { requestLaunchItem } from "@/lib/actions";
import { requireAdmin, services } from "@/lib/session";

export default async function Launch() {
  const me = await requireAdmin("launch.manage");
  const { items, ready, production } = await services().admin.launch(me.token);
  return (
    <AdminPage title="Launch gate">
      <p>
        In production, no customer can deposit until every item is recorded. Each needs a requester and two other super
        administrators.
      </p>
      <p role="status" className="font-semibold">
        {ready ? "All items are recorded." : "Not all items are recorded."} This is{" "}
        {production ? "the production system" : "not the production system"}.
      </p>
      {items.map((i) => (
        <article key={i.item} className="sheet grid max-w-3xl gap-2" data-testid={i.item}>
          <h2>{words(i.item)}</h2>
          <p>{i.approved_at ? `Recorded ${when(i.approved_at)}: ${i.evidence}` : "Not recorded"}</p>
          <Panel title="Request to record evidence">
            <ActionForm action={requestLaunchItem} submit="Request approval">
              <input type="hidden" name="item" value={i.item} />
              <Area label="Evidence (document reference)" name="evidence" id={`e-${i.item}`} />
              <Area label="Reason" name="reason" id={`r-${i.item}`} />
            </ActionForm>
          </Panel>
        </article>
      ))}
    </AdminPage>
  );
}
