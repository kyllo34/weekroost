import { and, eq, isNull } from "drizzle-orm";

import { startBooking, type BookingState } from "../domain/booking";
import { evaluate, type ActorFacts, type ReasonCode, type WeekFacts } from "../domain/policy";
import { isTuesdayStart } from "../domain/weeks";
import {
  CrossTenantRefError,
  InvalidWeekError,
} from "./allocations";
import {
  drizzleScoped,
  withTenant,
  type TenantClient,
  type TenantScope,
} from "./client";
import { getActorFacts } from "./grid";
import { households, weekReservations } from "./schema";

/**
 * The booking service (M3b, PLAN §3): booking LIFECYCLE over the EXISTING
 * `week_reservations` table — NO new tables, NO migrations. It is the durable
 * counterpart to the pure machine in `src/domain/booking.ts`.
 *
 * It follows the allocations service structurally (`src/db/allocations.ts`):
 * every read/write runs through the RLS-bound request role via `withTenant`,
 * `drizzleScoped(tx)` for typed queries, the same `sqlError` SQLSTATE mapping,
 * and the same typed errors reused (`CrossTenantRefError`, `InvalidWeekError`).
 * The two booking-specific errors are declared here. The optional `scope` field
 * is the repo's established test seam (same as allocations/grid): integration
 * tests point it at a scratch database; application code never passes it.
 *
 * Standing rule (PLAN §3 + the M3c split): the DB stores ONLY the durable,
 * visible outcome of a booking — the `owner_user_id` on a week row. A PENDING
 * booking (a notice veto window or an approval request that is still open) is
 * DURABLE WORKFLOW STATE owned by M3c's `BookingWorkflow`, never a DB column:
 * `bookWeek` therefore WRITES NOTHING for `notice`/`approval` and returns the
 * started machine state so M3c can open a workflow from it. This mirrors the
 * grid's contract that a displayed badge is never booking authority — the
 * service always RE-EVALUATES policy server-side from freshly loaded facts
 * (M2c follow-up #4).
 */

/** Constraint names from the shipped migrations (0001), for the SQLSTATE
 *  mapping shared with the sibling services. */
const CABIN_FK = "week_reservations_tenant_cabin_fk";
const HOUSEHOLD_FK = "week_reservations_tenant_household_fk";
const OWNER_FK = "week_reservations_owner_user_id_user_id_fk";
const SQLSTATE_FK = "23503";

/** A week the caller tried to take is already held by another member — the
 *  (tenant, cabin, week_start) first-come guard of PLAN §9 (conditional UPDATE
 *  matching zero rows). */
export class BookingConflictError extends Error {
  constructor(readonly weekStart: string) {
    super(`Week already held on this cabin: ${weekStart}`);
    this.name = "BookingConflictError";
  }
}

/** Policy refused the booking outright; `reason` is the policy reason code. */
export class BookingDeniedError extends Error {
  constructor(readonly reason: ReasonCode) {
    super(`Booking denied by policy: ${reason}`);
    this.name = "BookingDeniedError";
  }
}

/** The scope seam, shared by every entry point (see file header). */
interface ScopeInput {
  scope?: Pick<TenantScope, "withTenant">;
}

/**
 * Pull the SQLSTATE + constraint name off a driver error — the same cause-chain
 * walk allocations.ts / grid.ts use (drizzle wraps driver errors, so the
 * PostgresError fields may live on `cause`).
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

/** One week row's facts for the policy re-evaluation, joined to its lineage
 *  anchor under the same tenant scope (so the join is RLS-filtered too). */
interface WeekRecord {
  weekStart: string;
  householdId: string | null;
  anchorUserId: string | null;
  ownerUserId: string | null;
  consentMode: WeekFacts["consentMode"];
}

/** Read one (cabin, week_start) row with its lineage anchor, or null when no
 *  such week exists under this tenant's RLS scope (an unmaterialized week, or a
 *  foreign cabin whose row RLS hides — both mean "no week to book here"). */
