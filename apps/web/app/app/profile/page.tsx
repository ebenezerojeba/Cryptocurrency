import { getLocale, getTranslations } from "next-intl/server";
import { ActionForm, TimeZoneField } from "@/components/forms";
import { Field } from "@/components/ui";
import { updateProfile } from "@/lib/actions";
import { countryName } from "@/lib/format";
import { services } from "@/lib/server";
import { requireSession } from "@/lib/session";

export default async function Profile() {
  const s = await requireSession();
  const t = await getTranslations("profile");
  const locale = await getLocale();
  const p = await services().auth.getProfile(s);
  const facts = [
    [t("email"), p.email],
    [t("name"), `${p.first_name} ${p.last_name}`],
    [t("dateOfBirth"), p.date_of_birth],
    [t("country"), countryName(p.country, locale)],
  ];
  return (
    <>
      <h1>{t("title")}</h1>
      <section className="grid max-w-lg gap-3">
        <dl className="grid gap-2">
          {facts.map(([k, v]) => (
            <div key={k}>
              <dt className="text-sm text-muted">{k}</dt>
              <dd className="wrap-anywhere">{v}</dd>
            </div>
          ))}
        </dl>
        <p className="text-sm text-muted">{t("fixed")}</p>
      </section>
      <section className="max-w-lg">
        <ActionForm action={updateProfile} submit={t("save")}>
          <Field label={t("phone")} name="phone" type="tel" defaultValue={p.phone} autoComplete="tel" required />
          <div className="grid gap-1">
            <label htmlFor="timeZone" className="font-medium">
              {t("timeZone")}
            </label>
            <TimeZoneField
              value={p.time_zone}
              zones={[...new Set([p.time_zone, "UTC", ...Intl.supportedValuesOf("timeZone")])]}
            />
          </div>
          <div className="grid gap-1">
            <label htmlFor="locale" className="font-medium">
              {t("locale")}
            </label>
            <select id="locale" name="locale" className="field" defaultValue={p.locale}>
              <option value="en">English</option>
            </select>
          </div>
          <div className="grid gap-1">
            <label htmlFor="fiat" className="font-medium">
              {t("fiat")}
            </label>
            <select id="fiat" name="fiat" className="field" defaultValue={p.fiat}>
              {["USD", "EUR", "GBP", "NGN"].map((c) => (
                <option key={c}>{c}</option>
              ))}
            </select>
          </div>
        </ActionForm>
      </section>
    </>
  );
}
