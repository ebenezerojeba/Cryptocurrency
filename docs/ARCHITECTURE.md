# Architecture

Status: Phase 1 design. No application code exists yet. The delivery plan is in [ROADMAP.md](ROADMAP.md).

## 1. Invariants

These hold in every phase. No setting or administrator role may switch them off.

| # | Invariant | Enforced by |
|---|---|---|
| I1 | Every balance is the sum of double-entry ledger entries. There is no balance edit operation. | Database roles and triggers |
| I2 | A deposit credit must reference one unique on-chain event that two independent observers, with separate logins and nodes, report identically and confirmed. | Constraint triggers, unique key, login-bound observer identity |
| I3 | Ledger entries are append-only. Corrections are new, linked reversal transactions with two approvers. | Triggers and database grants |
| I4 | A customer cannot spend more than their available balance, including under concurrency. | `CHECK (balance >= 0)` and row locks |
| I5 | Value cannot move from one customer's account to another's. | Ledger flow rules, owner check |
| I6 | A return is paid only from strategy proceeds that have arrived and been verified. | Section 5 |
| I7 | No withdrawal executes without approval, and none executes twice. | Signer claim function and unique execution key |
| I8 | No withdrawal executes while an applicable control is off. | Section 6 |
| I9 | The application never holds private keys or seed phrases. | Custody adapter boundary |
| I10 | Withdrawal fees come out of the withdrawn amount. Customers are never asked to deposit in order to withdraw. | No such flow or ledger rule exists |
| I11 | Rejecting or failing a withdrawal before broadcast returns the full hold to the customer. | State machine and ledger posting |
| I12 | Every country, product and live custody adapter starts disabled. | Production launch gate, section 9 |

## 2. How conflicting requirements are resolved

| Conflict | Decision |
|---|---|
| Hybrid wallets versus centralized custody | Centralized custody governs, as the later requirement. Customers get attributed deposit addresses inside company custody vaults. Connected external wallets remain for ownership proof and as a source or destination; they never count as a balance. |
| Immediate emergency stop versus dual approval | Stopping needs one super administrator with fresh 2FA and a written reason. Restarting needs two different super administrators. |
| "Automatically pay at maturity" versus "verified returns only" | Maturity is automatic. Settlement waits for an approved performance statement; until then the investment shows as under review, with the reason. |
| Administrator control versus no secret erasure | Administrators get workflow actions only (approve, restrict, review). Each action is audited and, where it affects a customer, visible to that customer unless law forbids disclosure. |
| Freezing versus customer rights | Every restriction has a reason category and a review date. Overdue reviews alert all super administrators. Disabling a country stops deposits and new investments, but leaves withdrawals open unless restricted separately. |
| Referral rewards versus no customer money paying customers | Rewards are single-level and paid only from the company operating ledger, for verified actions rather than a share of deposits. |

## 3. Services

```
 Customer browser          Administrator browser
        |                           |
   apps/web (Next.js)        apps/admin (Next.js, separate origin,
        |                           |      accounts and sessions)
        +-------------+-------------+
                      |
              packages/* domain services
                      |
 PostgreSQL <---------+--------- apps/worker
     ^                            deposit monitor, maturity, reconciliation,
     |                            notifications, webhook processing
     |
 apps/signer ---------> Custody provider (MPC) ---------> Blockchains
 no public port         its own policy engine and
 own DB role            approver quorum
```

Monorepo using npm workspaces:

