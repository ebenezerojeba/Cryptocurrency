"use client";

import { usePathname } from "next/navigation";
import { type ReactNode, useActionState, useEffect, useRef, useState } from "react";

export interface FormState {
  error?: string;
  ok?: string;
  setup?: { secret: string; qr: string };
  recoveryCodes?: string[];
}
export type Action = (state: FormState, form: FormData) => Promise<FormState>;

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
  const path = usePathname();
  // React resets uncontrolled fields after an action. Keep what was typed when it failed, except secrets.
  const form = useRef<HTMLFormElement>(null);
  const kept = useRef<[string, string][]>([]);
  useEffect(() => {
    if (!state.error || !form.current) return;
    for (const field of form.current.elements) {
      if (field instanceof HTMLInputElement && field.type === "checkbox") {
        field.checked = kept.current.some(([n, v]) => n === field.name && v === field.value);
      } else if (
        (field instanceof HTMLInputElement && field.type !== "hidden") ||
        field instanceof HTMLSelectElement ||
        field instanceof HTMLTextAreaElement
      ) {
        const saved = kept.current.find(([n]) => n === field.name);
        if (saved) field.value = saved[1];
      }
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
      <input type="hidden" name="from" value={path} />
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
