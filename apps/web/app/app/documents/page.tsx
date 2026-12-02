import Link from "next/link";
import { getTranslations } from "next-intl/server";
import { Field } from "@/components/ui";
import { requireSession } from "@/lib/session";

const ERRORS = ["UNVERIFIED", "INVALID_PERIOD", "TOO_LARGE", "NOT_FOUND", "TOO_MANY"] as const;

export default async function Documents({ searchParams }: { searchParams: Promise<{ error?: string | string[] }> }) {
  await requireSession();
  const t = await getTranslations("documents");
  const q = await searchParams;
  const error = ERRORS.find((e) => e === q.error);
  const now = new Date();
  const to = now.toISOString().slice(0, 10);
  const from = new Date(now.getTime() - 30 * 86_400_000).toISOString().slice(0, 10);
  return (
    <>
      <h1>{t("title")}</h1>
      <p className="max-w-xl">{t("intro")}</p>
      {error && (
        <p role="alert" className="max-w-xl border-s-4 border-danger ps-3 text-danger">
          {t(`error.${error}`)}
        </p>
      )}
      <section className="grid max-w-lg gap-3">
        <h2>{t("statement")}</h2>
        {/* A plain form: the answer is a file, so the page stays where it is. */}
        <form method="get" action="/app/documents/statement" className="grid gap-4">
          <Field label={t("from")} name="from" type="date" defaultValue={from} max={to} required />
          <Field label={t("to")} name="to" type="date" defaultValue={to} max={to} required />
          <div className="flex flex-wrap gap-3">
            <button type="submit" name="format" value="pdf" className="btn">
              {t("pdf")}
            </button>
            <button type="submit" name="format" value="csv" className="btn btn-quiet">
              {t("csv")}
            </button>
          </div>
        </form>
        <p className="text-sm text-muted">{t("note")}</p>
      </section>
      <section className="grid max-w-lg gap-3">
        <h2>{t("receipts")}</h2>
        <p>{t("receiptsNote")}</p>
        <p className="flex flex-wrap gap-x-6">
          <Link href="/app/deposits" className="link inline-flex min-h-11 items-center">
            {t("deposits")}
          </Link>
          <Link href="/app/withdrawals" className="link inline-flex min-h-11 items-center">
            {t("withdrawals")}
          </Link>
        </p>
      </section>
    </>
  );
}