| Package | Responsibility |
|---|---|
| `packages/db` | Prisma schema, SQL migrations for triggers, grants and functions |
| `packages/ledger` | Posting, holds, statements, reconciliation |
| `packages/auth` | Customer and administrator authentication, 2FA, sessions, RBAC |
| `packages/compliance` | KYC, AML, sanctions and PEP adapters; jurisdiction rules |
| `packages/assets` | Assets, networks, fees, limits |
| `packages/wallet` | Custody adapter, deposit addresses, external wallet proof |
| `packages/chain` | Blockchain readers, confirmation rules |
| `packages/investments` | Plans, positions, performance statements, settlement |
| `packages/withdrawals` | Requests, approvals, controls, state machine |
| `packages/notifications` | Email, in-app, preferences |
| `packages/engagement` | Referrals, loyalty, academy, support, transparency |
| `packages/market` | Prices, exchange rates, display valuations |
| `packages/admin` | Administrator operations |
| `packages/http` | Site configuration, security headers, client address |
| `packages/chain` | Blockchain readers, observers, deposit processing, reconciliation |
| `packages/ui` | Design tokens and shared components |

Stack: Next.js 16, React 19, TypeScript, Tailwind 4, PostgreSQL, Prisma 7, a single-leader job loop using a PostgreSQL lock (no Redis or job library needed), next-intl, small audited cryptography libraries instead of wagmi, Vitest, Playwright. Versions are pinned exactly. On 2026-11-30 npm's `prisma@latest` was an 8.0 release candidate while `@prisma/client` was 7.10.1, so both are pinned to 7.10.1.

## 4. Ledger

**Unit of account is the asset-network pair.** USDT on Ethereum, TRON and BNB Smart Chain are three units. They are separate claims on separate tokens and have different decimals. The interface may show a combined total, marked as a display figure. Amounts are integers in the smallest unit, `NUMERIC(78,0)`, and never floating point.

| Account kind | Side | Meaning |
|---|---|---|
| `CUSTODY` | Asset | Customer coins in custody |
| `OPERATING_CUSTODY` | Asset | Company coins, in a separate vault |
| `STRATEGY_DEPLOYED` | Asset | Customer principal sent to an approved strategy |
| `CUSTOMER_AVAILABLE` | Liability | Free to invest or request for withdrawal |
| `CUSTOMER_INVESTED` | Liability | Locked principal |
| `CUSTOMER_WITHDRAWAL_HOLD` | Liability | Reserved by an open request |
| `STRATEGY_PROCEEDS` | Liability | Verified proceeds awaiting distribution |
| `NETWORK_FEES`, `FEE_REVENUE`, `OPERATING_EQUITY` | Company | Company side |

"Withdrawable" is calculated: available balance, less amounts blocked by restrictions or limits.

A rule table lists which transaction types may touch which account kinds and in which direction. Anything else is rejected. Application roles have no write access to ledger tables; they call security-definer posting functions, and the functions check the owner of each customer account.

A database superuser can remove triggers, so a trigger alone does not make the ledger immutable. Ledger and audit rows are also hash-chained, and the chain head is exported on a schedule to write-once storage outside the database, making tampering detectable.

**Reconciliation** runs per unit: custody provider balance, chain balance, and ledger balance, against total customer liabilities. A shortfall alerts administrators and blocks new investments and withdrawal execution for that unit until resolved.

## 5. Investments and returns

1. Investing moves funds from available to invested in one transaction that checks plan, jurisdiction, KYC tier, limits and accepted terms version.
2. Sending principal to a strategy is a treasury transfer with multi-person authorization, recorded as deployed.
3. Proceeds count only if they arrive from an allowlisted counterparty address. That address may not be a customer deposit address, a customer's linked wallet, or a company wallet.
4. A performance statement needs attached evidence, a preparer, and a different approver. It may show a loss.
5. Settlement distributes pro rata, and cannot exceed verified proceeds held for that plan and unit. Losses reduce what customers receive.

There is no field for a guaranteed or fixed rate. A contractual rate is possible only as a legally approved product type with approval evidence, and remains bound by step 5.

The calculator shows gain, flat and loss scenarios from an approved, dated and sourced assumption set. With no approved set, it shows fees and dates only.

Software cannot prove that a counterparty's payment came from real trading. Independent audit remains necessary.

## 6. Withdrawals and controls

