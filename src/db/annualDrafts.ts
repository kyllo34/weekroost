import { and, asc, eq, inArray, sql } from "drizzle-orm";

import {
  allocateWeeks,
  AllocationConflictError,
  CrossTenantRefError,
  InvalidWeekError,
} from "./allocations";
import type { ConsentMode } from "../domain/policy";
import type { PickSource } from "../domain/annualDraft";
import { isTuesdayStart } from "../domain/weeks";
import {
  drizzleScoped,
  withTenant,
  type TenantClient,
  type TenantScope,
} from "./client";
import { getCabin } from "./grid";
import {
  annualDraftPicks,
  annualDrafts,
  households,
  weekReservations,
} from "./schema";

/**
 * The annual-draft data plane (M5b-1, PLAN §6): the durable receipts behind
 * the pure machine in `src/domain/annualDraft.ts`. NO Temporal here — the
 * M5b-2 workflow drives these functions through its activities; the DB rows
 * are what survives a replay. Structure follows the sibling services: every
 * read/write runs through the RLS-bound request role via `withTenant` +
 * `drizzleScoped`, the `scope` field is the repo's test seam, constraint
 * errors map to typed errors by cause-chain walk, and the publish path REUSES
 * `allocateWeeks` — never a second insert path around its race guards.
 *
 * The five entry points:
 *
 *  - `startDraft`       — idempotent open of (tenant, season_year): an existing
 *                         row is RETURNED, never an error (UNIQUE-backed).
 *  - `recordPick`       — persist one household's submitted weeks (source
 *                         `picked`); the draft must be `collecting`.
 *  - `recordFallbacks`  — bulk-persist expired sessions' fallback weeks
 *                         (source `fallback`); same gate.
 *  - `publishDraft`     — ALL-OR-NOTHING close-out: re-check every plan week,
 *                         allocate through `allocateWeeks`, flip the draft to
 *                         `closed` in ONE transaction.
 *  - `loadRoster`       — households + their last-season weeks + the cabin:
 *                         the future workflow's first activity.
 *
 * ── The publish re-check adjudication (brief stop condition) ────────────────
 *
 * The brief asks publish to verify "every plan week is unheld-or-this-draft's"
 * and STOP if `allocateWeeks` cannot express it. It CAN, and the reasoning is:
 *
 *  1. While a draft is `collecting`, NOTHING in this module has written
 *     `week_reservations` — picks live in `annual_draft_picks` until publish.
 *     A failed publish rolls its whole transaction back (all-or-nothing), so
 *     no trace of a failed attempt survives either.
 *  2. Therefore, during `collecting`, ANY pre-existing `week_reservations` row
 *     on a plan week was placed by someone OTHER than this draft (a booking,
 *     a direct allocation, a materialization) — which is exactly the "claimed
 *     by someone else" failure the brief specifies. `allocateWeeks`' clash
 *     query detects precisely that set, and its savepoint + 23505 branch turns
 *     a claim that lands BETWEEN the re-check and the insert into the same
 *     typed `AllocationConflictError` (the transaction aborts; the draft stays
 *     `collecting`).
 *  3. The "this draft's" side of the disjunction reduces to the STATUS GATE:
 *     a publish that already landed flipped the row to `closed`, so a replay
 *     short-circuits to `already_published` before touching reservations. (Row-
 *     level draft provenance would need a draft reference on week_reservations
 *     — a schema change outside this brief's ownership, and unnecessary for
 *     the stated acceptance criteria.)
 *
 * `publishDraft` therefore batches the re-check once across all plan weeks
 * (exact full payload) BEFORE delegating each household's insert to
 * `allocateWeeks`, whose own guards remain the race arbiter.
 */

/** Constraint names from migration 0003, for the SQLSTATE mapping (same
 *  cause-chain-walk shape as the sibling services). */
const PICK_DRAFT_FK = "annual_draft_picks_tenant_draft_fk";
const PICK_HOUSEHOLD_FK = "annual_draft_picks_tenant_household_fk";
const SQLSTATE_UNIQUE = "23505";
const SQLSTATE_FK = "23503";

/** The draft lifecycle vocabulary (mirrors the schema CHECK). */
export type AnnualDraftStatus = "collecting" | "closed";

/** The draft header as this service projects it (instants as ISO strings). */
export interface AnnualDraftRow {
  id: string;
  tenantId: string;
  seasonYear: number;
  status: AnnualDraftStatus;
  sessionDeadline: string;
  startedBy: string | null;
  closedAt: string | null;
}

