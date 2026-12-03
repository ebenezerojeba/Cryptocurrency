# Launch checklist

The platform is built so that it cannot take real deposits until this list is done. In production, deposits stay closed while any launch gate item is unrecorded, and real custody is refused until the gate is complete. Each item is recorded on the administrator site (Launch gate) with a reference to its evidence, by one super administrator and approved by two others. Evidence can later be replaced with newer evidence, never removed.

## Launch gate items

| Item | What counts as evidence | Who provides it |
|---|---|---|
| `LICENCE_OR_LEGAL_OPINION` | A licence, registration, or written legal opinion for each country to be opened, covering custody, the products offered, promotions (including referrals) and taxes on rewards | Lawyers in each country (decision D3) |
| `CUSTODY_AGREEMENT` | A signed agreement with a qualified custodian, with a sandbox for testing first | Business (D2) |
| `KYC_AML_PROVIDER` | A signed agreement with an identity and screening provider covering the opened countries | Business (D4) |
| `PUBLISHED_TERMS` | Terms, risk disclosure and privacy notice published for each opened country, reviewed by lawyers | Business and lawyers |
| `EXTERNAL_SECURITY_REVIEW` | A report from an independent security firm on this code and its deployment, with every high finding fixed | Independent firm |
| `CLEAN_RECONCILIATION` | Reconciliation runs against the real custodian with no shortfall for every opened asset, for at least a week | Finance, from the Deposits page |
| `RESTORE_DRILL` | A passed `npm run db:drill` report on a production backup, restored on the production database server | Operations |
| `OFFSITE_BACKUPS` | Daily encrypted backups copied to another region or provider, kept for an agreed period, with the copy job alerting on failure | Operations |
| `MONITORING` | Outside uptime checks on both sites and the worker's `/health`, and platform alerts reaching a person day and night, tested by a drill | Operations |
| `INCIDENT_RESPONSE` | Named incident lead and deputies, contact routes, and the [runbooks](RUNBOOKS.md) read and agreed; how and when the regulator and customers are told | Business and operations |
| `WRITE_ONCE_ANCHORS` | Hourly ledger anchors copied to storage that nobody, including administrators, can change or delete for the retention period | Operations |
| `PRODUCTION_SECRETS` | `npm run preflight` passes on the production settings; every key generated for production and held in a secret manager | Operations |
| `ON_CALL_ROTA` | A rota so that someone can act on an alert at any hour, with at least two people able to approve at any time | Business |

## Decisions still open

| # | Decision | Blocks |
|---|---|---|
| D1 | What generates investment returns, who runs it, and what evidence it produces | Investments (Phase 6) |
| D2 | Custody provider | `CUSTODY_AGREEMENT`, real deposits and withdrawals, Phase 9b |
| D3 | Legal entity, launch countries, licences or legal opinions | `LICENCE_OR_LEGAL_OPINION`, opening any country |
| D4 | Identity and screening provider | `KYC_AML_PROVIDER` |
| D5 | Brand name, logo and domain | Production origins, mail domain, support email |
| D6 | High-value threshold and independent approvers | Withdrawal policy for each asset |

## Engineering still to do before launch

These are known and recorded; none is hidden by the gate.

- Connect the chosen custody, identity and screening providers. Only sandboxes exist today, so `npm run preflight` will fail until they are built (Phase 9b and the provider integrations).
- Copy anchors to write-once storage automatically; today they are written to a local file.
- Medium findings M-2 and M-3 of the [security review](SECURITY_REVIEW.md): move customer reads behind session checks, and administrator sign-in into its own service.
- A tool to re-encrypt two-factor secrets with a new field encryption key.
- Testing in browsers other than Microsoft Edge, and with screen readers.

## On launch day

1. Pre-flight passes, and every launch gate item is recorded.
2. Open one country, with one asset on one network, and deposits only.
3. Watch reconciliation, the job health page and the security page closely for the first week before opening withdrawals of real amounts to everyone, more assets or more countries.
