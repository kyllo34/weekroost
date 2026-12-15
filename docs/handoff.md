# Handoff — working in this repo

> Read this first in any project-scoped session (e.g. from the phone app).
> Companion: `PLAN.md` (product + milestones; §14 = fleet rules),
> `docs/ARCHITECTURE.md` (security model, incl. the two M1d obligations below).

## Where we are (2026-12-15)

- **M0–M1c done**: scaffold, dev compose stack, two-role database
  (`weekroost` owner / `weekroost_app` request role), core schema, `withTenant`
  scoping, FORCE'd row-level security with 12 passing cross-tenant denial
  tests (`npm run test`).
- Milestones M1d→M7 live in `PLAN.md`. **Next: M1d** — better-auth identity,
  the `authorize()` chokepoint, and the two DB obligations below.

## Standing decisions (do not silently reopen)

1. **Status/consent vocabulary and week model** as in PLAN §3/§5; the
   concurrency guard is `(tenant_id, cabin_id, week_start)` — PLAN §9 already
   reflects this.
2. **Acceptance-style async side effects:** prefer durable-commit + retryable
   effect + visible pending/failed state over strong coupling (matches
   ARCHITECTURE's workflow stance).
3. **M1d must-do A:** composite FKs on `(tenant_id, ref)` closing the
   cross-tenant reference hole (ARCHITECTURE, "Cross-tenant reference
   integrity"). RLS alone does not stop it.
4. **M1d must-do B:** specify the non-superuser owner role shape — production
   provisioning sets `app.tenant_id` around tenant-root inserts (ARCHITECTURE,
   "Provisioning role shape"). Dev superuser convenience must not leak into
   any prod-facing migration or seed.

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
  and re-apply it after any regeneration.
- **CI facts (2026-12-15, green):** `quality` runs against a Postgres
  *service* container bootstrapped from `compose/init/001-roles.sql` — tenant
  tests pass in CI; typecheck is `tsc --noEmit --incremental false` (never
  re-enable incremental for the gate: the tsbuildinfo cache hides errors);
  `secret-scan` job needs `pull-requests: write` for PR annotations.
- Tests are the proof: `npm run typecheck && npm run test` must be green
  before anything is called done; `npm run test` re-applies the *real*
  `compose/init/001-roles.sql` to a scratch DB — keep that single canonical
  bootstrap path.

## Opening prompt that works

> Read `docs/handoff.md`, then PLAN.md §14, then continue the current
> milestone brief. Finish with the standard Report (what changed, commands +
> results, deviations, Lessons candidate) and leave the tree clean; do not
> commit or push.
