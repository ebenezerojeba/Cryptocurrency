"use server";

// Server actions accept only POST with a matching Origin header, which Next.js enforces (CSRF).
import { AuthError, type SignedIn } from "@platform/auth";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { getTranslations } from "next-intl/server";
import QRCode from "qrcode";
import { services } from "./server";
import { clearCookie, getCookie, request, requireSession, setCookie } from "./session";

export interface FormState {
  error?: string;
  ok?: string;
  setup?: { secret: string; qr: string };
  recoveryCodes?: string[];
}

const text = (form: FormData, name: string): string => {
  const v = form.get(name);
  return typeof v === "string" ? v : "";
};

/** Turns expected failures into messages. Anything unexpected still reaches the error page and the logs. */
async function attempt(run: () => Promise<FormState>): Promise<FormState> {
  const t = await getTranslations("errors");
  let next: string;
  try {
    return await run();
  } catch (e) {
    if (!(e instanceof AuthError)) throw e;
    if (e.code === "UNAUTHENTICATED") next = "/login";
    else if (e.code === "REAUTH_REQUIRED") next = "/app/security/confirm";
    else if (e.code === "ACCOUNT_SUSPENDED") return { error: e.field ?? t("ACCOUNT_SUSPENDED") };
    else if (e.code === "INVALID_INPUT" && e.field && t.has(`field.${e.field}`)) {
      return { error: t(`field.${e.field}`) };
    } else return { error: t(e.code) };
  }
  redirect(next);
}

async function startSession(s: SignedIn): Promise<never> {
  await setCookie("session", s.sessionToken);
  await setCookie("device", s.deviceToken);
  await clearCookie("challenge");
  redirect("/app");
}

export async function register(_: FormState, form: FormData): Promise<FormState> {
  return attempt(async () => {
    await services().auth.register(
      {
        email: text(form, "email"),
        password: text(form, "password"),
        firstName: text(form, "firstName"),
        lastName: text(form, "lastName"),
        dateOfBirth: text(form, "dateOfBirth"),
        phone: text(form, "phone"),
        country: text(form, "country"),
        timeZone: text(form, "timeZone"),
        acceptedDocumentIds: form.getAll("document").filter((d) => typeof d === "string"),
      },
      await request(),
    );
    return { ok: (await getTranslations("register"))("checkEmail") };
  });
}

export async function login(_: FormState, form: FormData): Promise<FormState> {
  return attempt(async () => {
    const r = await services().auth.login(
      { email: text(form, "email"), password: text(form, "password") },
      await request(),
    );
    if (r.status === "SIGNED_IN") return startSession(r);
    await setCookie("challenge", r.challenge);
    redirect("/login/code");
  });
}

export async function loginCode(_: FormState, form: FormData): Promise<FormState> {
  return attempt(async () =>
    startSession(
      await services().auth.completeTwoFactor(
        { challenge: await getCookie("challenge"), code: text(form, "code").trim() },
        await request(),
      ),
    ),
  );
}

export async function logout(): Promise<void> {
  await services().auth.logout(await getCookie("session"));
  await clearCookie("session");
  redirect("/login");
}

export async function verifyEmail(_: FormState, form: FormData): Promise<FormState> {
  return attempt(async () => {
    await services().auth.verifyEmail(text(form, "token"));
    return { ok: (await getTranslations("verify"))("done") };
  });
}

export async function resendVerification(_: FormState, form: FormData): Promise<FormState> {
  return attempt(async () => {
    await services().auth.resendVerification(text(form, "email"), await request());
    return { ok: (await getTranslations("verify"))("resent") };
  });
}

export async function requestReset(_: FormState, form: FormData): Promise<FormState> {
  return attempt(async () => {
    await services().auth.requestPasswordReset(text(form, "email"), await request());
    return { ok: (await getTranslations("reset"))("sent") };
  });
}

export async function resetPassword(_: FormState, form: FormData): Promise<FormState> {
  return attempt(async () => {
    await services().auth.resetPassword(text(form, "token"), text(form, "password"));
    await clearCookie("session");
    return { ok: (await getTranslations("reset"))("done") };
  });
}

export async function confirmIdentity(_: FormState, form: FormData): Promise<FormState> {
  return attempt(async () => {
    const token = await services().auth.reauthenticate(await getCookie("session"), {
      password: text(form, "password"),
      code: text(form, "code").trim(),
    });
    await setCookie("session", token);
    redirect("/app/security");
  });
}

export async function changePassword(_: FormState, form: FormData): Promise<FormState> {
  return attempt(async () => {
    await services().auth.changePassword(await getCookie("session"), text(form, "password"));
    return { ok: (await getTranslations("security"))("passwordChanged") };
  });
}

export async function beginTwoFactor(_: FormState, _form: FormData): Promise<FormState> {
  return attempt(async () => {
    const { secret, uri } = await services().auth.beginTwoFactor(await getCookie("session"));
    return { setup: { secret, qr: await QRCode.toDataURL(uri, { margin: 2, width: 220 }) } };
  });
}

export async function confirmTwoFactor(_: FormState, form: FormData): Promise<FormState> {
  return attempt(async () => services().auth.confirmTwoFactor(await getCookie("session"), text(form, "code").trim()));
}

export async function disableTwoFactor(_: FormState, form: FormData): Promise<FormState> {
  return attempt(async () => {
    await services().auth.disableTwoFactor(await getCookie("session"), text(form, "code").trim());
    return { ok: (await getTranslations("security"))("twoFactorOff") };
  });
}

export async function revokeSession(form: FormData): Promise<void> {
  await services().auth.revokeSession(await requireSession(), text(form, "id"));
  redirect("/app/security");
}

export async function revokeOtherSessions(): Promise<void> {
  await services().auth.revokeOtherSessions(await requireSession());
  redirect("/app/security");
}

export async function removeDevice(form: FormData): Promise<void> {
  await services().auth.removeDevice(await requireSession(), text(form, "id"));
  redirect("/app/security");
}

export async function trustDevice(form: FormData): Promise<void> {
  await services().auth.trustDevice(await requireSession(), text(form, "id"), text(form, "trusted") === "yes");
  redirect("/app/security");
}

export async function updateProfile(_: FormState, form: FormData): Promise<FormState> {
  return attempt(async () => {
    await services().auth.updateProfile(await requireSession(), {
      phone: text(form, "phone"),
      timeZone: text(form, "timeZone"),
      locale: text(form, "locale"),
      fiat: text(form, "fiat"),
    });
    return { ok: (await getTranslations("profile"))("saved") };
  });
}

export async function setTheme(form: FormData): Promise<void> {
  const theme = text(form, "theme");
  const jar = await cookies();
  if (theme === "light" || theme === "dark") {
    jar.set("theme", theme, { path: "/", maxAge: 365 * 86400, sameSite: "lax", secure: services().config.secure });
  } else jar.delete("theme");
}
