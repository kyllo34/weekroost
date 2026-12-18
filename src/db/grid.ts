import { and, asc, eq, sql } from "drizzle-orm";

import type { ActorFacts, ConsentMode } from "../domain/policy";
import { isTuesdayStart, seasonWeekStarts } from "../domain/weeks";
import type { WeekRowFacts } from "../domain/grid";
import { CrossTenantRefError, InvalidWeekError } from "./allocations";
import { drizzleScoped, withTenant, type TenantScope } from "./client";
import { cabins, households, memberships, weekReservations } from "./schema";

/**
 * Open-week materialization + the season grid read (M2c, PLAN §3/§5).
 *
 * M2b's allocations service covers only the household-set rows; an OPEN week
 * is a `week_reservations` row with `household_id` NULL and consent `auto`
 * (the `week_reservations_open_week_is_auto` CHECK). That shape is this
 * module's surface:
 *
 *  - `materializeSeason` idempotently guarantees one row per week of a cabin's
 *    season, so the grid has a concrete row to render for every week — the
 *    "week rows the grid needs." It never disturbs an existing row: the insert
 *    is an ON CONFLICT (tenant, cabin, week_start) DO NOTHING gap-fill, so a
 *    week already allocated to a lineage, or already materialized, is left
 *    exactly as it is. That makes it safe to run on a grid load and safe under
 *    concurrent loads (no savepoint dance: DO NOTHING simply skips the raced
 *    week).
 *  - `listSeasonWeeks` reads every row of a season — allocated and open — for
 *    the grid to render (unlike allocations' `listAllocations`, which is the
 *    allocated-only view).
 *
 * Everything runs through the RLS-bound request role via withTenant(); the
 * `scope` field is the repo's established test seam (integration tests point it
 * at a scratch database; application code never passes it).
 *
 * Schema-derived limitation (recorded as an M2c deviation): the shipped schema
 * links a user to a lineage only through `households.anchor_user_id` — there is
 * no general household-membership table. So `getActorFacts` can only attribute
 * a household to a user who is that line's ANCHOR; every other member's
 * `householdId` is null, which `evaluate` treats as "another lineage" (their
 * own-line weeks resolve to `approval`, open weeks to `auto`). This is correct
 * but conservative; a true user→household link is post-M2c schema work and is
 * out of scope for this brief (schema is a forbidden path).
 */

/** Constraint/error mapping is shared with the allocations service. */
const SQLSTATE_UNIQUE = "23505";
const SQLSTATE_FK = "23503";
// Same constraint names (migrations 0001) and same typed-error mapping as
// allocations.ts: a season request pointing at another tenant's (or a
// nonexistent) cabin is a cross-tenant reference, not an opaque DB error.
const CABIN_FK = "week_reservations_tenant_cabin_fk";

/** Raised when a season request names neither a season year nor a week list. */
export class EmptySeasonError extends Error {
  constructor() {
    super("Materialization needs a seasonYear or an explicit weekStarts list.");
    this.name = "EmptySeasonError";
  }
}

/** The scope seam, shared by every entry point (see file header). */
interface ScopeInput {
  scope?: Pick<TenantScope, "withTenant">;
}

/**
 * Pull the SQLSTATE + constraint name off a driver error — the same cause-
 * chain walk allocations.ts uses (drizzle wraps driver errors, so the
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

export interface MaterializeSeasonInput extends ScopeInput {
  tenantId: string;
  cabinId: string;
  /** Materialize the whole ISO season (all canonical weeks of this year). */
  seasonYear?: number;
  /** Or materialize an explicit list of Tuesday week starts. */
  weekStarts?: string[];
}

/**
 * Ensure one materialized row exists for each requested week on `cabinId`,
 * leaving every existing row untouched (ON CONFLICT DO NOTHING). Returns the
 * week starts that were newly created this call (empty when the season was
 * already fully materialized — the common re-load case).
 *
 * Order of checks mirrors the allocations service: pure Tuesday validation
 * first, then the idempotent insert. A raced concurrent materialization of the
 * same week loses nothing: DO NOTHING skips it, so no unique-violation path is
 * reachable here (unlike the allocating insert, which must distinguish its
 * raced weeks — see allocations.ts).
 */
