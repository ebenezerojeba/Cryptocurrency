import { getLocale, getTranslations } from "next-intl/server";
import { withdrawalNotices } from "@/lib/data";
import { dateTime } from "@/lib/format";
import { services } from "@/lib/server";
import { requireSession } from "@/lib/session";

/** Pauses that concern this customer, in the words the administrators published. */
export async function WithdrawalNotices() {
  const s = await requireSession();
  const [rows, profile] = await Promise.all([withdrawalNotices(s), services().auth.getProfile(s)]);
  if (rows.length === 0) return null;
  const t = await getTranslations("withdrawals");
  const locale = await getLocale();
  return (
    <div role="status" className="grid gap-2" data-testid="notices">
      {rows.map((n) => (
        <p key={`${n.subject} ${n.review_at.toISOString()} ${n.message}`} className="border-s-4 border-copper ps-3">
          {n.subject ? <strong>{n.subject}: </strong> : null}
          {n.message} {t("reviewBy", { time: dateTime(n.review_at, locale, profile.time_zone) })}
        </p>
      ))}
    </div>
  );
}
