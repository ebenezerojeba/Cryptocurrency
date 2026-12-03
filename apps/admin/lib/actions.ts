"use server";

// Server actions accept only POST with a matching Origin header, which Next.js enforces (CSRF).
// Nothing here decides who may act: each call passes the session token to the database, which does.
import { AdminError, type ApprovalKind } from "@platform/admin";
import { AuthError } from "@platform/auth";
import { localPath } from "@platform/http";
import type { FormState } from "@platform/ui/forms";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import QRCode from "qrcode";
import { toUnits } from "./format";
import { clearSession, getSession, request, services, setSession } from "./session";

const MESSAGES: Record<string, string> = {
  FORBIDDEN: "Your role does not allow this.",
  INVALID_CREDENTIALS: "The email address, password or code is not right.",
  TOO_MANY_ATTEMPTS: "Too many attempts. Wait 15 minutes and try again.",
  INVALID_TOKEN: "This invitation has expired or was already used. Ask for a new one.",
  INVALID_CODE: "That code is not right. Wait for a new code and try again.",
  INVALID_INPUT: "Check every field. Reasons, notes and messages need at least 10 characters.",
  NOT_FOUND: "This changed since the page was opened, or no longer exists. Reload the page.",
  NOT_PENDING: "This request is no longer waiting for approval.",
  SELF_APPROVAL: "Someone else must approve this.",
  ALREADY_VOTED: "You already voted on this request.",
  REQUESTER_INELIGIBLE: "The person who requested this no longer has the role for it.",
  APPROVAL_REQUIRED: "This result is flagged. Request a second reviewer instead.",
  STALE: "A newer result arrived. Reload the page and review it.",
  KYC_INCOMPLETE: "Required documents are missing or expired, so this cannot be approved.",
  CONFLICTING_ROLES: "One person cannot hold these roles together.",
  SANDBOX_ON_REAL_NETWORK:
    "Sandbox custody can serve test networks only. Coins sent to it on a real network would be lost.",
  OBSERVERS_BEHIND: "Both observers must have read up to the latest block. Check them, then try again.",
  TOO_EARLY: "Wait 24 hours from its last change, and check with the custody provider first.",
  SEEN_ON_CHAIN: "An observer saw this payment on the blockchain, so it was sent.",
  ALREADY_PAUSED: "This is already paused.",
  LAST_SUPER_ADMINS: "At least two super administrators must stay active.",
};

/** Why an approval was refused although the administrator may approve. */
const BLOCKED: Record<string, string> = {
  BLOCKED_PAUSED: "Withdrawals are paused. See the Control center.",
  BLOCKED_ACCOUNT: "The customer's account is restricted.",
  BLOCKED_TWO_FACTOR: "The customer turned two-factor authentication off.",
  BLOCKED_ASSET: "Withdrawals of this asset or network are paused.",
  BLOCKED_SECURITY_HOLD: "The customer changed a security setting in the last 24 hours.",
  BLOCKED_IDENTITY: "The customer's identity is no longer verified.",
  BLOCKED_ADDRESS_REMOVED: "The customer removed this address.",
  BLOCKED_SCREENING: "The address has not been screened yet.",
  BLOCKED_UNBACKED: "Custody is not reconciled for this asset. Nothing may be approved until it is.",
};

const text = (f: FormData, name: string): string => {
  const v = f.get(name);
  return typeof v === "string" ? v.trim() : "";
};
const all = (f: FormData, name: string): string[] => f.getAll(name).filter((v) => typeof v === "string");

async function attempt(form: FormData, done: string, run: (token: string) => Promise<unknown>): Promise<FormState> {
  let next: string;
  try {
    const result = await run(await getSession());
    revalidatePath("/", "layout");
    return { ok: typeof result === "string" && result.startsWith("=") ? result.slice(1) : done };
  } catch (e) {
    if (e instanceof AuthError) return { error: MESSAGES[e.code] ?? "Check every field and try again." };
    if (!(e instanceof AdminError)) throw e;
    if (e.code === "UNAUTHENTICATED") next = "/login";
    else if (e.code === "REAUTH_REQUIRED") {
      next = `/confirm?from=${encodeURIComponent(localPath(text(form, "from")))}`;
    } else return { error: BLOCKED[e.message] ?? MESSAGES[e.code] ?? e.code };
  }
  redirect(next);
}