/** No draft row exists under this tenant's scope (missing, or another
 *  tenant's — RLS hides it; fail closed as "not found"). */
export class DraftNotFoundError extends Error {
  constructor(message = "No annual draft found for this tenant.") {
    super(message);
    this.name = "DraftNotFoundError";
  }
}

/** The draft exists but is not accepting receipts (already published). */
export class DraftNotCollectingError extends Error {
  constructor(message = "The annual draft is closed; it is not collecting.") {
    super(message);
    this.name = "DraftNotCollectingError";
  }
}

/** A pick for a week this draft already recorded for that household (the
 *  UNIQUE (tenant, draft, household, week_start) guard; `weekStarts` names
 *  the clashes). */
export class DuplicatePickError extends Error {
  constructor(readonly weekStarts: string[]) {
    super(`Draft picks already recorded for weeks: ${weekStarts.join(", ")}`);
    this.name = "DuplicatePickError";
  }
}

/** The recorded receipts contradict the machine's guarantees (e.g. one
 *  household carrying BOTH `picked` and `fallback` rows) — refuse to publish
 *  a corrupt receipt rather than guess at the truth. */
export class InvalidDraftStateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidDraftStateError";
  }
}

/** Publish needs a cabin to allocate onto (`week_reservations.cabin_id` is
 *  NOT NULL) and the tenant has none. */
export class NoCabinError extends Error {
  constructor(message = "The tenant has no cabin to publish onto.") {
    super(message);
    this.name = "NoCabinError";
  }
}

/** The scope seam, shared by every entry point (see file header). */
interface ScopeInput {
  scope?: Pick<TenantScope, "withTenant">;
}

/**
 * Pull the SQLSTATE + constraint name off a driver error — the same cause-chain
 * walk allocations.ts / grid.ts / bookings.ts use (drizzle wraps driver errors,
 * so the PostgresError fields may live on `cause`). Known debt: the fourth
 * near-identical copy; folding them is queued with the next change that opens
 * those files (handoff, M3b entry).
 */
function sqlError(
  e: unknown,
): { code: string; constraint: string } | null {
  for (
    let cur: unknown = e, depth = 0;
    depth < 5 && cur && typeof cur === "object";
    depth += 1, cur = (cur as { cause?: unknown }).cause
  ) {
    const o = cur as {
      code?: unknown;
      constraint_name?: unknown;
      constraint?: unknown;
    };
    if (typeof o.code === "string" && /^[0-9A-Z]{5}$/.test(o.code)) {
      return {
        code: o.code,
        constraint:
          typeof o.constraint_name === "string"
            ? o.constraint_name
            : typeof o.constraint === "string"
              ? o.constraint
              : "",
      };
    }
  }
  return null;
}

/** Parse an ISO instant or throw at the boundary (the booking machine's
 *  convention — garbage clocks never reach the state). */
function requireIso(label: string, value: string): void {
  if (Number.isNaN(Date.parse(value))) {
    throw new Error(
      `annualDrafts: ${label} must be a parseable ISO 8601 timestamp, got ${JSON.stringify(value)}`,
    );
  }
}

/** Project a draft row (timestamps → ISO strings; text status narrowed by the
 *  schema CHECK). */
function projectDraft(row: {
  id: string;
  tenantId: string;
  seasonYear: number;
  status: string;
  sessionDeadline: Date;
  startedBy: string | null;
  closedAt: Date | null;
}): AnnualDraftRow {
  return {
    id: row.id,
    tenantId: row.tenantId,
    seasonYear: row.seasonYear,
    // The column is text; the schema CHECK restricts it to the two states.
    status: row.status as AnnualDraftStatus,
    sessionDeadline: row.sessionDeadline.toISOString(),
    startedBy: row.startedBy,
    closedAt: row.closedAt === null ? null : row.closedAt.toISOString(),
  };
}

/** Read the draft row under the caller's RLS-scoped transaction, or null. */
async function loadDraft(
  tx: TenantClient,
  tenantId: string,
  draftId: string,
): Promise<AnnualDraftRow | null> {
  const rows = await drizzleScoped(tx)
    .select({
      id: annualDrafts.id,
      tenantId: annualDrafts.tenantId,
      seasonYear: annualDrafts.seasonYear,
      status: annualDrafts.status,
      sessionDeadline: annualDrafts.sessionDeadline,
      startedBy: annualDrafts.startedBy,
      closedAt: annualDrafts.closedAt,
    })
    .from(annualDrafts)
    .where(
      and(
        eq(annualDrafts.id, draftId),
        eq(annualDrafts.tenantId, tenantId),
      ),
    )
    .limit(1);
  return rows[0] ? projectDraft(rows[0]) : null;
}

