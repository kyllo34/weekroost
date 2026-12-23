# Weekroost — Build Plan

> **Status:** Approved plan (2026-12-09). Name `weekroost` confirmed; M0
> scaffolded. This file is public-safe from the start: it is part of commit #1.
> No real family names, real cabin names, homelab hosts, IPs, or service names
> ever enter this repository — in code, docs, seeds, or commit messages.

## 1. Product (one line)

Weekroost is week-by-week scheduling for a place a family shares. Each family is a
tenant; weeks of the year are allocated to lineages (households), and the product
enforces who may take which week — freely, by notice, or only with an owner's
explicit approval — using durable, retry-safe background workflows.

Cabin is the hero use case; boats, hunt camps, and timeshares are the stated
expansion ("shared family places").

## 2. Problem

Extended families that co-own a place run on group texts and memory: who has which
week, whose kid may take it, and who was supposed to approve what. Existing
products (DoorPact, Family Cottage, Dwelly, Flex-Weeks) manage shared vacation
homes or fractional ownership with payments and expense splitting, but none model
the actual delegation rule these families run on: **your line's weeks are yours to
give your kids with notice, but anyone else needs the owner to say yes.**

## 3. Domain rules — the consent matrix

The unit of time is a **week**, running **Tuesday → Monday** (stays Tue–Sun;
Monday is the travel-gap day). Weeks are stored as `week_start` dates; "ISO week
N" is display-only. Each tenant has a timezone.

| Requester | Target week | Policy | Runtime behavior |
|---|---|---|---|
| Lineage owner / admin | own line's week | `auto` | Instant booking + courtesy notice |
| Descendant/spouse of that line | own line's week | `notice` | Booking enters a **48 h notice window**; the lineage anchor is notified and may **veto** (signal); auto-finalizes when the timer lapses |
| Member of a different line | someone else's week | `approval` | Pending request + notification; **7-day durable timer**; reminder at T−2 d; auto-expire if unanswered |
| Any member | unallocated (open) week | `auto` (first-come) | Instant booking + broadcast to the family |

Enforced by one pure, exhaustively tested **policy function**:
`evaluate(actor, week, household, role) → auto | notice | approval | denied`.
Unit tests of this matrix are a portfolio artifact in themselves.

## 4. Tenancy & RBAC

- Shared DB, shared schema, `tenant_id` on every tenant-owned table.
- **PostgreSQL row-level security** keyed on `SET LOCAL app.tenant_id` per request;
  cross-tenant access is physically impossible, proven by dedicated denial tests.
- Tenant roles: `admin` (the sibling/founder tier) and `member`. Households model
  the lineage; every member belongs to one household. Spouses and stepfamily are
  first-class member accounts attached to a household.
- One server-side `authorize()` chokepoint used by every server action/RSC query.
- **Invite-only.** No public signup, no self-serve tenants. Families are
  provisioned; an admin invites members by email. This fits the product and
  eliminates the abuse surface of an open multi-tenant registration form.

## 5. Schema sketch

```
users                global identity
tenants              family; timezone, settings
memberships          user_id, tenant_id, role (admin|member)
households           lineage; name, anchor_user_id (the sibling)
allocations          tenant, household, season_year, week_start (the preselected weeks)
bookings             tenant, week_start, booked_by, kind (self|notice|approval),
                     status (pending_notice|awaiting_approval|confirmed|vetoed|expired|cancelled)
approval_requests    booking, approver, state, expires_at, temporal_run_id
notifications        tenant, recipient, kind, payload
deliveries           notification, channel, status, attempts, next_attempt_at,
                     last_error          (DLQ is a visible state, not a myth)
audit_log            actor, action, target, meta
(v2 placeholder — designed-for, not built: albums/media/media_jobs for photo sharing)
```

## 6. Durable workflows (Temporal)

- **`BookingWorkflow`** — evaluates policy; `auto` → confirm + notify;
  `notice` → notify anchor + await veto signal with 48 h timer → confirm/expire;
  `approval` → fan-out notification, await approve/decline signal, 7-day timer,
  reminder at T−2 d, auto-expire + notify requester. Every transition audit-logged.
- **`AnnualDraft`** (signature workflow; operator-triggered each year):
  households pick next season's weeks in **rotating priority order** (order = year
  offset among the lines). Per-household pick sessions with durable deadlines;
  a sleeping household auto-falls back to "same weeks as last year, if unclaimed";
  the draft closes and publishes the new calendar atomically (idempotent).
- **`StayReminder`** schedule — day-before and morning-of reminders per stay.
- **Notification fan-out** — child workflows, one activity per channel with
  exponential backoff; non-retryable on permanent errors (bad address); after N
  attempts a delivery is `dead` and visible in the inbox UI.

Demonstrated primitives: signals, durable timers, retries, non-retryable errors,
child workflows, schedules, idempotent activities, human-in-the-loop approvals.

## 7. Stack

