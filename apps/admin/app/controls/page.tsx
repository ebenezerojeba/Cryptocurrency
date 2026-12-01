import { ActionForm } from "@platform/ui/forms";
import Link from "next/link";
import { PauseForm } from "@/components/pause-form";
import { AdminPage, Area, country, Field, inDays, Panel, Scroll, when, words } from "@/components/ui";
import { extendPause, requestResume } from "@/lib/actions";
import { requireAdmin, services } from "@/lib/session";

const MESSAGE = "Withdrawals are temporarily paused. Your balance is safe and nothing you requested is lost.";

export default async function Controls() {
  const me = await requireAdmin("controls.read");
  const c = await services().admin.controls(me.token);
  const all = me.permissions.includes("controls.global");
  const some = me.permissions.includes("controls.pause");
  const has = (s: string) => c.open.some((p) => p.scope === s);
  const label = (p: { scope: string; name: string | null }) =>
    p.scope === "EMERGENCY"
      ? "Emergency stop: all withdrawals"
      : p.scope === "GLOBAL"
        ? "All withdrawals"
        : `${words(p.scope === "USER" ? "CUSTOMER" : p.scope === "JURISDICTION" ? "COUNTRY" : p.scope)}: ${p.scope === "JURISDICTION" ? country(p.name ?? "") : p.name}`;
  return (
    <AdminPage title="Control center">
      <p
        role="status"
        data-testid="state"
        className={`border-s-4 ps-3 text-xl font-semibold ${has("EMERGENCY") || has("GLOBAL") ? "border-danger text-danger" : "border-verdigris"}`}
      >
        {has("EMERGENCY")
          ? "EMERGENCY STOP. All withdrawals are stopped."
          : has("GLOBAL")
            ? "All withdrawals are disabled."
            : c.open.length
              ? "Withdrawals are enabled, with the exceptions below."
              : "Withdrawals are enabled."}
      </p>
      <p>
        {c.waiting} open request(s). Pausing is immediate and needs one person. Resuming needs two. Pausing cannot
        recall a transaction already sent to a blockchain.
      </p>
      <section className="grid gap-3">
        <h2>In force now</h2>
        {c.open.length === 0 && <p>Nothing is paused.</p>}
        {c.open.map((p) => (
          <article key={p.id} className="sheet grid max-w-3xl gap-2" data-testid="pause">
            <h3 className="font-semibold">{label(p)}</h3>
            <p>
              {words(p.category)}. Since {when(p.started_at)}, by {p.started_by_email}.{" "}
              <span className={p.overdue ? "font-semibold text-danger" : ""}>
                {p.overdue ? "OVERDUE: review was due" : "Review by"} {when(p.review_at)}.
              </span>
            </p>
            <p>Customers are told: {p.customer_message}</p>
            <p>Internal reason: {p.reason}</p>
            {(p.scope === "EMERGENCY" || p.scope === "GLOBAL" ? all : some) && (
              <>
                <Panel title="Request to resume">
                  <p>Someone else must approve. Every request is then checked and approved again from the start.</p>
                  <ActionForm action={requestResume} submit="Request approval">
                    <input type="hidden" name="pauseId" value={p.id} />
                    <input
                      type="hidden"
                      name="everything"
                      value={p.scope === "EMERGENCY" || p.scope === "GLOBAL" ? "yes" : "no"}
                    />
                    <Area label="What was resolved" name="reason" id={`res-${p.id}`} />
                  </ActionForm>
                </Panel>
                {p.started_by !== me.adminId && (
                  <Panel title="Change the review date">
                    <ActionForm action={extendPause} submit="Change review date" quiet>
                      <input type="hidden" name="pauseId" value={p.id} />
                      <Area label="Why more time is needed" name="reason" id={`ext-${p.id}`} />
                      <Field
                        label="Review by"
                        name="reviewAt"
                        id={`date-${p.id}`}
                        type="date"
                        min={inDays(1)}
                        max={inDays(29)}
                        defaultValue={inDays(3)}
                        required
                      />
                    </ActionForm>
                  </Panel>
                )}
              </>
            )}
          </article>
        ))}
      </section>
      {all && (
        <section>
          <h2>Everything</h2>
          {!has("EMERGENCY") && (
            <Panel key="emergency" title="Emergency stop">
              <p>For a suspected attack or loss. Stops all withdrawals at once and alerts every administrator.</p>
              <PauseForm
                scope="EMERGENCY"
                submit="STOP ALL WITHDRAWALS"
                message="Withdrawals are temporarily stopped while we check a security concern. Your balance is safe and nothing you requested is lost."
              />
            </Panel>
          )}
          {!has("GLOBAL") && (
            <Panel key="global" title="Disable all withdrawals">
              <p>For planned work or a suspension of the service.</p>
              <PauseForm scope="GLOBAL" submit="Disable all withdrawals" message={MESSAGE} />
            </Panel>
          )}
        </section>
      )}
      {some && (
        <section>
          <h2>Only some</h2>
          <Panel title="Pause an asset">
            <PauseForm
              scope="ASSET"
              submit="Pause asset"
              targets={c.assets.map((a) => [a.id, a.symbol])}
              message={MESSAGE}
            />
          </Panel>
          <Panel title="Pause a network">
            <PauseForm
              scope="NETWORK"
              submit="Pause network"
              targets={c.networks.map((n) => [n.id, n.name])}
              message={MESSAGE}
            />
          </Panel>
          <Panel title="Pause one asset on one network">
            <PauseForm
              scope="PAIR"
              submit="Pause pair"
              targets={c.pairs.map((p) => [p.id, p.name])}
              message={MESSAGE}
            />
          </Panel>
          <Panel title="Pause a country">
            <p>Only where the law requires it. Closing a country to registration or deposits does not need this.</p>
            <PauseForm
              scope="JURISDICTION"
              submit="Pause country"
              targets={c.countries.map((x) => [x.code, country(x.code)])}
              message={MESSAGE}
            />
          </Panel>
          <p className="py-3">
            To pause one customer, open them under{" "}
            <Link href="/users" className="link">
              Customers
            </Link>
            . To freeze one request, open it under{" "}
            <Link href="/withdrawals" className="link">
              Withdrawals
            </Link>
            .
          </p>
        </section>
      )}
      <section className="grid gap-3">
        <h2>Ended</h2>
        {c.past.length === 0 ? (
          <p className="text-muted">None.</p>
        ) : (
          <Scroll label="Ended pauses">
            <table>
              <thead>
                <tr>
                  <th scope="col">What</th>
                  <th scope="col">From</th>
                  <th scope="col">Until</th>
                  <th scope="col">By</th>
                  <th scope="col">Reason</th>
                </tr>
              </thead>
              <tbody>
                {c.past.map((p) => (
                  <tr key={p.id}>
                    <td>{label(p)}</td>
                    <td>{when(p.started_at)}</td>
                    <td>{when(p.ended_at)}</td>
                    <td>{p.started_by_email}</td>
                    <td className="min-w-48">{p.reason}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </Scroll>
        )}
      </section>
    </AdminPage>
  );
}
