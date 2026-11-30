import Link from "next/link";
import { getLocale, getTranslations } from "next-intl/server";
import { ActionForm, TimeZoneField } from "@/components/forms";
import { Field, PublicPage } from "@/components/ui";
import { register } from "@/lib/actions";
import { countryName } from "@/lib/format";
import { services } from "@/lib/server";

export default async function Register({ searchParams }: { searchParams: Promise<{ country?: string | string[] }> }) {
  const t = await getTranslations("register");
  const nav = await getTranslations("nav");
  const locale = await getLocale();
  const { auth } = services();
  const countries = await auth.availableCountries();
  const asked = (await searchParams).country;
  const country = countries.find((c) => c === asked);
  const documents = country ? await auth.requiredDocuments(country) : [];
  const docName = (kind: string) => t(kind as "TERMS" | "RISK" | "PRIVACY");

  return (
    <PublicPage>
      <h1>{t("title")}</h1>
      {countries.length === 0 && <p>{t("closed")}</p>}
      {countries.length > 0 && !country && (
        <form method="get" className="grid gap-4">
          <div className="grid gap-1">
            <label htmlFor="country" className="font-medium">
              {t("country")}
            </label>
            <select id="country" name="country" className="field">
              {countries.map((c) => (
                <option key={c} value={c}>
                  {countryName(c, locale)}
                </option>
              ))}
            </select>
          </div>
          <div>
            <button type="submit" className="btn">
              {t("continue")}
            </button>
          </div>
        </form>
      )}
      {country && documents.length < 3 && <p>{t("documentsMissing")}</p>}
      {country && (
        <p>
          {t("country")}: <strong>{countryName(country, locale)}</strong>{" "}
          <Link href="/register" className="link">
            {t("changeCountry")}
          </Link>
        </p>
      )}
      {country && documents.length >= 3 && (
        <ActionForm action={register} submit={t("submit")} hideWhenDone>
          <input type="hidden" name="country" value={country} />
          <Field label={t("firstName")} name="firstName" autoComplete="given-name" required />
          <Field label={t("lastName")} name="lastName" autoComplete="family-name" required />
          <Field label={t("dateOfBirth")} name="dateOfBirth" type="date" autoComplete="bday" required />
          <Field label={t("phone")} hint={t("phoneHint")} name="phone" type="tel" autoComplete="tel" required />
          <div className="grid gap-1">
            <label htmlFor="timeZone" className="font-medium">
              {t("timeZone")}
            </label>
            <TimeZoneField zones={["UTC", ...Intl.supportedValuesOf("timeZone").filter((z) => z !== "UTC")]} />
          </div>
          <Field label={t("email")} name="email" type="email" autoComplete="email" required />
          <Field
            label={t("password")}
            hint={t("passwordHint")}
            name="password"
            type="password"
            autoComplete="new-password"
            minLength={12}
            maxLength={128}
            required
          />
          {documents.map((d) => (
            <div key={d.id} className="grid gap-1">
              <details className="border border-line p-3">
                <summary className="cursor-pointer">
                  {t("read", { name: docName(d.kind), version: String(d.version) })}
                </summary>
                <p className="whitespace-pre-wrap pt-2">{d.body}</p>
              </details>
              <label className="flex min-h-11 items-center gap-3">
                <input type="checkbox" name="document" value={d.id} className="size-5" required />
                {t("agree", { name: docName(d.kind) })}
              </label>
            </div>
          ))}
        </ActionForm>
      )}
      <p>
        {t("have")}{" "}
        <Link href="/login" className="link">
          {nav("signIn")}
        </Link>
      </p>
    </PublicPage>
  );
}