export async function materializeSeason(
  input: MaterializeSeasonInput,
): Promise<string[]> {
  let weeks: string[];
  if (input.weekStarts !== undefined) {
    const invalid = [...new Set(input.weekStarts.filter((w) => !isTuesdayStart(w)))];
    if (invalid.length > 0) throw new InvalidWeekError(invalid);
    weeks = [...new Set(input.weekStarts)].sort();
  } else if (input.seasonYear !== undefined) {
    weeks = seasonWeekStarts(input.seasonYear);
  } else {
    throw new EmptySeasonError();
  }
  if (weeks.length === 0) return [];

  const scope = input.scope ?? { withTenant };
  try {
    const created = await scope.withTenant(input.tenantId, (tx) =>
      drizzleScoped(tx)
        .insert(weekReservations)
        .values(
          weeks.map((weekStart) => ({
            tenantId: input.tenantId,
            cabinId: input.cabinId,
            // An open (materialized) week: no lineage, first-come `auto`.
            householdId: null,
            ownerUserId: null,
            consentMode: "auto",
            weekStart,
          })),
        )
        .onConflictDoNothing({
          target: [
            weekReservations.tenantId,
            weekReservations.cabinId,
            weekReservations.weekStart,
          ],
        })
        .returning({ weekStart: weekReservations.weekStart }),
    );
    return created.map((r) => r.weekStart);
  } catch (e) {
    const db = sqlError(e);
    // Defensive: DO NOTHING should skip races, so a unique violation here
    // would mean an unexpected key clash — surface it plainly rather than
    // swallow it.
    if (db?.code === SQLSTATE_UNIQUE) {
      throw new Error(
        `materializeSeason: unexpected unique violation for tenant ${input.tenantId}`,
        { cause: e },
      );
    }
    // RLS does not constrain FK values: a season request naming another
    // tenant's (or a nonexistent) cabin is rejected by the composite
    // (tenant_id, cabin_id) FK at insert. Map it to the same typed error the
    // allocations service uses for its FK constraints (M2c follow-up #2) so
    // callers never depend on the driver's error shape.
    if (db?.code === SQLSTATE_FK && db.constraint === CABIN_FK) {
      throw new CrossTenantRefError();
    }
    throw e;
  }
}

export interface ListSeasonWeeksInput extends ScopeInput {
  tenantId: string;
  cabinId: string;
  /** Keep only weeks whose ISO year (the season) equals this value. */
  seasonYear: number;
}

/**
 * Read every materialized week of a cabin's season (allocated AND open rows),
 * ordered by week_start, with the owning lineage's name and anchor joined
 * through the same tenant-scoped connection (so the join is RLS-filtered too —
 * a foreign tenant simply sees no rows). Weeks with no backing row are absent;
 * run `materializeSeason` first to guarantee the full season is present.
 */
export async function listSeasonWeeks(
  input: ListSeasonWeeksInput,
): Promise<WeekRowFacts[]> {
  const scope = input.scope ?? { withTenant };
  const rows = await scope.withTenant(input.tenantId, (tx) => {
    const db = drizzleScoped(tx);
    return db
      .select({
        weekStart: weekReservations.weekStart,
        householdId: weekReservations.householdId,
        householdName: households.name,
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
          eq(weekReservations.tenantId, input.tenantId),
          eq(weekReservations.cabinId, input.cabinId),
          // Season filter: the ISO year of the week (a late-December week whose
          // Thursday is in January belongs to the NEXT season) — same rule as
          // listAllocations.
          sql`extract(isoyear from ${weekReservations.weekStart}) = ${input.seasonYear}`,
        ),
      )
      .orderBy(asc(weekReservations.weekStart));
  });

  return rows.map((row) => ({
    weekStart: row.weekStart,
    householdId: row.householdId,
    householdName: row.householdName,
    anchorUserId: row.anchorUserId,
    ownerUserId: row.ownerUserId,
    // The column is text; the schema CHECK restricts it to the three modes.
    consentMode: row.consentMode as ConsentMode,
  }));
}

export interface GetActorFactsInput extends ScopeInput {
  tenantId: string;
  userId: string;
}

/**
 * Resolve the viewing actor's policy facts under the tenant's RLS scope, or
 * null when the user is not a member (the grid then denies everything). The
 * household is the line the user anchors, if any — see the file header for why
 * non-anchor members resolve to a null household.
 */
export async function getActorFacts(
  input: GetActorFactsInput,
): Promise<ActorFacts | null> {
  const scope = input.scope ?? { withTenant };
  return scope.withTenant(input.tenantId, async (tx) => {
    const db = drizzleScoped(tx);

    const memberRows = await db
      .select({ role: memberships.role })
      .from(memberships)
      .where(
        and(
          eq(memberships.tenantId, input.tenantId),
          eq(memberships.userId, input.userId),
        ),
      )
      .limit(1);

    const row = memberRows[0];
    if (!row || (row.role !== "admin" && row.role !== "member")) {
      return null;
    }

    const anchored = await db
      .select({ householdId: households.id })
      .from(households)
      .where(
        and(
          eq(households.tenantId, input.tenantId),
          eq(households.anchorUserId, input.userId),
        ),
      )
      .limit(1);

    return {
      isMember: true,
      membershipRole: row.role,
      householdId: anchored[0]?.householdId ?? null,
      userId: input.userId,
    } satisfies ActorFacts;
  });
}

export interface GetCabinInput extends ScopeInput {
  tenantId: string;
}

/** Resolve the cabin the grid shows. v1 ships one cabin per tenant (schema
 *  comment), so this is the tenant's only cabin; deterministic by name for the
 *  multi-cabin case. Returns null when the tenant has no cabin. */
export interface CabinRef {
  id: string;
  name: string;
}

export async function getCabin(
  input: GetCabinInput,
): Promise<CabinRef | null> {
  const scope = input.scope ?? { withTenant };
  return scope.withTenant(input.tenantId, (tx) => {
    const db = drizzleScoped(tx);
    return db
      .select({ id: cabins.id, name: cabins.name })
      .from(cabins)
      .where(eq(cabins.tenantId, input.tenantId))
      .orderBy(asc(cabins.name))
      .limit(1)
      .then((rows) => rows[0] ?? null);
  });
}