const ask = (form: FormData, kind: ApprovalKind, payload: Record<string, unknown>) =>
  attempt(form, "Requested. Someone else must approve it before it takes effect.", (t) =>
    services().admin.requestApproval(t, kind, payload, text(form, "reason")),
  );

// ---------- sign-in ----------

export async function login(_: FormState, f: FormData): Promise<FormState> {
  const r = await attempt(f, "in", async () =>
    setSession(
      await services().admin.login(
        { email: text(f, "email"), password: String(f.get("password") ?? ""), code: text(f, "code") },
        await request(),
      ),
    ),
  );
  if (r.ok) redirect("/");
  return r;
}
export async function logout(): Promise<void> {
  await services().admin.logout(await getSession());
  await clearSession();
  redirect("/login");
}
export async function confirm(_: FormState, f: FormData): Promise<FormState> {
  const r = await attempt(f, "confirmed", async (t) =>
    setSession(
      await services().admin.reauthenticate(t, {
        password: String(f.get("password") ?? ""),
        code: text(f, "code"),
      }),
    ),
  );
  if (r.ok) redirect(localPath(text(f, "from")));
  return r;
}
export async function beginEnrollment(_: FormState, f: FormData): Promise<FormState> {
  try {
    const { secret, uri } = await services().admin.beginEnrollment(text(f, "token"));
    return { setup: { secret, qr: await QRCode.toDataURL(uri, { margin: 2, width: 220 }) } };
  } catch (e) {
    if (e instanceof AdminError) return { error: MESSAGES[e.code] ?? e.code };
    throw e;
  }
}
export const completeEnrollment = async (_: FormState, f: FormData): Promise<FormState> =>
  attempt(f, "Your account is ready. You can sign in.", () =>
    services().admin.completeEnrollment(text(f, "token"), {
      password: String(f.get("password") ?? ""),
      code: text(f, "code"),
    }),
  );

// ---------- customers ----------

export const suspend = async (_: FormState, f: FormData): Promise<FormState> =>
  attempt(f, "Account restricted. The customer was emailed.", (t) =>
    services().admin.suspendUser(
      t,
      text(f, "userId"),
      text(f, "category"),
      text(f, "message"),
      text(f, "note"),
      reviewDate(f),
    ),
  );
export const extendReview = async (_: FormState, f: FormData): Promise<FormState> =>
  attempt(f, "Review date changed. The customer was emailed.", (t) =>
    services().admin.extendReview(t, text(f, "userId"), text(f, "note"), reviewDate(f)),
  );
export const reinstate = async (_: FormState, f: FormData): Promise<FormState> =>
  attempt(f, "Access restored. The customer was emailed.", (t) =>
    services().admin.reinstateUser(t, text(f, "userId"), text(f, "note")),
  );
function reviewDate(f: FormData): Date {
  const d = new Date(`${text(f, "reviewAt")}T12:00:00Z`);
  if (Number.isNaN(d.getTime())) throw new AdminError("INVALID_INPUT");
  return d;
}

// ---------- identity ----------

export const approveKyc = async (_: FormState, f: FormData): Promise<FormState> =>
  attempt(f, "Identity approved. The customer was emailed.", (t) =>
    services().admin.approveKyc(t, text(f, "recordId"), Number(text(f, "version"))),
  );
export const rejectKyc = async (_: FormState, f: FormData): Promise<FormState> =>
  attempt(f, "Identity rejected. The customer was emailed.", (t) =>
    services().admin.rejectKyc(t, text(f, "recordId"), Number(text(f, "version")), text(f, "message"), text(f, "note")),
  );
export const requestKycApproval = async (_: FormState, f: FormData): Promise<FormState> =>
  ask(f, "KYC_APPROVE_FLAGGED", { recordId: text(f, "recordId"), version: Number(text(f, "version")) });

// ---------- approvals ----------

export const vote = async (_: FormState, f: FormData): Promise<FormState> =>
  attempt(f, "Vote recorded.", async (t) => {
    const decision = text(f, "decision");
    if (decision !== "approve" && decision !== "reject") throw new AdminError("INVALID_INPUT");
    const result = await services().admin.vote(t, text(f, "id"), decision === "approve", text(f, "note"));
    return {
      EXECUTED: "=Approved and carried out.",
      REJECTED: "=Rejected.",
      PENDING: "=Approved. Another approval is still needed.",
    }[result];
  });
