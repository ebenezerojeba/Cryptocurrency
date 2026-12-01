import { AdminError } from "@platform/admin";
import { ActionForm } from "@platform/ui/forms";
import Link from "next/link";
import { notFound } from "next/navigation";
import { AdminPage, Area, Field, inDays, Panel, Scroll, when, words } from "@/components/ui";
import {
  approveWithdrawal,
  extendWithdrawal,
  freezeWithdrawal,
  rejectWithdrawal,
  requestNotSent,
  takeWithdrawal,
  unfreezeWithdrawal,
} from "@/lib/actions";
import { units } from "@/lib/format";
import { requireAdmin, services } from "@/lib/session";

export default async function Withdrawal({ params }: { params: Promise<{ id: string }> }) {
  const me = await requireAdmin("withdrawals.read");
  const { id } = await params;
  const d = await services()
    .admin.withdrawal(me.token, id)
    .catch((e) => {
      if (e instanceof AdminError && (e.code === "NOT_FOUND" || e.code === "INVALID_INPUT")) notFound();
      throw e;
    });
  const w = d.withdrawal;
  const amount = (n: string) => `${units(n, w.decimals)} ${w.symbol}`;
  const votes = d.votes.filter((v) => v.round === w.round);
  const approver = me.permissions.includes("withdrawals.approve");
  const freezer = me.permissions.includes("withdrawals.freeze");
  const hidden = (
    <>
      <input type="hidden" name="id" value={w.id} />
      <input type="hidden" name="terms" value={w.terms} />
    </>
  );
  const facts: [string, string][] = [
    ["Status", words(w.status)],
    ["Customer receives", amount(w.net)],
    ["Fee", amount(w.fee)],
    ["Taken from balance", amount(w.amount)],
    ["Network", w.network],
    ["To address", w.address],
    ["Address saved", `${when(w.address_added)} as "${w.label}"`],
    ["Approvals", `${votes.length} of ${w.approvals_needed}`],
    [
      "Screening",
      w.provider
        ? `${w.provider}${w.provider === "SANDBOX" ? " (screens nothing)" : ""}: ${w.flags.length ? w.flags.map(words).join(", ") : "no flags"}`
        : "Waiting",
    ],
    ["Risk alerts", w.risks.map(words).join(", ") || "None"],
    ["Identity", w.kyc ? "Verified" : "Not verified"],
    ["Customer may withdraw now", w.blocked ? `No: ${words(w.blocked)}` : "Yes"],
    ["Custody reconciled", w.backed ? "Yes" : "No: nothing may be approved"],
    ["Requested", when(w.created_at)],
    ["Customer since", when(w.customer_since)],
  ];
  return (
    <AdminPage title={`${amount(w.amount)} withdrawal`}>
      <p>
        <Link href="/withdrawals" className="link">
          All withdrawals
        </Link>
        ,{" "}
        <Link href={`/users/${w.user_id}`} className="link break-all">
          {w.email}
        </Link>
      </p>
      <dl className="grid max-w-4xl gap-x-8 gap-y-3 sm:grid-cols-2" data-testid="facts">
        {facts.map(([k, v]) => (
          <div key={k}>
            <dt className="text-sm text-muted">{k}</dt>
            <dd className="wrap-anywhere">{v}</dd>
          </div>
        ))}
      </dl>
      {w.status === "FROZEN" && (
        <p className="border-s-4 border-copper ps-3">
          Frozen. Review by {when(w.review_at)}. Customer message: {w.customer_message}
        </p>
      )}
      <section className="max-w-3xl">
        {approver && w.status === "PENDING_REVIEW" && (
          <ActionForm key="take" action={takeWithdrawal} submit="Start review">
            {hidden}
          </ActionForm>
        )}
        {approver && w.status === "UNDER_REVIEW" && !votes.some((v) => v.admin_id === me.adminId) && (
          <Panel key="approve" title="Approve">
            <p>
              You approve exactly {amount(w.net)} to {w.address} on {w.network}.
            </p>
            <ActionForm action={approveWithdrawal} submit="Approve withdrawal">
              {hidden}
              <Area label="What you checked" name="note" id="approve-note" />
            </ActionForm>
          </Panel>
        )}
        {approver && (w.status === "UNDER_REVIEW" || w.status === "FROZEN") && (
          <Panel key="reject" title="Reject">
            <ActionForm action={rejectWithdrawal} submit="Reject withdrawal" quiet>
              {hidden}
              <Area label="Message to the customer" name="message" id="reject-message" />
              <Area label="Internal note" name="note" id="reject-note" />
            </ActionForm>
          </Panel>
        )}
        {freezer && ["REQUESTED", "PENDING_REVIEW", "UNDER_REVIEW", "APPROVED"].includes(w.status) && (
          <Panel key="freeze" title="Freeze">
            <p>Stops this request. The money stays reserved for the customer. Earlier approvals are void.</p>
            <ActionForm action={freezeWithdrawal} submit="Freeze withdrawal" quiet>
              {hidden}
              <Area label="Message to the customer" name="message" id="freeze-message" />
              <Area label="Internal note" name="note" id="freeze-note" />
              <Field
                label="Review by"
                hint="At most 30 days from now."
                name="reviewAt"
                id="freeze-date"
                type="date"
                min={inDays(1)}
                max={inDays(29)}
                defaultValue={inDays(3)}
                required
              />
            </ActionForm>
          </Panel>
        )}
        {freezer && w.status === "FROZEN" && (
          <>
            <Panel key="unfreeze" title="Return to review">
              <p>Someone other than the person who froze it must do this.</p>
              <ActionForm action={unfreezeWithdrawal} submit="Return to review">
                {hidden}
                <Area label="Outcome" name="note" id="unfreeze-note" />
              </ActionForm>
            </Panel>
            <Panel key="extend" title="Change the review date">
              <ActionForm action={extendWithdrawal} submit="Change review date" quiet>
                {hidden}
                <Area label="Why more time is needed" name="note" id="extend-note" />
                <Field
                  label="Review by"
                  name="reviewAt"
                  id="extend-date"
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
      <section className="grid gap-3">
        <h2>Sending</h2>
        {d.executions.length === 0 && <p className="text-muted">Nothing has been sent.</p>}
        {d.executions.map((e) => (
          <article key={e.key} className="sheet grid max-w-3xl gap-2" data-testid="execution">
            <h3 className="font-semibold">{words(e.status)}</h3>
            <p>
              Started {when(e.claimed_at)}, last change {when(e.updated_at)}. Provider: {e.provider ?? "not contacted"}
              {e.provider_ref ? `, reference ${e.provider_ref}` : ""}.
            </p>
            {e.txid && <p className="wrap-anywhere">Transaction: {e.txid}</p>}
            {e.last_error && <p>Last message: {e.last_error}</p>}
            {me.permissions.includes("treasury.resolve") &&
              ["SUBMITTING", "SUBMITTED", "BROADCAST"].includes(e.status) && (
                <Panel title="Request to record that it was not sent">
                  <p>
                    Only after the custody provider confirmed this in writing, and 24 hours after the last change. A
                    second treasury person must approve. The money then returns to the customer.
                  </p>
                  <ActionForm action={requestNotSent} submit="Request approval" quiet>
                    <input type="hidden" name="executionKey" value={e.key} />
                    <Area label="Evidence from the provider" name="reason" id={`ns-${e.key}`} />
                  </ActionForm>
                </Panel>
              )}
          </article>
        ))}
      </section>
      <section className="grid gap-3">
        <h2>Decisions and events</h2>
        <Scroll label="Decisions and events">
          <table>
            <thead>
              <tr>
                <th scope="col">Time</th>
                <th scope="col">Event</th>
                <th scope="col">Who</th>
                <th scope="col">Note</th>
              </tr>
            </thead>
            <tbody>
              {d.events.map((e) => (
                <tr key={e.id}>
                  <td className="whitespace-nowrap">{when(e.at)}</td>
                  <td>{words(e.status)}</td>
                  <td>{e.email || e.actor_type.toLowerCase()}</td>
                  <td>{e.note}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </Scroll>
      </section>
      <section className="grid gap-3">
        <h2>Balances of this asset</h2>
        <ul>
          {d.balances.map((b) => (
            <li key={b.kind}>
              {words(b.kind)}: {amount(b.balance)}
            </li>
          ))}
        </ul>
      </section>
      <section className="grid gap-3">
        <h2>Other withdrawals of this asset</h2>
        {d.history.length === 0 ? (
          <p className="text-muted">None.</p>
        ) : (
          <ul>
            {d.history.map((h) => (
              <li key={h.id}>
                <Link href={`/withdrawals/${h.id}`} className="link">
                  {when(h.created_at)}
                </Link>
                : {amount(h.amount)}, {words(h.status)}
              </li>
            ))}
          </ul>
        )}
      </section>
      <section className="grid gap-3">
        <h2>Deposits of this asset</h2>
        {d.deposits.length === 0 ? (
          <p className="text-muted">None recorded.</p>
        ) : (
          <ul>
            {d.deposits.map((x) => (
              <li key={`${x.created_at.toISOString()} ${x.amount}`}>
                {when(x.created_at)}: {amount(x.amount)}, {words(x.status)}
              </li>
            ))}
          </ul>
        )}
      </section>
    </AdminPage>
  );
}
