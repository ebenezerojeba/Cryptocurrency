import { listWallets } from "@platform/wallet";
import { getLocale, getTranslations } from "next-intl/server";
import { ConnectWallet } from "@/components/connect-wallet";
import { HoldingsTable } from "@/components/tables";
import { connectWallet, removeWallet, startWallet } from "@/lib/actions";
import { holdings } from "@/lib/data";
import { dateTime } from "@/lib/format";
import { services } from "@/lib/server";
import { requireSession } from "@/lib/session";

export default async function Wallets() {
  const s = await requireSession();
  const t = await getTranslations();
  const locale = await getLocale();
  const { pool, auth } = services();
  const [rows, external, profile] = await Promise.all([holdings(s), listWallets(pool, s.userId), auth.getProfile(s)]);
  return (
    <>
      <h1>{t("wallets.title")}</h1>
      <section className="grid gap-3">
        <h2>{t("wallets.balances")}</h2>
        <p>{t("wallets.intro")}</p>
        {rows.length ? <HoldingsTable rows={rows} /> : <p className="text-muted">{t("dashboard.holdingsEmpty")}</p>}
      </section>
      <section className="grid gap-3">
        <h2>{t("wallets.external")}</h2>
        <p>{t("wallets.externalIntro")}</p>
        {external.length > 0 && (
          <ul className="grid gap-3">
            {external.map((w) => (
              <li
                key={w.id}
                className="flex flex-wrap items-center justify-between gap-3 border-b border-line pb-3"
                data-testid="wallet"
              >
                <span className="min-w-0 break-all">
                  {w.address}
                  <br />
                  <span className="text-sm text-muted">
                    {t("wallets.proven", { time: dateTime(w.verified_at, locale, profile.time_zone) })}
                  </span>
                </span>
                <form action={removeWallet}>
                  <input type="hidden" name="id" value={w.id} />
                  <button type="submit" className="btn btn-quiet">
                    {t("wallets.remove")}
                  </button>
                </form>
              </li>
            ))}
          </ul>
        )}
        <ConnectWallet
          begin={startWallet}
          complete={connectWallet}
          t={{
            none: t("wallets.none"),
            connect: t("wallets.connect"),
            declined: t("wallets.declined"),
            done: t("wallets.done"),
          }}
        />
      </section>
    </>
  );
}
