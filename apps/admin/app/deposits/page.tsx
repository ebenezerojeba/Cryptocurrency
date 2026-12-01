import { ActionForm } from "@platform/ui/forms";
import Link from "next/link";
import { AdminPage, Area, Panel, Scroll, when, words } from "@/components/ui";
import { requestDepositReject, requestDepositRelease } from "@/lib/actions";
import { units } from "@/lib/format";
import { requireAdmin, services } from "@/lib/session";

const REASONS: Record<string, string> = {
  SECOND_SOURCE: "Waiting for the second observer",
  NOT_ON_CHAIN: "No longer on the blockchain",
  SOURCES_DISAGREE: "The two observers disagree. This cannot be released by hand",
  CHANGED: "The transaction changed after it was first seen. This cannot be released by hand",
  ORPHANED: "Credited, then left the blockchain. Consider a ledger reversal",
  RETURNED_AFTER_REVERSAL: "Returned to the blockchain after it was reversed",
  REVERSED: "Reversed",
  REJECTED: "Rejected",
  SCREENING: "Waiting for screening",
  SCREENING_FLAGGED: "Flagged by screening",
  BELOW_MINIMUM: "Below the minimum deposit",
};
const releasable = (r: string | null) =>
  r === "BELOW_MINIMUM" || r === "SCREENING_FLAGGED" || (r?.startsWith("NOT_ELIGIBLE_") && r !== "NOT_ELIGIBLE_LAUNCH");
const reasonText = (r: string | null) => (r ? (REASONS[r] ?? words(r)) : "");

