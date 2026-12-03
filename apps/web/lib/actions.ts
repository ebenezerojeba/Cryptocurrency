"use server";

// Server actions accept only POST with a matching Origin header, which Next.js enforces (CSRF).
import { AuthError, type SignedIn } from "@platform/auth";
import { hashToken } from "@platform/auth/crypto";
import { closeTicket, openTicket, replyTicket } from "@platform/support";
import type { FormState } from "@platform/ui/forms";
import { beginWallet, completeWallet, removeWallet as removeConnection, WalletError } from "@platform/wallet";
import { addAddress, cancelWithdrawal, removeAddress, requestWithdrawal, WithdrawalError } from "@platform/withdrawals";
import { revalidatePath } from "next/cache";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { getTranslations } from "next-intl/server";
import QRCode from "qrcode";
import { services } from "./server";
import { clearCookie, getCookie, request, requireSession, setCookie } from "./session";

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
        referralCode: await getCookie("referral"),
      },
      await request(),
    );
    await clearCookie("referral");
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

// ---------- deposits and external wallets ----------

export async function requestAddress(_: FormState, form: FormData): Promise<FormState> {
  const s = await requireSession();
  const t = await getTranslations("deposits");
  const pair = text(form, "pair");
  if (!/^[0-9a-f-]{36}$/.test(pair)) return { error: t("reason.ASSET") };
  const { rows } = await services().pool.query("select deposit_address_request($1, $2) as reason", [s.userId, pair]);
  const reason = rows[0].reason as "ACCOUNT" | "ASSET" | "LAUNCH" | "COUNTRY" | "IDENTITY" | null;
  if (reason) return { error: t(`reason.${reason}`) };
  revalidatePath("/app/deposits", "layout");
  return {};
}

async function walletFailure(e: unknown): Promise<{ error: string }> {
  if (!(e instanceof WalletError)) throw e;
  return { error: (await getTranslations("wallets.error"))(e.code) };
}
export async function startWallet(address: string, chainId: number) {
  const s = await requireSession();
  const { pool, config } = services();
  try {
    return await beginWallet(pool, {
      userId: s.userId,
      address: String(address),
      chainId: Number(chainId),
      origin: config.origin,
    });
  } catch (e) {
    return walletFailure(e);
  }
}
export async function connectWallet(id: string, signature: string): Promise<{ error?: string }> {
  const s = await requireSession();
  try {
    await completeWallet(services().pool, { userId: s.userId, challengeId: String(id), signature: String(signature) });
    return {};
  } catch (e) {
    return walletFailure(e);
  }
}
export async function removeWallet(form: FormData): Promise<void> {
  const s = await requireSession();
  await removeConnection(services().pool, s.userId, text(form, "id"));
  redirect("/app/wallets");
}

export async function claimDeposit(_: FormState, form: FormData): Promise<FormState> {
  const s = await requireSession();
  const t = await getTranslations("deposits.claim");
  const network = text(form, "network");
  if (!/^[0-9a-f-]{36}$/.test(network)) return { error: t("NO_ADDRESS") };
  const { rows } = await services().pool.query("select deposit_claim($1, $2, $3) as problem", [
    s.userId,
    network,
    text(form, "txid"),
  ]);
  const problem = rows[0].problem as "INVALID" | "NO_ADDRESS" | "LIMIT" | null;
  if (problem) return { error: t(problem) };
  revalidatePath("/app/deposits");
  return { ok: t("saved") };
}

// ---------- withdrawals ----------

/** Password and 2FA code are checked again on every one of these, and the session token is replaced. */
async function confirmed(form: FormData): Promise<string> {
  const token = await services().auth.reauthenticate(await getCookie("session"), {
    password: text(form, "password"),
    code: text(form, "code").trim(),
  });
  await setCookie("session", token);
  return token;
}
async function withdrawalAttempt(run: () => Promise<FormState>): Promise<FormState> {
  try {
    return await run();
  } catch (e) {
    if (!(e instanceof WithdrawalError)) throw e;
    if (e.code === "UNAUTHENTICATED") redirect("/login");
    return { error: (await getTranslations("withdrawals.error"))(e.code) };
  }
}

