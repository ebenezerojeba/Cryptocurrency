import Link from "next/link";
import type { InputHTMLAttributes, ReactNode } from "react";
import { logout } from "@/lib/actions";
import { requireAdmin } from "@/lib/session";

export function Field({
  label,
  hint,
  id,
  ...input
}: { label: string; hint?: string; name: string } & InputHTMLAttributes<HTMLInputElement>) {
  const key = id ?? input.name;
  return (
    <div className="grid gap-1">
      <label htmlFor={key} className="font-medium">
        {label}
      </label>
      <input {...input} id={key} className="field" aria-describedby={hint ? `${key}-hint` : undefined} />
      {hint && (
        <p id={`${key}-hint`} className="text-sm text-muted">
          {hint}
        </p>
      )}
    </div>
  );
}

export function Area({ label, name, id, rows = 3 }: { label: string; name: string; id?: string; rows?: number }) {
  const key = id ?? name;
  return (
    <div className="grid gap-1">
      <label htmlFor={key} className="font-medium">
        {label}
      </label>
      <textarea id={key} name={name} rows={rows} className="field" required />
    </div>
  );
}

export function Choices({ legend, name, options }: { legend: string; name: string; options: readonly string[] }) {
  return (
    <fieldset className="grid gap-1">
      <legend className="font-medium">{legend}</legend>
      <div className="grid sm:grid-cols-2">
        {options.map((o) => (
          <label key={o} className="flex min-h-11 items-center gap-3">
            <input type="checkbox" name={name} value={o} className="size-5" />
            {words(o)}
          </label>
        ))}
      </div>
    </fieldset>
  );
}

export function Select({
  label,
  name,
  id,
  options,
  value,
}: {
  label: string;
  name: string;
  id?: string;
  options: readonly (readonly [string, string])[];
  value?: string;
}) {
  const key = id ?? name;
  return (
    <div className="grid gap-1">
      <label htmlFor={key} className="font-medium">
        {label}
      </label>
      <select id={key} name={name} className="field" defaultValue={value}>
        {options.map(([v, l]) => (
          <option key={v} value={v}>
            {l}
          </option>
        ))}
      </select>
    </div>
  );
}
export const YES_NO = [
  ["no", "No"],
  ["yes", "Yes"],
] as const;

export function Panel({ title, children }: { title: string; children: ReactNode }) {
  return (
    <details className="border-b border-line py-2">
      <summary className="flex min-h-11 cursor-pointer items-center font-medium">{title}</summary>
      <div className="grid max-w-xl gap-4 py-3">{children}</div>
    </details>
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

/** "KYC_APPROVE_FLAGGED" becomes "KYC approve flagged". */
export const words = (code: string): string =>
  code
    .toLowerCase()
    .replaceAll("_", " ")
    .replace(/^./, (c) => c.toUpperCase())
    .replace(/\bkyc\b/i, "KYC")
    .replace(/\bid\b/, "ID");
/** Always UTC, and says so, because administrators in different places read the same record. */
export const when = (d: Date | null): string => (d ? `${d.toISOString().slice(0, 16).replace("T", " ")} UTC` : "Never");
export const country = (code: string): string => new Intl.DisplayNames("en", { type: "region" }).of(code) ?? code;
export const inDays = (n: number): string => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);

const NAV = [
  ["/", "Overview", null],
  ["/users", "Customers", "users.read"],
  ["/kyc", "Identity", "kyc.review"],
  ["/withdrawals", "Withdrawals", "withdrawals.read"],
  ["/controls", "Control center", "controls.read"],
  ["/security", "Security", "security.read"],
  ["/support", "Support", "support.read"],
  ["/deposits", "Deposits", "deposits.read"],
  ["/reports", "Reports", "reports.read"],
  ["/approvals", "Approvals", "approvals.read"],
  ["/assets", "Assets", "assets.manage"],
  ["/countries", "Countries", "jurisdictions.manage"],
  ["/announcements", "Announcements", "announcements.manage"],
  ["/content", "Help centre and academy", "content.manage"],
  ["/transparency", "Transparency reports", "transparency.manage"],
  ["/loyalty", "Membership levels", "loyalty.manage"],
  ["/referrals", "Referrals", "referrals.read"],
  ["/legal", "Legal documents", "legal.manage"],
  ["/admins", "Administrators", "admins.manage"],
  ["/launch", "Launch gate", "launch.manage"],
  ["/audit", "Audit log", "audit.read"],
] as const;

export async function AdminPage({ title, children }: { title: string; children: ReactNode }) {
  const me = await requireAdmin();
  return (
    <div className="mx-auto max-w-7xl lg:grid lg:grid-cols-[13rem_1fr]">
      <a href="#content" className="sr-only focus:not-sr-only focus:p-3">
        Skip to content
      </a>
      <header className="grid content-start gap-3 border-b border-line px-5 py-4 lg:border-0">
        <p className="font-bold [font-stretch:118%]">Administration</p>
        <nav aria-label="Main" className="flex flex-wrap gap-x-5 lg:grid">
          {NAV.filter(([, , p]) => !p || me.permissions.includes(p)).map(([href, label]) => (
            <Link key={href} href={href} className="inline-flex min-h-11 items-center">
              {label}
            </Link>
          ))}
        </nav>
        <form action={logout}>
          <button type="submit" className="btn btn-quiet">
            Sign out
          </button>
        </form>
      </header>
      <main id="content" className="grid min-w-0 content-start gap-8 px-5 py-8">
        <h1>{title}</h1>
        {children}
      </main>
    </div>
  );
}

export function Plain({ title, children }: { title: string; children: ReactNode }) {
  return (
    <main className="mx-auto grid max-w-lg gap-6 px-5 py-12">
      <h1>{title}</h1>
      {children}
    </main>
  );
}
