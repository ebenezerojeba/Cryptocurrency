import { ActionForm } from "@platform/ui/forms";
import { AdminPage, Area, Field, Panel, when, words } from "@/components/ui";
import { cancelRequest, requestReversal, vote } from "@/lib/actions";
import { units } from "@/lib/format";
import { requireAdmin, services } from "@/lib/session";

interface Vote {
  adminId: string;
  email: string;
  approve: boolean;
  note: string | null;
}

const TITLES: Record<string, string> = {
  ADMIN_INVITE: "Add an administrator",
  ADMIN_ROLES: "Change an administrator's roles",
  ADMIN_RESET: "Reset or restore an administrator",
  JURISDICTION_OPEN: "Open a country or change its rules",
  LEGAL_PUBLISH: "Publish a legal document",
  KYC_APPROVE_FLAGGED: "Approve a flagged identity",
  ASSET_CREATE: "Add an asset",
  ASSET_SET: "Change an asset",
  NETWORK_CREATE: "Add a network",
  NETWORK_SET: "Change a network",
  VAULT_REGISTER: "Register a custody vault",
  PAIR_CREATE: "Add an asset and network pair",
  PAIR_SET: "Change pair settings",
  JURISDICTION_DEPOSITS: "Open a country to deposits",
  DEPOSIT_RELEASE: "Release a deposit under review",
  DEPOSIT_REJECT: "Reject a deposit",
  WITHDRAWAL_POLICY: "Change withdrawal limits",
  WITHDRAWALS_RESUME: "Resume withdrawals",
  WITHDRAWALS_RESUME_ALL: "Resume ALL withdrawals",
  EXECUTION_LIMIT: "Change the hourly sending limit",
  EXECUTION_NOT_SENT: "Record that a withdrawal was NOT sent",
  ANNOUNCEMENT: "Publish an announcement",
  ARTICLE_PUBLISH: "Publish a help or academy article",
  TRANSPARENCY_PUBLISH: "Publish a transparency report",
  LOYALTY_LEVELS: "Change membership levels",
  REFERRAL_PROGRAMME: "Change the referral programme",
  REWARD_FUNDING: "Set fee revenue aside for referral rewards",
  LAUNCH_ITEM: "Record launch evidence",
  LEDGER_REVERSAL: "Reverse an orphaned deposit",
};

const AMOUNTS = ["minDeposit", "minWithdrawal", "withdrawalFee", "highValue", "dailyLimit", "hourlyLimit"];
/** Amounts are approved as people read them, not in smallest units. */
function show(key: string, value: unknown, pair: { symbol: string; decimals: number } | null): string {
  if (Array.isArray(value)) return value.join(", ");
  if (AMOUNTS.includes(key) && pair && /^\d{1,78}$/.test(String(value))) {
    return `${units(String(value), pair.decimals)} ${pair.symbol}`;
  }
  return String(value);
}

export default async function Approvals() {
  const me = await requireAdmin("approvals.read");
  const rows = await services().admin.listApprovals(me.token);
  return (
    <AdminPage title="Approvals">
      {me.permissions.includes("ledger.reverse") && (
        <Panel title="Request reversal of an orphaned deposit">
          <p>Only for a deposit that the blockchain no longer contains. Two other people must approve.</p>
          <ActionForm action={requestReversal} submit="Request reversal">
            <Field label="Ledger transaction ID" name="transactionId" required />
            <Area label="Reason" name="reason" id="reversal-reason" />
          </ActionForm>
        </Panel>
      )}
      {rows.length === 0 && <p>No approval requests yet.</p>}
      {rows.map((r) => {
        const votes = r.votes as Vote[];
        const open = r.status === "PENDING" && !r.expired;
        const mine = r.requested_by === me.adminId;
        const target = r.payload.adminId === me.adminId;
        const may =
          open &&
          !mine &&
          !target &&
          me.permissions.includes(r.permission) &&
          !votes.some((v) => v.adminId === me.adminId);
        return (
          <article key={r.id} className="sheet grid max-w-3xl gap-3" data-testid="approval">
            <h2>{TITLES[r.kind] ?? words(r.kind)}</h2>
            <p>
              {open
                ? `Waiting for ${r.needed - votes.filter((v) => v.approve).length} more approval(s), until ${when(r.expires_at)}`
                : r.expired
                  ? "Expired"
                  : words(r.status)}
            </p>
            <dl className="grid gap-1">
              <div>
                <dt className="inline text-muted">Requested by: </dt>
                <dd className="inline">
                  {r.requester}, {when(r.created_at)}
                </dd>
              </div>
              <div>
                <dt className="inline text-muted">Reason: </dt>
                <dd className="inline">{r.reason}</dd>
              </div>
              {Object.entries(r.payload).map(([k, v]) => (
                <div key={k}>
                  <dt className="inline text-muted">{words(k.replace(/([A-Z])/g, "_$1"))}: </dt>
                  <dd className="inline wrap-anywhere">{show(k, v, r.pair)}</dd>
                </div>
              ))}
              {r.pause && (
                <div>
                  <dt className="inline text-muted">Ends the pause: </dt>
                  <dd className="inline">
                    {words(r.pause.scope)} {r.pause.target}. Paused because: {r.pause.reason}
                  </dd>
                </div>
              )}
              {(r.pair || r.asset || r.network) && (
                <div>
                  <dt className="inline text-muted">Concerns: </dt>
                  <dd className="inline">
                    {r.pair
                      ? `${r.pair.symbol} on ${r.pair.network}`
                      : [r.asset, r.network].filter(Boolean).join(" on ")}
                  </dd>
                </div>
              )}
              {r.subject && (
                <div>
                  <dt className="inline text-muted">Concerns: </dt>
                  <dd className="inline whitespace-pre-wrap wrap-anywhere">{r.subject}</dd>
                </div>
              )}
            </dl>
            {votes.length > 0 && (
              <ul>
                {votes.map((v) => (
                  <li key={v.adminId}>
                    {v.email} {v.approve ? "approved" : "rejected"}
                    {v.note ? `: ${v.note}` : ""}
                  </li>
                ))}
              </ul>
            )}
            {may && (
              <div className="grid gap-4 sm:grid-cols-2">
                <ActionForm action={vote} submit="Approve">
                  <input type="hidden" name="id" value={r.id} />
                  <input type="hidden" name="decision" value="approve" />
                  <Field label="Note (optional)" name="note" id={`approve-${r.id}`} />
                </ActionForm>
                <ActionForm action={vote} submit="Reject" quiet>
                  <input type="hidden" name="id" value={r.id} />
                  <input type="hidden" name="decision" value="reject" />
                  <Field label="Note (optional)" name="note" id={`reject-${r.id}`} />
                </ActionForm>
              </div>
            )}
            {open && mine && (
              <ActionForm action={cancelRequest} submit="Cancel request" quiet>
                <input type="hidden" name="id" value={r.id} />
              </ActionForm>
            )}
          </article>
        );
      })}
    </AdminPage>
  );
}
