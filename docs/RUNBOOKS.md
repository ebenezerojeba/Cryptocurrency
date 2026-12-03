# Runbooks

What to do when something goes wrong. Each starts with what protects customers in the first minutes, then how to find the cause and how to recover. Record every incident: what happened, when, who acted, what changed, and what will stop it happening again.

**Two rules hold in every incident.** Nothing is ever corrected by editing the database: corrections are new, approved records, and the database refuses the rest. And no one acts alone on money: pauses can be started by one person, but resuming, reversing and sending need two.

## First moves for anything serious

1. **Pause withdrawals** from the Control center. One person can pause, for everyone, an asset, a network, a country or a customer, and must give the customer-facing reason and a review date. Customers with a request in progress are told, and their balance stays theirs. Resuming needs two people.
2. **Tell the people on the rota** and open an incident record.
3. **Back up now** (`npm run db:backup`) so the state you investigate is preserved, whatever happens next.

## Alerts

### "URGENT: the ledger failed verification"

The scheduled check found the ledger or audit log does not match its own hash chain, or an account balance does not equal the sum of its entries. Documents and reports stop by themselves until a check passes.

1. Pause all withdrawals.
2. Read the problem list in Reports (it names the transaction or audit record).
3. Compare with the latest anchors in write-once storage (`npm run db:anchor` verifies against all of them). An anchor that no longer matches means records before it were changed: treat it as a security incident, not a bug.
4. Do not "fix" rows. Restore the latest backup that verifies into a separate database (`npm run db:drill` shows which do), and compare it with production to find exactly what changed and when; the audit log records which database login wrote each record.
5. Resume only when the check passes and you know how it failed.

### "URGENT: custody shortfall"

Custody holds less of an asset than the ledger says customers are owed, after allowing for withdrawals on their way out.

1. Pause withdrawals of that asset and network.
2. Check the custody provider's own dashboard for the vault, and the last reconciliation runs (Deposits, Reconciliation). A provider outage reports nothing, not a shortfall; a lower number is a real difference.
3. Look for withdrawals sent that the platform did not record, deposits credited that never arrived (both observers must agree before a credit, so this would be serious), and transfers out of the vault the platform did not start.
4. If coins are missing, this is a loss event: the company must make customers whole from its own funds, inform its regulator and, as required, customers. Never reduce customer balances to match custody.

### "URGENT: service problem"

A background job has failed repeatedly, or a provider is not answering. The message names it.

1. Open the administrator overview: it lists each job, when it last succeeded and its last error.
2. Mail, prices and exchange rates failing only delay messages and values. Deposits, withdrawals, verification and reconciliation failing need attention now; pause withdrawals if reconciliation or the observers are down.
3. If the worker itself is down, the outside uptime check on `/health` will have alerted too. Restart it; a second instance takes over automatically when the first loses its lock.

### "URGENT: the signer refused a withdrawal"

The signer found that an approved withdrawal no longer matches what was approved (amount, address, fee, or a control that is now on), or that it was already sent. It froze the withdrawal instead of sending it.

1. Open the withdrawal in the Withdrawal Control Center. The refusal reason is recorded.
2. If the reason is a control (a pause, a security hold, lapsed identity), the freeze is correct; extend or reject as usual.
3. If the record itself differs from what was approved, someone changed it outside the platform's rules. Pause all withdrawals and treat it as a security incident.

### "URGENT: withdrawals need attention"

Withdrawals are stuck between sending and confirmation, or the chain shows something the platform did not expect.

1. Open the Withdrawal Control Center, "Being sent". For each, check the transaction on a block explorer.
2. Never mark a withdrawal as not sent while it could still confirm. The platform requires the observers to see nothing for long enough, and two people, before releasing the funds back to the customer.

### "URGENT: a transparency report was withdrawn"

A published report's document no longer matches its fingerprint, or could not be downloaded for seven days. It is no longer shown.

1. Ask the issuer whether the document was replaced, and why.
2. If it was legitimately reissued, publish the new one as a new report (two people). Never try to restore the old record.

## Other incidents

### An administrator account may be compromised

1. Another super administrator disables the account (Administrators, Disable now). Its sessions end at once.
2. Pause withdrawals if the account could approve them.
3. Read its history in the Audit log, and every approval it voted on. Anything it did alone was refused by the database; check what it did together with someone else.
4. It returns only through a new invitation and enrollment (ADMIN_RESET, two people).

### A customer account may be taken over

1. Restrict the account (Customers, Restrict). Withdrawals stop; the customer is told why.
2. The customer can lock their own withdrawals and change their password, which signs out every other session and holds withdrawals for 24 hours.
3. Check sign-ins, devices, new withdrawal addresses and recent requests on the customer's page.

### A secret may have leaked

| Secret | Do |
|---|---|
| A database password | `ALTER ROLE cp_… PASSWORD '…'`, update the secret manager, restart that service. Each service has its own login, so only that service is affected. |
| A provider API key or webhook secret | Revoke at the provider, issue a new one, update, restart the worker or signer. |
| A field encryption key | Treat two-factor secrets as exposed: there is no tool yet to re-encrypt with a new key. Require affected people to set up two-factor authentication again. |
| The custody signing credential | Revoke at the custody provider first; pause all withdrawals until a new one is in place. |

### The database is lost or damaged

1. Stop all five services.
2. Restore the newest backup that passes the drill into a new database, using the managed service's point-in-time recovery if available, otherwise `pg_restore` of the newest dump.
3. Run `npm run db:anchor`: it must verify against every anchor in write-once storage up to the time of the backup.
4. Anything after the backup is gone from the database but not from the world: deposits on chain, withdrawals already sent, provider decisions. Before reopening, let the observers catch up: they continue from the point stored in the backup and record what they missed. Then reconcile custody, and compare sent withdrawals with the custody provider's records.
5. Start the services, keep withdrawals paused until reconciliation is clean, then resume (two people).

## After every incident

Write down the cause, the timeline, what customers saw and what changes. If a runbook was wrong or missing, change it in the same week.
