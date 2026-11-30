import { getLocale, getTranslations } from "next-intl/server";
import type { Holding, Movement } from "@/lib/data";
import { dateTime, units } from "@/lib/format";
import { Scroll } from "./ui";

// Explicit roles: the stacked phone layout changes display, which makes browsers drop table semantics.
export async function HoldingsTable({ rows }: { rows: Holding[] }) {
  const t = await getTranslations("wallets");
  return (
    <Scroll label={t("title")}>
      <table role="table" className="stack">
        <thead role="rowgroup">
          <tr role="row">
            <th role="columnheader" scope="col">
              {t("asset")}
            </th>
            <th role="columnheader" scope="col">
              {t("network")}
            </th>
            <th role="columnheader" scope="col" className="num">
              {t("available")}
            </th>
            <th role="columnheader" scope="col" className="num">
              {t("invested")}
            </th>
            <th role="columnheader" scope="col" className="num">
              {t("held")}
            </th>
          </tr>
        </thead>
        <tbody role="rowgroup">
          {rows.map((h) => (
            <tr role="row" key={`${h.symbol} ${h.network}`}>
              <th role="rowheader" data-label={t("asset")} scope="row">
                <strong className="text-ink">{h.symbol}</strong>
              </th>
              <td role="cell" data-label={t("network")}>
                {h.network}
              </td>
              <td role="cell" data-label={t("available")} className="num">
                {units(h.available, h.decimals)}
              </td>
              <td role="cell" data-label={t("invested")} className="num">
                {units(h.invested, h.decimals)}
              </td>
              <td role="cell" data-label={t("held")} className="num">
                {units(h.held, h.decimals)}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </Scroll>
  );
}

export async function MovementsTable({ rows, timeZone }: { rows: Movement[]; timeZone: string }) {
  const t = await getTranslations("transactions");
  const locale = await getLocale();
  if (rows.length === 0) return <p className="text-muted">{t("empty")}</p>;
  return (
    <Scroll label={t("title")}>
      <table role="table" className="stack">
        <thead role="rowgroup">
          <tr role="row">
            <th role="columnheader" scope="col">
              {t("date")}
            </th>
            <th role="columnheader" scope="col">
              {t("type")}
            </th>
            <th role="columnheader" scope="col">
              {t("asset")}
            </th>
            <th role="columnheader" scope="col" className="num">
              {t("amount")}
            </th>
            <th role="columnheader" scope="col">
              {t("reference")}
            </th>
          </tr>
        </thead>
        <tbody role="rowgroup">
          {rows.map((m) => (
            <tr role="row" key={m.id}>
              <td role="cell" data-label={t("date")} className="whitespace-nowrap">
                {dateTime(m.at, locale, timeZone)}
              </td>
              <td role="cell" data-label={t("type")}>
                {t(m.kind as "DEPOSIT")}
              </td>
              <td role="cell" data-label={t("asset")}>
                {m.symbol}, {m.network}
              </td>
              <td role="cell" data-label={t("amount")} className="num">
                {units(m.amount, m.decimals)}
              </td>
              <td role="cell" data-label={t("reference")} className="max-w-40 break-all text-sm">
                {m.txid ?? m.id}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </Scroll>
  );
}
