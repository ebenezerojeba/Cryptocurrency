import { getRequestConfig } from "next-intl/server";

// To add a language: add messages/<code>.json, list it here and in LOCALES in packages/auth.
const LOCALES = ["en"] as const;

export default getRequestConfig(async () => {
  const locale = LOCALES[0];
  return { locale, timeZone: "UTC", messages: (await import(`../messages/${locale}.json`)).default };
});
