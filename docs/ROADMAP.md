# Implementation roadmap

A phase is complete only when its exit tests pass. Every phase also runs lint, type checking, and all earlier tests. Architecture and invariants (I1 to I12): [ARCHITECTURE.md](ARCHITECTURE.md).

| Phase | Scope | Exit tests | Status |
|---|---|---|---|
| 1 | Inspection, architecture, roadmap, concurrency spike | Spike results recorded | Done |
| 2a | Workspace, pinned dependencies, local Postgres, migrations, database roles, ledger core, audit log | I1 to I5 on real Postgres, including owner checks; hash chain detects tampering | Done |
| 2b | Customer auth, email verification, reset, 2FA, sessions, devices, profile, countries | Registration, login, lockout, 2FA, blocked country, session revocation | Done (service layer; HTTP and cookies in Phase 3) |
| 2c | Administrator auth, RBAC, dual-approval engine, user management, KYC | Unauthorized actions denied for every role; self-approval denied; KYC flow | Done (service layer; screens in Phase 3) |
| 3a | Customer web app: pages, HTTP actions, secure cookies, CSRF, security headers, light and dark modes, i18n structure, market data package, fiat display | Browser tests on phone, tablet and desktop; WCAG 2.2 AA scans; honest empty states | Done |
| 3b | Administrator web app (sign-in, enrollment, customers, identity, approvals, countries, legal, administrators, audit) and the worker (mail, prices, snapshots, identity webhooks) | Every role's pages; separate origin, cookies and keys; worker crash and takeover; country opened and customer registered end to end | Done |
| 4 | Approval-gated assets, networks, pairs and vaults; custody adapter and sandbox; deposit addresses and QR; country deposit rules; launch gate; external wallet proof | Unsupported network rejected; address uniqueness and checksums; signature replay rejected; sandbox barred from real networks | Done |
| 5 | Two independent observers, confirmations, reorganizations, screening, review, customer reports, reconciliation, deposit administration, one-command local run | Duplicate, wrong contract, wrong network, wrong amount, reorganization, lying observer, forged webhook | Done |
| 6 | Plans, investing, maturity, strategies, statements, settlement, calculator | I6; concurrent investing; loss settlement; maturity across time zones | Next (needs D1) |
| 7 | Saved addresses, withdrawal requests, fees, limits, risk alerts, screening, mandatory approval (one or two people), rejection, freezing, cancellation | I7, I10, I11; overdraw attempts; stale approval; rejection; races | Done |
| 8 | Withdrawal Control Center: emergency, global, asset, network, pair, country and customer pauses; customer notices; two-person resume; overdue alerts | I8 for each scope; pause under load; deadlock freedom; dual restart | Done |
| 9 | Signer service, sending on the sandbox, confirmation by both observers, settlement and fees, unknown outcomes, hourly limits | Unknown outcome is not resent; signer rejects altered payload; simulated chain end to end | Done (sandbox only) |
| 9b | Real custody provider and its testnet; treasury transfers (fees to the company vault, principal to strategies) | Testnet end to end; two people for every transfer | Blocked on D2 |
| 10a | Email and in-app notifications, preferences, announcements, security centre, security and service monitoring | Each listed event fires once | Done |
| 10b | Financial reports, exports, receipts, statements (PDF and CSV), scheduled ledger verification | Documents match the ledger | Done |
| 10c | Support tickets, chat adapter, help centre, academy, announcements, content administration | Ticket access isolation; administrator actions logged | Done |
| 10d | Transparency centre, membership levels | No unevidenced claim can be published; no level implies returns | Done |
| 10e | Referrals: codes, dashboard, fraud checks, rewards from a funded reward account | Self-referral blocked; rewards only from operating funds | Done |
| 11 | Full regression, security review, load and failure tests, dependency audit | No open high-severity findings | Done |
| 12 | Deployment, runbooks, backup and restore, incident response, launch checklist | Restore drill; launch gate blocks when an item is missing | Done |

