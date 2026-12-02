import { levels, loyaltyStatus } from "@platform/transparency";
import { getLocale, getTranslations } from "next-intl/server";
import { Scroll } from "@/components/ui";
import { services } from "@/lib/server";
import { getCookie, requireSession } from "@/lib/session";

export default async function Membership() {
  await requireSession();
  const t = await getTranslations("membership");
  const locale = await getLocale();
  const pool = services().pool;
  const [all, me] = await Promise.all([levels(pool), loyaltyStatus(pool, await getCookie("session"))]);
  const name = (l: string) => t(`level.${l}` as "level.BRONZE");
  const days = me.verified_since ? Math.floor((Date.now() - me.verified_since.getTime()) / 86_400_000) : 0;
  return (
    <>
      <h1>{t("title")}</h1>
      <p className="max-w-xl border-s-4 border-cobalt ps-3 font-medium">{t("never")}</p>
      {all.length === 0 ? (
        <p className="max-w-xl">{t("off")}</p>
      ) : (
        <>
          <section className="grid max-w-xl gap-2" aria-labelledby="yours">
            <h2 id="yours">{t("yours")}</h2>
            <p className="text-2xl font-semibold" data-testid="level">
              {me.level ? name(me.level) : t("none")}
            </p>
            {!me.verified_since && <p>{t("verifyFirst")}</p>}
            {me.verified_since && (
              <p>
                {t("progress", {
                  days,
                  deposits: me.deposits,
                  date: new Intl.DateTimeFormat(locale, { dateStyle: "long" }).format(me.verified_since),
                })}
              </p>
            )}
            {me.next_level && (
              <p data-testid="next">
                {t("next", {
                  level: name(me.next_level),
                  days: me.next_min_days ?? 0,
                  deposits: me.next_min_deposits ?? 0,
                })}
              </p>
            )}
          </section>
          <Scroll label={t("levels")}>
            <table>
              <caption className="text-start font-semibold">{t("levels")}</caption>
              <thead>
                <tr>
                  <th scope="col">{t("levelHeader")}</th>
                  <th scope="col">{t("needs")}</th>
                  <th scope="col">{t("benefits")}</th>
                </tr>
              </thead>
              <tbody>
                {all.map((l) => (
                  <tr key={l.level} aria-current={l.level === me.level ? "true" : undefined}>
                    <th scope="row">{name(l.level)}</th>
                    <td>{t("requirement", { days: l.min_days, deposits: l.min_deposits })}</td>
                    <td>
                      <ul className="grid gap-1">
                        {l.priority_support && <li>{t("priority")}</li>}
                        {l.benefits
                          .filter((b) => !(l.priority_support && b.toLowerCase() === "priority support"))
                          .map((b) => (
                            <li key={b}>{b}</li>
                          ))}
                        {!l.priority_support && l.benefits.length === 0 && (
                          <li className="text-muted">{t("noBenefits")}</li>
                        )}
                      </ul>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </Scroll>
          <p className="max-w-xl text-sm text-muted">{t("how")}</p>
        </>
      )}
    </>
  );
}
