import { getTranslations } from "next-intl/server";
import { MovementsTable } from "@/components/tables";
import { movements } from "@/lib/data";
import { services } from "@/lib/server";
import { requireSession } from "@/lib/session";

export default async function Transactions() {
  const s = await requireSession();
  const t = await getTranslations("transactions");
  const profile = await services().auth.getProfile(s);
  return (
    <>
      <h1>{t("title")}</h1>
      <MovementsTable rows={await movements(s, 200)} timeZone={profile.time_zone} />
    </>
  );
}