## Decisions needed from the business

| # | Decision | Needed before |
|---|---|---|
| D1 | What generates returns (staking, lending, managed trading, other), who runs it, and what evidence it produces | Phase 6 |
| D2 | Custody provider with sandbox access | Phase 9 (Phase 4 uses a labeled local sandbox) |
| D3 | Legal entity, launch jurisdictions, and licence or legal advice for each | Any real customer |
| D4 | KYC/AML provider | Phase 2c works with a labeled sandbox; live use needs the provider |
| D5 | Brand name, logo and domain | Phase 3 |
| D6 | High-value threshold, and at least two people as independent approvers | Phase 7 |

## Credentials and environment variables

Nothing here is needed for Phase 2a except values generated locally. Each service receives only its own variables. Secrets go in a secret manager in production and in an uncommitted `.env` locally.

| Variable | Service | From phase | Source |
|---|---|---|---|
| `APP_ENV` (`development`, `staging`, `production`) | all | 2 | Set locally |
| `DATABASE_URL_WEB`, `_ADMIN`, `_WORKER`, `_SIGNER` | one each | 2 | Generated; a separate role for each |
| `DATABASE_URL_MIGRATE` | deployment only | 2 | Generated |
| `WEB_ORIGIN`, `ADMIN_ORIGIN` | web, admin, worker | 2 | Set locally |
| `SMTP_URL`, `MAIL_FROM` | worker | 2 | Email provider; local mail capture in development |
| `KYC_API_KEY`, `KYC_WEBHOOK_SECRET` | worker | 2c | KYC provider (D4) |
| `AML_API_KEY` | worker | 5 | Screening provider (D4) |
| `FIELD_ENCRYPTION_KEY_WEB`, `_ADMIN` | one each | 3 | Generated by db:setup |
| `TRUSTED_PROXY_HOPS` | web, admin | 3 | Number of proxies you control; at least 1 outside development |
| `MAIL_FOLDER`, `MARKET_DATA`, `WORKER_PORT`, `KYC_PROVIDER` | worker | 3b | Optional; development settings |
| `CUSTODY_PROVIDER` | worker | 4 | SANDBOX in development. Nothing else is implemented until D2 |
| `PRICE_API_KEY`, `FX_API_KEY` | worker | 3 | Market data providers |
| `WALLETCONNECT_PROJECT_ID` | web | deferred | Reown. Not used yet: browser wallets connect directly |
| `RPC_URL_BITCOIN`, `_ETHEREUM`, `_TRON`, `_BSC` | worker | 5 | Node providers, two independent per chain in production |
| `CUSTODY_READ_API_KEY`, `CUSTODY_WEBHOOK_PUBLIC_KEY` | worker | 4 | Custody provider (D2) |
| `CUSTODY_SIGN_API_KEY`, `CUSTODY_SIGN_SECRET_REF` | signer only | 9 | Custody provider; reference to a KMS or HSM secret |
| `ANCHOR_STORAGE_*` | worker | 2a local, 12 live | Write-once object storage |
| `CHAT_URL` (optional, https) | web | 10c | The chat provider's hosted chat page. Unset means no chat link |

## Local machine notes (inspected 2026-11-30)

- The project folder was empty and is not a git repository.
- Node 26.8.1, npm 11.19.0, git 2.55 and PostgreSQL 19 are present. Docker, pnpm and Redis are absent and not needed.
- PostgreSQL on port 5432 belongs to existing work. This project will use its own cluster on another port.
- About 1.1 GB of 8 GB memory was free, so run one Next.js dev server at a time. C: had 18 GB free.
- TypeScript 7.0.2 works with Vitest, Prisma and Biome. Next.js 16.4.6 builds and type-checks with it.
- `prisma` pulls in a vulnerable `effect`; package.json overrides it to 3.22.5. `npm ls` crashes inside npm 11.19.0; `npm ci` is unaffected.
- Run tests with `npm test`, not `npx vitest`: Vitest fails from a lowercase `c:` path, as used by VS Code terminals.