/** Load the draft and require it to exist AND be `collecting` — the gate for
 *  every receipt write. */
async function requireCollectingDraft(
  tx: TenantClient,
  tenantId: string,
  draftId: string,
): Promise<AnnualDraftRow> {
  const draft = await loadDraft(tx, tenantId, draftId);
  if (!draft) throw new DraftNotFoundError();
  if (draft.status !== "collecting") throw new DraftNotCollectingError();
  return draft;
}

/** One pick row to insert. */
interface PickRow {
  householdId: string;
  weekStart: string;
}

/**
 * Insert pick rows under the caller's transaction, with the siblings' error
 * mapping: a raced/duplicate UNIQUE violation re-queries the EXACT clashing
 * keys (savepoint-guarded, the allocateWeeks shape) and reports them as
 * DuplicatePickError; composite-FK violations (another tenant's draft or
 * household) become CrossTenantRefError.
 */
async function insertPicks(
  tx: TenantClient,
  tenantId: string,
  draftId: string,
  rows: PickRow[],
  source: PickSource,
  submittedAt: string,
): Promise<void> {
  if (rows.length === 0) return;
  const requestedKeys = new Set(rows.map((r) => `${r.householdId}:${r.weekStart}`));
  try {
    // Savepoint: a unique violation aborts only the insert, so the transaction
    // survives to re-query the exact clashing keys.
    await tx.savepoint((sp) =>
      drizzleScoped(sp)
        .insert(annualDraftPicks)
        .values(
          rows.map((row) => ({
            tenantId,
            draftId,
            householdId: row.householdId,
            weekStart: row.weekStart,
            source,
            submittedAt: new Date(submittedAt),
          })),
        )
        .returning({ id: annualDraftPicks.id }),
    );
  } catch (e) {
    const db = sqlError(e);
    if (db?.code === SQLSTATE_UNIQUE) {
      // Which requested keys already stand for this draft? (Cross-product
      // envelope query, filtered to the exact requested pairs.)
      const householdIds = [...new Set(rows.map((r) => r.householdId))];
      const weekStarts = [...new Set(rows.map((r) => r.weekStart))];
      const existing = await drizzleScoped(tx)
        .select({
          householdId: annualDraftPicks.householdId,
          weekStart: annualDraftPicks.weekStart,
        })
        .from(annualDraftPicks)
        .where(
          and(
            eq(annualDraftPicks.tenantId, tenantId),
            eq(annualDraftPicks.draftId, draftId),
            inArray(annualDraftPicks.householdId, householdIds),
            inArray(annualDraftPicks.weekStart, weekStarts),
          ),
        );
      const clashed = existing
        .filter((r) => requestedKeys.has(`${r.householdId}:${r.weekStart}`))
        .map((r) => r.weekStart);
      throw new DuplicatePickError(
        [...new Set(clashed.length > 0 ? clashed : weekStarts)].sort(),
      );
    }
    if (
      db?.code === SQLSTATE_FK &&
      (db.constraint === PICK_DRAFT_FK || db.constraint === PICK_HOUSEHOLD_FK)
    ) {
      throw new CrossTenantRefError();
    }
    throw e;
  }
}

/* ─── startDraft ───────────────────────────────────────────────────────────── */

export interface StartDraftInput extends ScopeInput {
  tenantId: string;
  /** The season being drafted (positive integer — the schema CHECK agrees). */
  seasonYear: number;
  /** ISO instant: the session-deadline stamp the workflow opened with. */
  sessionDeadline: string;
  /** The auth user who started the draft; omit/null for system-started. */
  startedBy?: string | null;
}

/**
 * Open (or return) the draft for (tenant, season_year). IDEMPOTENT by design:
 * the UNIQUE (tenant_id, season_year) makes a double-open a fetch, not an
 * error — the existing row comes back untouched (its deadline/started-by are
 * the opening record and are never rewritten). A race loser re-reads the
 * winner's committed row within the same scope.
 */
