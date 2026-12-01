import { ActionForm } from "@platform/ui/forms";
import { AdminPage, Area, Choices, country, Field, Panel, words } from "@/components/ui";
import { closeCountry, closeCountryDeposits, requestCountry, requestCountryDeposits } from "@/lib/actions";
import { requireAdmin, services } from "@/lib/session";

export default async function Countries() {
  const me = await requireAdmin("jurisdictions.manage");
  const rows = await services().admin.listJurisdictions(me.token);
  const open = rows.filter((r) => r.registration_enabled);
  return (
    <AdminPage title="Countries">
      <section className="grid gap-3">
        <h2>Open to registration</h2>
        {open.length === 0 && <p>No countries are open.</p>}
        {open.map((r) => (
          <article key={r.code} className="sheet grid max-w-3xl gap-2" data-testid={`open-${r.code}`}>
            <h3 className="font-semibold">{country(r.code)}</h3>
            <p>
              Minimum age {r.min_age}. Identity documents: {r.kyc_documents.map(words).join(", ")}.
            </p>
            <p>Legal evidence: {r.legal_evidence}</p>
            <p>Deposits: {r.deposits_enabled ? `open. Evidence: ${r.deposits_evidence}` : "closed"}.</p>
            {r.deposits_enabled ? (
              <Panel key="close-deposits" title="Close to deposits">
                <p>Takes effect at once. Balances and withdrawals are not affected.</p>
                <ActionForm action={closeCountryDeposits} submit="Close deposits" quiet>
                  <input type="hidden" name="code" value={r.code} />
                  <Area label="Reason" name="reason" id={`cd-${r.code}`} />
                </ActionForm>
              </Panel>
            ) : (
              <Panel key="open-deposits" title="Request to open deposits">
                <ActionForm action={requestCountryDeposits} submit="Request approval">
                  <input type="hidden" name="code" value={r.code} />
                  <Area label="Legal evidence for deposits" name="evidence" id={`de-${r.code}`} />
                  <Area label="Reason" name="reason" id={`dr-${r.code}`} />
                </ActionForm>
              </Panel>
            )}
            <Panel title="Close to new registrations">
              <p>Takes effect at once. Existing customers are not affected.</p>
              <ActionForm action={closeCountry} submit="Close country" quiet>
                <input type="hidden" name="code" value={r.code} />
                <Area label="Reason" name="reason" id={`close-${r.code}`} />
              </ActionForm>
            </Panel>
          </article>
        ))}
      </section>
      <section>
        <Panel title="Request to open a country, or change its rules">
          <p>
            Someone else must approve. Registration also needs published terms, risk disclosure and privacy notice for
            the country.
          </p>
          <ActionForm action={requestCountry} submit="Request approval">
            <div className="grid gap-1">
              <label htmlFor="code" className="font-medium">
                Country
              </label>
              <select id="code" name="code" className="field">
                {rows.map((r) => (
                  <option key={r.code} value={r.code}>
                    {country(r.code)}
                  </option>
                ))}
              </select>
            </div>
            <Area label="Legal evidence (licence, registration or legal opinion reference)" name="evidence" />
            <Field label="Minimum age" name="minAge" type="number" min={18} defaultValue={18} required />
            <Choices
              legend="Required identity documents"
              name="kycDocuments"
              options={["PASSPORT", "NATIONAL_ID", "PROOF_OF_ADDRESS"]}
            />
            <Area label="Reason" name="reason" />
          </ActionForm>
        </Panel>
      </section>
    </AdminPage>
  );
}
