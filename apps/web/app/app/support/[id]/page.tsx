import { myTicket } from "@platform/support";
import Link from "next/link";
import { notFound } from "next/navigation";
import { getLocale, getTranslations } from "next-intl/server";
import { Area, Written } from "@/components/articles";
import { ActionForm } from "@/components/forms";
import { closeSupportRequest, replySupportRequest } from "@/lib/actions";
import { dateTime } from "@/lib/format";
import { services } from "@/lib/server";
import { getCookie, requireSession } from "@/lib/session";

export default async function SupportRequest({ params }: { params: Promise<{ id: string }> }) {
  const s = await requireSession();
  const found = await myTicket(services().pool, await getCookie("session"), (await params).id);
  if (!found) notFound();
  const { ticket, messages } = found;
  const t = await getTranslations("support");
  const locale = await getLocale();
  const p = await services().auth.getProfile(s);
  return (
    <>
      <p>
        <Link href="/app/support" className="link">
          {t("back")}
        </Link>
      </p>
      <header className="grid max-w-3xl gap-1">
        <h1 className="wrap-anywhere">{ticket.subject}</h1>
        <p className="text-muted">
          {t("number", { number: ticket.number })}, {t(`category.${ticket.category}`)}.{" "}
          <span data-testid="status">{t(`status.${ticket.status}`)}</span>.
        </p>
      </header>
      <p className="max-w-xl border-s-4 border-cobalt ps-3 font-medium">{t("never")}</p>
      <ol className="grid max-w-3xl gap-4" aria-label={t("conversation")}>
        {messages.map((m) => (
          <li
            key={m.id}
            className={`grid gap-1 border-s-4 ps-3 ${m.fromSupport ? "border-cobalt" : "border-line"}`}
            data-testid="message"
          >
            <p className="text-sm">
              <span className="font-semibold">{m.fromSupport ? t("staff") : t("you")}</span>,{" "}
              <span className="text-muted">{dateTime(m.at, locale, p.time_zone)}</span>
            </p>
            <Written text={m.body} />
          </li>
        ))}
      </ol>
      {ticket.can_reply ? (
        <section className="grid max-w-xl gap-3" aria-labelledby="reply">
          <h2 id="reply">{t("reply")}</h2>
          {ticket.status === "CLOSED" && <p>{t("closedNote")}</p>}
          <ActionForm action={replySupportRequest} submit={t("replySubmit")}>
            <input type="hidden" name="id" value={ticket.id} />
            <Area
              label={t("message")}
              name="body"
              hint={t("messageHint")}
              rows={5}
              minLength={2}
              maxLength={5000}
              required
            />
          </ActionForm>
        </section>
      ) : (
        <p className="max-w-xl">{t("tooOld")}</p>
      )}
      {ticket.status !== "CLOSED" && (
        <section className="grid max-w-xl gap-3" aria-labelledby="close">
          <h2 id="close">{t("close")}</h2>
          <p>{t("closeNote")}</p>
          <ActionForm action={closeSupportRequest} submit={t("close")} quiet>
            <input type="hidden" name="id" value={ticket.id} />
          </ActionForm>
        </section>
      )}
    </>
  );
}