## Commands

| Command | Purpose |
|---|---|
| `npm run db:setup` | Create the private local database and `.env` (first time) |
| `npm run db:start` / `db:stop` | Start or stop it |
| `npm run db:migrate` / `db:generate` | Apply migrations; regenerate the Prisma client |
| `npm run dev:web` | Customer site at http://localhost:3000 |
| `npm run dev:admin` | Administrator site at http://127.0.0.1:3001 (use 127.0.0.1, so its cookies stay apart from the customer site) |
| `npm run dev:worker` | Background jobs. Development mail is written to .local/mail. Fetches public prices unless MARKET_DATA=off |
| `npm run test:e2e` | Build, then browser tests (about 9 minutes) |
| `npm run check` | Lint, type check and all tests |
| `npm run db:anchor` | Verify both hash chains and record an anchor |
| `npm run db:backup` | Back up the database, with a manifest of its anchor, counts and fingerprint |
| `npm run db:drill` | Restore the newest backup into a temporary database and prove it complete |
| `npm run preflight -- file.env` | Check a production settings file before deployment |
| `npm run admin:bootstrap -- a@x b@x` | First two super administrators (once) |

## Known limits after Phase 2

- Identity verification cannot be started by customers until a real provider is connected (D4). The worker's sandbox is for development only.
- Administrator pages are in English only, show UTC, and are not a substitute for the Withdrawal Control Center (Phase 8), support desk (10c) or reports (10b).
- A failed administrator form keeps its text, but a form interrupted by the 2FA prompt must be filled in again.
- Evidence for opening a country is checked when it is approved, not when it is requested.
- Admin lists show the newest 50 to 200 records, without paging.
- Mail delivery is at-least-once: a crash between sending and recording can repeat a message.
- A compromised admin service could create sessions for administrators. The database blocks its other shortcuts.
- Account lockout lets an attacker who knows an email address lock its owner out for 15 minutes at a time.
- Losing 2FA for one of only two super administrators needs a database-owner recovery. Appoint at least three.
- A suspended customer sees the reason at sign-in and by email, but cannot view balances while suspended.
- The brand name is a placeholder (apps/web/brand.ts). Fees, plans and public claims are left blank until decided.
- Browser tests use Microsoft Edge only. Firefox, Safari and real devices are untested. Automated accessibility scans do not replace testing with a screen reader.
- The 2FA and email links need JavaScript.
- Customer sign-out, session and theme changes return to the security or current page without a confirmation message.
- Price sources (CoinGecko, open.er-api.com) are wired but were tested only with simulated replies; check their commercial terms before launch.
- Anchors are written to a local file. Copying them to write-once storage is a launch gate item (`WRITE_ONCE_ANCHORS`) and still to be automated.
- KYC has only a labeled sandbox until a provider is chosen (D4).

### Added in Phase 4

- No real custody provider is connected (D2). The sandbox creates addresses that nobody holds keys to, on networks marked as test only.
- External wallets: browser extensions on Ethereum-compatible networks only. No WalletConnect or mobile wallets, no smart-contract wallets, no Bitcoin or TRON wallets. Tested with a simulated wallet, not a real MetaMask.
- Solana and other network types need new address rules before they can be added.
- The launch gate records evidence references that people approve. It cannot judge whether a document is genuine.
- A database owner can change the environment marker or bypass the gate. In production that login exists only in the deployment job ([DEPLOYMENT.md](DEPLOYMENT.md)); pre-flight refuses it among the services' settings.
- A deposit address stays assigned forever, but is hidden while deposits are paused or the customer is not eligible. Coins sent to it then are handled in Phase 5.
- One malformed-signature guard (the recovery byte) could not be shown to matter on its own: the library rejects the same inputs.