export async function startDraft(
  input: StartDraftInput,
): Promise<AnnualDraftRow> {
  if (!Number.isInteger(input.seasonYear) || input.seasonYear <= 0) {
    throw new Error(
      `annualDrafts: seasonYear must be a positive integer, got ${String(input.seasonYear)}`,
    );
  }
  requireIso("sessionDeadline", input.sessionDeadline);
  const scope = input.scope ?? { withTenant };

  return scope.withTenant(input.tenantId, async (tx) => {
    const db = drizzleScoped(tx);
    const inserted = await db
      .insert(annualDrafts)
      .values({
        tenantId: input.tenantId,
        seasonYear: input.seasonYear,
        sessionDeadline: new Date(input.sessionDeadline),
        startedBy: input.startedBy ?? null,
      })
      .onConflictDoNothing({
        target: [annualDrafts.tenantId, annualDrafts.seasonYear],
      })
      .returning({
        id: annualDrafts.id,
        tenantId: annualDrafts.tenantId,
        seasonYear: annualDrafts.seasonYear,
        status: annualDrafts.status,
        sessionDeadline: annualDrafts.sessionDeadline,
        startedBy: annualDrafts.startedBy,
        closedAt: annualDrafts.closedAt,
      });
    if (inserted.length > 0) return projectDraft(inserted[0]);

    // Conflict: the row already exists (or a racer committed between our
    // insert and now — READ COMMITTED re-reads see it). Fetch it by the
    // UNIQUE key.
    const existing = await loadDraftBySeason(
      tx,
      input.tenantId,
      input.seasonYear,
    );
    if (!existing) {
      // Only reachable if a racer rolled back AFTER blocking us and left no
      // row — surface it honestly rather than loop forever.
      throw new Error(
        `annualDrafts: startDraft lost the create race for tenant ${input.tenantId} season ${input.seasonYear} with no surviving row`,
      );
    }
    return existing;
  });
}

/** Fetch a draft row by its UNIQUE (tenant, season) key — the conflict path
 *  of `startDraft`'s idempotent open (the row's id is not known there). */
async function loadDraftBySeason(
  tx: TenantClient,
  tenantId: string,
  seasonYear: number,
): Promise<AnnualDraftRow | null> {
  const rows = await drizzleScoped(tx)
    .select({
      id: annualDrafts.id,
      tenantId: annualDrafts.tenantId,
      seasonYear: annualDrafts.seasonYear,
      status: annualDrafts.status,
      sessionDeadline: annualDrafts.sessionDeadline,
      startedBy: annualDrafts.startedBy,
      closedAt: annualDrafts.closedAt,
    })
    .from(annualDrafts)
    .where(
      and(
        eq(annualDrafts.tenantId, tenantId),
        eq(annualDrafts.seasonYear, seasonYear),
      ),
    )
    .limit(1);
  return rows[0] ? projectDraft(rows[0]) : null;
}

/* ─── recordPick / recordFallbacks ─────────────────────────────────────────── */

export interface RecordPickInput extends ScopeInput {
  tenantId: string;
  draftId: string;
  householdId: string;
  /** The submitted weeks (machine-validated upstream; re-checked here). */
  weekStarts: readonly string[];
  /** ISO instant of the machine event (the submission time). */
  submittedAt: string;
}

/**
 * Persist one household's submitted weeks as `picked` receipts. The draft must
 * exist and be `collecting`; non-Tuesday weeks and self-duplicates are
 * rejected before anything is written; a week already recorded for this
 * household collides on the UNIQUE key and surfaces as DuplicatePickError.
 */
export async function recordPick(input: RecordPickInput): Promise<void> {
  const invalid = [
    ...new Set(input.weekStarts.filter((w) => !isTuesdayStart(w))),
  ];
  if (invalid.length > 0) throw new InvalidWeekError(invalid);
  const dupes = input.weekStarts.filter(
    (w, i) => input.weekStarts.indexOf(w) !== i,
  );
  if (dupes.length > 0) throw new DuplicatePickError([...new Set(dupes)].sort());
  requireIso("submittedAt", input.submittedAt);
  const scope = input.scope ?? { withTenant };

  await scope.withTenant(input.tenantId, async (tx) => {
    await requireCollectingDraft(tx, input.tenantId, input.draftId);
    await insertPicks(
      tx,
      input.tenantId,
      input.draftId,
      input.weekStarts.map((weekStart) => ({
        householdId: input.householdId,
        weekStart,
      })),
      "picked",
      input.submittedAt,
    );
  });
}

