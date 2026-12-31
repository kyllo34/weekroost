# Weekroost

[![CI](https://img.shields.io/github/actions/workflow/status/kyllo-labs/weekroost/ci.yml?branch=main)](https://github.com/kyllo-labs/weekroost/actions/workflows/ci.yml) ![License](https://img.shields.io/github/license/kyllo-labs/weekroost) ![Last commit](https://img.shields.io/github/last-commit/kyllo-labs/weekroost)

Week-by-week scheduling for a place a family shares.

> **Status: core product complete through M5c-2** — hardening + deployment in
> progress. The build plan and every decision so far are in
> [PLAN.md](PLAN.md); architecture notes in
> [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).
> **Live demo:** <https://weekroost.kyllofamily.com> — shared login
> `demo@weekroost.local` / `weekroost-demo` (fictional data, wiped and
> re-seeded nightly; sign-up is invite-only so the demo login is the way in).

## The problem

Extended families that co-own a cabin (or a boat, or a camp) run on group texts
and memory: whose week is it, whose kids can take it, who was supposed to
approve what. Existing shared-home products manage calendars and expenses, but
none models the rule families actually run on — **your line's weeks are yours
to give your kids with notice; anyone else needs the owner to say yes.**

## What this is

- **Multi-tenant:** each family is a tenant; PostgreSQL row-level security makes
  cross-tenant data access impossible at the database layer.
- **Real RBAC:** a consent policy engine (`auto | notice | approval | denied`)
  over lineage-owned weeks, not a flat role list.
- **Durable background jobs:** Temporal workflows implement the notice window
  (with veto), the approval window (with expiry), stay reminders, and the
  yearly draft with rotating pick order — with real retry and dead-letter
  semantics you can see in the UI.
- **Notifications three ways:** built-in inbox, web push (PWA), and email.

## See it

Real screens from the running app — fictional seed data throughout
([e2e/seed.ts](e2e/seed.ts) is the fixture universe):

![Member dashboard with an approval awaiting its approver](docs/screenshots/dashboard.png)

*The member dashboard: the household's weeks, the one request waiting on its
approver (with its answer deadline and merged event count), and confirmed
upcoming stays.*

![Annual draft board mid-turn](docs/screenshots/draftboard.png)

*The annual draft board mid-turn: one family line's picks recorded, one
waiting its turn in the rotation, one lapsed window resolved by fallback —
with the source honesty note saying exactly which truth is live.*

![Inbox showing the dedicated draft notification kinds](docs/screenshots/inbox.png)

*The inbox where the M5c-2 draft kinds surface as their own chips — "Draft
turn open" and "Pick recorded" — beside the booking notifications they are no
longer allowed to ride.*

## Tech

Next.js (App Router) · TypeScript · PostgreSQL + Drizzle · better-auth ·
Temporal (TypeScript SDK) · Tailwind · Vitest + Temporal time-skipping tests +
Playwright · self-hostable behind a reverse proxy/tunnel.

## Development quickstart

```bash
# requires node 22, npm, docker
cp .env.example .env          # fill in BETTER_AUTH_SECRET (openssl rand -base64 32)
npm ci
npm run services:up           # postgres + temporal + temporal UI (localhost:8233)
npm run dev                   # http://localhost:3000
```

Checks: `npm run lint`, `npm run typecheck`, `npm run test`.

## About the development process

This project is planned, reviewed, and committed by hand, with implementation
assisted by locally hosted open-weight models under a human controller —
see PLAN.md §14 for the orchestration rules. Architecture, domain modeling,
and every trade-off are human decisions.

## License

AGPL-3.0-or-later. No real family names or places appear in this repository;
all sample data is fictional by design.