### Added in Phase 12

- How to deploy, operate and recover is in [DEPLOYMENT.md](DEPLOYMENT.md), [RUNBOOKS.md](RUNBOOKS.md) and [LAUNCH_CHECKLIST.md](LAUNCH_CHECKLIST.md). They describe hosting in general terms; no hosting provider has been chosen.
- The launch gate now has 13 items, including a restore drill, off-site backups, monitoring, incident response, write-once anchors, production secrets and an on-call rota. The gate names every item it needs.
- Backups are logical dumps (`pg_dump`) with a manifest. A managed database's point-in-time recovery should be used as well; the drill checks dumps only.
- A restore needs the same database logins to exist on the target server, and a superuser.
- Pre-flight fails today on any real production settings, because only sandbox providers exist (D2, D4).
- Copying anchors to write-once storage, and re-encrypting two-factor secrets with a new key, are not automated yet.

### Added in Phase 11

- The security review, its findings and the load and failure results are in [SECURITY_REVIEW.md](SECURITY_REVIEW.md). Four medium findings are accepted for launch with mitigations; none is high. It was done by the developer who built the platform; an independent review is still needed.

### Added in Phase 10e

- **Referrals are off until two people open the programme, and rewards need fee revenue first.** Only fee revenue the platform has already earned on the same asset and network can be set aside, so a new platform cannot pay rewards until withdrawals have earned fees. Topping the fund up from company money held elsewhere needs an operating vault and a real custody provider (D2).
- Money set aside in the reward fund cannot be moved back to fee revenue yet.
- Only the person who invites is rewarded, in one asset on one network. The invited customer receives nothing.
- Fraud checks compare name and date of birth, phone number, and whether the invited account registered from an address the referrer registered from. Device fingerprinting is not built: device tokens are unique per account, so a shared device cannot be seen. Staff can stop any referral before it is paid.
- A reward is not taken back if the invited customer's deposit is later reversed. The waiting period before paying exists to make that unlikely; set it with this in mind.
- Codes do not expire and cannot be changed. A referral link stores the code in a cookie for 30 days; it is used only if an account is created in that browser.
- Referral promotions may be regulated as financial promotions, and rewards may be taxable, in some countries (D3).

### Added in Phase 10d

- **A transparency report is only as good as its issuer.** The platform proves that the document shown is the one approved and unchanged since, not that its contents are true or that the issuer is independent. Staff must check the issuer before requesting.
- Reports are checked by downloading them from the worker. A publisher that blocks automated downloads cannot be used; the report stays hidden and is withdrawn after 7 days.
- The download refuses private addresses, but checks the address before connecting. A publisher whose name changes address in between could slip through; the worker should run with no access to internal services ([DEPLOYMENT.md](DEPLOYMENT.md)).
- The public page lists custody by provider name as recorded. Proof of reserves computed by the platform itself is not built: it needs a real custody provider (D2).
- Availability shows only incidents found by the platform's own monitoring. It does not cover outages of the whole site, which need outside monitoring on the worker's `/health` and both sites (`MONITORING` launch item).
- Membership levels count time since identity verification and credited deposits only. Levels are off until two people set them. Benefits are free text checked against a list of words; the list cannot catch every way of implying a return, so the approver must read them.
- Reduced fees by level are not built. Fees need a decision first (D6), and are fixed per withdrawal policy today.
- Priority support only reorders the support queue. There is no promised response time.

### Added in Phase 10c