/** One household's fallback assignment (an expired session's resolved weeks). */
export interface FallbackAssignment {
  householdId: string;
  weekStarts: readonly string[];
}

export interface RecordFallbacksInput extends ScopeInput {
  tenantId: string;
  draftId: string;
  /** Bulk: every expired session's fallback in one call (one statement). */
  fallbacks: readonly FallbackAssignment[];
  /** ISO instant shared by the batch (the expiry events' timestamps). */
  submittedAt: string;
}

/**
 * Bulk-persist expired sessions' fallback weeks as `fallback` receipts. Same
 * gates as `recordPick` (collecting-only; Tuesdays; no self-duplicates), plus
 * a household may appear only ONCE per call — two assignments for one household
 * in a single batch is a caller contradiction, refused outright.
 */
export async function recordFallbacks(
  input: RecordFallbacksInput,
): Promise<void> {
  const invalid = [
    ...new Set(
      input.fallbacks.flatMap((f) => f.weekStarts.filter((w) => !isTuesdayStart(w))),
    ),
  ];
  if (invalid.length > 0) throw new InvalidWeekError(invalid);
  const dupes = input.fallbacks.flatMap((f) =>
    f.weekStarts.filter((w, i) => f.weekStarts.indexOf(w) !== i),
  );
  if (dupes.length > 0) throw new DuplicatePickError([...new Set(dupes)].sort());
  const seenHouseholds = new Set<string>();
  for (const f of input.fallbacks) {
    if (seenHouseholds.has(f.householdId)) {
      throw new InvalidDraftStateError(
        `household ${f.householdId} listed twice in one recordFallbacks call`,
      );
    }
    seenHouseholds.add(f.householdId);
  }
  requireIso("submittedAt", input.submittedAt);
  const scope = input.scope ?? { withTenant };

  await scope.withTenant(input.tenantId, async (tx) => {
    await requireCollectingDraft(tx, input.tenantId, input.draftId);
    await insertPicks(
      tx,
      input.tenantId,
      input.draftId,
      input.fallbacks.flatMap((f) =>
        f.weekStarts.map((weekStart) => ({
          householdId: f.householdId,
          weekStart,
        })),
      ),
      "fallback",
      input.submittedAt,
    );
  });
}

/* ─── publishDraft ─────────────────────────────────────────────────────────── */

/** One household's contribution to the published calendar (from receipts). */
export interface PublishPlanEntry {
  householdId: string;
  /** Sorted ascending (receipt order). */
  weekStarts: string[];
  source: PickSource;
}

export interface PublishDraftInput extends ScopeInput {
  tenantId: string;
  draftId: string;
  /** Allocate onto this cabin; defaults to the tenant's sole cabin
   *  (`getCabin`, v1 ships one per tenant). Null/absent with no cabin →
   *  NoCabinError. */
  cabinId?: string;
  /** Lineage-level consent mode stamped onto the allocated rows
   *  (`allocateWeeks`' default is `notice`). */
  consentMode?: ConsentMode;
}

export interface PublishDraftResult {
  draftId: string;
  /** `published` = THIS call landed the plan; `already_published` = a clean
   *  no-op replay of a publish that already landed. */
  outcome: "published" | "already_published";
  /** The plan derived from the recorded receipts (what landed / what stands). */
  plan: PublishPlanEntry[];
  /** Reservation rows created by THIS call (0 on a replay). */
  allocatedWeekCount: number;
}

/**
 * Publish the draft's plan — ALL-OR-NOTHING, idempotent-replayable (the
 * controller-decided architecture #4). ONE transaction:
 *
 *  1. read the draft receipt; `closed` ⇒ return `already_published` (the
 *     replay short-circuit — see the file header's re-check adjudication);
 *  2. derive the plan from the recorded picks (household-sorted; a household
 *     carrying BOTH sources is a corrupt receipt → InvalidDraftStateError);
 *  3. pure validation (Tuesdays; no week planned twice across households);
 *  4. resolve the cabin (explicit, else the tenant's sole cabin);
 *  5. batch re-check: any existing reservation row on a plan week is a
 *     third-party claim → AllocationConflictError with the exact weeks;
 *  6. allocate each household through `allocateWeeks` REUSING this transaction
 *     (the race guards ride along: a claim landing mid-publish trips its
 *     savepoint + 23505 branch into the same typed error);
 *  7. conditional close (`WHERE status = 'collecting'` — the lost-update guard;
 *     zero rows means a concurrent publisher won, surfaced as typed error).
 *
 * Any failure anywhere rolls the whole transaction back: no partial
 * allocation, the draft STAYS `collecting`, and the receipts stand untouched.
 * Completeness gating ("every session resolved before publishing") is the
 * workflow's job — the machine's `isClosed`/`publishPlan` decide WHEN to call
 * this; the DB publishes whatever receipts stand.
 */
