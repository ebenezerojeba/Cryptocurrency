import Link from "next/link";
import { getTranslations } from "next-intl/server";
import { ActionForm } from "@/components/forms";
import { Field, PublicPage } from "@/components/ui";
import { login } from "@/lib/actions";

export default async function Login() {
  const t = await getTranslations("login");
  const nav = await getTranslations("nav");
  return (
    <PublicPage>
      <h1>{t("title")}</h1>
      <ActionForm action={login} submit={t("submit")}>
        <Field label={t("email")} name="email" type="email" autoComplete="username" required />
        <Field label={t("password")} name="password" type="password" autoComplete="current-password" required />
      </ActionForm>
      <ul className="grid gap-2">
        <li>
          <Link href="/forgot" className="link">
            {t("forgot")}
          </Link>
        </li>
        <li>
          <Link href="/resend" className="link">
            {t("resend")}
          </Link>
        </li>
        <li>
          {t("none")}{" "}
          <Link href="/register" className="link">
            {nav("create")}
          </Link>
        </li>
      </ul>
    </PublicPage>
  );
}
