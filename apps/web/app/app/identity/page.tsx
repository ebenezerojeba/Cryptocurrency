import { getTranslations } from "next-intl/server";
import { identityStatus } from "@/lib/data";
import { requireSession } from "@/lib/session";

export default async function Identity() {
  const status = await identityStatus(await requireSession());
  const t = await getTranslations("identity");
  return (
    <>
      <h1>{t("title")}</h1>
      <p>{t(status)}</p>
    </>
  );
}
