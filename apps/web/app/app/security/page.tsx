import Link from "next/link";
import { getLocale, getTranslations } from "next-intl/server";
import { ActionForm, ReplaceCodes, TwoFactorSetup } from "@/components/forms";
import { Field, Scroll } from "@/components/ui";
import {
  beginTwoFactor,
  changePassword,
  confirmTwoFactor,
  disableTwoFactor,
  lockWithdrawals,
  removeDevice,
  replaceRecoveryCodes,
  revokeOtherSessions,
  revokeSession,
  trustDevice,
} from "@/lib/actions";
import { notifications, savedAddressCount } from "@/lib/data";
import { dateTime } from "@/lib/format";
import { services } from "@/lib/server";
import { requireSession } from "@/lib/session";

export default async function Security() {
  const s = await requireSession();
  const t = await getTranslations("security");
  const locale = await getLocale();
  const { auth } = services();
  const [p, sessions, devices, history, alerts, addresses] = await Promise.all([
    auth.getProfile(s),
    auth.listSessions(s),
    auth.listDevices(s),
    auth.loginHistory(s),
    notifications(s, "SECURITY", null, 5),
    savedAddressCount(s),
  ]);
  const at = (d: Date) => dateTime(d, locale, p.time_zone);
  return (
    <>
      <h1>{t("title")}</h1>
      <section className="grid max-w-lg gap-3">
        <h2>{t("summary")}</h2>
        <dl data-testid="protection">
          {[
            [t("twoFactor"), p.two_factor ? t("on") : t("off")],
            ...(p.two_factor ? [[t("codesLeft"), String(p.recovery_codes)]] : []),
            [t("addresses"), String(addresses)],
            [
              t("withdrawalsState"),
              p.withdrawals_held_until ? t("lockedUntil", { date: at(p.withdrawals_held_until) }) : t("notLocked"),
            ],
            [t("sessions"), String(sessions.length)],
          ].map(([k, v]) => (
            <div key={k} className="flex flex-wrap justify-between gap-x-4 border-b border-line py-2">
              <dt>{k}</dt>
              <dd className="font-semibold">{v}</dd>
            </div>
          ))}
        </dl>
        <p className="text-sm text-muted">
          {t("addressesNote")}{" "}
          <Link href="/app/withdrawals" className="link">
            {t("addressesLink")}
          </Link>
        </p>
      </section>
      <section className="grid max-w-lg gap-3">
        <h2>{t("lockTitle")}</h2>
        <ActionForm action={lockWithdrawals} submit={t("lock")} quiet>
          <p className="text-sm text-muted">{t("lockNote")}</p>
          <div className="grid gap-1">
            <label htmlFor="hours" className="font-medium">
              {t("lockFor")}
            </label>
            <select id="hours" name="hours" className="field">
              <option value="24">{t("lock24")}</option>
              <option value="72">{t("lock72")}</option>
              <option value="168">{t("lock168")}</option>
            </select>
          </div>
        </ActionForm>
      </section>
      <section className="grid max-w-lg gap-3">
        <h2>{t("alerts")}</h2>
        {alerts.length === 0 && <p className="text-muted">{t("noAlerts")}</p>}
        <ul className="grid gap-2">
          {alerts.map((n) => (
            <li key={n.id}>
              {n.subject} <span className="text-sm text-muted">{at(n.at)}</span>
            </li>
          ))}
        </ul>
        <p>
          <Link href="/app/notifications?category=SECURITY" className="link">
            {t("allAlerts")}
          </Link>
        </p>
      </section>
      <section className="grid max-w-lg gap-3">
        <h2>{t("twoFactor")}</h2>
        <p data-testid="two-factor">{p.two_factor ? t("on") : t("off")}</p>
        {p.two_factor && (
          <details className="border-b border-line py-2">
            <summary className="flex min-h-11 cursor-pointer items-center font-medium">{t("codesTitle")}</summary>
            <div className="grid gap-3 py-2">
              <p className="text-sm text-muted">{t("codesNote")}</p>
              <ReplaceCodes
                action={replaceRecoveryCodes}
                t={{
                  enterCode: t("codeNow"),
                  replaceCodes: t("replaceCodes"),
                  recoveryTitle: t("recoveryTitle"),
                  recoveryBody: t("recoveryBody"),
                  recoveryDone: t("recoveryDone"),
                }}
              />
            </div>
          </details>
        )}
        {p.two_factor ? (
          <ActionForm action={disableTwoFactor} submit={t("turnOff")} quiet>
            <p className="text-sm text-muted">{t("offNote")}</p>
            <Field label={t("enterCode")} name="code" id="off-code" autoComplete="one-time-code" required />
          </ActionForm>
        ) : (
          <TwoFactorSetup
            begin={beginTwoFactor}
            confirm={confirmTwoFactor}
            t={{
              begin: t("begin"),
              scan: t("scan"),
              key: t("key"),
              qr: t("qr"),
              enterCode: t("enterCode"),
              turnOn: t("turnOn"),
              recoveryTitle: t("recoveryTitle"),
              recoveryBody: t("recoveryBody"),
              recoveryDone: t("recoveryDone"),
            }}
          />
        )}
      </section>
      <section className="grid max-w-lg gap-3">
        <h2>{t("password")}</h2>
        <ActionForm action={changePassword} submit={t("changePassword")} quiet>
          <p className="text-sm text-muted">{t("passwordNote")}</p>
          <Field
            label={t("newPassword")}
            name="password"
            type="password"
            autoComplete="new-password"
            minLength={12}
            maxLength={128}
            required
          />
        </ActionForm>
      </section>
      <section className="grid gap-3">
        <h2>{t("sessions")}</h2>
        <ul className="grid gap-3">
          {sessions.map((x) => (
            <li key={x.id} className="flex flex-wrap items-center justify-between gap-3 border-b border-line pb-3">
              <span className="min-w-0 wrap-anywhere">
                {x.user_agent}
                <br />
                <span className="text-sm text-muted">
                  {x.ip}, {at(x.last_seen_at)}
                </span>
              </span>
              {x.current ? (
                <span>{t("current")}</span>
              ) : (
                <form action={revokeSession}>
                  <input type="hidden" name="id" value={x.id} />
                  <button type="submit" className="btn btn-quiet">
                    {t("signOut")}
                  </button>
                </form>
              )}
            </li>
          ))}
        </ul>
        {sessions.length > 1 && (
          <form action={revokeOtherSessions}>
            <button type="submit" className="btn btn-quiet">
              {t("signOutOthers")}
            </button>
          </form>
        )}
      </section>
      <section className="grid gap-3">
        <h2>{t("devices")}</h2>
        <p className="text-sm text-muted">{t("trustNote")}</p>
        <ul className="grid gap-3">
          {devices.map((d) => (
            <li key={d.id} className="flex flex-wrap items-center justify-between gap-3 border-b border-line pb-3">
              <span className="min-w-0 wrap-anywhere">
                {d.user_agent}
                <br />
                <span className="text-sm text-muted">
                  {at(d.last_seen_at)}
                  {d.trusted ? `, ${t("trusted")}` : ""}
                  {d.current ? `, ${t("thisDevice")}` : ""}
                </span>
              </span>
              <span className="flex gap-2">
                <form action={trustDevice}>
                  <input type="hidden" name="id" value={d.id} />
                  <input type="hidden" name="trusted" value={d.trusted ? "no" : "yes"} />
                  <button type="submit" className="btn btn-quiet">
                    {d.trusted ? t("untrust") : t("trust")}
                  </button>
                </form>
                <form action={removeDevice}>
                  <input type="hidden" name="id" value={d.id} />
                  <button type="submit" className="btn btn-quiet">
                    {t("remove")}
                  </button>
                </form>
              </span>
            </li>
          ))}
        </ul>
      </section>
      <section className="grid gap-3">
        <h2>{t("history")}</h2>
        <Scroll label={t("history")}>
          <table>
            <thead>
              <tr>
                <th scope="col">{t("when")}</th>
                <th scope="col">{t("result")}</th>
                <th scope="col">{t("address")}</th>
              </tr>
            </thead>
            <tbody>
              {history.map((h) => (
                <tr key={`${h.at.toISOString()} ${h.outcome}`}>
                  <td>{at(h.at)}</td>
                  <td>{t(h.outcome as "SUCCESS")}</td>
                  <td>{h.ip}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </Scroll>
      </section>
    </>
  );
}
