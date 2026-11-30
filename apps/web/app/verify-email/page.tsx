import { getTranslations } from "next-intl/server";
import { TokenForm } from "@/components/forms";
import { PublicPage } from "@/components/ui";
import { verifyEmail } from "@/lib/actions";

export default async function Verify() {
  const t = await getTranslations();
  return (
    <PublicPage>
      <h1>{t("verify.title")}</h1>
      <TokenForm action={verifyEmail} submit={t("verify.submit")} missing={t("app.missingToken")} />
    </PublicPage>
  );
}
