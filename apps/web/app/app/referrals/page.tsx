import { myReferrals, programme, referralCode, summary } from "@platform/referrals";
import { getLocale, getTranslations } from "next-intl/server";
import { Scroll } from "@/components/ui";
import { dateTime, units } from "@/lib/format";
import { services } from "@/lib/server";
import { getCookie, requireSession } from "@/lib/session";

export default async function Referrals() {
  const s = await requireSession();
  const t = await getTranslations("referrals");
  const locale = await getLocale();
  const pool = services().pool;
  const session = await getCookie("session");
  const [p, rows, profile] = await Promise.all([
    programme(pool),
    myReferrals(pool, session),
    services().auth.getProfile(s),
  ]);
  const open = p?.active === true;
  const code = open ? await referralCode(pool, session) : null;
  const url = code ? `${services().config.origin}/r/${code}` : null;
  const counts = summary(rows);
  const amount = (v: string | null, d: number | null, sym: string | null) =>
    v && d !== null ? `${units(v, d)} ${sym}` : "";
  return (
    <>
      <h1>{t("title")}</h1>
      {open && p ? (
        <section className="grid max-w-xl gap-3" aria-labelledby="invite">
          <h2 id="invite">{t("invite")}</h2>
          <p>
            {t("terms", {
              reward: amount(p.reward, p.decimals, p.symbol),
              deposit: amount(p.min_deposit, p.decimals, p.symbol),
              network: p.network ?? "",
              days: p.within_days ?? 0,
              hold: p.hold_days ?? 0,
            })}
          </p>
          <dl className="grid gap-2">
            <div>
              <dt className="text-muted">{t("code")}</dt>
              <dd className="text-xl font-semibold tracking-wider" data-testid="code">
                {code}
              </dd>
            </div>
            <div>
              <dt className="text-muted">{t("link")}</dt>
              <dd className="wrap-anywhere" data-testid="link">
                {url}
              </dd>
            </div>
          </dl>
          <p className="text-sm text-muted">{t("rules", { cap: p.monthly_cap ?? 0 })}</p>
        </section>
      ) : (
        <p className="max-w-xl">{t("closed")}</p>
      )}
      <section className="grid max-w-3xl gap-3" aria-labelledby="history">
        <h2 id="history">{t("yours")}</h2>
        <dl className="flex flex-wrap gap-x-10 gap-y-2" data-testid="counts">
          {(["invited", "eligible", "rewarded"] as const).map((k) => (
            <div key={k}>
              <dt className="text-muted">{t(`count.${k}`)}</dt>
              <dd className="text-2xl font-semibold">{counts[k]}</dd>
            </div>
          ))}
        </dl>
        {rows.length === 0 ? (
          <p className="text-muted">{t("empty")}</p>
        ) : (
          <Scroll label={t("yours")}>
            <table>
              <thead>
                <tr>
                  <th scope="col">{t("joined")}</th>
                  <th scope="col">{t("status")}</th>
                  <th scope="col">{t("reward")}</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={r.created_at.toISOString()} data-testid="referral">
                    <td className="whitespace-nowrap">{dateTime(r.created_at, locale, profile.time_zone)}</td>
                    <td>
                      {t(`state.${r.status}`)}
                      {r.status === "QUALIFIED" && r.available_at
                        ? ` ${t("from", { date: dateTime(r.available_at, locale, profile.time_zone) })}`
                        : ""}
                      {r.reason ? ` ${t(`reason.${r.reason}` as "reason.STAFF")}` : ""}
                    </td>
                    <td className="num whitespace-nowrap">
                      {r.status === "QUALIFIED" || r.status === "REWARDED"
                        ? amount(r.reward, r.decimals, r.symbol)
                        : ""}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </Scroll>
        )}
        <p className="text-sm text-muted">{t("privacy")}</p>
      </section>
    </>
  );
}
