import { getTranslations } from "next-intl/server";
import { ActionForm } from "@/components/forms";
import { Field, PublicPage } from "@/components/ui";
import { resendVerification } from "@/lib/actions";

export default async function Resend() {
  const t = await getTranslations();
  return (
    <PublicPage>
      <h1>{t("verify.resendTitle")}</h1>
      <ActionForm action={resendVerification} submit={t("verify.resend")} hideWhenDone>
        <Field label={t("login.email")} name="email" type="email" autoComplete="email" required />
      </ActionForm>
    </PublicPage>
  );
}
