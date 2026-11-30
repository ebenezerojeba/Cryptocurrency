import { redirect } from "next/navigation";
import { getTranslations } from "next-intl/server";
import { ActionForm } from "@/components/forms";
import { Field, PublicPage } from "@/components/ui";
import { loginCode } from "@/lib/actions";
import { getCookie } from "@/lib/session";

export default async function Code() {
  if (!(await getCookie("challenge"))) redirect("/login");
  const t = await getTranslations("login");
  return (
    <PublicPage>
      <h1>{t("codeTitle")}</h1>
      <ActionForm action={loginCode} submit={t("submit")}>
        <Field label={t("code")} hint={t("codeHint")} name="code" autoComplete="one-time-code" required />
      </ActionForm>
    </PublicPage>
  );
}
