import { CATEGORIES, myTickets } from "@platform/support";
import Link from "next/link";
import { getLocale, getTranslations } from "next-intl/server";
import { Area } from "@/components/articles";
import { ActionForm } from "@/components/forms";
import { Field } from "@/components/ui";
import { openSupportRequest } from "@/lib/actions";
import { chatUrl } from "@/lib/chat";
import { dateTime } from "@/lib/format";
import { services } from "@/lib/server";
import { getCookie, requireSession } from "@/lib/session";

export default async function Support() {
  const s = await requireSession();
  const t = await getTranslations("support");
  const locale = await getLocale();
  const [p, rows] = await Promise.all([
    services().auth.getProfile(s),
    myTickets(services().pool, await getCookie("session")),
  ]);
  const chat = chatUrl();
  return (
    <>
      <h1>{t("title")}</h1>
      <p className="max-w-xl">{t("intro")}</p>
      <p className="max-w-xl border-s-4 border-cobalt ps-3 font-medium">{t("never")}</p>
      <p className="flex max-w-xl flex-wrap gap-x-6 gap-y-1">
        <Link href="/help" className="link inline-flex min-h-11 items-center">
          {t("helpLink")}
        </Link>
        {chat && (
          <a href={chat} target="_blank" rel="noopener noreferrer" className="link inline-flex min-h-11 items-center">
            {t("chat")}
          </a>
        )}
      </p>
      {chat && <p className="-mt-6 max-w-xl text-sm text-muted">{t("chatNote")}</p>}
      <section className="grid max-w-3xl gap-3" aria-labelledby="requests">
        <h2 id="requests">{t("list")}</h2>
        {rows.length === 0 && <p className="text-muted">{t("empty")}</p>}
        <ul className="grid gap-3">
          {rows.map((r) => (
            <li key={r.id} className="grid gap-1 border-b border-line pb-3" data-testid="ticket">
              <Link href={`/app/support/${r.id}`} className="link font-semibold wrap-anywhere">
                {r.subject}
              </Link>
              <p className="text-sm text-muted">
                {t("number", { number: r.number })}, {t(`category.${r.category}`)}.{" "}
                <span className={r.status === "ANSWERED" ? "font-semibold text-ink" : ""}>
                  {t(`status.${r.status}`)}
                </span>
                . {t("updated", { date: dateTime(r.updated_at, locale, p.time_zone) })}
              </p>
            </li>
          ))}
        </ul>
      </section>
      <section className="grid max-w-xl gap-3" aria-labelledby="new">
        <h2 id="new">{t("newTitle")}</h2>
        <ActionForm action={openSupportRequest} submit={t("submit")}>
          <div className="grid gap-1">
            <label htmlFor="category" className="font-medium">
              {t("category.label")}
            </label>
            <select id="category" name="category" className="field" required defaultValue="">
              <option value="" disabled>
                {t("category.choose")}
              </option>
              {CATEGORIES.map((c) => (
                <option key={c} value={c}>
                  {t(`category.${c}`)}
                </option>
              ))}
            </select>
          </div>
          <Field label={t("subject")} name="subject" minLength={5} maxLength={120} required />
          <Area
            label={t("message")}
            name="body"
            hint={t("messageHint")}
            rows={6}
            minLength={2}
            maxLength={5000}
            required
          />
        </ActionForm>
      </section>
    </>
  );
}
