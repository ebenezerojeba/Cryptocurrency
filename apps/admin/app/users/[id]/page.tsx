import { AdminError } from "@platform/admin";
import { ActionForm } from "@platform/ui/forms";
import { notFound } from "next/navigation";
import { PauseForm } from "@/components/pause-form";
import { AdminPage, Area, country, Field, inDays, Panel, Scroll, when, words } from "@/components/ui";
import { extendReview, reinstate, suspend } from "@/lib/actions";
import { units } from "@/lib/format";
import { requireAdmin, services } from "@/lib/session";

export default async function User({ params }: { params: Promise<{ id: string }> }) {
  const me = await requireAdmin("users.read");
  const { id } = await params;
  const d = await services()
    .admin.getUser(me.token, id)
    .catch((e) => {
      if (e instanceof AdminError && (e.code === "NOT_FOUND" || e.code === "INVALID_INPUT")) notFound();
      throw e;
    });
  const u = d.user;
  const facts = [
    ["Name", `${u.first_name ?? ""} ${u.last_name ?? ""}`],
    ["Email", `${u.email}${u.email_verified_at ? "" : " (not verified)"}`],
    ["Date of birth", u.date_of_birth],
    ["Phone", u.phone],
    ["Country", u.country ? country(u.country) : ""],
    ["Status", u.status === "SUSPENDED" ? "Restricted" : "Active"],
    ["Identity", u.kyc_approved ? "Verified" : "Not verified"],
  ];
  const restrict = me.permissions.includes("users.restrict");
  return (
    <AdminPage title={u.email}>
      <dl className="grid max-w-2xl gap-x-8 gap-y-2 sm:grid-cols-2">
        {facts.map(([k, v]) => (
          <div key={k}>
            <dt className="text-sm text-muted">{k}</dt>
            <dd className="wrap-anywhere">{v}</dd>
          </div>
        ))}
      </dl>
      {restrict && (
        <section>
          {u.status === "ACTIVE" ? (
            <Panel key="restrict" title="Restrict this account">
              <p>The customer is signed out and emailed your message. Balances do not change.</p>
              <ActionForm action={suspend} submit="Restrict account">
                <input type="hidden" name="userId" value={u.id} />
                <div className="grid gap-1">
                  <label htmlFor="category" className="font-medium">
                    Category
                  </label>
                  <select id="category" name="category" className="field">
                    <option value="SECURITY">Security</option>
                    <option value="COMPLIANCE">Compliance</option>
                    <option value="LEGAL">Legal</option>
                  </select>
                </div>
                <Area label="Message to the customer" name="message" />
                <Area label="Internal note" name="note" />
                <Field
                  label="Review by"
                  hint="At most 30 days from now."
                  name="reviewAt"
                  type="date"
                  min={inDays(1)}
                  max={inDays(29)}
                  defaultValue={inDays(7)}
                  required
                />
              </ActionForm>
            </Panel>
          ) : (
            <>
              <Panel key="restore" title="Restore access">
                <ActionForm action={reinstate} submit="Restore access">
                  <input type="hidden" name="userId" value={u.id} />
                  <Area label="Outcome of the review" name="note" id="restore-note" />
                </ActionForm>
              </Panel>
              <Panel key="review" title="Change the review date">
                <ActionForm action={extendReview} submit="Change review date">
                  <input type="hidden" name="userId" value={u.id} />
                  <Area label="Why more time is needed" name="note" id="extend-note" />
                  <Field
                    label="Review by"
                    name="reviewAt"
                    type="date"
                    min={inDays(1)}
                    max={inDays(29)}
                    defaultValue={inDays(7)}
                    required
                  />
                </ActionForm>
              </Panel>
            </>
          )}
        </section>
      )}
      {me.permissions.includes("controls.pause") && (
        <section>
          <Panel title="Pause this customer's withdrawals">
            <p>The customer keeps access to their account. To end a pause, use the Control center.</p>
            <PauseForm
              scope="USER"
              submit="Pause withdrawals"
              target={u.id}
              message="Withdrawals from your account are paused while we complete a check. Your balance is safe."
            />
          </Panel>
        </section>
      )}
      <section className="grid gap-3">
        <h2>Balances</h2>
        {d.balances.length === 0 ? (
          <p className="text-muted">No balances.</p>
        ) : (
          <Scroll label="Balances">
            <table>
              <thead>
                <tr>
                  <th scope="col">Asset</th>
                  <th scope="col">Network</th>
                  <th scope="col">Account</th>
                  <th scope="col" className="num">
                    Amount
                  </th>
                </tr>
              </thead>
              <tbody>
                {d.balances.map((b) => (
                  <tr key={`${b.asset_network_id} ${b.kind}`}>
                    <td>{b.symbol}</td>
                    <td>{b.network}</td>
                    <td>{words(b.kind)}</td>
                    <td className="num">{units(b.balance, b.decimals)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </Scroll>
        )}
      </section>
      <section className="grid gap-3">
        <h2>Restrictions</h2>
        {d.restrictions.length === 0 ? (
          <p className="text-muted">None.</p>
        ) : (
          <Scroll label="Restrictions">
            <table>
              <thead>
                <tr>
                  <th scope="col">From</th>
                  <th scope="col">Category</th>
                  <th scope="col">Message</th>
                  <th scope="col">Internal note</th>
                  <th scope="col">Review by</th>
                  <th scope="col">Lifted</th>
                </tr>
              </thead>
              <tbody>
                {d.restrictions.map((r) => (
                  <tr key={r.id}>
                    <td>{when(r.created_at)}</td>
                    <td>{words(r.category)}</td>
                    <td>{r.customer_message}</td>
                    <td>{r.internal_note}</td>
                    <td>{when(r.review_at)}</td>
                    <td>{r.lifted_at ? `${when(r.lifted_at)}: ${r.lift_note}` : "No"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </Scroll>
        )}
      </section>
      <section className="grid gap-3">
        <h2>Identity checks</h2>
        {d.kyc.length === 0 ? (
          <p className="text-muted">None.</p>
        ) : (
          <Scroll label="Identity checks">
            <table>
              <thead>
                <tr>
                  <th scope="col">Started</th>
                  <th scope="col">Provider</th>
                  <th scope="col">Status</th>
                  <th scope="col">Documents</th>
                  <th scope="col">Flags</th>
                </tr>
              </thead>
              <tbody>
                {d.kyc.map((k) => (
                  <tr key={k.id}>
                    <td>{when(k.created_at)}</td>
                    <td>{k.provider}</td>
                    <td>{words(k.status)}</td>
                    <td>{k.documents.map(words).join(", ")}</td>
                    <td>{k.flags.map(words).join(", ")}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </Scroll>
        )}
      </section>
      <section className="grid gap-3">
        <h2>Sign-in history</h2>
        {d.logins.length === 0 ? (
          <p className="text-muted">None.</p>
        ) : (
          <Scroll label="Sign-in history">
            <table>
              <thead>
                <tr>
                  <th scope="col">Time</th>
                  <th scope="col">Result</th>
                  <th scope="col">IP address</th>
                </tr>
              </thead>
              <tbody>
                {d.logins.map((l) => (
                  <tr key={`${l.at.toISOString()} ${l.outcome}`}>
                    <td>{when(l.at)}</td>
                    <td>{words(l.outcome)}</td>
                    <td>{l.ip}</td>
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
