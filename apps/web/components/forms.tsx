"use client";

import { type ReactNode, useActionState, useEffect, useRef, useState } from "react";
import type { FormState } from "@/lib/actions";

type Action = (state: FormState, form: FormData) => Promise<FormState>;

export function Notice({ state }: { state: FormState }) {
  return (
    <div aria-live="polite">
      {state.error && (
        <p role="alert" className="border-s-4 border-danger ps-3 text-danger">
          {state.error}
        </p>
      )}
      {state.ok && <p className="border-s-4 border-verdigris ps-3">{state.ok}</p>}
    </div>
  );
}

export function ActionForm({
  action,
  submit,
  children,
  hideWhenDone = false,
  quiet = false,
}: {
  action: Action;
  submit: string;
  children?: ReactNode;
  hideWhenDone?: boolean;
  quiet?: boolean;
}) {
  const [state, run, pending] = useActionState(action, {});
  // React resets uncontrolled fields after an action. Keep what was typed when it failed, except secrets.
  const form = useRef<HTMLFormElement>(null);
  const kept = useRef<[string, string][]>([]);
  useEffect(() => {
    if (!state.error || !form.current) return;
    for (const [name, value] of kept.current) {
      const field = form.current.elements.namedItem(name);
      if (field instanceof HTMLInputElement || field instanceof HTMLSelectElement) field.value = value;
    }
  }, [state]);
  if (state.ok && hideWhenDone) return <Notice state={state} />;
  return (
    <form
      ref={form}
      action={run}
      className="grid gap-4"
      onSubmit={(e) => {
        kept.current = [...new FormData(e.currentTarget)].filter(
          (x): x is [string, string] => typeof x[1] === "string" && !["password", "code", "document"].includes(x[0]),
        );
      }}
    >
      {children}
      <Notice state={state} />
      <div>
        <button type="submit" className={quiet ? "btn btn-quiet" : "btn"} disabled={pending}>
          {submit}
        </button>
      </div>
    </form>
  );
}

/** Reads the one-time token from the URL fragment, which never reaches a server log, and then clears it. */
export function TokenForm(props: { action: Action; submit: string; missing: string; children?: ReactNode }) {
  const [token, setToken] = useState<string | null>(null);
  useEffect(() => {
    const found = new URLSearchParams(window.location.hash.slice(1)).get("token");
    setToken((t) => t ?? found ?? "");
    if (found) window.history.replaceState(null, "", window.location.pathname);
  }, []);
  if (token === null) return null;
  if (!token) return <Notice state={{ error: props.missing }} />;
  return (
    <ActionForm action={props.action} submit={props.submit} hideWhenDone>
      <input type="hidden" name="token" value={token} />
      {props.children}
    </ActionForm>
  );
}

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
