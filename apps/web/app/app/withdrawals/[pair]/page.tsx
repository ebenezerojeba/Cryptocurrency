import { randomUUID } from "node:crypto";
import { toUnits } from "@platform/withdrawals";
import Link from "next/link";
import { notFound } from "next/navigation";
import { getTranslations } from "next-intl/server";
import { ActionForm, Notice } from "@/components/forms";
import { Field } from "@/components/ui";
import { ConfirmFields } from "@/components/withdrawal-form";
import { submitWithdrawal } from "@/lib/actions";
import { savedAddresses, withdrawalPairs } from "@/lib/data";
import { units } from "@/lib/format";
import { requireSession } from "@/lib/session";

type Query = Promise<Record<string, string | string[] | undefined>>;

export default async function Withdraw({
  params,
  searchParams,
}: {
  params: Promise<{ pair: string }>;
  searchParams: Query;
}) {
  const s = await requireSession();
  const [{ pair }, q, pairs, all] = await Promise.all([params, searchParams, withdrawalPairs(s), savedAddresses(s)]);
  const p = pairs.find((x) => x.id === pair);
  if (!p) notFound();
  const t = await getTranslations("withdrawals");
  const addresses = all.filter((a) => a.network_id === p.network_id && a.usable);
  const typed = typeof q.amount === "string" ? q.amount : "";
  const to = addresses.find((a) => a.id === q.to);
  const amount = toUnits(typed, p.decimals);
  const fee = BigInt(p.fee);
  const problem = !typed
    ? null
    : amount === null || amount === 0n
      ? "INVALID_AMOUNT"
      : amount > BigInt(p.available)
        ? "INSUFFICIENT_BALANCE"
        : amount <= fee || amount - fee < BigInt(p.minimum)
          ? "BELOW_MINIMUM"
          : null;
  const show = (n: bigint) => `${units(n.toString(), p.decimals)} ${p.symbol}`;
  const back = (
    <p>
      <Link href="/app/withdrawals" className="link">
        {t("back")}
      </Link>
    </p>
  );
  if (p.reason)
    return (
      <>
        <h1>{t("withdraw", { symbol: p.symbol })}</h1>
        <p>{t(`reason.${p.reason}`)}</p>
        {back}
      </>
    );
  if (amount !== null && to && typed && !problem) {
    const facts = [
      [t("to"), `${to.label}: ${to.address}`],
      [t("network"), p.network],
      [t("amount"), show(amount)],
      [t("fee"), show(fee)],
      [t("receive"), show(amount - fee)],
    ];
    return (
      <>
        <h1>{t("review")}</h1>
        <dl className="grid max-w-xl gap-3" data-testid="review">
          {facts.map(([k, v]) => (
            <div key={k}>
              <dt className="text-sm text-muted">{k}</dt>
              <dd className="break-all text-lg">{v}</dd>
            </div>
          ))}
        </dl>
        <p>{t("reviewNote")}</p>
        <section className="max-w-xl">
          <ActionForm action={submitWithdrawal} submit={t("submit")}>
            <input type="hidden" name="pair" value={p.id} />
            <input type="hidden" name="address" value={to.id} />
            <input type="hidden" name="amount" value={amount.toString()} />
            <input type="hidden" name="key" value={randomUUID()} />
            <ConfirmFields id="w" />
          </ActionForm>
        </section>
        <p>
          <Link href={`/app/withdrawals/${p.id}`} className="link">
            {t("change")}
          </Link>
        </p>
      </>
    );
  }
  return (
    <>
      <h1>{t("withdraw", { symbol: p.symbol })}</h1>
      <p>
        {t("available", { amount: show(BigInt(p.available)) })} {t("minimum", { amount: show(BigInt(p.minimum)) })}{" "}
        {t("feeIs", { amount: show(fee) })}
      </p>
      {addresses.length === 0 ? (
        <p>{t("noAddress", { network: p.network })}</p>
      ) : (
        <form method="get" className="grid max-w-xl gap-4">
          <div className="grid gap-1">
            <label htmlFor="to" className="font-medium">
              {t("to")}
            </label>
            <select id="to" name="to" className="field" defaultValue={to?.id}>
              {addresses.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.label}: {a.address}
                </option>
              ))}
            </select>
          </div>
          <Field
            label={t("amountIn", { symbol: p.symbol })}
            name="amount"
            inputMode="decimal"
            autoComplete="off"
            defaultValue={typed}
            required
          />
          {problem && <Notice state={{ error: t(`error.${problem}`) }} />}
          <div>
            <button type="submit" className="btn">
              {t("continue")}
            </button>
          </div>
        </form>
      )}
      {back}
    </>
  );
}