export const cancelRequest = async (_: FormState, f: FormData): Promise<FormState> =>
  attempt(f, "Request cancelled.", (t) => services().admin.cancelApproval(t, text(f, "id")));
export const requestReversal = async (_: FormState, f: FormData): Promise<FormState> =>
  ask(f, "LEDGER_REVERSAL", { transactionId: text(f, "transactionId") });

// ---------- administrators ----------

export const requestInvite = async (_: FormState, f: FormData): Promise<FormState> =>
  ask(f, "ADMIN_INVITE", { email: text(f, "email"), name: text(f, "name"), roles: all(f, "roles") });
export const requestRoles = async (_: FormState, f: FormData): Promise<FormState> =>
  ask(f, "ADMIN_ROLES", { adminId: text(f, "adminId"), roles: all(f, "roles") });
export const requestAdminReset = async (_: FormState, f: FormData): Promise<FormState> =>
  ask(f, "ADMIN_RESET", { adminId: text(f, "adminId") });
export const sendInvite = async (_: FormState, f: FormData): Promise<FormState> =>
  attempt(f, "Invitation sent by email. It is valid for 24 hours.", (t) =>
    services().admin.issueInvite(t, text(f, "adminId")),
  );
export const disableAdmin = async (_: FormState, f: FormData): Promise<FormState> =>
  attempt(f, "Administrator disabled and signed out.", (t) =>
    services().admin.disableAdmin(t, text(f, "adminId"), text(f, "reason")),
  );

// ---------- countries and legal documents ----------

export const requestCountry = async (_: FormState, f: FormData): Promise<FormState> =>
  ask(f, "JURISDICTION_OPEN", {
    code: text(f, "code"),
    evidence: text(f, "evidence"),
    minAge: Number(text(f, "minAge")),
    kycDocuments: all(f, "kycDocuments"),
  });
export const closeCountry = async (_: FormState, f: FormData): Promise<FormState> =>
  attempt(f, "Country closed to new registrations.", (t) =>
    services().admin.closeJurisdiction(t, text(f, "code"), text(f, "reason")),
  );
export const draftLegal = async (_: FormState, f: FormData): Promise<FormState> =>
  attempt(f, "Draft saved. It is not published.", async (t) => {
    await services().admin.draftLegal(t, text(f, "kind"), text(f, "code"), text(f, "body"));
  });
export const requestPublish = async (_: FormState, f: FormData): Promise<FormState> =>
  ask(f, "LEGAL_PUBLISH", { documentId: text(f, "documentId") });

// ---------- assets, networks, vaults, launch ----------

export const requestAsset = async (_: FormState, f: FormData): Promise<FormState> =>
  ask(f, "ASSET_CREATE", {
    symbol: text(f, "symbol").toUpperCase(),
    name: text(f, "name"),
    priceId: text(f, "priceId"),
  });
export const requestAssetChange = async (_: FormState, f: FormData): Promise<FormState> =>
  ask(f, "ASSET_SET", {
    assetId: text(f, "assetId"),
    name: text(f, "name"),
    priceId: text(f, "priceId"),
    active: text(f, "active") === "yes",
  });
export const requestNetwork = async (_: FormState, f: FormData): Promise<FormState> =>
  ask(f, "NETWORK_CREATE", {
    code: text(f, "code").toUpperCase(),
    name: text(f, "name"),
    family: text(f, "family"),
    chainId: text(f, "chainId"),
    isTest: text(f, "isTest") === "yes",
  });
export const requestNetworkChange = async (_: FormState, f: FormData): Promise<FormState> =>
  ask(f, "NETWORK_SET", {
    networkId: text(f, "networkId"),
    name: text(f, "name"),
    active: text(f, "active") === "yes",
  });
export const requestVault = async (_: FormState, f: FormData): Promise<FormState> =>
  ask(f, "VAULT_REGISTER", {
    provider: text(f, "provider").toUpperCase(),
    reference: text(f, "reference"),
    kind: text(f, "kind"),
    label: text(f, "label"),
  });