export async function publishDraft(
  input: PublishDraftInput,
): Promise<PublishDraftResult> {
  const scope = input.scope ?? { withTenant };

  return scope.withTenant(input.tenantId, async (tx) => {
    const db = drizzleScoped(tx);

    // 1. The draft receipt (RLS-scoped: a foreign draftId reads as missing).
    const draft = await loadDraft(tx, input.tenantId, input.draftId);
    if (!draft) throw new DraftNotFoundError();

    // 2. Derive the plan from the recorded receipts.
    const pickRows = await db
      .select({
        householdId: annualDraftPicks.householdId,
        weekStart: annualDraftPicks.weekStart,
        source: annualDraftPicks.source,
      })
      .from(annualDraftPicks)
      .where(
        and(
          eq(annualDraftPicks.tenantId, input.tenantId),
          eq(annualDraftPicks.draftId, input.draftId),
        ),
      )
      .orderBy(asc(annualDraftPicks.householdId), asc(annualDraftPicks.weekStart));

    const groups = new Map<
      string,
      { weekStarts: string[]; sources: Set<PickSource> }
    >();
    for (const row of pickRows) {
      const group = groups.get(row.householdId) ?? {
        weekStarts: [],
        sources: new Set<PickSource>(),
      };
      group.weekStarts.push(row.weekStart);
      // The column is text; the schema CHECK restricts it to the two sources.
      group.sources.add(row.source as PickSource);
      groups.set(row.householdId, group);
    }
    const plan: PublishPlanEntry[] = [...groups.entries()].map(
      ([householdId, group]) => ({
        householdId,
        weekStarts: [...group.weekStarts],
        // The machine resolves each session ONE way; mixed rows are corruption.
        source: [...group.sources][0],
      }),
    );

    // Replay short-circuit: the publish already landed — a clean no-op.
    if (draft.status === "closed") {
      return {
        draftId: draft.id,
        outcome: "already_published",
        plan,
        allocatedWeekCount: 0,
      };
    }

    // 3a. Receipt integrity: one source per household, always.
    for (const [householdId, group] of groups) {
      if (group.sources.size > 1) {
        throw new InvalidDraftStateError(
          `household ${householdId} carries BOTH picked and fallback rows in draft ${draft.id} — refusing to publish a corrupt receipt`,
        );
      }
    }

    // 3b. Pure validation before any write.
    const allWeeks = plan.flatMap((entry) => entry.weekStarts);
    const invalid = [...new Set(allWeeks.filter((w) => !isTuesdayStart(w)))];
    if (invalid.length > 0) throw new InvalidWeekError(invalid);
    const dupes = allWeeks.filter((w, i) => allWeeks.indexOf(w) !== i);
    if (dupes.length > 0) {
      // Same meaning as allocateWeeks' self-clash: two plan entries want one
      // week; report before touching the database.
      throw new AllocationConflictError([...new Set(dupes)].sort());
    }

    // 4. Cabin resolution (v1: one cabin per tenant; explicit wins).
    let cabinId = input.cabinId;
    if (cabinId === undefined) {
      const cabin = await getCabin({
        tenantId: input.tenantId,
        scope: { withTenant: async (_t, fn) => fn(tx) },
      });
      if (!cabin) throw new NoCabinError();
      cabinId = cabin.id;
    }

    // 5. Batched re-check: the full conflict payload across every household
    //    at once (allocateWeeks re-guards per household below — races included).
    if (allWeeks.length > 0) {
      const existing = await db
        .select({ weekStart: weekReservations.weekStart })
        .from(weekReservations)
        .where(
          and(
            eq(weekReservations.tenantId, input.tenantId),
            eq(weekReservations.cabinId, cabinId),
            inArray(weekReservations.weekStart, allWeeks),
          ),
        );
      if (existing.length > 0) {
        throw new AllocationConflictError([
          ...new Set(existing.map((r) => r.weekStart)),
        ].sort());
      }
    }

    // 6. Allocate through allocateWeeks, REUSING this transaction (the
    //    bookings.ts/dashboard.ts tx-reuse shim: one connection, one scope,
    //    no nested BEGIN). Its clash query + savepoint race guard are the
    //    arbiters; a typed error from any household aborts everything.
    for (const entry of plan) {
      await allocateWeeks({
        tenantId: input.tenantId,
        cabinId,
        householdId: entry.householdId,
        weekStarts: entry.weekStarts,
        ...(input.consentMode === undefined ? {} : { consentMode: input.consentMode }),
        scope: { withTenant: async (_t, fn) => fn(tx) },
      });
    }

    // 7. Conditional close — the lost-update guard (bookings.ts convention):
    //    fires only while the row STILL reads `collecting`.
    const closed = await db
      .update(annualDrafts)
      .set({ status: "closed", closedAt: new Date() })
      .where(
        and(
          eq(annualDrafts.id, input.draftId),
          eq(annualDrafts.tenantId, input.tenantId),
          eq(annualDrafts.status, "collecting"),
        ),
      )
      .returning({ id: annualDrafts.id });
    if (closed.length === 0) {
      throw new DraftNotCollectingError(
        `draft ${input.draftId} was closed concurrently mid-publish; this transaction rolled back`,
      );
    }

    return {
      draftId: draft.id,
      outcome: "published",
      plan,
      allocatedWeekCount: allWeeks.length,
    };
  });
}

