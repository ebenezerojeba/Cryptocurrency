import { ActionForm } from "@platform/ui/forms";
import Link from "next/link";
import { AdminPage, Area, Panel, when, words } from "@/components/ui";
import { approveKyc, rejectKyc, requestKycApproval } from "@/lib/actions";
import { requireAdmin, services } from "@/lib/session";

export default async function Kyc() {
  const me = await requireAdmin("kyc.review");
  const rows = await services().admin.kycQueue(me.token);
  return (
    <AdminPage title="Identity">
      {rows.length === 0 && <p>No results are waiting for review.</p>}
      {rows.map((k) => {
        const hidden = (
          <>
            <input type="hidden" name="recordId" value={k.id} />
            <input type="hidden" name="version" value={k.result_version} />
          </>
        );
        return (
          <article key={k.id} className="sheet grid max-w-3xl gap-3" data-testid="kyc">
            <h2>
              <Link href={`/users/${k.user_id}`} className="link">
                {k.email}
              </Link>
            </h2>
            <dl className="grid gap-1">
              <div>
                <dt className="inline text-muted">Provider: </dt>
                <dd className="inline">
                  {k.provider}
                  {k.provider === "SANDBOX" ? " (verifies nobody)" : ""}
                </dd>
              </div>
              <div>
                <dt className="inline text-muted">Documents: </dt>
                <dd className="inline">{k.documents.map(words).join(", ") || "None"}</dd>
              </div>
              <div>
                <dt className="inline text-muted">Expires: </dt>
                <dd className="inline">{when(k.expires_at)}</dd>
              </div>
              <div>
                <dt className="inline text-muted">Flags: </dt>
                <dd className="inline font-semibold">{k.flags.map(words).join(", ") || "None"}</dd>
              </div>
            </dl>
            {k.flags.length === 0 ? (
              <ActionForm action={approveKyc} submit="Approve identity">
                {hidden}
              </ActionForm>
            ) : (
              <Panel title="Request a second reviewer">
                <ActionForm action={requestKycApproval} submit="Request approval">
                  {hidden}
                  <Area label="Why this should be approved despite the flags" name="reason" id={`reason-${k.id}`} />
                </ActionForm>
              </Panel>
            )}
            <Panel title="Reject">
              <ActionForm action={rejectKyc} submit="Reject identity" quiet>
                {hidden}
                <Area label="Message to the customer" name="message" id={`message-${k.id}`} />
                <Area label="Internal note" name="note" id={`note-${k.id}`} />
              </ActionForm>
            </Panel>
          </article>
        );
      })}
    </AdminPage>
  );
}
