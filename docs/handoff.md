# Handoff — working in this repo

> Read this first in any project-scoped session (e.g. from the phone app).
> Companion: `PLAN.md` (product + milestones; §14 = fleet rules),
> `docs/ARCHITECTURE.md` (security model; the former M1d obligations are now
> shipped contract there).

## Where we are (2026-12-17)

- **M0–M1d done**: scaffold, dev compose stack, two-role database
  (`weekroost` owner / `weekroost_app` request role), core schema, `withTenant`
  scoping, FORCE'd RLS, better-auth identity (invite-only: public sign-up
  disabled at the API), `memberships` + the `authorize()` chokepoint
  (`src/lib/authz.ts`), composite `(tenant_id, ref)` FKs closing cross-tenant
  references, and `provisionTenant()` — the non-superuser-safe provisioning
  shape, proven under a NOSUPERUSER/NOBYPASSRLS stand-in role
  (`src/db/identity.test.ts`).
- **M2a done**: the consent policy engine `evaluate(actor, week)` (facts in,
  decision + reason out, pure) with the full 162-cell decision matrix —
  `src/domain/policy.ts`. Its signature supersedes the PLAN §3 sketch.
- **M2b done**: the allocations service (`src/db/allocations.ts`:
  allocate/release/list over `week_reservations` rows with `household_id`
  set, typed errors, savepoint-guarded unique-index race) with integration
  tests against real Postgres, incl. a predicate-free cross-tenant RLS scan.
- **M2c done**: week-grid UI + open-week materialization — `src/domain/weeks.ts`
  (Tuesday-start/ISO-season math), `src/domain/grid.ts` (policy-mapped cell
  model), `src/db/grid.ts` (`materializeSeason` idempotent ON CONFLICT,
  `listSeasonWeeks`, `getActorFacts`, `getCabin`), RSC page under
  `src/app/t/[tenantId]/week-grid/`; both inherited M2b test follow-ups
  landed (deterministic savepoint race; `releaseWeeks` mixed list). 259
  tests green; q4 review approve with 4 minors → **M3 follow-ups**:
  (1) add the Playwright lane and cover the real page (adjudicated
  deviation — UI milestones need browser specs per PLAN §14);
  (2) map FK violations in `materializeSeason` to a typed error like
  `allocations.ts` does; (3) move materialization off GET into an admin
  action when server actions land; (4) grid badges are display-only — do
  NOT treat them as booking authority until a user→household membership
  link exists (today only a lineage anchor resolves to a household).
- **M3a done** (test lane + adjudicated M2c minors, split per the §14
  maze-split rule): Playwright browser lane landed — `@playwright/test` pinned
  exact (the pin version-locks the browsers; bump the CI image tag in lockstep),
  `playwright.config.ts` drives `next start` on port 3100 against the dev DB,
  `e2e/seed.ts` seeds/cleans the fixture tenants (owner-role seeding of the dev
  DB — unlike the scratch-DB Vitest suites — because the browser talks to the
  running server), one spec with five cases: per-actor policy-derived badges on
  the same week (anchor `auto` vs non-anchor `approval` — mutation-proven to
  fail when rule 5 breaks), anonymous + cross-tenant fail-closed pages with
  marker-string leak checks, and a dual-member per-URL tenant-scope check.
  CI gained a focused `e2e` job (official Playwright image + Postgres service
  bootstrapped from `compose/init/001-roles.sql` via the repo's own driver —
  no psql in that image). `materializeSeason` now maps FK violations to the
  same typed `CrossTenantRefError` as allocations (M2c minor #2; both FK tests
  mutation-proven). M2c follow-ups #1 and #2 are closed; #3 (materialize off
  GET into an admin action) stays with M3.
