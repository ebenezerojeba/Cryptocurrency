import { cookies } from "next/headers";
import Link from "next/link";
import { getTranslations } from "next-intl/server";
import type { InputHTMLAttributes, ReactNode } from "react";
import { brand } from "@/brand";
import { setTheme } from "@/lib/actions";

export function Field({
  label,
  hint,
  ...input
}: { label: string; hint?: string; name: string } & InputHTMLAttributes<HTMLInputElement>) {
  const id = input.id ?? input.name;
  return (
    <div className="grid gap-1">
      <label htmlFor={id} className="font-medium">
        {label}
      </label>
      <input {...input} id={id} className="field" aria-describedby={hint ? `${id}-hint` : undefined} />
      {hint && (
        <p id={`${id}-hint`} className="text-sm text-muted">
          {hint}
        </p>
      )}
    </div>
  );
}

export function Scroll({ label, children }: { label: string; children: ReactNode }) {
  return (
    // biome-ignore lint/a11y/noNoninteractiveTabindex: a scrollable region must be reachable by keyboard
    <section className="table-wrap" tabIndex={0} aria-label={label}>
      {children}
    </section>
  );
}

export async function Wordmark() {
  return (
    <Link href="/" className="text-lg font-bold tracking-tight [font-stretch:118%]">
      {brand.name}
    </Link>
  );
}

export async function ThemeSwitch() {
  const t = await getTranslations("theme");
  const current = (await cookies()).get("theme")?.value ?? "system";
  return (
    <form action={setTheme}>
      <fieldset className="flex items-center">
        <legend className="sr-only">{t("label")}</legend>
        {(["light", "dark", "system"] as const).map((v) => (
          <button
            key={v}
            type="submit"
            name="theme"
            value={v}
            aria-pressed={current === v}
            className="min-h-11 cursor-pointer px-2 text-sm text-muted aria-pressed:font-semibold aria-pressed:text-ink aria-pressed:underline"
          >
            {t(v)}
          </button>
        ))}
      </fieldset>
    </form>
  );
}

export async function PublicPage({ children, wide = false }: { children: ReactNode; wide?: boolean }) {
  const t = await getTranslations();
  return (
    <>
      <a href="#content" className="sr-only focus:not-sr-only focus:p-3">
        {t("nav.skip")}
      </a>
      <header className="mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-x-6 gap-y-1 px-5 py-4">
        <Wordmark />
        <nav aria-label={t("nav.account")} className="flex flex-wrap items-center gap-x-4">
          <Link href="/help" className="inline-flex min-h-11 items-center">
            {t("nav.help")}
          </Link>
          <Link href="/academy" className="inline-flex min-h-11 items-center">
            {t("nav.academy")}
          </Link>
          <Link href="/login" className="inline-flex min-h-11 items-center font-medium">
            {t("nav.signIn")}
          </Link>
          <Link href="/register" className="btn">
            {t("nav.create")}
          </Link>
        </nav>
      </header>
      <main id="content" className={wide ? "" : "mx-auto grid max-w-lg gap-6 px-5 py-10"}>
        {children}
      </main>
      <footer className="mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-4 px-5 py-8 text-sm text-muted">
        <p>{t("home.preview")}</p>
        <Link href="/transparency" className="inline-flex min-h-11 items-center underline">
          {t("nav.transparency")}
        </Link>
        <ThemeSwitch />
      </footer>
    </>
  );
}