async function loadWeek(
  tx: TenantClient,
  tenantId: string,
  cabinId: string,
  weekStart: string,
): Promise<WeekRecord | null> {
  const rows = await drizzleScoped(tx)
    .select({
      weekStart: weekReservations.weekStart,
      householdId: weekReservations.householdId,
      anchorUserId: households.anchorUserId,
      ownerUserId: weekReservations.ownerUserId,
      consentMode: weekReservations.consentMode,
    })
    .from(weekReservations)
    .leftJoin(
      households,
      and(
        eq(households.id, weekReservations.householdId),
        eq(households.tenantId, weekReservations.tenantId),
      ),
    )
    .where(
      and(
        eq(weekReservations.tenantId, tenantId),
        eq(weekReservations.cabinId, cabinId),
        eq(weekReservations.weekStart, weekStart),
      ),
    )
    .limit(1);

  const row = rows[0];
  if (!row) return null;
  return {
    weekStart: row.weekStart,
    householdId: row.householdId,
    anchorUserId: row.anchorUserId,
    ownerUserId: row.ownerUserId,
    // The column is text; the schema CHECK restricts it to the three modes.
    consentMode: row.consentMode as WeekFacts["consentMode"],
  };
}

/**
 * Resolve the actor's policy facts INSIDE the caller's already-open, RLS-scoped
 * transaction, or the synthesized fail-closed non-member shape when the actor is
 * not a member (so `evaluate` reports `denied / not_a_member` through the typed
 * error instead of a null dereference).
 *
 * The `withTenant` shim hands `getActorFacts` the SAME transaction the booking
 * read/write is using instead of letting it open a fresh one — one connection,
 * one `app.tenant_id` scope, one atomic unit (and no nested `BEGIN` against the
 * request pool). The scoped tenant is the caller's, so the ignored `_t` is
 * deliberate: the outer scope already fixed the tenant.
 */
async function actorFacts(
  tx: TenantClient,
  tenantId: string,
  userId: string,
): Promise<ActorFacts> {
  const stored = await getActorFacts({
    tenantId,
    userId,
    scope: { withTenant: async (_t, fn) => fn(tx) },
  });
  return stored ?? {
    isMember: false,
    membershipRole: "member",
    householdId: null,
    userId,
  };
}

/** Map an FK violation raised by an owner-set to the shared typed error (the
 *  composite cabin/household FKs are never written by this service — it only
 *  touches `owner_user_id` — but the mapping is kept for parity with the
 *  sibling services so callers never see a raw driver error). */
function mapFkError(e: unknown): void {
  const db = sqlError(e);
  if (
    db?.code === SQLSTATE_FK &&
    (db.constraint === CABIN_FK ||
      db.constraint === HOUSEHOLD_FK ||
      db.constraint === OWNER_FK)
  ) {
    throw new CrossTenantRefError();
  }
  throw e;
}

/**
 * The idempotent owner-set shared by the `auto` claim and `finalizeBooking`:
 *   - already held by `actorUserId` → idempotent success (no write, still ok);
 *   - held by someone else          → BookingConflictError;
 *   - unheld                         → conditional UPDATE `owner` where it is
 *     still NULL (PLAN §9); a raced concurrent claim matches zero rows and also
 *     surfaces as BookingConflictError.
 *
 * The guard is deliberately the conditional UPDATE rather than read-then-write:
 * under READ COMMITTED two racing claims both see the week unheld, and exactly
 * one UPDATE matches the row — the loser's re-evaluated WHERE matches zero rows.
 */
async function claimOwner(
  tx: TenantClient,
  tenantId: string,
  cabinId: string,
  weekStart: string,
  currentOwner: string | null,
  actorUserId: string,
): Promise<void> {
  if (currentOwner !== null) {
    if (currentOwner === actorUserId) return; // idempotent: already this holder
    throw new BookingConflictError(weekStart); // a competing holder keeps it
  }
  try {
    const updated = await drizzleScoped(tx)
      .update(weekReservations)
      .set({ ownerUserId: actorUserId })
      .where(
        and(
          eq(weekReservations.tenantId, tenantId),
          eq(weekReservations.cabinId, cabinId),
          eq(weekReservations.weekStart, weekStart),
          isNull(weekReservations.ownerUserId), // the PLAN §9 first-come guard
        ),
      )
      .returning({ id: weekReservations.id });
    if (updated.length === 0) throw new BookingConflictError(weekStart);
  } catch (e) {
    if (e instanceof BookingConflictError) throw e;
    mapFkError(e); // never reaches here without throwing
  }
}

