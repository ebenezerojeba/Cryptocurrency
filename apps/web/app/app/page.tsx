import { portfolioHistory, valuePortfolio } from "@platform/market";
import Link from "next/link";
import { getLocale, getTranslations } from "next-intl/server";
import { WithdrawalNotices } from "@/components/notices";
import { HoldingsTable, MovementsTable } from "@/components/tables";
import { ValueChart } from "@/components/value-chart";
import { holdings, identityStatus, movements } from "@/lib/data";
import { dateTime, money } from "@/lib/format";
import { services } from "@/lib/server";
import { requireSession } from "@/lib/session";

export default async function Overview() {
  const s = await requireSession();
  const t = await getTranslations("dashboard");
  const locale = await getLocale();
  const { pool, auth } = services();
  const profile = await auth.getProfile(s);
  const [value, history, held, recent, identity] = await Promise.all([
    valuePortfolio(pool, s.userId, profile.fiat),
    portfolioHistory(pool, s.userId),
    holdings(s),
    movements(s, 5),
    identityStatus(s),
  ]);
  const at = (d: Date) => dateTime(d, locale, profile.time_zone);
  return (
    <>
      <h1>{t("title")}</h1>
      <WithdrawalNotices />
      {profile.withdrawals_held_until && (
        <p role="status" className="border-s-4 border-copper ps-3">
          {t("hold", { time: at(profile.withdrawals_held_until), reason: profile.hold_reason })}
        </p>
      )}
      <section className="grid gap-2" aria-labelledby="value">
        <h2 id="value" className="text-muted">
          {t("value")}
        </h2>
        {value.total === null ? (
          <p>{t("noRate", { currency: value.currency })}</p>
        ) : (
          <p className="text-4xl font-semibold" data-testid="portfolio-value">
            {money(value.total, value.currency, locale)}
          </p>
        )}
        {value.unpriced > 0 && (
          <p className="border-s-4 border-copper ps-3">{t("partial", { count: value.unpriced })}</p>
        )}
        {value.rateAt && (
          <p className="text-sm text-muted">
            {value.pricedAt
              ? t("stamp", { prices: at(value.pricedAt), rate: at(value.rateAt) })
              : t("rateStamp", { rate: at(value.rateAt) })}
          </p>
        )}
      </section>
      <section className="sheet max-w-4xl">
        {history.length > 1 ? (
          <ValueChart
            points={history}
            title={t("chart")}
            locale={locale}
            t={{ table: t("table"), day: t("day"), usd: t("usd") }}
          />
        ) : (
          <p className="text-muted">{t("chartEmpty")}</p>
        )}
      </section>
      {(identity === "NONE" || !profile.two_factor) && (
        <ul className="grid gap-2">
          {!profile.two_factor && (
            <li>
              {t("twoFactorPrompt")}{" "}
              <Link href="/app/security" className="link">
                {t("twoFactorLink")}
              </Link>
            </li>
          )}
          {identity === "NONE" && (
            <li>
              {t("verifyPrompt")}{" "}
              <Link href="/app/identity" className="link">
                {t("verifyLink")}
              </Link>
            </li>
          )}
        </ul>
      )}
      <section className="grid gap-3">
        <h2>{t("holdings")}</h2>
        {held.length ? <HoldingsTable rows={held} /> : <p className="text-muted">{t("holdingsEmpty")}</p>}
      </section>
      <section className="grid gap-3">
        <h2>{t("recent")}</h2>
        <MovementsTable rows={recent} timeZone={profile.time_zone} />
        {recent.length > 0 && (
          <p>
            <Link href="/app/transactions" className="link">
              {t("all")}
            </Link>
          </p>
        )}
      </section>
    </>
  );
}
