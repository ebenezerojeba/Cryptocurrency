import Link from "next/link";
import { getTranslations } from "next-intl/server";
import { depositOptions } from "@/lib/data";
import { requireSession } from "@/lib/session";

export default async function Deposits() {
  const options = await depositOptions(await requireSession());
  const t = await getTranslations("deposits");
  const symbols = [...new Set(options.map((o) => o.symbol))];
  const blocked = options.find((o) => o.reason)?.reason;
  return (
    <>
      <h1>{t("title")}</h1>
      {options.length === 0 ? <p>{t("empty")}</p> : <p>{t("intro")}</p>}
      {blocked && (
        <p role="status" className="border-s-4 border-copper ps-3">
          {t(`reason.${blocked}`)}
        </p>
      )}
      {symbols.map((symbol) => (
        <section key={symbol} className="grid gap-1">
          <h2>
            {symbol} <span className="font-normal text-muted">{options.find((o) => o.symbol === symbol)?.name}</span>
          </h2>
          <ul>
            {options
              .filter((o) => o.symbol === symbol)
              .map((o) => (
                <li key={o.id}>
                  <Link href={`/app/deposits/${o.id}`} className="link inline-flex min-h-11 items-center">
                    {t("choose", { symbol, network: o.network })}
                  </Link>
                </li>
              ))}
          </ul>
        </section>
      ))}
    </>
  );
}
