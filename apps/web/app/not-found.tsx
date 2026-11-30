import Link from "next/link";
import { getTranslations } from "next-intl/server";
import { PublicPage } from "@/components/ui";

export default async function NotFound() {
  const t = await getTranslations("app");
  return (
    <PublicPage>
      <h1>{t("notFound")}</h1>
      <p>{t("notFoundBody")}</p>
      <p>
        <Link href="/" className="link">
          {t("home")}
        </Link>
      </p>
    </PublicPage>
  );
}
