# Handoff — working in this repo

> Read this first in any project-scoped session (e.g. from the phone app).
> Companion: `PLAN.md` (product + milestones; §14 = fleet rules),
> `docs/ARCHITECTURE.md` (security model; the former M1d obligations are now
> shipped contract there).

## Where we are (2026-12-23)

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
- **M3c done** (Temporal booking workflows — the M3b maze-split half): the
  Temporal TS SDK pinned EXACT (all five `@temporalio/*` at 1.28.0; four were
  already in `package.json` with carets from the M3b scaffold commit — now
  pinned, `@temporalio/testing` added to devDependencies, lockfile
  consistent). No UI, no migrations, no new tables; `src/domain/*` and the
  M3b DB services were imported only, never touched.
  - **`src/workflows/booking.ts`** — `BookingWorkflow(args: { booking:
    BookingState, week: {tenantId, cabinId, weekStart}, actorUserId })` seeded
    with the state `bookWeek` returned; returns
    `{ state: BookingState, finalized: boolean }`. The contract M4 codes
    against:
    - **Timer source (the rule):** timers come SOLELY from
      `nextTimer(state, now)` — no window length is (or may be) hardcoded in
      the workflow. A fired timer is CLASSIFIED by re-asking the machine: if
      `nextTimer` still has a deadline ahead at the fired instant it was the
      intermediate reminder (the `reminderMarker` activity runs — the explicit
      M4 notification seam, marker-only, no delivery); if it returns `null`
      the window lapsed and the machine's `expire` event decides (notice →
      auto-confirm, approval → expired). The one workflow-clock read is the
      sandbox-patched `Date.now()`, fed only into `nextTimer`.
    - **Signals:** `veto` / `approve` / `decline` / `finalize`, each carrying
      `{ actorUserId, at }` (at = ISO instant). Handlers only QUEUE; the main
      loop drains and applies the pure `apply(state, event, at)` — late,
      duplicate, and out-of-order deliveries are idempotent no-ops by machine
      contract (proven convergent in the suite). A `bookingStatus` query
      exposes the live state while pending.
      **M4 note:** window-gated events are judged against the signal's OWN
      `at`, so the signal-sending surface MUST stamp `at` server-side —
      whoever stamps the clock controls the window.
    - **Commit rule:** the `finalizeBooking` activity runs ONLY on a
      transition to `confirmed` inside the run. A confirmed SEED (bookWeek's
      `auto` inline commit) runs NO activity — no double-commit.
      `cancelled`/`declined`/`expired`/`denied` run no DB activity at all
      (pending state was never in the DB). A commit that the DB refuses
      (conflict/denial) fails the workflow visibly — typed errors are marked
      `nonRetryableErrorTypes`.
  - **`src/activities/booking.ts`** — the ONLY call site of
    `finalizeBooking` outside `src/db/bookings.ts` (and its own suite).
    **Signal authorization lives here, not in the workflow:** before the
    commit the activity re-checks the actor's right to conclude the booking
    via `authorizeBookingFinalization`
    (`src/db/booking-commands.ts` — the one new authorize-shaped, read-only
    function the brief allowed, importing bookings' typed errors +
    policy/grid/client machinery; `src/db/bookings.ts` itself was NOT
    modified), then calls `finalizeBooking`, which re-evaluates again inside
    its transaction (defense-in-depth).
    **Review I-2 binding conditions — how each is enforced + proven:**
    (a) workflow-only call — the sole production caller is the workflow's
    `confirmed`-transition branch; (b) never wired to a user-facing route —
    the acceptance suite's STATIC scan asserts `finalizeBooking` appears in
    import specifiers only in `src/activities/booking.ts` + `bookings.test.ts`
    and that nothing under `src/app/` references it or `@temporalio/*` at all;
    (c) no end-user path reaches a commit without the machine reaching
    `confirmed` — `bookWeek` writes nothing while pending (M3b proof), the
    spy suite proves cancelled/declined/expired flows NEVER invoke the
    activity, and the real-pipeline suite proves the DB stays untouched for
    an expired seed and commits only after a genuine confirm.
  - **`src/temporal/config.ts` / `src/temporal/worker.ts`** — the lazy-zod
    pattern holds: the web build succeeded with zero Temporal env (Temporal
    config reads happen only from the worker entry, which the Next app never
    imports). The worker is a plain tsx entry (`npm run temporal:worker` —
    one new root script, plus `--env-file-if-exists=.env` since tsx is not
    Next). Config note: `TEMPORAL_TASK_QUEUE` is read from `process.env`
    directly (default queue `booking`) because `src/lib/env.ts` was NOT in
    this brief's ownership — fold it into the schema when env.ts next opens.
  - **Tests `src/workflows/booking.test.ts` (11, on `@temporalio/testing`
    time-skipping test server — no external Temporal, no Java, no Docker).**
    Substrate: BOTH, by proof type — in-memory activity SPIES for the
    behavioral matrix (a notice veto/lapse, b approve@+6d/decline/expiry,
    c duplicate+out-of-order convergence + the confirmed-seed guard: call
    counts and "finalize NEVER called" are directly assertable; re-testing
    the DB commit through every timing case would only replay
    `bookings.test.ts`), plus ONE real-pipeline pair against a REAL scratch
    Postgres (bookings.test.ts pattern, scratch DB `weekroost_m3c_test`): an
    approved workflow commits `owner_user_id` through the REAL
    authorize→finalize activities with zero writes pre-confirm, and a
    refused commit FAILS the workflow leaving the existing holder intact.
    Plus the static-import scans above. 363 tests green total.
    **CI/hosting impact:** the first time-skipping suite run DOWNLOADS the
    test-server binary (cached to `$TMPDIR/temporal-test-server-sdk-typescript-*`,
    TTL 1 d) — CI needs egress on first run per cache life. `npm run test`
    otherwise passes in CI's Postgres-service job unchanged (no new services).
  - **Deviation / pre-existing HEAD break (NOT M3c, NOT touchable under this
    brief):** `npm run build` on HEAD fails in Turbopack on
    `src/app/favicon.ico` — the brand round (commit ee3f3c8 "real
    favicon.ico") embedded 8-bit RGB (colorType 2) PNGs; Turbopack's ICO
    decoder requires RGBA, so the build dies with
    "The PNG is not in RGBA format!". `src/app/**` is outside every booking
    brief's ownership; the app graph is identical with/without M3c code —
    the scratch build (tree copied verbatim, only that file dropped) built
    GREEN, proving M3c code builds clean. FIX (controller-side): re-embed
    RGBA PNGs in the ICO (or drop the file) before the next build gate / the
    e2e lane (which needs `next start`). The e2e prereqs (build + dev-DB
    migrations) were therefore NOT re-runnable here; M3c adds no UI surface.
- **M4 done** (notifications — inbox + web push + deliveries/DLQ; PLAN §8's
  PWA scope, §9's double-tap rule extended to delivery):
  - **Delivery domain + schema**: `src/domain/notification.ts` — the delivery
    machine (`pending → delivered | failed → retrying → dead`; backoff retry
    policy; `manualRetry` reopens failed/retrying/dead with a FRESH attempt
    budget — the recorded attempts stand as history; `isTerminal`;
    `deliveryDedupeKey` = `week:event:channel:recipient`). Migration adds
    `notification_deliveries` (UNIQUE `(tenant_id, dedupe_key)` — the
    structural no-double-notify guarantee; CHECK'd kind/channel/state
    vocabularies; composite FKs per standing decision 3; nullable
    `actor_user_id` FK with ON DELETE SET NULL) and `push_subscriptions`
    (unique `(tenant, endpoint)`; retirement flips `valid` — the request role
    has NO DELETE; append-only audit trail). The RLS appendix was re-applied
    after regeneration (the drizzle quirks recorded above).
  - **Service** `src/db/notifications.ts`: dedupe-gated `recordDelivery`;
    `listInbox`/`countUnread`/`markRead`/`markAllRead` (recipient+channel-
    pinned WHERE — forged ids flip zero rows); `listTenantDeliveries`/
    `getDelivery` (the DLQ reads); `upsertPushSubscription`/
    `setSubscriptionValid`/`retirePushSubscriptionByEndpoint` (membership-
    checked, recipient-pinned); `persistDeliveryState` (machine-produced
    states only — the service never computes transitions). All take the
    `scope` test seam like every sibling service.
  - **Dispatch** `src/notifications/dispatch.ts`: `dispatchNotification` fans
    one event out per channel AVAILABILITY — in_app delivers immediately;
    web_push creates NO row when VAPID is absent or the recipient has no valid
    endpoint (DLQ-noise avoidance); email is reserved vocabulary (no sender
    ships in M4 → no row until one does). It NEVER throws: per-channel
    problems land in the summary AND as delivery-row state, so the notify
    activity cannot fail the booking workflow. The wire transport is
    self-contained (aes128gcm + RFC 8291 key derivation — fixed pre-
    continuation per RFC 8291 §3.4; round-trip + structural proofs stand in
    for live vectors because this host has no egress to a push service, so
    **interop against a real push service is a pending human check**).
  - **Seam swap**: `src/activities/notify.ts` replaces the `reminderMarker`
    body — the workflow file changed ONLY at its call site (the marker's
    signature kept, machine-purity intact), and the worker registers
    `{ ...bookingActivities, ...notifyActivities }` (worker.ts sits outside
    the strict ownership list — minimal merge, flagged in its commit).
  - **UI surfaces**: `/t/[tenantId]/inbox` (per-user list + unread badge +
    mark-read receipts; Cache Components pattern; the actions authorize INSIDE
    themselves — a server action is a reachable endpoint), `/t/[tenantId]/dlq`
    (admin-only at BOTH seams via `authorizeAdmin`; lists
    failed/retrying/dead; the retry button renders exactly where the machine's
    `manualRetry` would honor it and posts the real action →
    `redeliverDelivery` reopens IN PLACE — the dedupe key keeps a double tap
    from minting a second row), `/api/push/subscribe` POST (flag-gated, 503
    `push-not-configured`) / DELETE (deliberately NOT gated — retiring an
    endpoint needs no keys and users must always be able to clean up
    endpoints their browser kept across deploys), `public/sw.js` +
    `public/manifest.webmanifest` + page-level metadata wiring, and the
    flag-gated `PushSubscribe` widget (never touches service workers without
    the public key). Body validation lives in `src/lib/push-subscription.ts`
    (node-lane tested; the route glue itself stays on the recorded web-surface
    deviation class).
  - **Approver identity (M3c carry-forward — DECIDED: durable)**: the actor IS
    stored on the delivery row (`actor_user_id`; dispatch accepts
    `actorUserId`, null for system-caused events). Who approved/vetoed now
    survives beyond Temporal history wherever a notification row records the
    cause. Recorded here per the brief's Phase-3 requirement.
  - **Guard stayed INLINE** in `booking.test.ts` (rules A/B/C + the fixture-
    tree bypass proofs). The predecessor never created `src/lib/guard/` or
    `docs/m4-phase0.md` — noted here, NOT fabricated. All Phase-0 test gaps
    landed (notice-seed past-deadline commit path; approval seeded inside
    `[reminder, deadline)` → no spurious reminder; non-retryable verdict fails
    without exhausting the budget; forced mid-run replay; loop guard asserts
    `isTerminal(after)`).
  - **Confirmation-kind notifications DEFERRED** (ownership stop):
    `finalizeBookingActivity` / `src/db/bookings.ts` were NOT touched. The
    `booking_confirmed`/`cancelled`/`declined`/`expired` copy templates exist
    in `composeNotification`, but their producers arrive with whichever
    milestone opens those transitions for user reachability. Recorded, not
    silently skipped.
  - **Browser spec committed** (`e2e/m4-notifications.spec.ts`, PLAN §14):
    the proof split is documented in its header — the time-skipped TIMER chain
    lives in the Temporal suite (spies + real-pipeline pair); the lane proves
    the HTTP/session/RLS/render half (inbox reminder + read receipt, recipient
    filtering over HTTP, DLQ forced failure + retry-reopen verified
    server-side, dedupe structural + behavioral proofs, anonymous/member
    fail-closed leak checks). Lane ran **11/11 green**. The host-side Chromium
    library overlay + scratch fontconfig are env-side only — nothing
    repo-owned encodes them; the rebuild recipe lives in
    `.opencode/env-notes.md`.
  - Two test repairs outside the strict ownership list were needed and are
    flagged in their own commits (allocations savepoint-race determinism;
    workflow signal-idempotence burst ordering) — both root-caused from the
    observed failures, proofs preserved.
  - **Build gate GREEN** with zero Temporal/push env — and the favicon defect
    recorded in the M3c entry is FIXED (the step-0 snapshot's RGBA re-embed
    validates; `npm run build` passes end to end).
- **M5a done** (member dashboard — the M5 maze-split half this brief owned;
  `AnnualDraft` remains a separate controller-designed milestone):
  - **Phase 0 (the index M4 assigned):** `src/components/tenant-nav.tsx` —
    member-visible nav (Dashboard / Week grid / Inbox) with the DLQ entry
    gated on the resolved role, mirroring `authorizeAdmin` at DISPLAY layer
    only (the route stays the boundary; the M4 spec's member-403 proof stands).
    Wired into the inbox page AFTER its authorize step (fail-closed visitors
    see no nav AND no data), replacing its "link-free shell" note. Node-lane
    unit tests; static-scan suite re-run clean.
  - **Phase 1 (queries):** `src/db/dashboard.ts` — three plain reads over the
    EXISTING tables, **no migrations** (the stop condition never triggered).
    All through `withTenant`+`drizzleScoped` (request role), `scope` seam,
    injected-clock seam where a comparison touches "now":
    `listMyWeeks` (the household's `week_reservations` rows — holder state,
    cabin, consent mode, upcoming flag; household resolution REUSES
    `getActorFacts`, so the anchor-only lineage limitation surfaces honestly
    as an empty list for non-anchor members — never widened to tenant weeks);
    `listApprovalQueue` (derived from the M4 NOTIFICATION seam — pending state
    lives in `BookingWorkflow` per the standing rule, so the delivery rows are
    the only DB-durable trace of an open request: recipient-pinned
    approval/reminder reads → payloadRef resolved to the week under RLS →
    viewer shown a request only as the OWNING LINEAGE'S ANCHOR (policy rule 5:
    nobody else answers another line, admins included) → unresolved ⇔ no
    durable holder yet; malformed/cross-tenant refs drop fail-closed; read
    receipts do NOT clear a request); `listUpcomingBookings` (tenant-wide
    CONFIRMED view: holder-set rows, week_start >= current Tuesday,
    soonest-first, limited — breadth exactly authorizeTenant+RLS).
  - **Recorded limitations (not patched around):** declined/expired requests
    leave no DB trace until their terminal-kind producers ship (M4's recorded
    deferral — they stay listed meanwhile); consent-window deadlines are
    workflow state and stay out of My weeks (they arrive with the signal
    routes); the anchor-only household link keeps non-anchor members' My weeks
    empty until the user→household table lands.
  - **Phase 2 (UI):** `src/app/t/[tenantId]/page.tsx` — the natural tenant
    landing (no page existed there; extended, not forked), Cache Components
    pattern copied from the inbox route: static shell + request-time stream,
    `authorizeTenant()` fail-closed at both seams, three concurrent reads,
    **read-only** (every control is a LINK to grid/inbox; no GET mutation;
    booking mutations stay on the M3c client contract). `src/components/
    dashboard.tsx` — three panels in the inbox/dlq component language with an
    HONEST EMPTY STATE each (node-lane tested: mappers, chips, deadline-clause
    omission, all three empty states, no admin surface on a member page).
  - **Phase 3 (verification):** `e2e/m5-dashboard.spec.ts` — six cases (household
    scoping over HTTP incl. cross-line + cross-tenant leak checks; lineage-less
    member empty states; approval panel for the RIGHT approver only — fan-out
    recipients who are not approvers see nothing; anonymous fail-closed page;
    foreign-tenant leak check + upcoming empty state; nav gating). Fixture
    weeks straddle the RUN DAY (panels compare against the server's real clock).
    Full browser lane **17/17 green**; Vitest **482 passing (20 files)**;
    typecheck/lint/build clean with zero Temporal/push env. Two seed bugs
    root-caused en route (Postgres double-quote identifiers; dedupe keys must
    be whole bound strings — see lessons.md).
  - **Next:** the approval ANSWER flow (signal routes per the M3c client
    contract — `bookWeek`, `startWorkflow(...)` on pending seeds, signals with
    server-stamped `{actorUserId, at}`, the `bookingStatus` query) consumes
    `listApprovalQueue`'s week refs; `releaseBooking` stays the governance
    release. M2c follow-up #3 (materialize off GET into an admin action) stays
    open.
- **M5b-1 done** (AnnualDraft DATA PLANE — migration 0003, controller `692d187`;
  builder: q4 `ses_d748661c`, A row; controller-decided architecture in the
  brief, builder implemented it, per PLAN §14):
  - `src/domain/annualDraft.ts` — pure machine (booking.ts pattern):
    `priorityOrder(households, seasonYear)` = canonical id order rotated by
    `(i + seasonYear) % count`; sequential turns per household
    (`pending → submitted | expired`); a submitted pick is a claim later
    turns AND fallbacks must see; fallback = last season's weeks minus
    accumulated claims, computed at expiry in priority order;
    `publishPlan(state)` only when every session resolved, collision-free by
    construction. Rejections return the same state reference (replay-
    convergent).
  - `src/db/annualDrafts.ts` + migration `0003_shiny_wallow`
    (`annual_drafts`, `annual_draft_picks`; FORCE'd RLS, composite
    `(tenant_id,…)` FKs, DELETE revoked on receipts, Tuesday/status/season
    CHECKs, UNIQUE (tenant,season_year) + (draft,household,week_start)).
    `startDraft` idempotent; `publishDraft` ONE transaction re-checking
    every plan week and allocating through `allocateWeeks` — explicitly NO
    second insert path (its clash-guard is the race arbiter); replay of a
    landed publish is a clean no-op. All access via `withTenant` +
    `drizzleScoped`.
  - **Incident note (2026-12-18, controller):** after acceptance, the first
    controller commit+merge (`4130084`) VANISHED from this checkout — branch
    rewound to base with the files left uncommitted, its reflog entries
    gone, the object pruned; no script in the host `scripts/` directory performs
    such a
    rollback. The remote never received it, so nothing leaked. Recovery was
    a clean re-commit (`692d187`) verified via the independent read-only
    channel before push. Mitigation now in force: after a builder goes idle,
    commit → verify from a second channel → push immediately, and never
    trust "Already on/Updated" lines alone. If this recurs, suspect a
    concurrent actor in this checkout and freeze it for forensics.
  - **Next (M5b-2):** the `AnnualDraft` Temporal workflow (per-session
    deadlines driving `apply(expireSession)`, notification fan-out per turn,
    `publishDraft` as the closing activity, operator-trigger route), admin
    draft UI + browser spec. Baselines: Vitest **555 (22 files)**; browser
    specs 17. q4 hit the §8 writer bar (5 A rows) and is now
    builder-of-course for bounded slices; the workflow's replay-safety core
    stays controller-reviewed line-by-line.

- **M5b-2 done** (AnnualDraft WORKFLOW + WEB SEAM + BROWSER LANE — built by
  the q4 fleet lane on `fleet-m5b2-draft-workflow` in three phases
  (`4f7b525` workflow+activities, `39c6537` web seam + routes, `e9be119`
  browser specs + two honesty fixes); controller acceptance 2026-12-19):
  - `src/workflows/annualDraft.ts` — per-session deadline runs
    `Promise.race([timer, condition(queue-drained)])`; the race is the ONLY
    drain (timer branch settles the queue before expiring, so a signal that
    lands the same instant is honestly consumed); `recordPick` is awaited
    BEFORE the resolution becomes query-visible (a status view never
    outruns its receipts); publish is the closing all-or-NOTHING activity —
    its failure stays OPEN and FAILED, and the activity error propagates
    RAW because re-wrapping reclassifies it as a retryable workflow-task
    error (endless replay loop, observed empirically — same shape as
    `finalizeBooking`).
  - `src/lib/draft.ts` is the only Temporal-SDK import outside
    `src/temporal/worker.ts` and tests (verified repo-wide); the admin
    trigger route gates `authorizeAdmin()` before both the start action and
    the page render; the member board at `/t/[tenantId]/draft` renders the
    receipts projection with an explicit unavailability note when no run is
    live. Draft notifications ride M4's booking kinds as a documented
    interim — verified they cannot enter the approval panel, which keys on
    `approval_requested|reminder` only.
  - **Controller acceptance evidence:** replay-safety read line-by-line
    (workflow-sandbox `Date.now` only at patched-clock points; pure
    `Date.parse` arithmetic elsewhere); Vitest **578 (25 files)** and
    `next build` with ZERO Temporal env both reproduced independently; full
    Playwright lane **23/23** (week-grid 5, M4 6, M5a 6, M5b-2 6) — the
    browser lane now runs in the controller's container too via a
    user-space Debian library bootstrap (no root; env notes are outside
    this repo).
  - Rulings: "Annual draft" nav entry is `adminOnly`, mirroring the trigger
    gate — members reach the board by URL; **M5c follow-up:** split the
    member-visible BOARD entry from the admin TRIGGER entry.
  - Push note (human-side): an operator mis-tap pushed the fleet branch
    before acceptance finished. Public-safe scan on the full branch diff:
    zero hits; `main` was untouched; the branch is kept as the merge
    source.
  - **Next (M5c candidates):** board-vs-trigger nav split; dedicated
    draft notification kinds once draft states get user-visible terminals;
    M2c follow-up #3 (materialize off GET) still open.

- **M5c done** (adjudicated cleanups — q4 lane, `fleet-m5c-cleanups`:
  `5eba549` nav split, `fe85e05` materialize off GET, `f167a1f` controller
  doc-sweep):
  - Nav now carries a member-visible **Draft board** (`/draft`) and a separate
    admin-only **Annual draft** trigger (`/draft/admin`) — the M5b-2 follow-up
    ruling executed; route gates unchanged, display layer mirrors them.
  - **M2c follow-up #3 closed**: the week-grid GET is strictly read-only;
    `materializeSeason` lives in an `authorizeAdmin` server action
    (`week-grid/actions.ts`) — refs-only form, server-side cabin resolution,
    honest redirect notices, idempotent by the ON CONFLICT gap-fill. The e2e
    seed now materializes what the specs assert (same conflict semantics as
    the action), and two new browser proofs cover admin-only rendering and a
    mutation-proven delete→POST→restore round-trip.
  - Controller acceptance (2026-12-19): full diff reviewed (authz before any
    write; seed verified against `materializeSeason`'s insert shape);
    **578/578 vitest, zero-env build, Playwright 25/25** reproduced in the
    controller lane; public-safe scan ZERO hits.
  - **Next:** M6 (email + DKIM, deploy + tunnel + hardening, demo seed,
    watchdog — operator decisions pending on email provider/domain and deploy
    target) then M7 (README/screenshots/polish). Remaining recorded follow-up:
    dedicated draft notification kinds once draft states reach user-visible
    terminals. Baselines: Vitest **578 (25 files)**; browser specs **25**.

- **M5c-2 done** (dedicated draft notification kinds — q4 lane,
  `fleet-m5c2-draft-kinds` @ `46e7a5e`):
  - The four AnnualDraft events now have their own kinds
    (`draft_turn_open`/`draft_picked`/`draft_expired`/`draft_rejected`);
    the M5b-2 interim (drafts riding booking kinds via `draftKindFor`) is
    closed — the mapping is now one-to-one and documented in place.
  - Schema CHECK widened by migration `0004_aromatic_lionheart` (CHECK
    drop/recreate only); applied to the canonical dev store at acceptance.
    Inbox chips: "Draft turn open / Pick recorded / Turn expired / Pick
    rejected". `composeNotification` gained four explicit fallback arms
    (controller-authored copy, no `default:` — the exhaustiveness guard
    stays); the draft path's explicit title/body overrides them.
  - Process first: the builder STOPPED AND REPORTED at a cross-ownership
    typecheck collision instead of forking — adjudicated by the controller
    (ruling → resume → finish, zero further questions).
  - Controller acceptance (2026-12-19): full diff reviewed; **583/583
    vitest (25 files), zero-env build, Playwright 25/25** reproduced;
    public-safe scan ZERO hits. Note: the vitest suite shares one scratch
    DB + temporal test-server — CONCURRENT runs cascade into file-level
    DB failures (observed); acceptance runs are sequential-only. Baselines:
    Vitest **583 (25 files)**; browser specs **25**.
    (Resolved 2026-12-23: the residual rotating single-file failure was
    `recreateScratch`'s cluster-wide role bootstrap racing across vitest's
    parallel FILES — fixed with an advisory lock; see commit `890684a`.)

- **M7 done** (README showcase — q4 lane, `fleet-m7-readme` @ `a84144a`):
  - Three 1440×900 captures ship in `docs/screenshots/` (`dashboard`,
    `draftboard`, `inbox`), each produced by `e2e/screenshots.spec.ts`
    behind `CAPTURE_SCREENSHOTS=1` — the default `npm run test:e2e` lane
    ignores that spec entirely (`testIgnore`) and still writes nothing.
  - Every capture asserts its sibling spec's state first, then shoots
    (assert-then-shoot); ≤250 KB is a spec assertion, not a manual check.
  - README: shields.io CI/license/last-commit line, "See it" tour with
    captions, status raised from "M0 under construction" to "core product
    complete through M5c-2", demo line now names the milestone-M6 host
    (plain text — no dead link before the deploy).
  - Controller acceptance (2026-12-23): full diff reviewed, images viewed
    (all fictional, zero UUIDs visible); **583/583 vitest + 25/25
    Playwright** reproduced; public-safe scan **ZERO HITS** over 75
    commits. Controller fixup: `weekgrid.png` → `draftboard.png` (name
    matched the nav label, not the captured page).
  - Lane repair: the 2026-12-21 jail restart wiped the user-space chromium
    libs the e2e lane needs — rebuilt with the committed
    `scripts/deb-userland-libs.py` into the verify wrapper's pinned path
    (script already committed; wrapper reads that path). Same wipe family
    as the temporal test-server cache dir.

- **M6a + M6a-2 done** (hosted demo + human sign-in, 2026-12-23 — controller
  lane, no builder commits):
  - **Live:** the public demo runs at `https://weekroost.kyllofamily.com`
    behind the reverse proxy with a nightly-reset fictional tenant
    (`src/db/seedDemo.ts` — refuses to run without `WEEKROOST_DEMO_OK=1`
    and if the tenant exists; shared login `demo@weekroost.local` /
    `weekroost-demo`, published on purpose). Signup stays closed.
  - **M6a-1** (prod image, `fleet-m6a1-prod-image` + controller fixups):
    standalone-output Dockerfile; glibc runtime base (the Temporal
    core-bridge ships glibc-only prebuilds — musl breaks the WORKER);
    `ENV HOSTNAME=0.0.0.0` pin (Next 16 standalone binds `$HOSTNAME`,
    which Docker sets to the container id — silent bind trap, smoke-
    verified); `GET /api/health` (503 with DB unreachable, 200 healthy);
    `src/db/fixture-seed.ts` extracted so e2e + demo seeding share one
    fixture source.
  - **M6a-2** (human demo — `fleet-m6a2-human-demo` + `fleet-m6a2b-edge-ttl`):
    landing replaces the create-next-app placeholder with a real sign-in
    form (plain fetch → better-auth; `?next=` only for `/t/` paths — no
    open redirect); Sign-out in `TenantNav`; every fail-closed authz
    branch links back to `/`. Edge TTL: `headers()` in `next.config.ts`
    caps `/` at `s-maxage=3600` (`revalidate` is a build error under
    `cacheComponents`; without this a CDN caches the landing for a YEAR).
    `e2e/m6a2-login.spec.ts` proves form sign-in → dashboard → sign-out
    in a real browser.
  - **M6 status:** M6b (email) remains OPEN — invite-only so no email
    path ships to the demo; provider decision pending.
  - Controller acceptance: 586/586 vitest (26 files) + 27/27 Playwright
    reproduced per merge; public-safe scan ZERO HITS; demo login verified
    against the live deployment through the CDN edge.
  - Dependabot: better-auth 1.7.31, eslint-config-next 16.5.3,
    upload-artifact v7 all verified green and merged (2026-12-23).
    Baselines: Vitest **586 (26 files)**; browser specs **27**.

### Web push dev setup (VAPID) — optional flag

Push runs ONLY with keys configured; everything degrades honestly without them
(build green, widget shows its disabled note, subscribe endpoints answer 503,
web_push deliveries simply are not created). Generate a disposable pair — no
secret is ever committed, `.env` is gitignored host config:

```sh
node -e 'const c=require("crypto");const{privateKey,publicKey}=c.generateKeyPairSync("ec",{namedCurve:"prime256v1"});console.log("NEXT_PUBLIC_VAPID_PUBLIC_KEY="+publicKey.export({type:"spki",format:"der"}).subarray(-65).toString("base64url"));console.log("VAPID_PRIVATE_KEY="+JSON.stringify(privateKey.export({format:"jwk"})))'
```

Paste both lines into `.env` (repo root). The formats match the transport
exactly: `NEXT_PUBLIC_VAPID_PUBLIC_KEY` is the base64url uncompressed P-256
point (the last 65 bytes of SPKI — the same extraction `src/notifications/
push.ts` performs internally); `VAPID_PRIVATE_KEY` is a JWK object string
(`crypto.createPrivateKey` accepts it directly — one line, no newline
escaping). Rebuild/restart after changing the PUBLIC key (client widgets inline
it at BUILD time); the private key is read lazily at send time. Verify: the
inbox widget offers "Turn on"; registering stores an endpoint row; a fired
reminder fans out a web_push delivery for subscribed members. Interop against
a REAL push service remains a pending human check (this dev host has no egress
to one).

- **Next: M5** — member dashboard (my weeks / awaiting my approval / upcoming)
  + `AnnualDraft` workflow. Reuse notes: the notification seam is ready for
  every terminal kind (templates composed; producers land where those states
  become user-reachable); M3c's client contract stands for the signal routes
  (call `bookWeek`, `startWorkflow(...)` on a pending seed, SIGNAL with
  `{actorUserId, at}` server-stamped + the `bookingStatus` query;
  `releaseBooking` stays the governance release). User-facing routes must NEVER
  reach `finalizeBooking` — the static scan in `booking.test.ts` fails the
  suite if that ever changes. Inbox/DLQ navigation links belong to whichever
  milestone owns the tenant-page index. M2c follow-up #3 (materialize off GET
  into an admin action) stays open.
- 583 Vitest tests green (25 files) + 25 browser specs; typecheck/lint/build
  clean (M5b-2 counts; the 259/352/363/453/555 figures in earlier entries are
  those milestones' historical counts).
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

## M3c review (controller + q4 independent lane, 2026-12-18) — APPROVE

Independent q4 review (`local-model fleet lane`) verified all three binding
conditions (a/b/c), the timer-source rule, retry convergence, the expire/null
loop, boundary classification (strict `<` parity between `apply`/`nextTimer`),
and that `bookings.ts` carries no diff. No blocking findings. Carried forward
into M4 (binding where marked):

- **[BINDING before any signal route is wired] harden the static scan** —
  today's guard is a token tripwire: namespace imports
  (`import * as svc from "../db/bookings"`), `import(...)`, or re-export
  wrappers outside `src/app` bypass it; `listTsFiles` misses `.js/.mjs`;
  `"use server"` modules may live outside `src/app`. Extend to specifier-based
  detection of `*/bookings` targets outside worker+tests, or add a minimal
  import-graph reachability check from app entries (incl. `"use server"`
  modules anywhere in `src`).
- **Workflow-start atomicity:** `bookWeek` → `startWorkflow` is not atomic; a
  crash between them loses only pending intent (nothing written). M4 must
  treat workflow-start failure as booking failure, never success.
- **Approver identity:** signal actors are discarded except `at`; who
  approved/vetoed lives only in Temporal history. M4 decides whether the
  durable record needs the actor.
- Cheap test gaps to fold in: notice-seed past-deadline commit path;
  approval seeded inside `[reminder, deadline)` (no spurious reminder);
  retry-attempt assertion for non-retryable verdicts; one forced-replay
  (restart-mid-run) test; loop guard should assert `isTerminal(after)` not
  just identity change.
- Deferred debt (recorded): `booking-commands.ts` duplicates `loadWeek`/
  actor-facts (ownership rule); fold with the `sqlError` family when
  `bookings.ts` next opens.

## Self-observation (where a "Lessons candidate" goes)

Two sinks, checked at the END of every milestone round:

1. **Repo-lessons** — anything future builders of THIS repo would thank you
   for (tool traps, contract ambiguities, test-harness quirks): append 1–3
   bullets to `docs/lessons.md` (create if absent; keep it homelab-neutral —
   no host paths, no infra details). This file is tracked and commits with the
   milestone you're on.
2. **Env notes** — observations about your sandbox and the fleet tooling
   around you (runner container, DB sidecar, brief friction, permission
   prompts that felt wrong, "I wish the harness did X"): append dated bullets
   to `.opencode/env-notes.md` (gitignored; untracked is the point). The
   controller reads that file after each round and owns acting on it — you
   propose, never self-configure. Do not edit anything under `.opencode/`
   other than appending notes there; config, plugins and skills are
   policy-denied by design and are the controller's + operator's lane.