export const requestPair = async (_: FormState, f: FormData): Promise<FormState> =>
  ask(f, "PAIR_CREATE", {
    assetId: text(f, "assetId"),
    networkId: text(f, "networkId"),
    contract: text(f, "contract"),
    decimals: Number(text(f, "decimals")),
    confirmations: Number(text(f, "confirmations")),
    vaultId: text(f, "vaultId"),
  });
export const requestPairChange = async (_: FormState, f: FormData): Promise<FormState> => {
  const decimals = Number(text(f, "decimals"));
  const amount = (name: string) => toUnits(text(f, name), decimals);
  const [minDeposit, minWithdrawal, withdrawalFee] = [
    amount("minDeposit"),
    amount("minWithdrawal"),
    amount("withdrawalFee"),
  ];
  if (minDeposit === null || minWithdrawal === null || withdrawalFee === null) {
    return { error: `Amounts must be plain numbers with at most ${decimals} decimals.` };
  }
  return ask(f, "PAIR_SET", {
    pairId: text(f, "pairId"),
    version: Number(text(f, "version")),
    confirmations: Number(text(f, "confirmations")),
    minDeposit,
    minWithdrawal,
    withdrawalFee,
    depositsEnabled: text(f, "depositsEnabled") === "yes",
    withdrawalsEnabled: text(f, "withdrawalsEnabled") === "yes",
    vaultId: text(f, "vaultId"),
  });
};
export const pauseDeposits = async (_: FormState, f: FormData): Promise<FormState> =>
  attempt(f, "Deposits paused.", (t) => services().admin.pauseDeposits(t, text(f, "pairId"), text(f, "reason")));
export const deactivateAsset = async (_: FormState, f: FormData): Promise<FormState> =>
  attempt(f, "Asset deactivated.", (t) => services().admin.deactivateAsset(t, text(f, "assetId"), text(f, "reason")));
export const deactivateNetwork = async (_: FormState, f: FormData): Promise<FormState> =>
  attempt(f, "Network deactivated.", (t) =>
    services().admin.deactivateNetwork(t, text(f, "networkId"), text(f, "reason")),
  );
export const requestLaunchItem = async (_: FormState, f: FormData): Promise<FormState> =>
  ask(f, "LAUNCH_ITEM", { item: text(f, "item"), evidence: text(f, "evidence") });
export const requestCountryDeposits = async (_: FormState, f: FormData): Promise<FormState> =>
  ask(f, "JURISDICTION_DEPOSITS", { code: text(f, "code"), evidence: text(f, "evidence") });
export const closeCountryDeposits = async (_: FormState, f: FormData): Promise<FormState> =>
  attempt(f, "Country closed to deposits.", (t) =>
    services().admin.closeDeposits(t, text(f, "code"), text(f, "reason")),
  );

// ---------- deposits ----------

export const requestDepositRelease = async (_: FormState, f: FormData): Promise<FormState> =>
  ask(f, "DEPOSIT_RELEASE", { depositId: text(f, "depositId"), reason: text(f, "expected") });
export const requestDepositReject = async (_: FormState, f: FormData): Promise<FormState> =>
  ask(f, "DEPOSIT_REJECT", {
    depositId: text(f, "depositId"),
    reason: text(f, "expected"),
    message: text(f, "message"),
  });

// ---------- withdrawals ----------

export const takeWithdrawal = async (_: FormState, f: FormData): Promise<FormState> =>
  attempt(f, "You are reviewing this withdrawal.", (t) => services().admin.takeWithdrawal(t, text(f, "id")));
export const approveWithdrawal = async (_: FormState, f: FormData): Promise<FormState> =>
  attempt(f, "Approved.", async (t) =>
    (await services().admin.approveWithdrawal(t, text(f, "id"), text(f, "terms"), text(f, "note"))) === "APPROVED"
      ? "=Approved."
      : "=Approval recorded. A second person must approve too.",
  );
export const rejectWithdrawal = async (_: FormState, f: FormData): Promise<FormState> =>
  attempt(f, "Rejected. The full amount was returned and the customer was emailed.", (t) =>
    services().admin.rejectWithdrawal(t, text(f, "id"), text(f, "terms"), text(f, "message"), text(f, "note")),
  );
export const freezeWithdrawal = async (_: FormState, f: FormData): Promise<FormState> =>
  attempt(f, "Frozen. The customer was emailed.", (t) =>
    services().admin.freezeWithdrawal(t, text(f, "id"), text(f, "message"), text(f, "note"), reviewDate(f)),
  );
