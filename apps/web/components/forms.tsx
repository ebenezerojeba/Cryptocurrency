"use client";

import { type Action, Notice } from "@platform/ui/forms";
import { useActionState, useEffect, useRef } from "react";

export { ActionForm, Notice, TokenForm } from "@platform/ui/forms";

/** Preselects the visitor's own time zone. They can still change it. */
export function TimeZoneField({ zones, value }: { zones: string[]; value?: string }) {
  const ref = useRef<HTMLSelectElement>(null);
  useEffect(() => {
    const own = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (!value && ref.current && zones.includes(own)) ref.current.value = own;
  }, [value, zones]);
  return (
    <select ref={ref} id="timeZone" name="timeZone" className="field" defaultValue={value ?? "UTC"}>
      {zones.map((z) => (
        <option key={z}>{z}</option>
      ))}
    </select>
  );
}

export function TwoFactorSetup({
  begin,
  confirm,
  t,
}: {
  begin: Action;
  confirm: Action;
  t: Record<
    "begin" | "scan" | "key" | "qr" | "enterCode" | "turnOn" | "recoveryTitle" | "recoveryBody" | "recoveryDone",
    string
  >;
}) {
  const [started, runBegin, beginning] = useActionState(begin, {});
  const [done, runConfirm, confirming] = useActionState(confirm, {});
  if (done.recoveryCodes) {
    return (
      <div className="grid gap-3">
        <h3 className="font-semibold">{t.recoveryTitle}</h3>
        <p>{t.recoveryBody}</p>
        <ul className="grid gap-1 sm:grid-cols-2" data-testid="recovery-codes">
          {done.recoveryCodes.map((c) => (
            <li key={c}>{c}</li>
          ))}
        </ul>
        <a href="/app/security" className="btn justify-self-start">
          {t.recoveryDone}
        </a>
      </div>
    );
  }
  if (!started.setup) {
    return (
      <form action={runBegin} className="grid gap-3">
        <Notice state={started} />
        <button type="submit" className="btn justify-self-start" disabled={beginning}>
          {t.begin}
        </button>
      </form>
    );
  }
  return (
    <form action={runConfirm} className="grid gap-3">
      <p>{t.scan}</p>
      {/* biome-ignore lint/performance/noImgElement: a data URI gains nothing from the image optimizer */}
      <img src={started.setup.qr} alt={t.qr} width={220} height={220} />
      <p>
        {t.key}:{" "}
        <span className="break-all font-semibold" data-testid="totp-secret">
          {started.setup.secret}
        </span>
      </p>
      <label htmlFor="setup-code">{t.enterCode}</label>
      <input id="setup-code" name="code" className="field" inputMode="numeric" autoComplete="one-time-code" required />
      <Notice state={done} />
      <button type="submit" className="btn justify-self-start" disabled={confirming}>
        {t.turnOn}
      </button>
    </form>
  );
}

export function ReplaceCodes({
  action,
  t,
}: {
  action: Action;
  t: Record<"enterCode" | "replaceCodes" | "recoveryTitle" | "recoveryBody" | "recoveryDone", string>;
}) {
  const [state, run, pending] = useActionState(action, {});
  if (state.recoveryCodes) {
    return (
      <div className="grid gap-3">
        <h3 className="font-semibold">{t.recoveryTitle}</h3>
        <p>{t.recoveryBody}</p>
        <ul className="grid gap-1 sm:grid-cols-2" data-testid="recovery-codes">
          {state.recoveryCodes.map((c) => (
            <li key={c}>{c}</li>
          ))}
        </ul>
        <a href="/app/security" className="btn justify-self-start">
          {t.recoveryDone}
        </a>
      </div>
    );
  }
  return (
    <form action={run} className="grid gap-3">
      <label htmlFor="replace-code">{t.enterCode}</label>
      <input id="replace-code" name="code" className="field" autoComplete="one-time-code" required />
      <Notice state={state} />
      <button type="submit" className="btn btn-quiet justify-self-start" disabled={pending}>
        {t.replaceCodes}
      </button>
    </form>
  );
}
