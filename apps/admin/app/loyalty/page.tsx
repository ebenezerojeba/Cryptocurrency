import { LEVELS } from "@platform/transparency";
import { ActionForm } from "@platform/ui/forms";
import { AdminPage, Area, Field, Select, words, YES_NO } from "@/components/ui";
import { requestLoyalty } from "@/lib/actions";
import { requireAdmin, services } from "@/lib/session";

export default async function Loyalty() {
  const me = await requireAdmin("loyalty.manage");
  const current = await services().admin.loyaltyLevels(me.token);
  return (
    <AdminPage title="Membership levels">
      <p className="max-w-2xl">
        Levels depend only on how long a customer has been verified and how many of their deposits were credited.
        Benefits may not mention returns, interest, yield, profit, earnings, gains, guarantees, bonuses, rewards or
        percentages: membership never changes what an investment earns. Priority support moves the customer&apos;s
        requests up the support queue, after security requests.
      </p>
      <section className="grid gap-3">
        <h2>Now</h2>
        {current.length === 0 ? (
          <p data-testid="off">Membership levels are off. Customers are told they are not available.</p>
        ) : (
          <ul className="grid max-w-3xl gap-2">
            {current.map((l) => (
              <li key={l.level} data-testid="level">
                <span className="font-semibold">{words(l.level)}</span>: verified for {l.min_days} days and{" "}
                {l.min_deposits} credited deposits.{l.priority_support ? " Priority support." : ""}{" "}
                {l.benefits.join(" ")}
              </li>
            ))}
          </ul>
        )}
      </section>
      <section className="grid max-w-xl gap-3">
        <h2>Request new levels</h2>
        <p>
          The whole set is replaced when someone else approves it. Use levels from Bronze upwards without gaps, each
          asking for more than the one below. Use none to turn levels off.
        </p>
        <ActionForm action={requestLoyalty} submit="Request approval">
          {LEVELS.map((level) => {
            const l = current.find((c) => c.level === level);
            return (
              <fieldset key={level} className="grid gap-3 border-t border-line pt-3">
                <legend className="font-semibold">{words(level)}</legend>
                <Select
                  label="Use this level"
                  name={`${level}.use`}
                  id={`${level}-use`}
                  options={YES_NO}
                  value={l ? "yes" : "no"}
                />
                <Field
                  label="Days verified"
                  name={`${level}.minDays`}
                  id={`${level}-days`}
                  type="number"
                  min={0}
                  max={3650}
                  defaultValue={l?.min_days ?? 0}
                />
                <Field
                  label="Credited deposits"
                  name={`${level}.minDeposits`}
                  id={`${level}-deposits`}
                  type="number"
                  min={0}
                  max={10000}
                  defaultValue={l?.min_deposits ?? 0}
                />
                <Select
                  label="Priority support"
                  name={`${level}.priority`}
                  id={`${level}-priority`}
                  options={YES_NO}
                  value={l?.priority_support ? "yes" : "no"}
                />
                <Field
                  label="Other benefits"
                  name={`${level}.benefits`}
                  id={`${level}-benefits`}
                  defaultValue={l?.benefits.join(" | ") ?? ""}
                  hint="Separate them with a vertical bar ( | )."
                />
              </fieldset>
            );
          })}
          <Area label="Reason" name="reason" />
        </ActionForm>
      </section>
    </AdminPage>
  );
}
