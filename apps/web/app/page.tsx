import { latestPrices } from "@platform/market";
import { getLocale, getTranslations } from "next-intl/server";
import { Guilloche } from "@/components/guilloche";
import { PublicPage, Scroll } from "@/components/ui";
import { supportedAssets } from "@/lib/data";
import { dateTime, money } from "@/lib/format";
import { services } from "@/lib/server";

export default async function Home() {
  const t = await getTranslations("home");
  const nav = await getTranslations("nav");
  const locale = await getLocale();
  const [assets, prices] = await Promise.all([supportedAssets(), latestPrices(services().pool)]);
  const newest = prices.reduce<Date | null>((a, p) => (!a || p.at > a ? p.at : a), null);
  const parts = [
    { label: t("available"), amount: "0.65", share: 65, color: "var(--verdigris)" },
    { label: t("invested"), amount: "0.25", share: 25, color: "var(--cobalt)" },
    { label: t("leaving"), amount: "0.10", share: 10, color: "var(--copper)" },
  ];
  return (
    <PublicPage wide>
      <section className="relative overflow-hidden">
        <Guilloche className="pointer-events-none absolute -bottom-40 -end-40 w-[30rem] opacity-70 lg:-top-24 lg:bottom-auto lg:end-0 lg:w-[44rem] lg:opacity-100" />
        <div className="relative mx-auto grid max-w-6xl gap-10 px-5 pb-16 pt-10 lg:grid-cols-[1.15fr_1fr] lg:items-end lg:pb-24 lg:pt-20">
          <div className="grid gap-6">
            <h1 className="hero-title">{t("title")}</h1>
            <p className="text-lg">{t("lead")}</p>
            <p>
              <a href="/register" className="btn">
                {nav("create")}
              </a>
            </p>
          </div>
          <figure className="sheet grid gap-4">
            <figcaption>
              <h2>{t("exampleTitle")}</h2>
            </figcaption>
            <svg viewBox="0 0 100 6" className="w-full" preserveAspectRatio="none" aria-hidden="true">
              <rect x="0" width="64.5" height="6" fill="var(--verdigris)" />
              <rect x="65" width="24.5" height="6" fill="var(--cobalt)" />
              <rect x="90" width="10" height="6" fill="var(--copper)" />
            </svg>
            <table>
              <tbody>
                {parts.map((p) => (
                  <tr key={p.label}>
                    <th scope="row">
                      <svg viewBox="0 0 12 12" className="swatch me-2" aria-hidden="true">
                        <rect width="12" height="12" fill={p.color} />
                      </svg>
                      {p.label}
                    </th>
                    <td className="num whitespace-nowrap">{p.amount} BTC</td>
                  </tr>
                ))}
                <tr className="font-semibold">
                  <th scope="row">{t("held")}</th>
                  <td className="num whitespace-nowrap">1.00 BTC</td>
                </tr>
              </tbody>
            </table>
            <p className="text-sm text-muted">{t("exampleNote")}</p>
          </figure>
        </div>
      </section>

      <section className="bg-sheet">
        <div className="mx-auto grid max-w-6xl gap-8 px-5 py-16">
          <h2 className="text-2xl">{t("howTitle")}</h2>
          <ol className="grid gap-8 md:grid-cols-3">
            {([1, 2, 3] as const).map((n) => (
              <li key={n} className="grid content-start gap-2">
                <h3 className="text-lg font-semibold">
                  {n}. {t(`how${n}Title`)}
                </h3>
                <p>{t(`how${n}`)}</p>
              </li>
            ))}
          </ol>
        </div>
      </section>

      <div className="mx-auto grid max-w-6xl gap-x-16 gap-y-12 px-5 py-16 md:grid-cols-2">
        <section className="grid content-start gap-3">
          <h2>{t("assetsTitle")}</h2>
          {assets.length === 0 ? (
            <p className="text-muted">{t("assetsEmpty")}</p>
          ) : (
            <ul className="grid gap-1">
              {assets.map((a) => (
                <li key={`${a.symbol} ${a.network}`}>
                  <strong>{a.symbol}</strong> {a.name}, {a.network}
                </li>
              ))}
            </ul>
          )}
        </section>
        <section className="grid content-start gap-3">
          <h2>{t("pricesTitle")}</h2>
          {newest ? (
            <>
              <Scroll label={t("pricesTitle")}>
                <table>
                  <tbody>
                    {prices.map((p) => (
                      <tr key={p.symbol}>
                        <th scope="row">{p.symbol}</th>
                        <td className="num">{money(p.usd, "USD", locale)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </Scroll>
              <p className="text-sm text-muted">
                {t("pricesSource", {
                  source: [...new Set(prices.map((p) => p.source))].join(", "),
                  time: dateTime(newest, locale, "UTC"),
                })}
              </p>
            </>
          ) : (
            <p className="text-muted">{t("pricesEmpty")}</p>
          )}
        </section>
        <section className="grid content-start gap-3">
          <h2>{t("plansTitle")}</h2>
          <p className="text-muted">{t("plansEmpty")}</p>
        </section>
        <section className="grid content-start gap-3">
          <h2>{t("feesTitle")}</h2>
          <p>{t("fees")}</p>
        </section>
        <section className="grid content-start gap-3">
          <h2>{t("securityTitle")}</h2>
          <ul className="grid list-disc gap-2 ps-5">
            {([1, 2, 3] as const).map((n) => (
              <li key={n}>{t(`security${n}`)}</li>
            ))}
          </ul>
        </section>
        <section className="grid content-start gap-3">
          <h2>{t("faqTitle")}</h2>
          {([1, 2, 3] as const).map((n) => (
            <details key={n} className="border-b border-line py-2">
              <summary className="min-h-8 cursor-pointer font-medium">{t(`q${n}`)}</summary>
              <p className="pt-2">{t(`a${n}`)}</p>
            </details>
          ))}
        </section>
      </div>
      <section className="bg-sheet">
        <div className="mx-auto grid max-w-6xl gap-2 px-5 py-8">
          <h2>{t("riskTitle")}</h2>
          <p>{t("risk")}</p>
        </div>
      </section>
    </PublicPage>
  );
}
