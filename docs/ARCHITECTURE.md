# Weekroost Architecture

> Status: current through M1d (identity, chokepoint, RLS + reference
> integrity) — this document grows with each milestone and is the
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
- PostgreSQL row-level security, `ENABLE`+`FORCE` on every tenant table, keyed
  on the `app.tenant_id` GUC set per transaction via
  `set_config('app.tenant_id', …, true)` (SET LOCAL semantics, pool-safe) —
  cross-tenant reads are denied by the database, not just by application
  discipline. Policies fail closed: no GUC, no rows. (Shipped + tested, M1c2.)
- **Cross-tenant reference integrity (shipped + tested, M1d):** RLS does not
  constrain FK values, so a scoped tenant could insert a row pointing at
  another tenant's `cabin_id` (FK checks ignore RLS). Closure is DB-level:
  unique `(tenant_id, id)` keys on `cabins`/`households` + composite FKs from
  `week_reservations` on `(tenant_id, cabin_id)` / `(tenant_id, household_id)`
  — cross-tenant pointers then fail at insert, no trigger needed. (Deleting a
  household that still owns weeks is rejected by the composite FK's NO ACTION:
  un-allocate first. Trade-off: explicit deletion ordering over silent
  SET NULL, which a composite FK cannot express per-column.)
- **Provisioning role shape (specified + proven, M1d):** dev owner
  (`weekroost`) is a superuser and bypasses RLS by convenience; the
  production owner role must be non-superuser, so tenant-root inserts run
  inside an explicit `set_config('app.tenant_id', …)` block (`FORCE ROW LEVEL
  SECURITY` binds the owner too). Shipped as `src/db/provision.ts`
  (`provisionTenant()`: generates the tenant id in the app, then performs the
  whole root insert via `createTenantScope()` over the OWNER-role URL —
  literally withTenant() against the owner). `identity.test.ts` proves it
  under an explicitly NOSUPERUSER/NOBYPASSRLS role, and proves the same
  inserts FAIL without the GUC — the dev superuser convenience is never
  load-bearing.
- One server-side `authorize()` chokepoint (`src/lib/authz.ts`) for RBAC on
  top of RLS: better-auth session, then a `memberships` lookup performed
  INSIDE the tenant's RLS scope, throwing `AuthzError(401|403)`.
  `authorizeTenant()`/`authorizeAdmin()` layer role checks on it.
- **Identity is global (M1d):** the better-auth core tables (`user`,
  `session`, `account`, `verification`) carry no `tenant_id` and no RLS —
  identity runs before any tenant context exists. They are kept under
  drizzle-kit control (schema in `src/db/schema.ts`, DDL in migrations), and
  the request role (`weekroost_app`) is REVOKED on them: identity is only
  reachable through better-auth on the owner connection; tenant code reaches
  users only via `memberships` under RLS. Public sign-up is disabled (invite
  only, PLAN §4); accounts arrive exclusively through provisioning. Social
  sign-in is deliberately NOT mounted yet: better-auth creates accounts
  implicitly on first OAuth sign-in, so GitHub OAuth re-opens public
  self-sign-up unless paired with an invite-gated flow (M6).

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
