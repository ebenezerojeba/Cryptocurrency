import { getTranslations } from "next-intl/server";
import { AppNav } from "@/components/app-nav";
import { ThemeSwitch, Wordmark } from "@/components/ui";
import { logout } from "@/lib/actions";
import { unreadCount } from "@/lib/data";
import { requireSession } from "@/lib/session";

const ITEMS = [
  ["/app", "overview"],
  ["/app/wallets", "wallets"],
  ["/app/deposits", "deposits"],
  ["/app/investments", "investments"],
  ["/app/withdrawals", "withdrawals"],
  ["/app/transactions", "transactions"],
  ["/app/documents", "documents"],
  ["/app/identity", "identity"],
  ["/app/notifications", "notifications"],
  ["/app/profile", "profile"],
  ["/app/security", "security"],
  ["/app/membership", "membership"],
  ["/app/referrals", "referrals"],
  ["/app/support", "support"],
] as const;

export default async function AppLayout({ children }: { children: React.ReactNode }) {
  const unread = await unreadCount(await requireSession());
  const t = await getTranslations("nav");
  return (
    <div className="mx-auto max-w-7xl lg:grid lg:grid-cols-[14rem_1fr]">
      <a href="#content" className="sr-only focus:not-sr-only focus:p-3">
        {t("skip")}
      </a>
      <header className="flex flex-wrap items-center justify-between gap-x-4 px-5 py-4 lg:flex-col lg:items-stretch lg:justify-start lg:gap-6">
        <Wordmark />
        <AppNav
          items={ITEMS.map(([href, key]) => ({ href, label: t(key), count: key === "notifications" ? unread : 0 }))}
          label={t("main")}
          more={t("more")}
          unread={t("unread", { count: unread })}
        />
        <div className="hidden lg:grid lg:gap-2">
          <form action={logout}>
            <button type="submit" className="btn btn-quiet w-full">
              {t("signOut")}
            </button>
          </form>
          <ThemeSwitch />
        </div>
        <form action={logout} className="lg:hidden">
          <button type="submit" className="min-h-11 cursor-pointer font-medium">
            {t("signOut")}
          </button>
        </form>
      </header>
      <main id="content" className="grid min-w-0 content-start gap-8 px-5 pb-28 pt-4 lg:py-8">
        {children}
      </main>
      <footer className="px-5 pb-24 lg:hidden">
        <ThemeSwitch />
      </footer>
    </div>
  );
}
