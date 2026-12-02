import { ActionForm } from "@platform/ui/forms";
import Link from "next/link";
import { notFound } from "next/navigation";
import { AdminPage, Area, country, Select, when, words } from "@/components/ui";
import { answerTicket, setTicketStatus, takeTicket } from "@/lib/actions";
import { requireAdmin, services } from "@/lib/session";

const STATUS: Record<string, string> = {
  OPEN: "Waiting for support",
  ANSWERED: "Waiting for the customer",
  CLOSED: "Closed",
};

export default async function Ticket({ params }: { params: Promise<{ id: string }> }) {
  const me = await requireAdmin("support.read");
  const t = await services().admin.ticket(me.token, (await params).id);
  if (!t) notFound();
  const reply = me.permissions.includes("support.reply");
  const fresh = reply && (await services().admin.fresh(me.token));
  const from = `/support/${t.id}`;
  const name = `${t.first_name ?? ""} ${t.last_name ?? ""}, ${t.email}`;
  return (
    <AdminPage title={`#${t.number} ${t.subject}`}>
      <p>
        <Link href="/support" className="link">
          All requests
        </Link>
      </p>
      <dl className="grid max-w-2xl gap-1 sm:grid-cols-[10rem_1fr]">
        <dt className="text-muted">Customer</dt>
        <dd className="wrap-anywhere">
          {me.permissions.includes("users.read") ? (
            <Link href={`/users/${t.user_id}`} className="link">
              {name}
            </Link>
          ) : (
            name
          )}
          {t.country ? `, ${country(t.country)}` : ""}
          {t.user_status === "SUSPENDED" ? " (restricted)" : ""}
        </dd>
        <dt className="text-muted">Topic</dt>
        <dd>{words(t.category)}</dd>
        <dt className="text-muted">Status</dt>
        <dd data-testid="status">{STATUS[t.status]}</dd>
        <dt className="text-muted">Assigned to</dt>
        <dd className="wrap-anywhere">{t.assigned_email ?? "Nobody"}</dd>
        <dt className="text-muted">Opened</dt>
        <dd>{when(t.created_at)}</dd>
      </dl>
      {reply && t.assigned_to !== me.adminId && (
        <ActionForm action={takeTicket} submit="Assign to me" quiet>
          <input type="hidden" name="id" value={t.id} />
        </ActionForm>
      )}
      <ol className="grid max-w-3xl gap-4" aria-label="Conversation">
        {t.messages.map(
          (m: { id: string; internal: boolean; admin_email: string | null; created_at: Date; body: string }) => (
            <li
              key={m.id}
              data-testid="message"
              className={`grid gap-1 border-s-4 ps-3 ${m.internal ? "border-copper bg-sheet py-2" : m.admin_email ? "border-cobalt" : "border-line"}`}
            >
              <p className="text-sm">
                <span className="font-semibold">
                  {m.internal
                    ? `Internal note by ${m.admin_email}`
                    : m.admin_email
                      ? `Support (${m.admin_email})`
                      : "Customer"}
                </span>
                , <span className="text-muted">{when(m.created_at)}</span>
              </p>
              <p className="whitespace-pre-wrap wrap-anywhere">{m.body}</p>
            </li>
          ),
        )}
      </ol>
      {reply && (
        <section className="grid max-w-xl gap-3" aria-labelledby="write">
          <h2 id="write">Write</h2>
          {!fresh && (
            <p className="border-s-4 border-copper ps-3" data-testid="confirm-first">
              A reply to the customer needs a recent two-factor confirmation.{" "}
              <Link href={`/confirm?from=${encodeURIComponent(from)}`} className="link">
                Confirm it is you
              </Link>{" "}
              before you write it, so nothing you type is lost. Internal notes do not need it.
            </p>
          )}
          <ActionForm action={answerTicket} submit="Send">
            <input type="hidden" name="id" value={t.id} />
            <input type="hidden" name="from" value={from} />
            <Select
              label="Who sees it"
              name="internal"
              value={fresh ? "no" : "yes"}
              options={[
                ["no", "The customer"],
                ["yes", "Staff only (internal note)"],
              ]}
            />
            <Area label="Message" name="body" rows={6} />
          </ActionForm>
          <p className="text-sm text-muted">
            The customer is emailed that there is a reply, without its text, and reads it after signing in. Staff names
            are never shown to customers.
          </p>
        </section>
      )}
      {reply && (
        <ActionForm action={setTicketStatus} submit={t.status === "CLOSED" ? "Open again" : "Close request"} quiet>
          <input type="hidden" name="id" value={t.id} />
          <input type="hidden" name="from" value={from} />
          <input type="hidden" name="status" value={t.status === "CLOSED" ? "OPEN" : "CLOSED"} />
        </ActionForm>
      )}
    </AdminPage>
  );
}