- **Grid badges are display-only until a user→household membership link
  exists** (M2c follow-up #4, recorded here as standing policy): today only a
  lineage anchor resolves to a household through `getActorFacts`, so every
  non-anchor member's own-line weeks derive to `approval`. Do NOT treat a
  badge as booking authority — M3 booking actions must re-`evaluate` server
  side, and the badge semantics must not be quoted as user-facing entitlements
  until a real membership table backs `householdId`.
- **M3b done** (booking LIFECYCLE — the §14 maze-split half that is NOT
  Temporal): the booking lifecycle machine `src/domain/booking.ts` (pure, facts
  in / state out, zero I/O, every clock instant passed in — mirrors
  `policy.ts`) plus its DB service `src/db/bookings.ts` over the EXISTING
  `week_reservations` table only — NO new tables, NO migrations, NO Temporal.
  The Temporal worker/workflows are **M3c**, a separate brief.
  - **Machine states** (`BookingStatus`): `confirmed | pending_notice |
    awaiting_approval | cancelled | declined | expired | denied`. A booking is
    opened from a policy `evaluate()` decision via `startBooking(decision,
    start)` — `auto→confirmed`, `notice→pending_notice`, `approval→
    awaiting_approval`, `denied→denied` (terminal) — and advanced by
    `apply(state, event, now)` over events `{veto, approve, decline, expire,
    finalize}` with PLAN §3 windows: notice 48 h veto (veto-in-window →
    cancelled, lapse → auto-confirm), approval 7-day (approve → confirmed,
    decline → declined, unanswered lapse → expired, reminder at start + 5 d =
    "T−2 d"). Two documented adjudications over the §5 sketch (sketches may be
    superseded, cf. the policy-signature decision 2026-12-16): the notice veto
    is `cancelled` (not §5's `vetoed`), and `finalize` is window-gated — it
    confirms a `pending_notice` only once the veto window has lapsed and is
    ALWAYS a no-op on `awaiting_approval` (it can never bypass the human gate).
    Every event that does not apply is an identity no-op (returns the SAME
    object) — PLAN §9 signal idempotence, what lets M3c replay/retry safely.
  - **Service contract** (reuses allocations' typed errors + the SQLSTATE
    mapping; adds `BookingConflictError`, `BookingDeniedError`):
    `bookWeek({tenantId, cabinId, weekStart, actorUserId, start?, scope?})`,
    `finalizeBooking({…, start?, scope?})`, `releaseBooking({…, scope?})`. All
    three run under `withTenant`+`drizzleScoped`, RE-`evaluate` policy
    server-side from freshly loaded facts (the M2c-follow-up-#4 rule: a grid
    badge is never booking authority), and take the `scope` test seam like every
    sibling service. `bookWeek`: `denied`→`BookingDeniedError(reason)`;
    `auto`→idempotent conditional owner-set (UPDATE … WHERE owner IS NULL — the
    §9 first-come guard; zero rows→`BookingConflictError`) returning
    `confirmed`; **`notice`/`approval`→NO DB write**, returns the started
    machine state. `finalizeBooking`: idempotent owner-set (already this holder
    → ok; other holder → conflict; unheld → claim) and re-evaluates — only an
    outright `denied` re-evaluation blocks it (the human gate has already been
    cleared in the workflow). `releaseBooking`: clears `owner_user_id` only for
    the holder (rule 3) or a week the actor GOVERNS — its lineage anchor (rule
    4a) or a same-line tenant admin (rule 4b); an unrelated member →
    `BookingDeniedError`. The clear is a conditional UPDATE matching the SNAPSHOT
    holder (`WHERE owner_user_id = <read owner>`) — the same lost-update guard
    `claimOwner` uses, so a governance release that races a fresh claim matches
    zero rows and returns `false` ("released underneath you") instead of clobbering
    the new holder. Return `false` also for an unheld week (no-op); a non-Tuesday
    `weekStart` → `InvalidWeekError`; a week invisible under RLS →
    `BookingConflictError` (fail-closed). **Gotcha (M-3):** an OPEN week (no
    lineage) is holder-ONLY — governance needs a household, so a non-holder (even
    an admin) cannot release another member's open week.
  - **STANDING RULE — pending booking state lives in Temporal (M3c), not the
    DB.** The `week_reservations` table stores only the durable holder
    (`owner_user_id`). A `pending_notice`/`awaiting_approval` booking is DURABLE
    WORKFLOW STATE owned by M3c's `BookingWorkflow` — never a DB column. This is
    why `bookWeek` writes nothing for a pending decision.
  - **Exact surface M3c drives** (do not re-implement these): the machine —
    `startBooking`, `apply`, `nextTimer(state, now)` (the sole timer source:
    notice → the 48 h auto-finalize deadline; approval → the start+5 d reminder,
    then the 7 d deadline, else `null`), `isTerminal`; the DB —
    `bookWeek` (open a booking, then start the workflow from its returned
    state), `finalizeBooking` (commit on confirm), `releaseBooking` (clear the
    holder). M3c wires `apply`+`nextTimer` into signal/timer handlers and calls
    `finalizeBooking` when the machine reaches `confirmed`.
    - **M3c conditions on `finalizeBooking` (review I-2 — binding, verify at M3c
      acceptance):** (a) it is callable ONLY from `BookingWorkflow`'s `confirmed`
      transition — the sole path that may durably set a holder; (b) it must NEVER
      be wired to a user-facing route / server action (users may only reach
      `bookWeek`, whose `auto` path is the sole direct-commit; `notice`/`approval`
      reach the DB only via the workflow calling `finalizeBooking`); (c) M3c
      acceptance MUST prove no end-user path reaches a commit without the machine
      first reaching `confirmed` (the machine's own `apply`→`confirmed` is the
      gate — a `pending_notice`/`awaiting_approval` state must never be a
      callable finalize input from any surface).
  - Integration suite `src/db/bookings.test.ts` (scratch-DB + canonical-roles,
    allocations.test.ts pattern) proves: auto claim sets the owner, a taken week
    → `BookingConflictError`, a pending decision writes ZERO rows — pinned by
    freezing the row's `updated_at` and asserting it is unchanged after the call —
    and returns the started state, finalize idempotence + competing-owner conflict
    + re-evaluated denial, the TWO reachable release permissions (rule 3 holder,
    rule 4a anchor), the optimistic-owner release race (a governance release
    racing a fresh claim returns `false`, the new holder survives), and a
    predicate-free cross-tenant RLS scan over booking writes. Schema limitation
    honored (and recorded, not silently worked around): through `getActorFacts`
    only an anchor resolves to a household, so BOTH the `notice` decision AND the
    rule-4b release arm (a non-anchor same-line admin) are unreachable via the
    service (own-line → `auto`, other → `approval`; no non-holder admin resolves
    to the week's lineage) — both are implemented and proven in the pure machine
    and arrive for real with the user→household link.
  - Known debt (recorded, deliberately NOT touched this round): the `sqlError`
    cause-chain walker is now a THIRD near-identical copy (allocations.ts,
    grid.ts, bookings.ts). A shared helper is a sensible future cleanup but is
    out of scope here (touching the sibling modules' error mapping is riskier
    than the duplication is worth) — batch it with the next change that already
    opens those files.
- **Next: M3c** — the Temporal worker + `BookingWorkflow` driving the M3b machine
  and calling `bookWeek`/`finalizeBooking`/`releaseBooking`. M2c follow-up #3
  (materialize off GET into an admin action) also stays open with M3.
- 352 tests green (`npm run test`), typecheck/lint clean; e2e lane green
  (`npm run test:e2e`, 5 browser cases) as of M3a — M3b added no UI/schema/
  e2e surface, so the browser lane is unaffected and was not re-run here (its
  host-side browser-library + dev-DB-migration prereqs are operator-invoked).
  The 259 in the M2c entry above is that milestone's historical count.
- The two former M1d obligations (composite FKs; provisioning role shape) are
  shipped; ARCHITECTURE now records them as the standing DB contract.

## Standing decisions (do not silently reopen)

1. **Status/consent vocabulary and week model** as in PLAN §3/§5; the
   concurrency guard is `(tenant_id, cabin_id, week_start)` — PLAN §9 already
   reflects this.
2. **Acceptance-style async side effects:** prefer durable-commit + retryable
   effect + visible pending/failed state over strong coupling (matches
   ARCHITECTURE's workflow stance).
3. **Cross-tenant reference integrity is DB-level** (shipped M1d): composite
   FKs on `(tenant_id, ref)` against unique `(tenant_id, id)` keys — keep the
   pattern for every new tenant-referencing table (RLS alone does not stop
   cross-tenant pointers).
4. **Provisioning shape is the `provisionTenant()` pattern** (shipped M1d):
   tenant-root inserts run inside `set_config('app.tenant_id', …)` over the
   owner role, so nothing prod-facing ever depends on superuser bypass. Dev
   superuser convenience must not leak into any prod-facing migration or seed.

## How to work here (contract, condensed from PLAN §14)

- Builders take **one bounded brief at a time**, touch only their owned files,
  and never `git push`. Commits happen only after the controller (or you)
  review the full diff.
- Every push to `origin` is a human tap. CI verdicts are read before merging;
  Dependabot branches are never merged blindly (majors need review).
- No secrets, no real infrastructure paths/addresses, no real names in any
  committed or seeded data — dev credentials are the fixed disposable ones
  only. `.env` is gitignored host config; never commit an address.
- **Dev-host quirk:** this host's Docker daemon cannot see bind-mount sources
  from the repo's namespace — compose uses the image-baked init
  (`compose/Dockerfile.appdb`) for that reason, and DB URLs point at the
  sandbox-reachable bridge via gitignored `compose/.env`. Do not "fix" the
  compose back to a bind mount; it is provably broken here.
- **drizzle-kit silently ignores unknown column-config keys** (e.g.
  `withTimeZone`) and emits wrong DDL — always read the generated `.sql` after
  `npm run db:generate`. The RLS layer is a reviewed appendix to the generated
  migration (drizzle-orm 0.45.x can't express RLS); keep it as its own block
  and re-apply it after any regeneration. Second known bug (M1d): composite
  FKs are emitted BEFORE the `(tenant_id, id)` uniques they reference in the
  same file — ADD CONSTRAINT then fails on a fresh DB; reorder the file
  (uniques first), as the 0001 migration does with its review note.
- **better-auth conventions (M1d):** the core schema lives in our drizzle
  schema + migrations (never better-auth's own migrator). The drizzle adapter
  resolves fields by the schema object's JS property keys — keep them
  camelCase — and looks models up by SINGULAR keys (`user`, `session`, …;
  see `authSchemaMap`). Ids are uuid via `advanced.database.generateId:
  "uuid"`. Invite-only is `emailAndPassword.disableSignUp: true` — but that
  gates ONLY email/password: better-auth social sign-in creates accounts
  implicitly, so no OAuth provider may be mounted without an invite-gated
  flow (M6). Accounts arrive only via `provisionTenant()` / direct identity
  inserts.
- **Test-host SQL facts (M1d):** `GRANT … ON ALL TABLES` is PER-DATABASE —
  role grants in the suites must run over a scratch-DB connection (running
  them on the dev-DB connection silently grants nothing where it matters);
  `DROP ROLE` refuses while ANY grant exists anywhere — clear per-DB grants
  with `DROP OWNED BY` on each database connection + `REVOKE CONNECT` before
  dropping (see `purgeRole()` in identity.test.ts).
- **CI facts (2026-12-15, green):** `quality` runs against a Postgres
  *service* container bootstrapped from `compose/init/001-roles.sql` — tenant
  tests pass in CI; typecheck is `tsc --noEmit --incremental false` (never
  re-enable incremental for the gate: the tsbuildinfo cache hides errors);
  `secret-scan` job needs `pull-requests: write` for PR annotations.
- **E2E lane facts (2026-12-17, green):** browsers install user-level
  (`npm run test:e2e:install` = `--only-shell` headless variant). On this dev
  host Chromium needs system shared libs the container lacks — resolved
  HOST-SIDE by a `.deb` extraction into a scratch library dir under the
  lane's temp root plus `LD_LIBRARY_PATH`/`FONTCONFIG_FILE` at invocation;
  nothing in the repo encodes host paths. Prereqs: `npm run build` (the lane
  serves `next start`)
  and migrations applied to the DEV db (`npm run db:migrate` — the Vitest
  suites only recreate scratch DBs, so the dev DB can still be unmigrated).
  better-auth's sign-in rate limiter (windowed, ~3/10 s) bites a lane that
  signs in once per fixture user — the spec retries sign-in; keep that retry.
  The e2e CI job reaches the service Postgres as host `appdb` (job container),
  not `localhost`.
- Tests are the proof: `npm run typecheck && npm run test` must be green
  before anything is called done; `npm run test` re-applies the *real*
  `compose/init/001-roles.sql` to a scratch DB — keep that single canonical
  bootstrap path.

## Opening prompt that works

> Read `docs/handoff.md`, then PLAN.md §14, then continue the current
> milestone brief. Finish with the standard Report (what changed, commands +
> results, deviations, Lessons candidate) and leave the tree clean; do not
> commit or push.
