"use client";

import { type Action, Notice } from "@platform/ui/forms";
import { useActionState, useEffect, useState } from "react";

export function Enroll({ begin, complete }: { begin: Action; complete: Action }) {
  const [token, setToken] = useState<string | null>(null);
  const [started, runBegin, beginning] = useActionState(begin, {});
  const [done, runComplete, completing] = useActionState(complete, {});
  useEffect(() => {
    const found = new URLSearchParams(window.location.hash.slice(1)).get("token");
    setToken((t) => t ?? found ?? "");
    if (found) window.history.replaceState(null, "", window.location.pathname);
  }, []);
  if (token === null) return null;
  if (!token) return <Notice state={{ error: "This link is incomplete. Open it again from your invitation." }} />;
  if (done.ok) {
    return (
      <>
        <Notice state={done} />
        <a href="/login" className="btn justify-self-start">
          Sign in
        </a>
      </>
    );
  }
  if (!started.setup) {
    return (
      <form action={runBegin} className="grid gap-4">
        <p>You will choose a password and set up an authenticator app.</p>
        <input type="hidden" name="token" value={token} />
        <Notice state={started} />
        <button type="submit" className="btn justify-self-start" disabled={beginning}>
          Start
        </button>
      </form>
    );
  }
  return (
    <form action={runComplete} className="grid gap-4">
      <input type="hidden" name="token" value={token} />
      <p>Scan this code with an authenticator app, or enter the key by hand.</p>
      {/* biome-ignore lint/performance/noImgElement: a data URI gains nothing from the image optimizer */}
      <img src={started.setup.qr} alt="QR code for your authenticator app" width={220} height={220} />
      <p>
        Key:{" "}
        <span className="break-all font-semibold" data-testid="totp-secret">
          {started.setup.secret}
        </span>
      </p>
      <div className="grid gap-1">
        <label htmlFor="password" className="font-medium">
          Password
        </label>
        <input
          id="password"
          name="password"
          type="password"
          className="field"
          autoComplete="new-password"
          minLength={14}
          maxLength={128}
          required
          aria-describedby="password-hint"
        />
        <p id="password-hint" className="text-sm text-muted">
          At least 14 characters.
        </p>
      </div>
      <div className="grid gap-1">
        <label htmlFor="code" className="font-medium">
          6-digit code
        </label>
        <input id="code" name="code" className="field" inputMode="numeric" autoComplete="one-time-code" required />
      </div>
      <Notice state={done} />
      <button type="submit" className="btn justify-self-start" disabled={completing}>
        Finish setup
      </button>
    </form>
  );
}
