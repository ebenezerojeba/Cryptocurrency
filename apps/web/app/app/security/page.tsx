import { getLocale, getTranslations } from "next-intl/server";
import { ActionForm, TwoFactorSetup } from "@/components/forms";
import { Field, Scroll } from "@/components/ui";
import {
  beginTwoFactor,
  changePassword,
  confirmTwoFactor,
  disableTwoFactor,
  removeDevice,
  revokeOtherSessions,
  revokeSession,
  trustDevice,
} from "@/lib/actions";
import { dateTime } from "@/lib/format";
import { services } from "@/lib/server";
import { requireSession } from "@/lib/session";

export default async function Security() {
  const s = await requireSession();
  const t = await getTranslations("security");
  const locale = await getLocale();
  const { auth } = services();
  const [p, sessions, devices, history] = await Promise.all([
    auth.getProfile(s),
    auth.listSessions(s),
    auth.listDevices(s),
    auth.loginHistory(s),
  ]);
  const at = (d: Date) => dateTime(d, locale, p.time_zone);
  return (
    <>
      <h1>{t("title")}</h1>
      <section className="grid max-w-lg gap-3">
        <h2>{t("twoFactor")}</h2>
        <p data-testid="two-factor">{p.two_factor ? t("on") : t("off")}</p>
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