export default async function Deposits() {
  const me = await requireAdmin("deposits.read");
  const { deposits, observers, books } = await services().admin.deposits(me.token);
  const review = deposits.filter((d) => d.status === "UNDER_REVIEW");
  const may = me.permissions.includes("deposits.review");
  return (
    <AdminPage title="Deposits">
      <section className="grid gap-3">
        <h2>Under review</h2>
        {review.length === 0 && <p>No deposits need review.</p>}
        {review.map((d) => (
          <article key={d.id} className="sheet grid max-w-3xl gap-2" data-testid="review">
            <h3 className="font-semibold">
              {units(d.amount, d.decimals)} {d.symbol} on {d.network}
            </h3>
            <p>
              {reasonText(d.reason)}.{d.flags?.length ? ` Flags: ${d.flags.map(words).join(", ")}.` : ""}
            </p>
            <dl className="grid gap-1">
              <div>
                <dt className="inline text-muted">Customer: </dt>
                <dd className="inline">
                  <Link href={`/users/${d.user_id}`} className="link">
                    {d.email}
                  </Link>
                </dd>
              </div>
              <div>
                <dt className="inline text-muted">Transaction: </dt>
                <dd className="inline break-all">{d.txid}</dd>
              </div>
              <div>
                <dt className="inline text-muted">Confirmations: </dt>
                <dd className="inline">
                  {d.confirmations} of {d.required_confirmations}
                </dd>
              </div>
              {d.ledger_id && (
                <div>
                  <dt className="inline text-muted">Ledger transaction: </dt>
                  <dd className="inline break-all">{d.ledger_id}</dd>
                </div>
              )}
            </dl>
            {may && releasable(d.reason) && (
              <Panel title="Request release">
                <p>The deposit is credited once someone else approves, if both observers still confirm it.</p>
                <ActionForm action={requestDepositRelease} submit="Request approval">
                  <input type="hidden" name="depositId" value={d.id} />
                  <input type="hidden" name="expected" value={d.reason} />
                  <Area label="Reason" name="reason" id={`rel-${d.id}`} />
                </ActionForm>
              </Panel>
            )}
            {may && !d.ledger_id && (
              <Panel title="Request rejection">
                <p>
                  The deposit is closed without credit. The coins stay in custody until they are dealt with separately.
                </p>
                <ActionForm action={requestDepositReject} submit="Request approval" quiet>
                  <input type="hidden" name="depositId" value={d.id} />
                  <input type="hidden" name="expected" value={d.reason} />
                  <Area label="Message to the customer" name="message" id={`msg-${d.id}`} />
                  <Area label="Reason" name="reason" id={`rej-${d.id}`} />
                </ActionForm>
              </Panel>
            )}
          </article>
        ))}
      </section>
      <section className="grid gap-3">
        <h2>Reconciliation</h2>
        {books.length === 0 ? (
          <p>Never run. It starts when a custody provider is connected.</p>
        ) : (
          <Scroll label="Reconciliation">
            <table>
              <thead>
                <tr>
                  <th scope="col">Asset</th>
                  <th scope="col">Result</th>
                  <th scope="col" className="num">
                    In custody
                  </th>
                  <th scope="col" className="num">
                    Owed to customers
                  </th>
                  <th scope="col" className="num">
                    Not yet credited
                  </th>
                  <th scope="col">Checked</th>
                </tr>
              </thead>
              <tbody>
                {books.map((b) => (
                  <tr key={`${b.symbol} ${b.network}`}>
                    <td>
                      {b.symbol} on {b.network}
                    </td>
                    <td className={b.status === "SHORTFALL" ? "font-semibold text-danger" : ""}>{words(b.status)}</td>
                    <td className="num">{b.custody === null ? "Unknown" : units(b.custody, b.decimals)}</td>
                    <td className="num">{units(b.liabilities, b.decimals)}</td>
                    <td className="num">{units(b.uncredited, b.decimals)}</td>
                    <td>{when(b.at)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </Scroll>
        )}
      </section>
      <section className="grid gap-3">
        <h2>Observers</h2>
        {observers.length === 0 ? (
          <p>No observer has read any blockchain. Deposits cannot be detected.</p>
        ) : (
          <Scroll label="Observers">
            <table>
              <thead>
                <tr>
                  <th scope="col">Network</th>
                  <th scope="col">Observer</th>
                  <th scope="col">Node</th>
                  <th scope="col" className="num">
                    Read to block
                  </th>
                  <th scope="col" className="num">
                    Newest block
                  </th>
                  <th scope="col">Last contact</th>
                </tr>
              </thead>
              <tbody>
                {observers.map((o) => (
                  <tr key={`${o.network} ${o.source}`}>
                    <td>{o.network}</td>
                    <td>{o.source === "cp_worker" ? "First" : "Second"}</td>
                    <td>{o.host}</td>
                    <td className="num">{o.height}</td>
                    <td className="num">{o.tip}</td>
                    <td>{when(o.updated_at)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </Scroll>
        )}
      </section>
      <section className="grid gap-3">
        <h2>All deposits</h2>
        {deposits.length === 0 ? (
          <p>No deposits yet.</p>
        ) : (
          <Scroll label="All deposits">
            <table>
              <thead>
                <tr>
                  <th scope="col">Detected</th>
                  <th scope="col">Customer</th>
                  <th scope="col" className="num">
                    Amount
                  </th>
                  <th scope="col">Asset</th>
                  <th scope="col">Status</th>
                  <th scope="col">Reason</th>
                  <th scope="col">Transaction</th>
                </tr>
              </thead>
              <tbody>
                {deposits.map((d) => (
                  <tr key={d.id}>
                    <td className="whitespace-nowrap">{when(d.created_at)}</td>
                    <td>
                      <Link href={`/users/${d.user_id}`} className="link">
                        {d.email}
                      </Link>
                    </td>
                    <td className="num">{units(d.amount, d.decimals)}</td>
                    <td>
                      {d.symbol} on {d.network}
                    </td>
                    <td>{words(d.status)}</td>
                    <td>{reasonText(d.reason)}</td>
                    <td className="min-w-40 break-all">{d.txid}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </Scroll>
        )}
        <p className="text-sm text-muted">Shows the newest 200, with those under review first.</p>
      </section>
    </AdminPage>
  );
}
