import { getTranslations } from "next-intl/server";
import { TokenForm } from "@/components/forms";
import { Field, PublicPage } from "@/components/ui";
import { resetPassword } from "@/lib/actions";

export default async function Reset() {
  const t = await getTranslations();
  return (
    <PublicPage>
      <h1>{t("reset.newTitle")}</h1>
      <TokenForm action={resetPassword} submit={t("reset.submit")} missing={t("app.missingToken")}>
        <Field
          label={t("reset.password")}
          hint={t("register.passwordHint")}
          name="password"
          type="password"
          autoComplete="new-password"
          minLength={12}
          maxLength={128}
          required
        />
      </TokenForm>
    </PublicPage>
  );
}
