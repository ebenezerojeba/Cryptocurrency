import { ActionForm } from "@platform/ui/forms";
import { AdminPage, Area, Field, Panel, Select, when, words } from "@/components/ui";
import { requestTransparency, retractTransparency } from "@/lib/actions";
import { requireAdmin, services } from "@/lib/session";

const KINDS = [
  ["PROOF_OF_RESERVES", "Proof of reserves"],
  ["AUDIT", "Independent audit"],
  ["SECURITY_ASSESSMENT", "Security assessment"],
] as const;

function state(r: {
  retracted_at: Date | null;
  failed_at: Date | null;
  failure: string | null;
  verified_at: Date | null;
  checked_at: Date | null;
}): string {
  if (r.retracted_at) return `Taken back ${when(r.retracted_at)}.`;
  if (r.failed_at) return `Withdrawn ${when(r.failed_at)}. ${r.failure}`;
  if (r.verified_at) return `Shown. The document matched, last checked ${when(r.checked_at)}.`;
  return r.checked_at
    ? `Not shown yet: the document could not be downloaded at ${when(r.checked_at)}. It is tried again.`
    : "Not shown yet: waiting for the first download.";
}

export default async function Transparency() {
  const me = await requireAdmin("transparency.manage");
  const rows = await services().admin.transparencyReports(me.token);
  return (
    <AdminPage title="Transparency reports">
      <p className="max-w-2xl">
        Publish only a report written by an independent firm, at an address where anyone can download it. Once a second
        person approves, the platform downloads the document itself and shows the report only if its SHA-256 fingerprint
        matches. It checks again every day, and withdraws the report for good if the document changes.
      </p>
      <section className="grid max-w-xl gap-3">
        <h2>Request a report</h2>
        <p className="text-sm text-muted">
          To get the fingerprint, download the document and run <code>sha256sum file.pdf</code>, or on Windows{" "}
          <code>certutil -hashfile file.pdf SHA256</code>.
        </p>
        <ActionForm action={requestTransparency} submit="Request approval">
          <Select label="Kind" name="kind" options={KINDS} />
          <Field label="Title" name="title" minLength={5} maxLength={160} />
          <Field label="Issued by" name="issuer" hint="The firm that wrote the report." maxLength={120} />
          <Field label="Period ending" name="periodEnd" type="date" />
          <Area label="Summary" name="summary" rows={4} />
          <Field label="Document address" name="url" type="url" hint="Starting with https://" maxLength={500} />
          <Field
            label="SHA-256 fingerprint"
            name="sha256"
            hint="64 letters and digits."
            minLength={64}
            maxLength={64}
          />
          <Area label="Reason" name="reason" />
        </ActionForm>
      </section>
      <section className="grid gap-3">
        <h2>Reports</h2>
        {rows.length === 0 && <p>None yet. The public page says that no report has been published.</p>}
        {rows.map((r) => (
          <article key={r.id} className="sheet grid max-w-3xl gap-2" data-testid="report">
            <h3 className="font-semibold wrap-anywhere">{r.title}</h3>
            <p className="text-muted">
              {words(r.kind)} by {r.issuer}, for the period ending {r.period_end}. Published {when(r.published_at)}.
            </p>
            <p className="wrap-anywhere text-sm">
              {r.document_url}
              <br />
              <code className="break-all">{r.document_sha256}</code>
            </p>
            <p data-testid="state">{state(r)}</p>
            {!r.retracted_at && (
              <Panel title="Take back">
                <ActionForm action={retractTransparency} submit="Take back" quiet>
                  <input type="hidden" name="id" value={r.id} />
                  <Area label="Reason" name="reason" id={`r-${r.id}`} />
                </ActionForm>
              </Panel>
            )}
          </article>
        ))}
      </section>
    </AdminPage>
  );
}
