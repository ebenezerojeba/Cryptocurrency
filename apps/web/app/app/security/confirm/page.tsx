import { getTranslations } from "next-intl/server";
import { ActionForm } from "@/components/forms";
import { Field } from "@/components/ui";
import { confirmIdentity } from "@/lib/actions";
import { requireSession } from "@/lib/session";

export default async function Confirm() {
  await requireSession();
  const t = await getTranslations("security");
  return (
    <>
      <h1>{t("confirmTitle")}</h1>
      <p>{t("confirmBody")}</p>
      <section className="max-w-lg">
        <ActionForm action={confirmIdentity} submit={t("confirm")}>
          <Field label={t("password")} name="password" type="password" autoComplete="current-password" required />
          <Field label={t("code")} name="code" autoComplete="one-time-code" />
        </ActionForm>
      </section>
    </>
  );
}