Next.js (App Router) + TypeScript · PostgreSQL + Drizzle (typed queries +
migrations, never hand-edited DB) · better-auth (email + GitHub OAuth) ·
Temporal TypeScript SDK (worker runs as its own service) · Tailwind + shadcn/ui ·
Zod env validation · Vitest + `@temporalio/testing` (time-skipping) + Playwright
smoke · GitHub Actions (lint, typecheck, test, build, **gitleaks** from commit #1).

## 8. Notifications & PWA

One `notifications → deliveries` pipeline, three channel types:

1. **in_app** — the built-in inbox (bell view); renders attempt counts and the DLQ,
   making failure semantics visible in the UI.
2. **web_push** — VAPID + a small service worker + subscription management;
   works because the deployment is HTTPS. Ships with M4.
3. **email** — same interface; requires real sender + domain with SPF/DKIM.
   Lands in M6; if the two weeks run tight, email ships v1.1 and the demo story
   still works on inbox + push.

PWA installability: manifest + icons only. ~1 day scope cost in M4 for push.

## 9. Concurrency rules (one test each)

- Two members claim the same open week simultaneously → DB unique constraint on
  `(tenant_id, cabin_id, week_start)` + friendly conflict error. (The cabin
  dimension entered M1c: a tenant may own more than one cabin, so the guard must
  be per-cabin. Decision 2026-12-15, from M1c2 review.)
- Double-tapped approve → workflow signals are idempotent by request id.

## 10. Deployment

**Local hosting on the home server for now** (operator decision 2026-12-23;
VPS hosting deferred, not rejected — nothing here is hosting-specific, the
same image ships anywhere). The deployment reuses an existing public entry
point (reverse proxy behind the CDN); it opens no new inbound ports. Because
the demo shares a box with private services, the quarantine checklist is part
of the definition of done:

1. The stack (web, worker, Temporal, Postgres) runs as its **own compose
   project and own bridge network**; only the web container touches the
   proxy's network, Postgres/Temporal are internal-only with no published
   ports. Zero mounts beyond the stack's own volumes — no host keys, no
   Docker socket, no other service's data, no shared database instance.
2. Unprivileged, non-root, `no-new-privileges`, read-only rootfs where the
   framework allows, and CPU/memory/pid limits — a compromised or runaway
   demo container must not degrade or reach anything else on the box. Their
   entire outbound world is Postgres, Temporal, and the SMTP/push endpoints:
   no SSH identities, no cloud credentials, no LAN hosts.
3. Exactly one hostname routes to exactly the web port; the Temporal Web UI
   is never routed. No identity provider fronts the demo (anonymous viewing
   is the point), so defense lives at the edge: CDN bot-fight + a
   hostname-scoped rate rule, plus a second rate-limit middleware at the
   proxy. Signup stays closed (§4/§11); the demo is the seeded fictional
   tenant with a shared demo login for write flows.
4. **Nightly amnesia**: the demo tenant is re-seeded from scratch each night
   — always-fresh demo data, nothing a visitor created ever persists.
   Nightly `pg_dump` shipped off-host by the existing backup system
   (operational note only — never named in the repo).
5. `/api/health` + an external watchdog ping + auto-restart. A dead live
   URL is worse than none.

`deploy/README.md` documents all of this generically with zero
infrastructure specifics; any target — home box or VPS — must pass every
item before a URL is advertised.

## 11. Security & public-safety rules

- Fictional seed/demo data only ("the Rivera family, Pinecrest Cabin"); the live
  demo is the seeded tenant, browsable without signup. Real family data exists
  only in the production DB — which is the tenant isolation proving itself.
- gitleaks in CI from commit #1; secrets only via env/compose secrets; `.env.example`
  with no real values.
- No open signup (see §4). Rate-limit public endpoints.
- Account deletion + a data-export endpoint (or documented policy) for real users.
- Employment-contract IP-clause check before publishing; personal hardware only.
- **License: AGPL-3.0-or-later** — nobody can fork it into a competing hosted SaaS.

## 12. Testing strategy

- Unit: policy matrix (every actor × week-ownership combination), date/week math
  (incl. 53-week years, Tuesday starts, DST).
- Integration: Drizzle against real Postgres (CI service); RLS cross-tenant denial.
- Workflow tests: Temporal time-skipping — notice window expiry, veto, approval
  timeout, retry-then-dead deliveries, draft fallback ordering.
- E2E: Playwright smoke of the three booking paths + public demo page, in CI.

## 13. Build order (~2 weeks)

| Milestone | Days | Content |
|---|---|---|
| M0 | 1 | Repo scaffold, CI green, local compose (pg+temporal+app), zod env, license, README/ARCHITECTURE stubs — public-safe from commit #1 |
| M1 | 2–3 | Auth, tenants, memberships, households + RLS cross-tenant denial tests |
| M2 | 4–5 | Allocations + week-grid UI + consent policy engine + full test matrix |
| M3 | 6–8 | Temporal worker; `BookingWorkflow` (notice-veto + approval-wait); booking lifecycle |
| M4 | 9–10 | Notifications: inbox + web push + deliveries/DLQ UI; stay reminders; PWA manifest |
| M5 | 11–12 | Member dashboard (my weeks / awaiting my approval / upcoming); `AnnualDraft` workflow |
| M6 | 13 | Email channel + DKIM, deploy + tunnel + hardening, seed demo tenant, watchdog |
| M7 | 14 | README with real screenshots + trade-offs, AGPL/LICENSE polish, Playwright in CI, GitHub profile polish (profile README, pin repos, consistent commit identity) |

**Cut (listed in README as deliberate):** photo sharing (v2 — same workflow
pattern: media-ingest with transcode/thumbnail retries), expense splitting,
maintenance checklists, guest accounts outside the family, week swaps/trades
(doubles the state machine), mobile apps, billing.

## 14. Build orchestration (local-model fleet)

Only one model is resident in the local model router at a time, so cost is *model swaps*,
per-task tokens. Operating rules:

- **Controller (q38fn)** plans everything, writes self-contained briefs
  (requirements, exact file list, interfaces, acceptance commands, forbidden
  paths), reviews every diff, runs checks, and owns all staging/commits.
- **Builders default to the same warm engine as the controller (q38fn)** —
  zero swaps; orchestration and building are concurrent sessions on one engine.
- **A q38qe (dense 27B) swap window is an opt-in escalation**: complexity-heavy
  milestones (policy-maze TS, subtle RLS/workflow logic) or after two equivalent
  builder failures. The swap cost is accepted per-milestone; workers still never
  commit, merge, or push.
- Parallel workers only with **disjoint file ownership** and no dependent
  sequencing; effort capped at `#low` (`#off` for lookups).
- **Quality hedge overrides swap economics:** if a builder flails on TS-heavy or
  workflow-maze code (M2 policy engine, M3 Temporal wiring), the brief gets split
  smaller or the task returns to the controller — never retried at the same shape.
- A read-only reviewer child per milestone; controller adjudicates findings
  against source, not verdicts.
- **AI disclosure** in README development section: planned and reviewed by hand,
  implementation assisted by locally hosted open-weight models.
- **API-spawned sessions must pin their model explicitly** (`model:
  {providerID, id}` in the create call): session creation otherwise inherits
  the orchestrator server's *default* model, which silently changes engines
  and causes swap churn against the controller's warm model. Builders run on
  the same warm engine as the controller unless a q38qe swap window is
  deliberately scheduled. (Found 2026-12-14.)
- **API-spawned sessions must set `location: {directory: <repo>}`** — without
  it the project config never binds (boundary absent, allow-list invisible)
  even after a location-switch. M1c was rebuilt as M1c2 under the corrected
  contract; the canonical spawn contract + mandatory boundary probe live in
  `docs/context/software-factory-workflow.md` §3. (Found 2026-12-14.)
- **UI milestone verification** follows the factory master doc §4a: builder =
  build passes + committed Playwright specs + `.artifacts/` screenshots
  (gitignored); controller = runs e2e locally or in CI + vision-reviews the
  screenshots; "green" never from `--passWithNoTests` alone.

## 15. Decisions log

| Date | Decision |
|---|---|
| 2026-12-09 | Uptime-monitor idea replaced by family-cabin scheduling (real-use criterion) |
| 2026-12-09 | Tenant = family; week = unit; Tuesday-start weeks (Tue–Sun stays) |
| 2026-12-09 | Notice semantics: notify **with 48 h veto window** (confirmed) |
| 2026-12-09 | Yearly draft with rotating pick order (not fixed-forever weeks) |
| 2026-12-09 | Members = descendants + spouses/stepfamily, first-class accounts |
| 2026-12-09 | Invite-only; no public signup |
| 2026-12-09 | Notifications: PWA + built-in inbox + web push + email |
| 2026-12-09 | Hosting: local (home server-class box) behind Cloudflare Tunnel + quarantine checklist |
| 2026-12-09 | License: AGPL-3.0-or-later |
| 2026-12-09 | Name `weekroost` confirmed (kinweek/weeknest taken); notice semantics confirmed as **veto window** |
| 2026-12-09 | M0 scaffolded: Next 16.5 / React 19.3 / Temporal SDK 1.28 / Drizzle / better-auth / zod 4; CI with gitleaks |
| 2026-12-14 | Private repo `kyllo34/weekroost` created (creation-only API token) + `main` pushed via repo-scoped deploy key; pushes stay one human approval each |
| 2026-12-16 | M2a: policy engine signature is `evaluate(actor: ActorFacts, week: WeekFacts)` — the facts-bundle supersedes the §3 sketch `evaluate(actor, week, household, role)` for purity (no DB/auth reach); decision + reason codes in `src/domain/policy.ts` |
| 2026-12-23 | M6a hosting: local home box for now (VPS deferred); §10 quarantine checklist is definition-of-done; demo = nightly-reset fictional tenant, shared demo login, signup stays closed |

## 16. Open items

1. ~~Final name confirmation~~ — done: `weekroost`.
2. ~~Veto window vs notify-only~~ — done: veto window, 48 h.
3. Demo email domain + SMTP provider at M6 (Resend/Postmark free tier).
4. ~~Create GitHub repo + push~~ — done 2026-12-14 (private; operator controls
   the public flip; every push remains an explicit human approval).
