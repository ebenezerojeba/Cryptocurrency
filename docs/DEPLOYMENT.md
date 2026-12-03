# Deployment

How to run the platform in production. Read [ARCHITECTURE.md](ARCHITECTURE.md) first. Nothing here opens the platform to customers: that needs every item of the launch gate (see [LAUNCH_CHECKLIST.md](LAUNCH_CHECKLIST.md)).

## What runs where

Five services and one database. Each service has its own database login and sees only its own settings (`scripts/app.ts` enforces the lists).

| Service | Runs | Talks to | Reachable from |
|---|---|---|---|
| Customer site (`web`) | at least two instances behind a load balancer | database as `cp_web` | the internet, through the load balancer and a CDN |
| Administrator site (`admin`) | one or two instances | database as `cp_admin` | staff only: VPN or an address allowlist, never the open internet |
| Worker (`worker`) | exactly one active instance (a second waits on a lock) | database as `cp_worker`; mail; price, identity, screening and custody read APIs; transparency documents | provider webhooks and the uptime monitor, on `WORKER_PORT` |
| Verifier (`verifier`) | on a separate machine | database as `cp_verifier`; its own blockchain nodes, not the worker's | nothing |
| Signer (`signer`) | on a separate machine, separate cloud account if possible | database as `cp_signer`; the custody provider's signing API | nothing |
| PostgreSQL 19 | managed service with TLS, point-in-time recovery and encryption at rest | | the five services only, on a private network |

The signer and verifier are separated so that no single compromised machine can both approve what is sent and confirm that it arrived. Give the worker outbound access only to the providers it uses; that also closes finding L-5 of the security review.

## Settings

Generate every secret for production; never reuse development values. Keep them in a secret manager and give each service only its own (the table in [ROADMAP.md](ROADMAP.md#credentials-and-environment-variables) lists them).

Before deploying, check the complete production settings:

```
npm run preflight -- production.env
```

It refuses http origins, a shared host name for both sites, database logins that are shared, owned by the migration user or without TLS, short or repeated keys, sandbox providers, mail written to disk, and deployment-only credentials (`DATABASE_URL_MIGRATE`, `DATABASE_URL_SUPERUSER`) among the services' settings. It names problems without printing values. Today only sandbox providers exist, so pre-flight fails until a custody, identity and screening provider are chosen (decisions D2 and D4).

## First deployment

1. **Database.** Create the six logins (`cp_migrate` owns the schema; `cp_web`, `cp_admin`, `cp_worker`, `cp_verifier`, `cp_signer` can only connect), as `scripts/db.ts` does locally:

   ```sql
   CREATE ROLE cp_migrate LOGIN PASSWORD '…';   -- and one for each service
   CREATE DATABASE crypto OWNER cp_migrate;
   GRANT CONNECT ON DATABASE crypto TO cp_web, cp_admin, cp_worker, cp_verifier, cp_signer;
   ALTER SCHEMA public OWNER TO cp_migrate;
   ```

   Do not give any service login more rights than the migrations grant. `npm test` checks those rights against a reviewed list.
2. **Migrate**, from the deployment job only (the only place `DATABASE_URL_MIGRATE` exists): `npm run db:migrate`.
3. **Mark the database as production**, once, as `cp_migrate`: `UPDATE platform_environment SET name = 'production';`. Services refuse to start when `APP_ENV` disagrees, and production applies the launch gate and refuses sandbox custody.
4. **First administrators**: `npm run admin:bootstrap -- first@… second@…`, then invite a third through the administrator site. Two people are needed for every sensitive change, so three means one can be away.
5. **Build and start**: `npm run build:web`, `npm run build:admin`; then start each service with `node scripts/app.ts <service> start` (sites) or `node scripts/app.ts <service>` (worker, verifier, signer) under a process manager that restarts it.
6. **Schedule**:

   | What | How often | Command |
   |---|---|---|
   | Verify the chains and record an anchor; copy it to write-once storage | hourly | `npm run db:anchor` |
   | Back up, then copy the dump and its manifest off-site | daily, and before every migration | `npm run db:backup` |
   | Restore drill on the newest backup | monthly, and after any change to backups | `npm run db:drill` |

   The worker already verifies the ledger every 30 minutes, reconciles custody, checks its own jobs and raises incidents.
7. **Monitoring from outside**: uptime checks on both sites, and on `GET /health` on the worker's port, which answers 200 while every job has succeeded recently and 503 otherwise. Alert a person. The platform's own monitoring cannot report that the whole platform is down.

## Every later deployment

1. `npm run check` (lint, types, all tests) and the browser tests pass on the commit.
2. Back up (`npm run db:backup`).
3. Migrate. Migrations only move forward; there is no "down". If a migration must be undone, restore the backup taken in step 2 and redeploy the previous version.
4. Restart the worker, signer and verifier, then roll the sites one instance at a time.
5. Watch the administrator overview for failing jobs and the security page for alerts for the next hour.

## Security settings that depend on deployment

- **TLS everywhere.** With an https origin, the sites send HSTS for two years and set cookies with the `__Host-` prefix. Database connections use `sslmode=verify-full`.
- **Proxies.** Set `TRUSTED_PROXY_HOPS` to the number of proxies in front of the sites, or rate limits and sign-in alerts see the proxy's address instead of the visitor's.
- **Mail.** Use a provider that signs mail (DKIM) for your domain, publishes SPF and DMARC, and limits sending volume (finding L-3).
- **Capacity.** One site instance served 200 simultaneous visitors in about 6 seconds on the development machine (finding M-4). Run at least two, and cache static files at the CDN.