- **Live chat is a link, not a widget.** `CHAT_URL` opens the provider's hosted chat in a new tab. No provider script runs in the site and nothing about the customer is passed on, so the chat cannot see who is signed in. Choosing the provider is open, like the other providers.
- **Restricted customers cannot sign in, so they cannot open a request.** They need a support email address, which needs the brand domain (D5).
- Help and academy articles are written as drafts with the platform and published only by two people. Review each draft against the service, and the academy against each country's financial-promotion rules (D3), before requesting it. Articles are in English only.
- Article text is plain: headings, paragraphs and lists. No links, images or tables.
- Search is a simple text match, not ranked.
- Support staff see each customer's email, name and country. Ticket views are not audited; replies, notes, assignments and status changes are.
- Replies are not emailed in full, by design. A customer must sign in to read them.
- Priority support by loyalty level waits for Phase 10d. Security requests come first today.
- Announcements can target countries of residence. Other targeting (by asset or language) is not built.

### Added in Phase 10b

- **Investment confirmations and maturity statements do not exist yet**, because investments do not (Phase 6, blocked on D1).
- Documents and reports need a ledger verification from the last two hours without problems. The worker does one every 30 minutes, so without a worker nothing can be downloaded.
- Verification reads the whole ledger and audit log each time. It must become incremental before they hold millions of rows (Phase 11).
- Verification cannot notice a tail that was deleted from both chains. Anchors do, once they are kept in write-once storage (`WRITE_ONCE_ANCHORS`).
- PDF files use the built-in fonts, which cover Western European letters only. Other names are left out, and the email address identifies the account. CSV files keep every alphabet. PDF files are not tagged for screen readers; the CSV is the accessible form.
- Documents are in English, in UTC, and carry no currency values and no digital signature. Their tax or legal wording needs review for each country (D3).
- Reports read the books. Custody is shown as the books have it, next to the last comparison with the custody provider.
- Exports name customers by ID only. Everyone who may export sees every customer's entries. A file that was downloaded is outside the platform's control.
- A statement is at most one year and 5,000 transactions, an export at most 100,000 entries. Anything larger is refused, never cut off.

### Added in Phase 10a

- **Investment and maturity notifications do not exist yet**, because investments do not (Phase 6, blocked on D1).
- If the worker or the mail server stops, nothing can be emailed, including the alert about it. An external service must watch the worker's `/health` address, which answers 503 when any job is late.
- The verifier is watched through the blocks it reads. The signer is watched only through withdrawals that get stuck.
- Monitoring sees sign-ins and refused administrator actions. It knows nothing about countries of IP addresses, proxies or known bad addresses: that needs a paid provider.
- An alert is raised within about a minute. Unresolved alerts are updated, not repeated, so closing them matters.
- Someone can trigger one "unusual sign-in attempts" email by guessing a customer's password. It is not repeated until a person closes the alert.
- Emails already sent cannot be taken back. Taking back an announcement removes it from the site only, and stops emails not queued yet.
- Announcements go to every verified customer, in English. Targeting and translation come with content administration (10c).
- Pausing withdrawals emails open requests at once, and everyone else it covers within seconds, from the worker.
- A customer who locks their own withdrawals cannot unlock them early, and neither can staff.
- New emails to customers must be added to notification_topics. A test fails if one is missing.

### Added in Phase 9

- **Sending works on the simulated chain only.** No custody provider is connected (D2), and production refuses sandbox vaults, test networks, and anything before the launch gate is complete.
- A pair with no hourly limit sends nothing. Two finance or super administrators set it on the Assets page.
- What a real provider must support, before it is connected: idempotency by our key; one transaction per withdrawal (no batching); a network fee limit; its own address and amount policy; instructions that expire within minutes. The last one covers a signer that is suspended between recording and contacting the provider.
- A withdrawal whose outcome is unknown is never sent again. Its status is asked for until it is known. Two treasury people may record "not sent" after 24 hours, and only while both observers are up to date and neither saw the payment. They should do this only with the provider's written confirmation.
- If a provider replaces a transaction (a higher fee, a new transaction id), the withdrawal stays "sent" and raises an alarm. Accepting the replacement is not built yet (9b).
- A network fee above the limit is not booked. It raises an alarm and shows as a shortfall until accounted for.
- After completion a withdrawal is final. Set required confirmations high enough that a later reorganization is not realistic.
- Collected fees stay in the customer vault, as company revenue in the books, until treasury transfers (9b).
- The signer re-computes the approved terms itself, but reads the approvals from the database. Someone in full control of the database and of its functions could still present forged approvals. The provider's own approval policy must be the independent barrier. Configure it in D2.

