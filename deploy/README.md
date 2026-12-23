# Deploying Weekroost

Weekroost ships as one compose stack — web, Temporal worker, Temporal
server, PostgreSQL — behind any reverse proxy. It is designed so a demo
deployment can share a machine with unrelated private services without
trusting that machine. This file is deliberately generic: it names no host,
no network, and no provider. **A deployment is done only when every item
below passes.**

## Quarantine checklist (definition of done)

1. **Own project, own network.** The stack is its own compose project on its
   own bridge network. Only the web container joins the proxy network;
   PostgreSQL and Temporal are internal-only with no published ports.
2. **Zero foreign mounts.** No host keys, no Docker socket, no other
   service's directories or volumes, no shared database instance — the
   stack's only persistent state is its own volume.
3. **Least privilege.** Non-root image user, `no-new-privileges`, read-only
   rootfs where the framework allows, and CPU/memory/pid limits so a
   runaway container cannot starve the host.
4. **Smallest exposure.** Exactly one hostname routes to exactly the web
   port; the Temporal Web UI is never routed. Rate limiting at the CDN edge
   *and* at the proxy. Signup is invite-only (see PLAN.md §4); a public
   demo uses the seeded fictional tenant with a shared demo login.
5. **Nightly amnesia (demo deployments).** The demo tenant is destroyed and
   re-seeded every night: `npm run db:seed:demo` against a freshly created
   database (script provided at M6). Nothing a visitor creates survives.
6. **Backup.** A nightly `pg_dump` leaves the machine for independent
   storage. (A demo whose entire state resets nightly can skip restore
   testing only because step 5 makes it disposable — production cannot.)
7. **Watchdog.** `/api/health` answers 200; an external pinger restarts or
   alerts on failure.
8. **No outbound world** beyond Postgres, Temporal, and the SMTP/push
   endpoints — no SSH identities, no cloud credentials, no LAN access.

## Environment

Copy `.env.example`; every value has a comment. Minimum for a node
deployment: `DATABASE_URL`, `APP_URL`, `BETTER_AUTH_SECRET`
(`openssl rand -base64 32`), SMTP credentials if email is enabled. Secrets
come from the deploy host's secret mechanism (env file with mode 0600 or
compose secrets), never from the repository.

## Sizing

The stack idles around ~1 GB RAM (Next.js + Temporal + Postgres). The
Temporal Web UI, when needed for debugging, is reached by port-forwarding
on the deploy host — never by a public route.