```
REQUESTED -> PENDING_REVIEW -> UNDER_REVIEW -> APPROVED -> PROCESSING -> BROADCAST -> COMPLETED
                   |                |             |            |             |
                   +-> REJECTED <---+             |            +-> FAILED <--+
                   +------- FROZEN <-> -----------+   (before PROCESSING only)
```

- The hold is posted in the same transaction as the request.
- High-value requests need two approvers. A requester, preparer or first approver cannot be the second.
- Approval covers a hash of destination, asset-network, amount and fee. Any change voids it.
- `FAILED` releases the hold only once the custody provider confirms that nothing was broadcast. An unknown outcome stays in `PROCESSING` and is investigated, never retried under a new key.

**Control scopes:** global, emergency, asset, network, asset-network, jurisdiction, customer, request. Any one that is off blocks execution.

**Lock order, everywhere:** the withdrawal gate (7500), then rows, then the ledger (7001), then the audit chain (7002), always last. Breaking this order causes deadlocks.

**Support and content.** A customer reaches their own tickets only through database functions that check the session; the customer site cannot read the ticket tables at all. Staff notes are stored beside replies and never returned to the customer, and staff are shown to customers only as "Support". Replies to customers and status changes need fresh 2FA; taking a ticket and internal notes do not. Help centre and academy articles, like announcements, are published by two people and taken back by one. A new version replaces the old in the same moment. The public site reads a view that holds only current versions.

**Transparency and membership.** A transparency report needs two people and evidence: an issuer, a past period, an https address and the document's SHA-256 fingerprint. The worker downloads the document and the report becomes public only when the fingerprint matches; it is checked daily and withdrawn for good on a mismatch, with an alert. The public site reads views that hold only checked reports, custody by provider, and incident times without internal detail. Membership levels are computed on demand from verification time and credited deposits, set by two people, and their benefits are refused by the database if they speak of returns, interest, yield, profit, earnings, gains, guarantees, bonuses, rewards or percentages.

**Referrals.** Rewards move through two ledger transaction kinds and nothing else: REWARD_FUNDING moves company fee revenue into a reward fund (two people, never more than the fee revenue holds), and REFERRAL_REWARD moves from that fund to one customer's available balance. Customer accounts and custody can never be the source, so a reward can never be paid out of deposits, and reconciliation is unaffected because the coins never leave custody. The worker qualifies a referral when the invited customer is verified and has the required deposits after joining, rejects it on signs of one person or household, waits out the holding period and the monthly cap, and pays once per invited customer under the terms fixed when it qualified.

**Documents and reports.** packages/reports reads only the ledger and the records tied to it, inside one repeatable-read, read-only transaction, and refuses unless the latest scheduled verification is recent and clean. A statement must add up and equal the account balance. A receipt must match the ledger entry it is for. Staff exports are recorded in the audit log, with fresh 2FA, before anything is read.

**Notifications.** Every message to a customer is a row in email_outbox. A trigger there writes the in-app copy in the same transaction and applies the customer's email preferences, which can only silence messages marked optional. One-time links are never copied. The in-app table has no foreign key to users on purpose: it would lock the customer's row after the audit lock.

**Sending.** Only apps/signer can ask for coins to be sent. Its database login reads no table and has six functions: take one approved withdrawal, record the decision to send, refuse, report, list what is unresolved, and give up what was never submitted. The decision to send is stored before the provider is contacted, so a crash at any point can never send twice. Completion comes only from the worker and the verifier agreeing on the exact transaction, address, amount and asset; a provider's word is never enough to spend a customer's hold.

**Race-free enforcement.** Execution takes a *shared* PostgreSQL advisory lock and then reads all controls. Changing a control takes the same lock *exclusively*. Once a freeze commits, no later claim can succeed. The custody provider is called only after a claim commits, so the signer rechecks controls immediately before submission. The short window between that check and the provider accepting the transaction cannot be closed by our database; the provider's own pause is triggered too.