### Added in Phase 8

- A pause cannot recall a transaction already sent to a blockchain. From Phase 9, the custody provider's own pause should be triggered too.
- Pausing a country, an asset or a customer needs one person. Emergency and global pauses need a super administrator. Any pause can be extended again and again, each time by someone other than the person who started it, with an alert to all super administrators while it is overdue. Nothing ends a pause automatically.
- If only one super administrator is reachable, an emergency or global pause cannot be lifted. Appoint at least three.
- Customers with open requests are emailed. Everyone else affected sees the notice when signed in.
- The database owner can still remove safeguards. In production that login is used only by the deployment job, and the privileges and guards snapshots in the tests show any safeguard that disappears.

### Added in Phase 7

- A compromised customer service could create sessions and so act for customers. It still cannot skip the 24-hour address wait, the approvals, or the fee and balance rules.
- The daily limit is per asset and network, not a total value across assets.
- Destination screening uses a sandbox until a provider is chosen (D4). Without one, requests wait.
- Suspended customers cannot cancel an open withdrawal themselves, because they cannot sign in.
- A withdrawal still open when its customer loses 2FA, identity or eligibility cannot be approved. It can be rejected, which returns the money.

### Added in Phase 5

- Tested against a simulated Ethereum-type chain and made-up Bitcoin and TRON answers. No real node of any kind has been connected: test on real test networks before launch.
- Both observers run the same reader code, so a bug in it could fool both. An independent implementation for one of them would be stronger.
- Someone controlling both database logins, or the database owner, can still invent a deposit. Run the verifier on a separate machine in production.
- Ethereum coins moved by a contract (internal transfers) are not detected and need manual handling. Unsupported tokens are ignored.
- The first scan of a network starts 20 blocks back. Older deposits, and reorganizations deeper than 2000 blocks, need manual handling.
- A deposit that returns to the chain after it was reversed stays closed. It shows up only as a reconciliation surplus.
- Coins of rejected deposits stay in custody. There is no screen to return them yet.
- Screening uses a sandbox until a provider is chosen (D4). Without one, deposits wait and are never credited.
- Reconciliation compares custody with the books. Comparing with on-chain balances directly comes with the real custody provider (Phase 9).
- Every pending deposit and block is read in sequence. Throughput on busy real networks is unmeasured.

## First run, start to finish

For a quick trial use the README (`npm run demo`, `npm run local`). These are the steps for a real installation:


1. `npm run db:setup`, then `npm run db:migrate` and `npm run db:generate`.
2. `npm run admin:bootstrap -- first@example.com second@example.com` prints one enrollment link per person.
3. `npm run dev:admin`: each person opens their link and sets up 2FA. Add a third super administrator soon.
4. One super administrator requests two compliance administrators; the other approves. Run `npm run dev:worker` so invitations are delivered (to .local/mail in development).
5. One compliance administrator drafts terms, risk disclosure and privacy notice for a country, requests their publication, and requests opening the country with its legal evidence. The other approves all four.
6. `npm run dev:web`: registration is now open for that country.
7. To try deposits in development: add an asset, a network (Test network: Yes), a SANDBOX vault and a pair on the Assets page, activate and enable them, open the country to deposits, set CUSTODY_PROVIDER=SANDBOX for the worker, and use a customer whose identity is verified. Never send real coins to a sandbox address.
8. Before any staging or production use, the database owner runs `update platform_environment set name = 'staging'` (or 'production'). Services refuse to start if APP_ENV does not match.
