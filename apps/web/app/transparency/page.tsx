import { custody, incidents, publicReports } from "@platform/transparency";
import type { Metadata } from "next";
import Link from "next/link";
import { getLocale, getTranslations } from "next-intl/server";
import { PublicPage, Scroll } from "@/components/ui";
import { services } from "@/lib/server";

export async function generateMetadata(): Promise<Metadata> {
  return { title: (await getTranslations("transparency"))("title") };
}

export default async function Transparency() {
  const t = await getTranslations("transparency");
  const locale = await getLocale();
  const pool = services().pool;
  const [reports, held, events] = await Promise.all([publicReports(pool), custody(pool), incidents(pool)]);
  const day = (d: Date) => new Intl.DateTimeFormat(locale, { dateStyle: "long", timeZone: "UTC" }).format(d);
  const at = (d: Date) =>
    new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short", timeZone: "UTC" }).format(d);
  const open = events.filter((e) => !e.ended_at);
  return (
    <PublicPage wide>
      <div className="mx-auto grid max-w-4xl gap-12 px-5 py-10">
        <header className="grid gap-3">
          <h1>{t("title")}</h1>
          <p className="max-w-2xl text-lg">{t("intro")}</p>
        </header>

        <section className="grid gap-4" aria-labelledby="reports">
          <h2 id="reports">{t("reportsTitle")}</h2>
          <p className="max-w-2xl">{t("reportsIntro")}</p>
          {reports.length === 0 ? (
            <p className="max-w-2xl border-s-4 border-cobalt ps-3 font-medium" data-testid="no-reports">
              {t("noReports")}
            </p>
          ) : (
            <ul className="grid gap-6">
              {reports.map((r) => (
                <li key={r.id} className="grid gap-2 border-t border-line pt-4" data-testid="report">
                  <h3 className="text-lg font-semibold wrap-anywhere">{r.title}</h3>
                  <p className="text-muted">
                    {t(`kind.${r.kind}`)}.{" "}
                    {t("by", { issuer: r.issuer, date: day(new Date(`${r.period_end}T00:00:00Z`)) })}
                  </p>
                  <p className="max-w-2xl">{r.summary}</p>
                  <p>
                    <a href={r.document_url} rel="noopener noreferrer" target="_blank" className="link wrap-anywhere">
                      {t("open")}
                    </a>
                  </p>
                  <p className="text-sm">
                    {t("fingerprint")} <code className="break-all">{r.document_sha256}</code>
                  </p>
                  <p className="text-sm text-muted">{t("checked", { date: at(r.checked_at) })}</p>
                </li>
              ))}
            </ul>
          )}
          <p className="max-w-2xl text-sm text-muted">{t("howToCheck")}</p>
        </section>

        <section className="grid gap-4" aria-labelledby="custody">
          <h2 id="custody">{t("custodyTitle")}</h2>
          <p className="max-w-2xl">{t("custodyIntro")}</p>
          {held.length === 0 ? (
            <p>{t("noAssets")}</p>
          ) : (
            <Scroll label={t("custodyTitle")}>
              <table>
                <thead>
                  <tr>
                    <th scope="col">{t("asset")}</th>
                    <th scope="col">{t("network")}</th>
                    <th scope="col">{t("heldBy")}</th>
                  </tr>
                </thead>
                <tbody>
                  {held.map((h) => (
                    <tr key={`${h.symbol}-${h.network}`}>
                      <td>
                        {h.asset} ({h.symbol})
                      </td>
                      <td>{h.network}</td>
                      <td>
                        {h.is_test || h.provider === "SANDBOX"
                          ? t("sandbox")
                          : h.provider
                            ? h.provider
                            : t("noProvider")}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </Scroll>
          )}
        </section>

        <section className="grid gap-3" aria-labelledby="protection">
          <h2 id="protection">{t("protectionTitle")}</h2>
          <ul className="grid max-w-2xl list-disc gap-2 ps-6">
            {(["p1", "p2", "p3", "p4", "p5"] as const).map((k) => (
              <li key={k}>{t(k)}</li>
            ))}
          </ul>
        </section>

        <section className="grid gap-3" aria-labelledby="availability">
          <h2 id="availability">{t("availabilityTitle")}</h2>
          <p className="font-medium" data-testid="availability">
            {open.length === 0
              ? t("allWorking")
              : t("disrupted", { date: at(open[open.length - 1]?.started_at ?? new Date()) })}
          </p>
          {events.some((e) => e.ended_at) && (
            <>
              <p>{t("pastTitle")}</p>
              <ul className="grid gap-1">
                {events
                  .filter((e) => e.ended_at)
                  .map((e) => (
                    <li key={e.started_at.toISOString()} className="text-sm">
                      {t("past", { from: at(e.started_at), to: at(e.ended_at as Date) })}
                    </li>
                  ))}
              </ul>
            </>
          )}
          <p className="text-sm text-muted">{t("availabilityNote")}</p>
        </section>

        <section className="grid gap-3" aria-labelledby="risks">
          <h2 id="risks">{t("risksTitle")}</h2>
          <p className="max-w-2xl">{t("risks")}</p>
          <p>
            <Link href="/academy?topic=RISK" className="link">
              {t("risksLink")}
            </Link>
          </p>
        </section>
      </div>
    </PublicPage>
  );
}
