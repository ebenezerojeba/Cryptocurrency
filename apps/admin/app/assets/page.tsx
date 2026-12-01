import { ActionForm } from "@platform/ui/forms";
import { AdminPage, Area, Field, Panel, Select, words, YES_NO } from "@/components/ui";
import {
  deactivateAsset,
  deactivateNetwork,
  pauseDeposits,
  requestAsset,
  requestAssetChange,
  requestExecutionLimit,
  requestNetwork,
  requestNetworkChange,
  requestPair,
  requestPairChange,
  requestVault,
  requestWithdrawalPolicy,
} from "@/lib/actions";
import { units } from "@/lib/format";
import { requireAdmin, services } from "@/lib/session";

const yes = (b: boolean) => (b ? "yes" : "no");

export default async function Assets() {
  const me = await requireAdmin("assets.manage");
  const { assets, networks, vaults, pairs } = await services().admin.assets(me.token);
  const customerVaults = vaults
    .filter((v) => v.kind === "CUSTOMER")
    .map((v) => [v.id, `${v.label} (${v.provider})`] as const);
  return (
    <AdminPage title="Assets">
      <p>Additions and changes need a second person. Pausing is immediate.</p>
      <section className="grid gap-3">
        <h2>Asset and network pairs</h2>
        {pairs.length === 0 && <p>No pairs yet. Add an asset, a network and a vault first.</p>}
        {pairs.map((p) => (
          <article key={p.id} className="sheet grid max-w-3xl gap-2" data-testid={`${p.symbol} on ${p.network}`}>
            <h3 className="font-semibold">
              {p.symbol} on {p.network}
              {p.is_test ? " (test)" : ""}
            </h3>
            <p>
              Deposits {p.deposits_enabled ? "enabled" : "paused"}. Withdrawals{" "}
              {p.withdrawals_enabled ? "enabled" : "paused"}.{p.live ? "" : " The asset or network is not active."}
            </p>
            <dl className="grid gap-1">
              {[
                ["Contract", p.contract_address ?? "Native coin"],
                ["Decimals", p.decimals],
                ["Confirmations", p.required_confirmations],
                ["Minimum deposit", units(p.min_deposit, p.decimals)],
                ["Minimum withdrawal", units(p.min_withdrawal, p.decimals)],
                ["Withdrawal fee", units(p.withdrawal_fee, p.decimals)],
                ["Custody", p.provider ?? "None"],
              ].map(([k, v]) => (
                <div key={k}>
                  <dt className="inline text-muted">{k}: </dt>
                  <dd className="inline break-all">{v}</dd>
                </div>
              ))}
            </dl>
            {p.waiting > 0 && (
              <p>
                {p.waiting} deposit address(es) waiting.{p.last_error ? ` Last error: ${p.last_error}` : ""}
              </p>
            )}
            <Panel title="Request a settings change">
              <ActionForm action={requestPairChange} submit="Request approval">
                <input type="hidden" name="pairId" value={p.id} />
                <input type="hidden" name="version" value={p.version} />
                <input type="hidden" name="decimals" value={p.decimals} />
                <Field
                  label="Confirmations"
                  name="confirmations"
                  id={`c-${p.id}`}
                  type="number"
                  min={1}
                  defaultValue={p.required_confirmations}
                  required
                />
                <Field
                  label={`Minimum deposit (${p.symbol})`}
                  name="minDeposit"
                  id={`d-${p.id}`}
                  defaultValue={units(p.min_deposit, p.decimals).replaceAll(",", "")}
                  required
                />
                <Field
                  label={`Minimum withdrawal (${p.symbol})`}
                  name="minWithdrawal"
                  id={`m-${p.id}`}
                  defaultValue={units(p.min_withdrawal, p.decimals).replaceAll(",", "")}
                  required
                />
                <Field
                  label={`Withdrawal fee (${p.symbol})`}
                  name="withdrawalFee"
                  id={`f-${p.id}`}
                  defaultValue={units(p.withdrawal_fee, p.decimals).replaceAll(",", "")}
                  required
                />
                <Select
                  label="Deposits enabled"
                  name="depositsEnabled"
                  id={`e-${p.id}`}
                  options={YES_NO}
                  value={yes(p.deposits_enabled)}
                />
                <Select
                  label="Withdrawals enabled"
                  name="withdrawalsEnabled"
                  id={`w-${p.id}`}
                  options={YES_NO}
                  value={yes(p.withdrawals_enabled)}
                />
                {p.vault_id ? (
                  <input type="hidden" name="vaultId" value="" />
                ) : (
                  <Select
                    label="Custody vault"
                    name="vaultId"
                    id={`v-${p.id}`}
                    options={[["", "None"], ...customerVaults]}
                  />
                )}
                <Area label="Reason" name="reason" id={`r-${p.id}`} />
              </ActionForm>
            </Panel>
            <Panel title="Request the hourly sending limit">
              <p>
                The most that can be sent in an hour:{" "}
                {p.hourly_limit === null
                  ? "not set, so nothing is sent"
                  : `${units(p.hourly_limit, p.decimals)} ${p.symbol}`}
                .
              </p>
              <ActionForm action={requestExecutionLimit} submit="Request approval">
                <input type="hidden" name="pairId" value={p.id} />
                <input type="hidden" name="version" value={p.version} />
                <input type="hidden" name="decimals" value={p.decimals} />
                <Field
                  label="Hourly limit"
                  hint="Leave empty to stop all sending."
                  name="hourlyLimit"
                  id={`hl-${p.id}`}
                  defaultValue={p.hourly_limit === null ? "" : units(p.hourly_limit, p.decimals).replaceAll(",", "")}
                />
                <Area label="Reason" name="reason" id={`el-${p.id}`} />
              </ActionForm>
            </Panel>
            <Panel title="Request withdrawal limits">
              <p>
                Two approvals are needed from{" "}
                {p.high_value === null ? "any amount (not set)" : `${units(p.high_value, p.decimals)} ${p.symbol}`}.
                Daily limit per customer:{" "}
                {p.daily_limit === null ? "none" : `${units(p.daily_limit, p.decimals)} ${p.symbol}`}.
              </p>
              <ActionForm action={requestWithdrawalPolicy} submit="Request approval">
                <input type="hidden" name="pairId" value={p.id} />
                <input type="hidden" name="version" value={p.version} />
                <input type="hidden" name="decimals" value={p.decimals} />
                <Field
                  label="Two approvals from this amount"
                  name="highValue"
                  id={`hv-${p.id}`}
                  defaultValue={p.high_value === null ? "0" : units(p.high_value, p.decimals).replaceAll(",", "")}
                  required
                />
                <Field
                  label="Daily limit per customer"
                  hint="Leave empty for none."
                  name="dailyLimit"
                  id={`dl-${p.id}`}
                  defaultValue={p.daily_limit === null ? "" : units(p.daily_limit, p.decimals).replaceAll(",", "")}
                />
                <Area label="Reason" name="reason" id={`wl-${p.id}`} />
              </ActionForm>
            </Panel>
            {p.deposits_enabled && (
              <Panel title="Pause deposits now">
                <ActionForm action={pauseDeposits} submit="Pause deposits" quiet>
                  <input type="hidden" name="pairId" value={p.id} />
                  <Area label="Reason" name="reason" id={`p-${p.id}`} />
                </ActionForm>
              </Panel>
            )}
          </article>
        ))}
        {assets.length > 0 && networks.length > 0 && (
          <Panel title="Request a new pair">
            <p>The contract and decimals cannot be changed later. Check them against the issuer's own documentation.</p>
            <ActionForm action={requestPair} submit="Request approval">
              <Select label="Asset" name="assetId" options={assets.map((a) => [a.id, a.symbol])} />
              <Select
                label="Network"
                name="networkId"
                options={networks.map((n) => [n.id, `${n.name}${n.is_test ? " (test)" : ""}`])}
              />
              <Field label="Token contract" hint="Leave empty for the network's own coin." name="contract" />
              <Field label="Decimals" name="decimals" type="number" min={0} max={36} required />
              <Field label="Confirmations" name="confirmations" type="number" min={1} required />
              <Select label="Custody vault" name="vaultId" options={[["", "None"], ...customerVaults]} />
              <Area label="Reason" name="reason" id="pair-reason" />
            </ActionForm>
          </Panel>
        )}
      </section>
      <section className="grid gap-3">
        <h2>Assets</h2>
        {assets.map((a) => (
          <article key={a.id} className="sheet grid max-w-3xl gap-2" data-testid={`asset ${a.symbol}`}>
            <h3 className="font-semibold">{a.symbol}</h3>
            <p>
              {a.name}. {a.active ? "Active" : "Inactive"}.
            </p>
            <Panel title="Request a change">
              <ActionForm action={requestAssetChange} submit="Request approval">
                <input type="hidden" name="assetId" value={a.id} />
                <Field label="Name" name="name" id={`an-${a.id}`} defaultValue={a.name} required />
                <Field label="Price identifier" name="priceId" id={`ap-${a.id}`} defaultValue={a.price_id ?? ""} />
                <Select label="Active" name="active" id={`aa-${a.id}`} options={YES_NO} value={yes(a.active)} />
                <Area label="Reason" name="reason" id={`ar-${a.id}`} />
              </ActionForm>
            </Panel>
            {a.active && (
              <Panel title="Deactivate now">
                <ActionForm action={deactivateAsset} submit="Deactivate asset" quiet>
                  <input type="hidden" name="assetId" value={a.id} />
                  <Area label="Reason" name="reason" id={`ad-${a.id}`} />
                </ActionForm>
              </Panel>
            )}
          </article>
        ))}
        <Panel title="Request a new asset">
          <ActionForm action={requestAsset} submit="Request approval">
            <Field label="Symbol" name="symbol" required />
            <Field label="Name" name="name" id="asset-name" required />
            <Field
              label="Price identifier"
              hint="The price provider's ID, for example bitcoin. Optional."
              name="priceId"
              id="asset-price"
            />
            <Area label="Reason" name="reason" id="asset-reason" />
          </ActionForm>
        </Panel>
      </section>
      <section className="grid gap-3">
        <h2>Networks</h2>
        {networks.map((n) => (
          <article key={n.id} className="sheet grid max-w-3xl gap-2" data-testid={`network ${n.name}`}>
            <h3 className="font-semibold">
              {n.name}
              {n.is_test ? " (test)" : ""}
            </h3>
            <p>
              {words(n.family)}
              {n.chain_id ? `, chain ${n.chain_id}` : ""}. {n.active ? "Active" : "Inactive"}.
            </p>
            <Panel title="Request a change">
              <ActionForm action={requestNetworkChange} submit="Request approval">
                <input type="hidden" name="networkId" value={n.id} />
                <Field label="Name" name="name" id={`nn-${n.id}`} defaultValue={n.name} required />
                <Select label="Active" name="active" id={`na-${n.id}`} options={YES_NO} value={yes(n.active)} />
                <Area label="Reason" name="reason" id={`nr-${n.id}`} />
              </ActionForm>
            </Panel>
            {n.active && (
              <Panel title="Deactivate now">
                <ActionForm action={deactivateNetwork} submit="Deactivate network" quiet>
                  <input type="hidden" name="networkId" value={n.id} />
                  <Area label="Reason" name="reason" id={`nd-${n.id}`} />
                </ActionForm>
              </Panel>
            )}
          </article>
        ))}
        <Panel title="Request a new network">
          <ActionForm action={requestNetwork} submit="Request approval">
            <Field label="Code" hint="Letters, digits and underscores. Cannot be changed later." name="code" required />
            <Field label="Name" name="name" id="network-name" required />
            <Select
              label="Type"
              name="family"
              options={[
                ["BITCOIN", "Bitcoin"],
                ["EVM", "Ethereum-compatible"],
                ["TRON", "TRON"],
              ]}
            />
            <Field label="Chain ID" hint="Ethereum-compatible networks only." name="chainId" inputMode="numeric" />
            <Select label="Test network" name="isTest" options={YES_NO} value="yes" />
            <Area label="Reason" name="reason" id="network-reason" />
          </ActionForm>
        </Panel>
      </section>
      <section className="grid gap-3">
        <h2>Custody vaults</h2>
        <ul>
          {vaults.map((v) => (
            <li key={v.id}>
              {v.label}: {v.provider}, {v.kind === "CUSTOMER" ? "customer coins" : "company coins"}
            </li>
          ))}
        </ul>
        <Panel title="Request a new vault">
          <p>Customer and company coins can never share a vault. A vault cannot be edited after it is registered.</p>
          <ActionForm action={requestVault} submit="Request approval">
            <Field label="Label" name="label" required />
            <Field label="Provider" hint="SANDBOX for development only." name="provider" required />
            <Field label="Provider's vault reference" name="reference" required />
            <Select
              label="Holds"
              name="kind"
              options={[
                ["CUSTOMER", "Customer coins"],
                ["OPERATING", "Company coins"],
              ]}
            />
            <Area label="Reason" name="reason" id="vault-reason" />
          </ActionForm>
        </Panel>
      </section>
    </AdminPage>
  );
}
