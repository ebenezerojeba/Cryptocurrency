import { getTranslations } from "next-intl/server";
import { HoldingsTable } from "@/components/tables";
import { holdings } from "@/lib/data";
import { requireSession } from "@/lib/session";

export default async function Wallets() {
  const rows = await holdings(await requireSession());
  const t = await getTranslations();
  return (
    <>
      <h1>{t("wallets.title")}</h1>
      <p>{t("wallets.intro")}</p>
      {rows.length ? <HoldingsTable rows={rows} /> : <p className="text-muted">{t("dashboard.holdingsEmpty")}</p>}
    </>
  );
}
