# Weekroost

Week-by-week scheduling for a place a family shares.

> **Status: under construction** (milestone M0 — scaffold, dev services, CI).
> The build plan and every decision so far are in [PLAN.md](PLAN.md);
> architecture notes in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).
> A live demo URL will appear here when deployed.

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