export const unfreezeWithdrawal = async (_: FormState, f: FormData): Promise<FormState> =>
  attempt(f, "Returned to review.", (t) => services().admin.unfreezeWithdrawal(t, text(f, "id"), text(f, "note")));
export const extendWithdrawal = async (_: FormState, f: FormData): Promise<FormState> =>
  attempt(f, "Review date changed. The customer was emailed.", (t) =>
    services().admin.extendWithdrawal(t, text(f, "id"), text(f, "note"), reviewDate(f)),
  );
export const requestWithdrawalPolicy = async (_: FormState, f: FormData): Promise<FormState> => {
  const decimals = Number(text(f, "decimals"));
  const highValue = toUnits(text(f, "highValue"), decimals);
  const typed = text(f, "dailyLimit");
  const dailyLimit = typed ? toUnits(typed, decimals) : "";
  if (highValue === null || dailyLimit === null)
    return { error: `Amounts must be plain numbers with at most ${decimals} decimals.` };
  return ask(f, "WITHDRAWAL_POLICY", {
    pairId: text(f, "pairId"),
    version: Number(text(f, "version")),
    highValue,
    dailyLimit,
  });
};

// ---------- withdrawal control center ----------

export const pauseWithdrawals = async (_: FormState, f: FormData): Promise<FormState> =>
  attempt(f, "Withdrawals are paused. Customers it affects are being told.", (t) =>
    services().admin.pauseWithdrawals(
      t,
      text(f, "scope"),
      text(f, "target"),
      text(f, "category"),
      text(f, "message"),
      text(f, "reason"),
      reviewDate(f),
    ),
  );
export const extendPause = async (_: FormState, f: FormData): Promise<FormState> =>
  attempt(f, "Review date changed.", (t) =>
    services().admin.extendPause(t, text(f, "pauseId"), text(f, "reason"), reviewDate(f)),
  );
export const requestResume = async (_: FormState, f: FormData): Promise<FormState> =>
  ask(f, text(f, "everything") === "yes" ? "WITHDRAWALS_RESUME_ALL" : "WITHDRAWALS_RESUME", {
    pauseId: text(f, "pauseId"),
  });

export const requestExecutionLimit = async (_: FormState, f: FormData): Promise<FormState> => {
  const decimals = Number(text(f, "decimals"));
  const typed = text(f, "hourlyLimit");
  const hourlyLimit = typed ? toUnits(typed, decimals) : "";
  if (hourlyLimit === null) return { error: `The amount must be a plain number with at most ${decimals} decimals.` };
  return ask(f, "EXECUTION_LIMIT", { pairId: text(f, "pairId"), version: Number(text(f, "version")), hourlyLimit });
};
export const requestNotSent = async (_: FormState, f: FormData): Promise<FormState> =>
  ask(f, "EXECUTION_NOT_SENT", { executionKey: text(f, "executionKey") });

// ---------- security and announcements ----------

export const resolveAlert = async (_: FormState, f: FormData): Promise<FormState> =>
  attempt(f, "Alert closed.", (t) => services().admin.resolveAlert(t, text(f, "id"), text(f, "note")));
export const requestAnnouncement = async (_: FormState, f: FormData): Promise<FormState> =>
  ask(f, "ANNOUNCEMENT", {
    kind: text(f, "kind"),
    title: text(f, "title"),
    body: text(f, "body"),
    countries: text(f, "countries")
      .toUpperCase()
      .split(/[\s,]+/)
      .filter(Boolean),
  });
export const retractAnnouncement = async (_: FormState, f: FormData): Promise<FormState> =>
  attempt(f, "Taken back. Customers no longer see it on the site.", (t) =>
    services().admin.retractAnnouncement(t, text(f, "id"), text(f, "reason")),
  );

// ---------- support desk ----------

export const takeTicket = async (_: FormState, f: FormData): Promise<FormState> =>
  attempt(f, "Assigned to you.", (t) => services().admin.takeTicket(t, text(f, "id")));