export async function addWithdrawalAddress(_: FormState, form: FormData): Promise<FormState> {
  return attempt(() =>
    withdrawalAttempt(async () => {
      const token = await confirmed(form);
      await addAddress(services().pool, token, {
        networkId: text(form, "network"),
        address: text(form, "address"),
        label: text(form, "label"),
      });
      revalidatePath("/app/withdrawals");
      return { ok: (await getTranslations("withdrawals"))("addressSaved") };
    }),
  );
}
export async function removeWithdrawalAddress(form: FormData): Promise<void> {
  await removeAddress(services().pool, await getCookie("session"), text(form, "id")).catch((e) => {
    if (!(e instanceof WithdrawalError)) throw e;
  });
  redirect("/app/withdrawals");
}
export async function submitWithdrawal(_: FormState, form: FormData): Promise<FormState> {
  return attempt(() =>
    withdrawalAttempt(async () => {
      const amount = text(form, "amount");
      if (!/^\d{1,78}$/.test(amount)) throw new WithdrawalError("INVALID_AMOUNT");
      const token = await confirmed(form);
      await requestWithdrawal(services().pool, token, {
        pairId: text(form, "pair"),
        addressId: text(form, "address"),
        amount: BigInt(amount),
        key: text(form, "key"),
      });
      redirect("/app/withdrawals?requested=yes");
    }),
  );
}
export async function cancelRequest(_: FormState, form: FormData): Promise<FormState> {
  return withdrawalAttempt(async () => {
    await cancelWithdrawal(services().pool, await getCookie("session"), text(form, "id"));
    revalidatePath("/app/withdrawals");
    return { ok: (await getTranslations("withdrawals"))("cancelled") };
  });
}

// ---------- support ----------

const SUPPORT_ERRORS = ["UNAUTHENTICATED", "NOT_FOUND", "INVALID_INPUT", "TOO_MANY_TICKETS", "TICKET_CLOSED"];
/** Checked by code, not class: a class from another bundle is not the same class. */
async function supportAttempt(run: () => Promise<FormState>): Promise<FormState> {
  try {
    return await run();
  } catch (e) {
    const { code, field } = e as { code?: string; field?: string };
    if (!(e instanceof Error) || !code || !SUPPORT_ERRORS.includes(code)) throw e;
    if (code === "UNAUTHENTICATED") redirect("/login");
    const t = await getTranslations("errors");
    if (code === "INVALID_INPUT" && field && t.has(`field.${field}`))
      return { error: t(`field.${field}` as "field.email") };
    return { error: t(code as "INVALID_INPUT") };
  }
}
export async function openSupportRequest(_: FormState, form: FormData): Promise<FormState> {
  let id = "";
  const result = await supportAttempt(async () => {
    id = await openTicket(services().pool, await getCookie("session"), {
      category: text(form, "category"),
      subject: text(form, "subject"),
      body: text(form, "body"),
    });
    return {};
  });
  if (!id) return result;
  revalidatePath("/app/support");
  redirect(`/app/support/${id}`);
}
export async function replySupportRequest(_: FormState, form: FormData): Promise<FormState> {
  return supportAttempt(async () => {
    await replyTicket(services().pool, await getCookie("session"), text(form, "id"), text(form, "body"));
    revalidatePath(`/app/support/${text(form, "id")}`);
    return { ok: (await getTranslations("support"))("replied") };
  });
}
export async function closeSupportRequest(_: FormState, form: FormData): Promise<FormState> {
  return supportAttempt(async () => {
    await closeTicket(services().pool, await getCookie("session"), text(form, "id"));
    revalidatePath(`/app/support/${text(form, "id")}`);
    return { ok: (await getTranslations("support"))("closed") };
  });
}

// ---------- notifications and account protection ----------

/** Runs one database action as the signed-in customer. The database decides what it may touch. */
async function asCustomer(sql: string, ...params: unknown[]): Promise<void> {
  try {
    await services().pool.query(sql, [hashToken(await getCookie("session")), ...params]);
  } catch (e) {
    if (e instanceof Error && e.message.startsWith("UNAUTHENTICATED")) redirect("/login");
    throw e;
  }
}
export async function readAllNotifications(): Promise<void> {
  await asCustomer("select notification_read($1, null)");
  revalidatePath("/app", "layout"); // the menu shows the count
  redirect("/app/notifications");
}
export async function savePreferences(_: FormState, form: FormData): Promise<FormState> {
  for (const c of ["DEPOSIT", "WITHDRAWAL", "ANNOUNCEMENT"]) {
    await asCustomer("select notification_preference($1, $2, $3)", c, form.get(c) === "on");
  }
  revalidatePath("/app/notifications");
  return { ok: (await getTranslations("notifications"))("saved") };
}
export async function lockWithdrawals(_: FormState, form: FormData): Promise<FormState> {
  const hours = Number(text(form, "hours"));
  if (![24, 72, 168].includes(hours)) return { error: (await getTranslations("errors"))("INVALID_INPUT") };
  await asCustomer("select withdrawals_lock_self($1, $2)", hours);
  revalidatePath("/app/security");
  return { ok: (await getTranslations("security"))("locked") };
}
export async function replaceRecoveryCodes(_: FormState, form: FormData): Promise<FormState> {
  return attempt(async () =>
    services().auth.replaceRecoveryCodes(await getCookie("session"), text(form, "code").trim()),
  );
}