export interface BookWeekInput extends ScopeInput {
  tenantId: string;
  cabinId: string;
  weekStart: string;
  actorUserId: string;
  /** ISO instant the booking (and its consent window) starts. Defaults to the
   *  present at the service boundary; tests pass a fixed instant. The pure
   *  machine never reads a clock — this is where the real one enters. */
  start?: string;
}

/**
 * Take a week. Reads the actor + week facts under RLS, RE-EVALUATES the consent
 * policy server-side (never trusting a caller's badge), then:
 *
 *   decision | effect
 *   ---------|--------------------------------------------------------------
 *   denied   → BookingDeniedError (reason from the policy outcome).
 *   auto     → idempotent owner-set (conditional UPDATE where owner IS NULL);
 *              a competing holder → BookingConflictError. Returns `confirmed`.
 *   notice   → NO DB write; returns the `pending_notice` machine state.
 *   approval → NO DB write; returns the `awaiting_approval` machine state.
 *
 * The returned `BookingState` is the seed M3c's `BookingWorkflow` drives from;
 * for `notice`/`approval` the pending state lives ONLY in that workflow, never
 * in the DB (see the file header).
 */
export async function bookWeek(input: BookWeekInput): Promise<BookingState> {
  if (!isTuesdayStart(input.weekStart)) {
    throw new InvalidWeekError([input.weekStart]);
  }
  const start = input.start ?? new Date().toISOString();
  const scope = input.scope ?? { withTenant };

  return scope.withTenant(input.tenantId, async (tx) => {
    const week = await loadWeek(tx, input.tenantId, input.cabinId, input.weekStart);
    if (!week) {
      // No week row under this scope: either not materialized or a foreign
      // cabin (RLS hides it). Fail-closed as a conflict — there is no week here
      // to take.
      throw new BookingConflictError(input.weekStart);
    }

    const actor = await actorFacts(tx, input.tenantId, input.actorUserId);

    const { decision, reason } = evaluate(actor, {
      householdId: week.householdId,
      anchorUserId: week.anchorUserId,
      ownerUserId: week.ownerUserId,
      consentMode: week.consentMode,
    });

    if (decision === "denied") throw new BookingDeniedError(reason);

    if (decision === "auto") {
      await claimOwner(
        tx,
        input.tenantId,
        input.cabinId,
        input.weekStart,
        week.ownerUserId,
        input.actorUserId,
      );
      return startBooking("auto", start); // → confirmed
    }

    // notice / approval: the pending state is durable workflow state, NOT a DB
    // write. Open the machine and hand it to M3c.
    return startBooking(decision, start);
  });
}

export interface FinalizeBookingInput extends ScopeInput {
  tenantId: string;
  cabinId: string;
  weekStart: string;
  actorUserId: string;
  start?: string;
}

/**
 * Commit a booking to a durable holder (the DB side of a confirmed booking —
 * M3c's workflow calls this when the machine reaches `confirmed`). It is the
 * idempotent conditional owner-set and RE-EVALUATES policy at finalize time:
 *
 *   - already held by `actorUserId` → ok, `confirmed` (idempotent);
 *   - held by a different member    → BookingConflictError;
 *   - policy now DENIES `actorUserId` (e.g. their membership lapsed since the
 *     booking started) → BookingDeniedError, nothing written.
 *
 * A pending `notice`/`approval` decision at finalize time is honored as a
 * commit (the human gate lives in the workflow, not the DB): only an outright
 * `denied` re-evaluation can block a finalize.
 */
