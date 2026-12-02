import Link from "next/link";
import { getLocale, getTranslations } from "next-intl/server";
import { Refresh } from "@/components/deposit";
import { ActionForm } from "@/components/forms";
import { WithdrawalNotices } from "@/components/notices";
import { Field } from "@/components/ui";
import { ConfirmFields } from "@/components/withdrawal-form";
import { addWithdrawalAddress, cancelRequest, removeWithdrawalAddress } from "@/lib/actions";
import { activeNetworks, savedAddresses, withdrawalPairs, withdrawals } from "@/lib/data";
import { dateTime, units } from "@/lib/format";
import { services } from "@/lib/server";
import { requireSession } from "@/lib/session";

const OPEN = ["REQUESTED", "PENDING_REVIEW", "UNDER_REVIEW"];

export default async function Withdrawals({ searchParams }: { searchParams: Promise<{ requested?: string }> }) {
  const s = await requireSession();
  const t = await getTranslations("withdrawals");
  const locale = await getLocale();
  const [pairs, addresses, networks, rows, profile, query] = await Promise.all([
    withdrawalPairs(s),
    savedAddresses(s),
    activeNetworks(),
    withdrawals(s),
    services().auth.getProfile(s),
    searchParams,
  ]);
  const at = (d: Date) => dateTime(d, locale, profile.time_zone);
  return (
    <>
      <h1>{t("title")}</h1>
      <WithdrawalNotices />
      {query.requested && (
        <p role="status" className="border-s-4 border-verdigris ps-3">
          {t("requested")}
        </p>
      )}
      <p>{t("intro")}</p>
      <section className="grid gap-3">
        <h2>{t("new")}</h2>
        {pairs.length === 0 && <p className="text-muted">{t("nothing")}</p>}
        <ul className="grid gap-2">
          {pairs.map((p) => (
            <li key={p.id} className="flex flex-wrap items-center justify-between gap-3 border-b border-line pb-2">
              <span>
                <strong>{p.symbol}</strong>, {p.network}: {t("available", { amount: units(p.available, p.decimals) })}
              </span>
              {p.reason ? (
                <span>{t(`reason.${p.reason}`)}</span>
              ) : (
                <Link href={`/app/withdrawals/${p.id}`} className="btn btn-quiet">
                  {t("withdraw", { symbol: p.symbol })}
                </Link>
              )}
            </li>
          ))}
        </ul>
      </section>
      <section className="grid gap-3">
        <h2>{t("history")}</h2>
        {rows.length === 0 && <p className="text-muted">{t("none")}</p>}
        {rows.map((w) => (
          <article key={w.id} className="sheet grid max-w-3xl gap-2" data-testid="withdrawal">
            <h3 className="font-semibold">
              {units(w.amount, w.decimals)} {w.symbol}, {w.network}
            </h3>
            <p>{t(`state.${w.status}`)}</p>
            {w.customer_message && (
              <p className="border-s-4 border-copper ps-3">
                {w.customer_message}
                {w.status === "FROZEN" && w.review_at ? ` ${t("reviewBy", { time: at(w.review_at) })}` : ""}
              </p>
            )}
            <dl className="grid gap-1">
              <div>
                <dt className="inline text-muted">{t("to")}: </dt>
                <dd className="inline break-all">{w.address}</dd>
              </div>
              <div>
                <dt className="inline text-muted">{t("fee")}: </dt>
                <dd className="inline">
                  {units(w.fee, w.decimals)} {w.symbol}
                </dd>
              </div>
              <div>
                <dt className="inline text-muted">{t("receive")}: </dt>
                <dd className="inline">
                  {units(w.net, w.decimals)} {w.symbol}
                </dd>
              </div>
              <div>
                <dt className="inline text-muted">{t("when")}: </dt>
                <dd className="inline">{at(w.at)}</dd>
              </div>
              {w.txid && (
                <div>
                  <dt className="inline text-muted">{t("transaction")}: </dt>
                  <dd className="inline break-all">{w.txid}</dd>
                </div>
              )}
            </dl>
            {w.status === "COMPLETED" && (
              <p>
                {/* A file, not a page: no client navigation. */}
                <a
                  href={`/app/documents/receipt/withdrawal/${w.id}`}
                  className="link inline-flex min-h-11 items-center"
                >
                  {t("receipt")}
                </a>
              </p>
            )}
            {OPEN.includes(w.status) && (
              <ActionForm action={cancelRequest} submit={t("cancel")} quiet>
                <input type="hidden" name="id" value={w.id} />
              </ActionForm>
            )}
          </article>
        ))}
        {rows.some((w) => [...OPEN, "APPROVED", "PROCESSING", "BROADCAST"].includes(w.status)) && (
          <Refresh everyMs={10000} />
        )}
      </section>
      <section className="grid max-w-xl gap-3">
        <h2>{t("addresses")}</h2>
        <p>{t("addressesIntro")}</p>
        <ul className="grid gap-3">
          {addresses.map((a) => (
            <li
              key={a.id}
              className="flex flex-wrap items-center justify-between gap-3 border-b border-line pb-3"
              data-testid="address"
            >
              <span className="min-w-0 break-all">
                <strong>{a.label}</strong>, {a.network}
                <br />
                {a.address}
                <br />
                <span className="text-sm text-muted">
                  {a.usable ? t("usable") : t("usableFrom", { time: at(a.usable_at) })}
                </span>
              </span>
              <form action={removeWithdrawalAddress}>
                <input type="hidden" name="id" value={a.id} />
                <button type="submit" className="btn btn-quiet">
                  {t("remove")}
                </button>
              </form>
            </li>
          ))}
        </ul>
        {!profile.two_factor ? (
          <p>
            {t("reason.TWO_FACTOR")}{" "}
            <Link href="/app/security" className="link">
              {t("turnOn")}
            </Link>
          </p>
        ) : (
          networks.length > 0 && (
            <details className="border-b border-line py-2">
              <summary className="flex min-h-11 cursor-pointer items-center font-medium">{t("add")}</summary>
              <div className="py-3">
                <ActionForm action={addWithdrawalAddress} submit={t("save")}>
                  <div className="grid gap-1">
                    <label htmlFor="network" className="font-medium">
                      {t("network")}
                    </label>
                    <select id="network" name="network" className="field">
                      {networks.map((n) => (
                        <option key={n.id} value={n.id}>
                          {n.name}
                        </option>
                      ))}
                    </select>
                  </div>
                  <Field label={t("address")} hint={t("addressHint")} name="address" autoComplete="off" required />
                  <Field label={t("label")} name="label" maxLength={60} required />
                  <ConfirmFields id="add" />
                </ActionForm>
              </div>
            </details>
          )
        )}
      </section>
    </>
  );
}