/* ─── loadRoster ───────────────────────────────────────────────────────────── */

export interface LoadRosterInput extends ScopeInput {
  tenantId: string;
  /** The season being drafted; fallback candidates come from seasonYear − 1. */
  seasonYear: number;
}

/** One roster household with its last-season weeks (literal `week_start`
 *  dates from the prior season's allocation rows — mapping them onto the new
 *  season's equivalents, e.g. by ISO week number, is the workflow's choice;
 *  the data plane passes weeks through verbatim). */
export interface RosterHousehold {
  householdId: string;
  householdName: string;
  lastSeasonWeekStarts: string[];
}

export interface RosterResult {
  /** Canonical order (household id ascending — the rotation's base order). */
  households: RosterHousehold[];
  /** The tenant's cabin (null when it has none — publish would then need an
   *  explicit cabinId or refuse). */
  cabin: { id: string; name: string } | null;
}

/**
 * The future workflow's first activity: every household of the tenant plus
 * its last-season (seasonYear − 1) allocated weeks — the fallback candidate
 * pool — and the tenant's cabin. Reads run in ONE RLS-scoped transaction;
 * households with no last-season rows simply carry an empty list.
 */
export async function loadRoster(
  input: LoadRosterInput,
): Promise<RosterResult> {
  if (!Number.isInteger(input.seasonYear) || input.seasonYear <= 0) {
    throw new Error(
      `annualDrafts: seasonYear must be a positive integer, got ${String(input.seasonYear)}`,
    );
  }
  const scope = input.scope ?? { withTenant };
  const previousSeason = input.seasonYear - 1;

  return scope.withTenant(input.tenantId, async (tx) => {
    const db = drizzleScoped(tx);
    const rows = await db
      .select({
        householdId: households.id,
        householdName: households.name,
        weekStart: weekReservations.weekStart,
      })
      .from(households)
      .leftJoin(
        weekReservations,
        and(
          eq(weekReservations.householdId, households.id),
          eq(weekReservations.tenantId, households.tenantId),
          // Season filter: the ISO year of the week (same rule as
          // listAllocations/listSeasonWeeks).
          sql`extract(isoyear from ${weekReservations.weekStart}) = ${previousSeason}`,
        ),
      )
      .where(eq(households.tenantId, input.tenantId))
      .orderBy(asc(households.id), asc(weekReservations.weekStart));

    const entries = new Map<string, RosterHousehold>();
    for (const row of rows) {
      const entry = entries.get(row.householdId) ?? {
        householdId: row.householdId,
        householdName: row.householdName,
        lastSeasonWeekStarts: [],
      };
      if (row.weekStart !== null) entry.lastSeasonWeekStarts.push(row.weekStart);
      entries.set(row.householdId, entry);
    }

    const cabin = await getCabin({
      tenantId: input.tenantId,
      scope: { withTenant: async (_t, fn) => fn(tx) },
    });
    return { households: [...entries.values()], cabin };
  });
}