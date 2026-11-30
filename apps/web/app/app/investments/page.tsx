import { getTranslations } from "next-intl/server";
import { requireSession } from "@/lib/session";

export default async function Page() {
  await requireSession();
  const t = await getTranslations("investments");
  return (
    <>
      <h1>{t("title")}</h1>
      <p>{t("empty")}</p>
    </>
  );
}