**Reactivation** returns paused requests to review, rechecks user, restrictions, balance, risk and network, and asks for approval again if the approval predates the freeze.

## 7. Phase 1 spike results

Run on 2026-11-30 against a throwaway PostgreSQL 19.0. Scripts: [spikes/phase-1](spikes/phase-1). These test the design, not the application. They cover I1 to I5 and part of I7 and I8; I5 was tested through flow rules only, without the owner check.

| Check | Result |
|---|---|
| Replayed deposit, duplicate chain transaction | No second credit |
| Unconfirmed deposit, deposit with no chain event | Rejected |
| Unbalanced entry, customer-to-customer flow | Rejected |
| Administrator role editing a balance or posting | Permission denied |
| Superuser updating or truncating entries | Rejected by trigger |
| 40 clients making 200 attempts to hold 30 from 1000 | 33 succeeded; 990 held, 10 left, zero drift |
| Unapproved withdrawals claimed | 0 |
| Freeze under load, row-lock design | **Freeze delayed 7.1 s; 7,450 and 8,056 further claims** |
| Freeze under load, advisory-lock design | Freeze in 32 and 42 ms; 0 further claims |

The row-lock design is therefore rejected. An earlier run timed the freeze from the shell and is not used, since client time was inflated by machine load.

## 8. Security

- Argon2id passwords, TOTP 2FA, encrypted TOTP secrets, hashed single-use tokens, rotating sessions, device records, rate limits.
- Administrators use separate tables, origin and sessions, with mandatory 2FA and fresh 2FA for sensitive actions.
- Roles: support, compliance, finance, withdrawal approver, treasury, content, auditor (read-only), super administrator. Conflicting roles cannot be combined.
- Withdrawal address allowlist with a waiting period. Password or 2FA changes trigger a temporary withdrawal hold, disclosed to the customer.
- External wallets use Sign-In with Ethereum messages with nonce, domain, chain and expiry. The server writes the whole message, so a customer can only sign a statement of ownership.
- Webhooks are signature-checked and stored, and only prompt an independent chain check. They never credit directly.
- KYC documents stay with the KYC provider; the platform stores references and results.

## 9. International operation and launch gate

Jurisdiction rules are versioned and cover registration, KYC tier, products, deposits, withdrawals, documents and licence evidence. All countries begin disabled. Enabling one needs recorded legal approval and two administrators. Times are stored in UTC and shown in the customer's zone; maturity is calculated in UTC. Fiat values are display-only, with source and timestamp.

In production the services refuse to start with sandbox adapters. Customer deposits stay off unless all of these are recorded: licence or legal opinion for the jurisdiction, live custody agreement, KYC/AML provider, published terms, completed external security review, and clean reconciliation.

## 10. Data model

- **Identity:** users, profiles, sessions, devices, login_events, kyc_records, screening_results, consents
- **Administration:** admin_users, admin_roles, admin_sessions, approval_requests, approval_votes, audit_logs, security_events
- **Configuration:** assets, networks, asset_networks, fee_schedules, jurisdictions, jurisdiction_rules, system_settings
- **Wallets:** custody_vaults, deposit_addresses, wallet_connections, withdrawal_addresses, chain_events, webhook_events
- **Ledger:** ledger_accounts, ledger_transactions, ledger_entries, ledger_flow_rules, reconciliation_runs, hash_anchors
- **Products:** plans, plan_versions, investments, strategies, strategy_counterparties, performance_statements, settlements
- **Movements:** deposits, withdrawals, withdrawal_approvals, withdrawal_controls, withdrawal_executions, treasury_transfers
- **Engagement:** notifications, notification_preferences, announcements, referrals, referral_rewards, loyalty_tiers, articles, faqs, support_tickets, ticket_messages, transparency_reports, documents
- **Market data:** price_snapshots, fx_snapshots