export const answerTicket = async (_: FormState, f: FormData): Promise<FormState> => {
  const internal = text(f, "internal") === "yes";
  return attempt(
    f,
    internal ? "Note saved. Only staff can see it." : "Sent. The customer was emailed that there is a reply.",
    (t) => services().admin.answerTicket(t, text(f, "id"), text(f, "body").replace(/\r\n?/g, "\n"), internal),
  );
};
export const setTicketStatus = async (_: FormState, f: FormData): Promise<FormState> =>
  attempt(f, text(f, "status") === "CLOSED" ? "Closed." : "Opened again.", (t) =>
    services().admin.setTicketStatus(t, text(f, "id"), text(f, "status")),
  );

// ---------- help centre and academy ----------

export const requestArticle = async (_: FormState, f: FormData): Promise<FormState> => {
  const [section = "", topic = ""] = text(f, "place").split("/");
  return ask(f, "ARTICLE_PUBLISH", {
    section,
    topic,
    slug: text(f, "slug"),
    title: text(f, "title"),
    summary: text(f, "summary"),
    body: text(f, "body").replace(/\r\n?/g, "\n"),
  });
};
export const retractArticle = async (_: FormState, f: FormData): Promise<FormState> =>
  attempt(f, "Taken back. It is no longer on the site.", (t) =>
    services().admin.retractArticle(t, text(f, "id"), text(f, "reason")),
  );

// ---------- transparency and membership ----------

export const requestTransparency = async (_: FormState, f: FormData): Promise<FormState> =>
  ask(f, "TRANSPARENCY_PUBLISH", {
    kind: text(f, "kind"),
    title: text(f, "title"),
    issuer: text(f, "issuer"),
    summary: text(f, "summary"),
    periodEnd: text(f, "periodEnd"),
    url: text(f, "url"),
    sha256: text(f, "sha256").toLowerCase(),
  });
export const retractTransparency = async (_: FormState, f: FormData): Promise<FormState> =>
  attempt(f, "Taken back. It is no longer on the public page.", (t) =>
    services().admin.retractTransparency(t, text(f, "id"), text(f, "reason")),
  );
/** Levels from Bronze up, without gaps. A level marked unused after a used one is refused by the database. */
export const requestLoyalty = async (_: FormState, f: FormData): Promise<FormState> => {
  const levels: Record<string, unknown>[] = [];
  let gap = false;
  for (const level of ["BRONZE", "SILVER", "GOLD", "PLATINUM"]) {
    if (text(f, `${level}.use`) !== "yes") {
      gap = true;
      continue;
    }
    levels.push({
      level: gap ? "" : level,
      minDays: Number(text(f, `${level}.minDays`)),
      minDeposits: Number(text(f, `${level}.minDeposits`)),
      prioritySupport: text(f, `${level}.priority`) === "yes",
      benefits: text(f, `${level}.benefits`)
        .split("|")
        .map((b) => b.trim())
        .filter(Boolean),
    });
  }
  return ask(f, "LOYALTY_LEVELS", { levels });
};

// ---------- referrals ----------

const AMOUNTS = "Amounts must be plain numbers above zero, with no more decimals than the asset has.";
export const requestReferralProgramme = async (_: FormState, f: FormData): Promise<FormState> => {
  if (text(f, "active") !== "yes") return ask(f, "REFERRAL_PROGRAMME", { active: false });
  const [pairId = "", d = "0"] = text(f, "pair").split("|");
  const reward = toUnits(text(f, "reward"), Number(d));
  const minDeposit = toUnits(text(f, "minDeposit"), Number(d));
  if (!reward || !minDeposit || reward === "0" || minDeposit === "0") return { error: AMOUNTS };
  return ask(f, "REFERRAL_PROGRAMME", {
    active: true,
    pairId,
    reward,
    minDeposit,
    withinDays: Number(text(f, "withinDays")),
    holdDays: Number(text(f, "holdDays")),
    monthlyCap: Number(text(f, "monthlyCap")),
  });
};
export const requestRewardFunding = async (_: FormState, f: FormData): Promise<FormState> => {
  const [pairId = "", d = "0"] = text(f, "pair").split("|");
  const amount = toUnits(text(f, "amount"), Number(d));
  if (!amount || amount === "0") return { error: AMOUNTS };
  return ask(f, "REWARD_FUNDING", { pairId, amount });
};
export const rejectReferral = async (_: FormState, f: FormData): Promise<FormState> =>
  attempt(f, "Rejected. Nothing will be paid for it.", (t) =>
    services().admin.rejectReferral(t, text(f, "id"), text(f, "note")),
  );