export async function finalizeBooking(
  input: FinalizeBookingInput,
): Promise<BookingState> {
  if (!isTuesdayStart(input.weekStart)) {
    throw new InvalidWeekError([input.weekStart]);
  }
  const start = input.start ?? new Date().toISOString();
  const scope = input.scope ?? { withTenant };

  return scope.withTenant(input.tenantId, async (tx) => {
    const week = await loadWeek(tx, input.tenantId, input.cabinId, input.weekStart);
    if (!week) throw new BookingConflictError(input.weekStart);

    const actor = await actorFacts(tx, input.tenantId, input.actorUserId);

    const { decision, reason } = evaluate(actor, {
      householdId: week.householdId,
      anchorUserId: week.anchorUserId,
      ownerUserId: week.ownerUserId,
      consentMode: week.consentMode,
    });
    // Re-evaluated at finalize time: only an outright `denied` (e.g. a lapsed
    // membership) blocks the commit. A `notice`/`approval` re-evaluation is
    // honored — the human gate has already been cleared in the workflow.
    if (decision === "denied") throw new BookingDeniedError(reason);

    // The idempotent conditional owner-set (already this holder → ok; another
    // holder → conflict; unheld → claim). The machine's own `finalize` transition
    // is driven by M3c on the workflow side; the DB reports the durable outcome.
    await claimOwner(
      tx,
      input.tenantId,
      input.cabinId,
      input.weekStart,
      week.ownerUserId,
      input.actorUserId,
    );
    return { ...startBooking(decision, start), status: "confirmed" };
  });
}

export interface ReleaseBookingInput extends ScopeInput {
  tenantId: string;
  cabinId: string;
  weekStart: string;
  actorUserId: string;
}

/**
 * Release a week's holder — clearing `owner_user_id` only for an actor who
 * GOVERNS the week, mirroring the policy permission logic:
 *   - the holder themselves (rule 3, self-held); or
 *   - the week's lineage anchor (rule 4a); or
 *   - a tenant admin of the week's own lineage (rule 4b — unreachable in
 *     practice under the anchor-only-household limitation, exactly as the
 *     `notice` decision is: `getActorFacts` never sets `householdId` for a
 *     non-anchor, so this arm only fires once a user→household link lands).
 *
 * Return contract (`false` = "nothing was released / it moved under you"):
 *   - the week holds no one            → `false` (no-op, nothing to release);
 *   - the holder moved out from under the governance read (a concurrent claim
 *     or release after the snapshot)   → `false` (optimistic-owner guard, see
 *     the UPDATE — the new holder is left intact, never clobbered);
 *   - a governed release that cleared  → `true`;
 * Releasing a week governed by someone else throws BookingDeniedError. An OPEN
 * week (no lineage) is holder-only — governance needs a household — so a
 * non-holder cannot release another member's open week.
 */
export async function releaseBooking(
  input: ReleaseBookingInput,
): Promise<boolean> {
  if (!isTuesdayStart(input.weekStart)) {
    throw new InvalidWeekError([input.weekStart]);
  }
  const scope = input.scope ?? { withTenant };

  return scope.withTenant(input.tenantId, async (tx) => {
    const week = await loadWeek(tx, input.tenantId, input.cabinId, input.weekStart);
    if (!week || week.ownerUserId === null) return false; // nothing to release

    const actor = await actorFacts(tx, input.tenantId, input.actorUserId);

    const isHolder = week.ownerUserId === input.actorUserId;
    const governs =
      week.householdId !== null &&
      actor.isMember &&
      actor.householdId === week.householdId &&
      ((week.anchorUserId !== null && week.anchorUserId === actor.userId) ||
        actor.membershipRole === "admin");

    if (!isHolder && !governs) throw new BookingDeniedError("other_lineage");

    // Conditional clear, matching the snapshot's holder in the WHERE — the same
    // lost-update guard claimOwner uses (review I-1): permission was decided from
    // the read snapshot, so the UPDATE fires only if the row STILL holds THAT
    // user. A concurrent claim (or release) that moved the holder between the
    // read and here matches zero rows → we return `false` ("released underneath
    // you") rather than clobbering the new holder. This also keeps the `false`
    // contract uniform with the unheld case above. `week.ownerUserId` is
    // non-null here (a null holder returned early), so this pins a concrete id.
    const cleared = await drizzleScoped(tx)
      .update(weekReservations)
      .set({ ownerUserId: null })
      .where(
        and(
          eq(weekReservations.tenantId, input.tenantId),
          eq(weekReservations.cabinId, input.cabinId),
          eq(weekReservations.weekStart, input.weekStart),
          eq(weekReservations.ownerUserId, week.ownerUserId),
        ),
      )
      .returning({ id: weekReservations.id });
    return cleared.length > 0;
  });
}
