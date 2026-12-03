import { ActionForm } from "@platform/ui/forms";
import { AdminPage, Area, Field, Panel, Scroll, Select, when, words, YES_NO } from "@/components/ui";
import { rejectReferral, requestReferralProgramme, requestRewardFunding } from "@/lib/actions";
import { units } from "@/lib/format";
import { requireAdmin, services } from "@/lib/session";

const REASONS: Record<string, string> = {
  SAME_PERSON: "same name and date of birth",
  SAME_PHONE: "same phone number",
  SAME_NETWORK: "registered from the referrer's network",
  REFERRER_INELIGIBLE: "referrer not active or not verified at payment",
  REFERRED_INELIGIBLE: "invited customer not active or not verified at payment",
  STAFF: "stopped by staff",
};

export default async function Referrals() {
  const me = await requireAdmin("referrals.read");
  const { programme: p, funds, recent } = await services().admin.referrals(me.token);
  const manage = me.permissions.includes("rewards.manage");
  const pairs = funds.map((f) => [`${f.pair}|${f.decimals}`, `${f.symbol} on ${f.network}`] as const);
  const amount = (v: string | null, d: number | null, s: string | null) =>
    v && d !== null ? `${units(v, d)} ${s}` : "";
  return (
    <AdminPage title="Referrals">
      <p className="max-w-2xl">
        Rewards are paid only from a reward fund, which is filled from the platform&apos;s own fee revenue with two
        people&apos;s approval. The ledger refuses to set aside more than the fee revenue holds, or to pay more than the
        fund holds. Nothing is ever paid from customer deposits.
      </p>
      <section className="grid gap-2">
        <h2>Programme</h2>
        {p?.active ? (
          <p data-testid="programme">
            Open. A reward of {amount(p.reward, p.decimals, p.symbol)} on {p.network} when the invited customer is
            verified and has {amount(p.min_deposit, p.decimals, p.symbol)} credited within {p.within_days} days, paid{" "}
            {p.hold_days} days later, at most {p.monthly_cap} per referrer in 30 days.
          </p>
        ) : (
          <p data-testid="programme">Closed. Customers see that referrals are not open.</p>
        )}
      </section>
      <section className="grid gap-2">
        <h2>Funds</h2>
        {funds.length === 0 ? (
          <p>No active assets.</p>
        ) : (
          <Scroll label="Funds">
            <table>
              <thead>
                <tr>
                  <th scope="col">Asset</th>
                  <th scope="col">Fee revenue</th>
                  <th scope="col">Reward fund</th>
                </tr>
              </thead>
              <tbody>
                {funds.map((f) => (
                  <tr key={f.pair} data-testid="fund">
                    <th scope="row">
                      {f.symbol} on {f.network}
                    </th>
                    <td className="num">{units(f.fees, f.decimals)}</td>
                    <td className="num">{units(f.fund, f.decimals)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </Scroll>
        )}
      </section>
      {manage && pairs.length > 0 && (
        <div className="grid max-w-xl gap-2">
          <Panel title="Change the programme">
            <ActionForm action={requestReferralProgramme} submit="Request approval">
              <Select label="Open" name="active" options={YES_NO} value={p?.active ? "yes" : "no"} />
              <Select label="Asset and network" name="pair" id="programme-pair" options={pairs} />
              <Field label="Reward" name="reward" inputMode="decimal" />
              <Field label="Deposits needed" name="minDeposit" inputMode="decimal" />
              <Field
                label="Within days of joining"
                name="withinDays"
                type="number"
                min={1}
                max={365}
                defaultValue={30}
              />
              <Field label="Days before paying" name="holdDays" type="number" min={0} max={365} defaultValue={14} />
              <Field
                label="Rewards per referrer in 30 days"
                name="monthlyCap"
                type="number"
                min={1}
                max={1000}
                defaultValue={5}
              />
              <Area label="Reason" name="reason" id="programme-reason" />
            </ActionForm>
          </Panel>
          <Panel title="Add to the reward fund">
            <ActionForm action={requestRewardFunding} submit="Request approval">
              <Select label="Asset and network" name="pair" id="fund-pair" options={pairs} />
              <Field label="Amount from fee revenue" name="amount" inputMode="decimal" />
              <Area label="Reason" name="reason" id="fund-reason" />
            </ActionForm>
          </Panel>
        </div>
      )}
      <section className="grid gap-3">
        <h2>Recent referrals</h2>
        {recent.length === 0 ? (
          <p>None yet.</p>
        ) : (
          <ul className="grid max-w-3xl gap-3">
            {recent.map((r) => (
              <li key={r.referred_id} className="grid gap-1 border-b border-line pb-3" data-testid="referral">
                <p className="wrap-anywhere">
                  {r.referrer_email} invited {r.referred_email}, {when(r.created_at)}.
                </p>
                <p>
                  {words(r.status)}
                  {r.reason ? ` (${REASONS[r.reason] ?? r.reason})` : ""}
                  {r.reward ? `, ${amount(r.reward, r.decimals, r.symbol)}` : ""}
                  {r.status === "QUALIFIED" ? `, payable from ${when(r.available_at)}` : ""}
                  {r.decided_at ? `, decided ${when(r.decided_at)}` : ""}.
                </p>
                {manage && (r.status === "PENDING" || r.status === "QUALIFIED") && (
                  <Panel title="Stop this referral">
                    <ActionForm action={rejectReferral} submit="Reject" quiet>
                      <input type="hidden" name="id" value={r.referred_id} />
                      <Area label="Note" name="note" id={`note-${r.referred_id}`} />
                    </ActionForm>
                  </Panel>
                )}
              </li>
            ))}
          </ul>
        )}
      </section>
    </AdminPage>
  );
}
