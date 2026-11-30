import { getTranslations } from "next-intl/server";
import { ActionForm } from "@/components/forms";
import { Field, PublicPage } from "@/components/ui";
import { requestReset } from "@/lib/actions";

export default async function Forgot() {
  const t = await getTranslations();
  return (
    <PublicPage>
      <h1>{t("reset.title")}</h1>
      <ActionForm action={requestReset} submit={t("reset.send")} hideWhenDone>
        <Field label={t("login.email")} name="email" type="email" autoComplete="email" required />
      </ActionForm>
    </PublicPage>
  );
}
