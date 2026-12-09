# Weekroost Architecture

> Status: M0 stub — this document grows with each milestone and is the
> senior-reviewer entry point after the README. The build plan and decision
> history live in [PLAN.md](../PLAN.md).

## What this is

Weekroost is week-by-week scheduling for a place a family shares. Multi-tenant
(each family is a tenant) with lineage-based week entitlements, a consent
policy engine (auto / notice / approval / denied), and Temporal-powered
durable workflows for approvals, reminders, and the yearly draft.

## The model in one paragraph

A **tenant** is a family owning one shared place. **Households** are lineages;
each year, **allocations** assign weeks (Tuesday-start) to households. A member
requesting a week is classified by a pure policy function into
`auto | notice | approval | denied`; the first three each map to a durable
workflow with timers, signals, retries, and visible delivery attempts.

## Tenancy & authorization

- Shared schema with `tenant_id` on every tenant-owned table.
- PostgreSQL row-level security keyed on `SET LOCAL app.tenant_id` — cross-tenant
  reads are denied by the database, not just by application discipline.
- One server-side `authorize()` chokepoint for RBAC on top of RLS.
- *(Details + tests land in M1.)*

## Background execution

Temporal (TypeScript SDK). Workflows planned: `BookingWorkflow` (notice window
with veto signal; approval window with expiry), `AnnualDraft` (rotating pick
order with per-household deadlines), stay reminders, and notification fan-out
with per-channel retry policies and a visible dead-letter state.
*(M3–M5.)*

## Layout (as it grows)

```
src/app          Next.js App Router (RSC + server actions)
src/db           Drizzle schema, migrations, tenant-scoped queries
src/lib          cross-cutting: env, auth, policy engine
src/temporal     workflows, activities, worker entrypoint
compose/         local dev services
docs/            this document, decision records
```

## Trade-offs

Recorded here as they are made, with what was given up. Start of list:
AGPL-3.0 over MIT (protection over maximum adoption), single shared Postgres
over per-tenant databases (operational simplicity over isolation depth),
invite-only tenancy (safety and domain fit over self-serve growth).
