# Security review, load and failure tests (Phase 11)

Reviewed on 2 December 2026, at commit `059921c` plus the changes in Phase 11. The review covered the database's permissions and guards, the application source, both websites' responses, dependencies, and the money path under load and under failure. It was carried out by the developer who built the platform; it is not an independent audit, and one is still needed before launch.

**Result: no open high-severity findings.** Four medium findings are accepted for launch with the mitigations listed; each has a planned fix.

## How it stays true

The review is backed by tests that fail if what it found changes:

| Check | Where |
|---|---|
| Every table, column and function each database login may use, compared with a reviewed snapshot | `packages/db/test/privileges.test.ts`, `privileges.*.snapshot.json` |
| Every protective trigger on every table, compared with a reviewed snapshot | same file, `guards.snapshot.json` |
| Nothing executable by everyone; every owner-rights function fixes its search path; no login owns objects, creates them, or holds special role flags | same file |
| SQL text built only from parameters and a reviewed list of constants; no raw HTML or code from strings; every route handler checks its caller or is listed as public; security headers on every response | `packages/http/test/source.test.ts` |
| Headers, nonces and framing on real responses from both sites | `e2e/security.spec.ts` |
| Load and failure on the ledger; a burst of visitors on the website | `packages/ledger/test/resilience.test.ts`, `e2e/load.spec.ts` |

A change to any snapshot must be read and accepted on purpose (`npm test -- -u`), which is the point: a new permission is a decision, not a side effect.

## Findings

### Medium (accepted for launch)

| # | Finding | Mitigation now | Planned fix |
|---|---|---|---|
| M-1 | Every ledger posting waits on one lock, so that both hash chains stay strictly ordered. Measured on the development machine: about 140 postings a second one after another; 200 postings competing for one balance took 14.5 seconds. | Far above expected launch volume. Correctness under contention was verified: no overspending, one posting per request. | Measure on production hardware (Phase 12). If needed, batch postings or keep one chain per asset. |
| M-2 | Row-level security is not used. The customer site and the administrator site can read every customer's records; each page limits what it shows to the signed-in person. A compromised site could read all customer data, though not change any balance. Support tickets are the exception: only reachable through functions that check the session. | Separate database logins; no login can write to the ledger, withdrawals, approvals or referrals except through checked functions; every write is audited. | Move customer reads behind session-checked functions or row-level security, starting with balances and identity. |
| M-3 | A compromised administrator site could create administrator sessions, because it holds the login that checks passwords and codes. (Recorded since Phase 3.) | Every administrator action still needs fresh 2FA inside the database, two people for anything that moves money or changes rules, and is audited. | Move administrator sign-in to a separate service or an identity provider. |
| M-4 | One website process answered 200 simultaneous visitors in 5.8 seconds (median 5.3 seconds, all succeeded). | Adequate for a soft launch. | Run at least two instances behind a load balancer, with a CDN for static files (Phase 12). |

### Low

| # | Finding | Status |
|---|---|---|
| L-1 | Some older database functions used by the customer site take a customer's ID instead of their session: asking for a deposit address, reporting a deposit, starting identity checks, and reading values for the dashboard. None moves money; each checks the customer is active and is audited. Everything since Phase 8 takes the session. | Open: convert to session parameters. |
| L-2 | The customer site, worker and signer can add customer or system entries to the audit log. They cannot add administrator entries, and every entry records which login wrote it, so an injected entry is visible as such. | Accepted. |
| L-3 | The customer site can queue emails, because it sends verification and reset links. A compromised site could send mail in the platform's name. | Accepted. Restrict the mail service's sender domain and rate (Phase 12). |
| L-4 | Several tables refused UPDATE and DELETE but not TRUNCATE. Only the owner login may truncate. | **Fixed** in migration 0016: every guarded table now refuses TRUNCATE. |
| L-5 | Transparency documents are fetched after checking that the address is public, but the address could change between the check and the download. | Open: run the worker without access to internal services (Phase 12). |
| L-6 | Referral fraud checks cannot see shared devices, because device tokens are unique per account. | Accepted, documented; staff can stop any referral before it is paid. |

### Checked and found sound

- **Permissions.** No login can write to the ledger, withdrawals, approvals, referrals, support tickets or the audit log directly. The signer can only run its six functions and read the environment marker. The verifier can only report what it observes on the chain.
- **Guards.** 43 tables have database triggers that make records permanent or enforce their rules; all of them now refuse TRUNCATE as well. One suspected gap (security holds being shortened) turned out to be guarded since Phase 2.
- **SQL.** Every query takes user input only as parameters. The nine places that insert text into SQL insert constants from the code; the test lists them.
- **Web responses.** Both sites send a strict content security policy with a fresh nonce per page and no inline scripts, refuse framing, send no referrer, forbid sniffing, disable camera, microphone, location and payment, and do not announce the server software. This holds for pages, redirects, file downloads and missing pages. Session cookies are HttpOnly, SameSite and, over https, Secure with the `__Host-` prefix.
- **Route handlers.** There are four. Three require a session (the administrator export also requires a same-origin request and POST); the fourth, the referral link, only stores a well-formed code and redirects.
- **Secrets.** The repository was scanned at each commit for the nine secrets in the environment file; none was found.
- **Dependencies.** `npm audit`: no known vulnerabilities, including development tools. Direct dependencies use MIT, Apache-2.0, MIT-0 or OFL-1.1 (the font); MPL-2.0 only for a test tool.

## Load and failure results

Measured on the development machine (Windows, 8 GB memory, database and sites on the same machine).

| Test | Result |
|---|---|
| 1,000 ledger postings in a row | 7.0 s, about 142 a second; both chains verified afterwards |
| 200 holds at once on a balance of 100 | exactly 100 succeeded, balance 0, no overspending; 14.5 s |
| The same request sent 50 times at once | posted once |
| Connection killed after a posting, before commit | nothing recorded; the retry posted once; both chains verified |
| A statement cancelled part-way | the posting happened completely or not at all; chains verified |
| 200 visitors at once on six public pages | all succeeded; 5.8 s in all, 95th percentile 5.7 s |

Earlier phases already test the other failures that matter: a signer that crashes between sending and recording (Phase 9), observers that disagree or fall behind (Phases 5 and 9), duplicate approvals and votes (Phases 3 and 7), parallel workers (every job), and a ledger or audit log that has been altered (Phases 1 and 10b).

## Not covered

- Penetration testing by an independent firm, and a code audit of the database functions by someone other than their author.
- Load on production hardware, on the administrator site, and on signed-in pages.
- Denial-of-service protection; that belongs to the hosting and CDN (Phase 12).
- Browsers other than Microsoft Edge, and assistive technology beyond automated scans.
