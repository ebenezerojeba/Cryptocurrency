import Link from "next/link";
import { getLocale, getTranslations } from "next-intl/server";
import { Refresh } from "@/components/deposit";
import { DepositList } from "@/components/deposit-list";
import { ActionForm } from "@/components/forms";
import { Field } from "@/components/ui";
import { claimDeposit } from "@/lib/actions";
import { claimNetworks, depositOptions, deposits, openClaims } from "@/lib/data";
import { dateTime } from "@/lib/format";
import { services } from "@/lib/server";
import { requireSession } from "@/lib/session";

export default async function Deposits() {
  const s = await requireSession();
  const [options, rows, claims, networks, profile] = await Promise.all([
    depositOptions(s),
    deposits(s),
    openClaims(s),
    claimNetworks(s),
    services().auth.getProfile(s),
  ]);
  const locale = await getLocale();
  const t = await getTranslations("deposits");
  const symbols = [...new Set(options.map((o) => o.symbol))];
  const blocked = options.find((o) => o.reason)?.reason;
  return (
    <>
      <h1>{t("title")}</h1>
      {options.length === 0 ? <p>{t("empty")}</p> : <p>{t("intro")}</p>}
      {blocked && (
        <p role="status" className="border-s-4 border-copper ps-3">
          {t(`reason.${blocked}`)}
        </p>
      )}
      {symbols.map((symbol) => (
        <section key={symbol} className="grid gap-1">
          <h2>
            {symbol} <span className="font-normal text-muted">{options.find((o) => o.symbol === symbol)?.name}</span>
          </h2>
          <ul>
            {options
              .filter((o) => o.symbol === symbol)
              .map((o) => (
                <li key={o.id}>
                  <Link href={`/app/deposits/${o.id}`} className="link inline-flex min-h-11 items-center">
                    {t("choose", { symbol, network: o.network })}
                  </Link>
                </li>
              ))}
          </ul>
        </section>
      ))}
      <section className="grid gap-3">
        <h2>{t("history")}</h2>
        {rows.length === 0 ? (
          <p className="text-muted">{t("none")}</p>
        ) : (
          <DepositList rows={rows} timeZone={profile.time_zone} />
        )}
        {networks.length > 0 && <Refresh everyMs={5000} />}
      </section>
      {networks.length > 0 && (
        <section className="grid max-w-xl gap-3">
          <h2>{t("claim.title")}</h2>
          <p>{t("claim.intro")}</p>
          {claims.length > 0 && (
            <ul className="grid gap-2">
              {claims.map((c) => (
                <li key={c.id} data-testid="claim">
                  <span className="break-all">{c.txid}</span>
                  <br />
                  <span className="text-sm text-muted">
                    {c.network}, {dateTime(c.at, locale, profile.time_zone)}.{" "}
                    {c.old ? t("claim.notFound") : t("claim.looking")}
                  </span>
                </li>
              ))}
            </ul>
          )}
          <ActionForm action={claimDeposit} submit={t("claim.submit")} quiet>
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
            <Field label={t("claim.txid")} name="txid" required />
          </ActionForm>
        </section>
      )}
    </>
  );
}
