import { getLocale, getTranslations } from "next-intl/server";
import type { DepositRow } from "@/lib/data";
import { dateTime, units } from "@/lib/format";
import { Scroll } from "./ui";

// Explicit roles: the stacked phone layout changes display, which makes browsers drop table semantics.
export async function DepositList({ rows, timeZone }: { rows: DepositRow[]; timeZone: string }) {
  const t = await getTranslations("deposits");
  const locale = await getLocale();
  return (
    <Scroll label={t("history")}>
      <table role="table" className="stack">
        <thead role="rowgroup">
          <tr role="row">
            <th role="columnheader" scope="col">
              {t("date")}
            </th>
            <th role="columnheader" scope="col">
              {t("asset")}
            </th>
            <th role="columnheader" scope="col" className="num">
              {t("amount")}
            </th>
            <th role="columnheader" scope="col">
              {t("status")}
            </th>
            <th role="columnheader" scope="col">
              {t("transaction")}
            </th>
          </tr>
        </thead>
        <tbody role="rowgroup">
          {rows.map((d) => (
            <tr role="row" key={d.id} data-testid="deposit">
              <td role="cell" data-label={t("date")} className="whitespace-nowrap">
                {dateTime(d.at, locale, timeZone)}
              </td>
              <td role="cell" data-label={t("asset")}>
                {d.symbol}, {d.network}
              </td>
              <td role="cell" data-label={t("amount")} className="num">
                {units(d.amount, d.decimals)}
              </td>
              <td role="cell" data-label={t("status")}>
                {d.status === "CONFIRMING"
                  ? t("progress", { done: d.confirmations, needed: String(d.required) })
                  : t(`state.${d.status}`)}
                {d.status === "CREDITED" && (
                  <a href={`/app/documents/receipt/deposit/${d.id}`} className="link flex min-h-11 items-center">
                    {t("receipt")}
                  </a>
                )}
              </td>
              <td role="cell" data-label={t("transaction")} className="max-w-40 break-all text-sm">
                {d.txid}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </Scroll>
  );
}
