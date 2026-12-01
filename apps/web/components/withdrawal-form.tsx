import { getTranslations } from "next-intl/server";
import { Field } from "./ui";

/** Asked on the page itself, every time: never only once per session. */
export async function ConfirmFields({ id }: { id: string }) {
  const t = await getTranslations("withdrawals");
  return (
    <>
      <Field
        label={t("password")}
        id={`${id}-password`}
        name="password"
        type="password"
        autoComplete="current-password"
        required
      />
      <Field label={t("code")} id={`${id}-code`} name="code" autoComplete="one-time-code" required />
    </>
  );
}
