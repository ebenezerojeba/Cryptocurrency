import Link from "next/link";
import { getLocale, getTranslations } from "next-intl/server";
import { ActionForm } from "@/components/forms";
import { readAllNotifications, savePreferences } from "@/lib/actions";
import { emailPreferences, NOTIFICATION_CATEGORIES, notifications, unreadCount } from "@/lib/data";
import { dateTime } from "@/lib/format";
import { services } from "@/lib/server";
import { requireSession } from "@/lib/session";

const PAGE = 50;
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

export default async function Notifications({
  searchParams,
}: {
  searchParams: Promise<{ category?: string | string[]; before?: string | string[] }>;
}) {
  const s = await requireSession();
  const t = await getTranslations("notifications");
  const locale = await getLocale();
  const q = await searchParams;
  const category = NOTIFICATION_CATEGORIES.find((c) => c === q.category) ?? null;
  const before = typeof q.before === "string" && UUID.test(q.before) ? q.before : null;
  const [p, rows, unread, wants] = await Promise.all([
    services().auth.getProfile(s),
    notifications(s, category, before, PAGE + 1),
    unreadCount(s),
    emailPreferences(s),
  ]);
  const shown = rows.slice(0, PAGE);
  const href = (c: string | null, b?: string) => {
    const x = new URLSearchParams({ ...(c && { category: c }), ...(b && { before: b }) }).toString();
    return `/app/notifications${x ? `?${x}` : ""}`;
  };
  return (
    <>
      <h1>{t("title")}</h1>
      <nav aria-label={t("filter")} className="flex flex-wrap gap-x-5">
        {[null, ...NOTIFICATION_CATEGORIES].map((c) => (
          <Link
            key={c}
            href={href(c)}
            aria-current={c === category ? "true" : undefined}
            className="inline-flex min-h-11 items-center aria-[current]:font-semibold aria-[current]:text-cobalt"
          >
            {t(`category.${c ?? "ALL"}` as "category.ALL")}
          </Link>
        ))}
      </nav>
      <section className="grid max-w-3xl gap-3" aria-label={t("title")}>
        {unread > 0 && (
          <form action={readAllNotifications}>
            <button type="submit" className="btn btn-quiet">
              {t("readAll", { count: unread })}
            </button>
          </form>
        )}
        {shown.length === 0 && <p className="text-muted">{t("empty")}</p>}
        {shown.map((n) => (
          <article key={n.id} className="grid gap-1 border-b border-line pb-3" data-testid="notification">
            <h2 className={`text-base wrap-anywhere ${n.unread ? "font-semibold" : "font-normal"}`}>
              {n.subject}
              {n.unread && <span className="ms-2 text-sm text-cobalt">{t("new")}</span>}
            </h2>
            <p className="whitespace-pre-wrap wrap-anywhere">{n.body}</p>
            <p className="text-sm text-muted">
              {t(`category.${n.category}`)}, {dateTime(n.at, locale, p.time_zone)}
            </p>
          </article>
        ))}
        {rows.length > PAGE && (
          <p>
            <Link href={href(category, shown.at(-1)?.id)} className="link">
              {t("older")}
            </Link>
          </p>
        )}
      </section>
      <section className="grid max-w-xl gap-3">
        <h2>{t("email")}</h2>
        <p className="text-muted">{t("emailNote")}</p>
        <ActionForm action={savePreferences} submit={t("save")}>
          {(["DEPOSIT", "WITHDRAWAL", "ANNOUNCEMENT"] as const).map((c) => (
            <label key={c} className="flex min-h-11 items-center gap-3">
              <input type="checkbox" name={c} defaultChecked={wants[c]} className="size-5 shrink-0" />
              {t(`prefer.${c}`)}
            </label>
          ))}
        </ActionForm>
      </section>
    </>
  );
}
