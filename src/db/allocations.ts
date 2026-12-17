import { and, asc, eq, inArray, isNotNull, sql } from "drizzle-orm";

import type { ConsentMode } from "../domain/policy";
import { drizzleScoped, withTenant, type TenantClient, type TenantScope } from "./client";
import { households, weekReservations } from "./schema";

/**
 * The allocations service (M2b, PLAN §3/§5): pre-allocating weeks to
 * lineages. In the shipped schema an allocation is a `week_reservations`
 * row WITH `household_id` set (M1c merged PLAN's allocations concept into
 * that table); an OPEN week is simply the absence of such a row —
 * materializing open weeks is M2c's job, not this module's.
 *
 * All traffic runs through the RLS-bound request role via withTenant()
 * (`SET LOCAL app.tenant_id` per transaction). The optional `scope` input
 * field is the repo's established test seam (same pattern as
 * authorize()/authorizeTenant() in src/lib/authz.ts): integration tests
 * point it at a scratch database, application code never passes it.
 *
 * Cross-tenant references (another tenant's cabin or household) are NOT
 * proven here via RLS invisibility — RLS does not constrain FK values. The
 * composite `(tenant_id, cabin_id)` / `(tenant_id, household_id)` FKs from
 * M1d reject them at the database on insert; this module catches those FK
 * violations and maps them to the typed CrossTenantRefError.
 */

/** Constraint names from the shipped migrations (0001), used to map
 *  database errors to the typed errors below. */
const CABIN_FK = "week_reservations_tenant_cabin_fk";
const HOUSEHOLD_FK = "week_reservations_tenant_household_fk";
const SQLSTATE_UNIQUE = "23505";
const SQLSTATE_FK = "23503";

/** Weeks already allocated on that cabin (the unique guard of PLAN §9). */
export class AllocationConflictError extends Error {
  constructor(readonly weekStarts: string[]) {
    super(`Weeks already allocated on this cabin: ${weekStarts.join(", ")}`);
    this.name = "AllocationConflictError";
  }
}

/** A requested week_start is not a canonical Tuesday (PLAN §3). */
export class InvalidWeekError extends Error {
  constructor(readonly weekStarts: string[]) {
    super(`Week starts must be Tuesdays, got: ${weekStarts.join(", ")}`);
    this.name = "InvalidWeekError";
  }
}

/** The referenced cabin/household belongs to (or is) another tenant. */
export class CrossTenantRefError extends Error {
  constructor(message = "Cabin or household belongs to another tenant.") {
    super(message);
    this.name = "CrossTenantRefError";
  }
}

/** The scope seam, shared by every entry point (see file header). */
interface ScopeInput {
  scope?: Pick<TenantScope, "withTenant">;
}

export interface Allocation {
  weekStart: string;
  householdId: string;
  householdName: string;
  consentMode: string;
  ownerUserId: string | null;
}

/** Canonical Tuesday-start week check (PLAN §3): exact ISO calendar date,
 *  ISODOW 2, evaluated in UTC so no local-timezone drift can creep in. */
function isTuesdayStart(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  // Round-trip rejects overflowing literals like "2027-02-30".
  if (Number.isNaN(date.getTime()) || !date.toISOString().startsWith(value)) {
    return false;
  }
  return date.getUTCDay() === 2;
}

/**
 * Pull the SQLSTATE + constraint name off a driver error. drizzle wraps
 * driver errors, so the PostgresError fields may live on `cause` (same
 * walk identity.test.ts documents); the cause-chain scan keeps that robust.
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

export interface AllocateWeeksInput extends ScopeInput {
  tenantId: string;
  cabinId: string;
  householdId: string;
  weekStarts: string[];
  /** Lineage-level consent mode (PLAN §3); defaults to `notice`. */
  consentMode?: ConsentMode;
}

/**
 * Pre-allocate `weekStarts` on `cabinId` to the lineage `householdId`.
 * ALL-OR-NOTHING: one transaction, so a failure anywhere leaves no partial
 * allocation. Returns the inserted reservation ids (one per requested week;
 * not ordered — the week_start-to-id mapping is the caller's to keep).
 *
 * Order of checks: Tuesdays first (pure), then a clash query for the
 * AllocationConflictError payload, then the insert — the unique index on
 * (tenant, cabin, week_start) inside the transaction is the race guard
 * (PLAN §9): a concurrent winner commits between check and insert, its
 * 23505 fails this transaction, and the loser re-reports the clash inside
 * a savepoint so the error payload stays exact.
 */
export async function allocateWeeks(
  input: AllocateWeeksInput,
): Promise<string[]> {
  if (input.weekStarts.length === 0) return [];

  const invalid = [...new Set(input.weekStarts.filter((w) => !isTuesdayStart(w)))];
  if (invalid.length > 0) throw new InvalidWeekError(invalid);

  // A week listed twice clashes with its own insert — same meaning as an
  // already-allocated week; report it before touching the database.
  const dupes = [
    ...new Set(
      input.weekStarts.filter((w, i) => input.weekStarts.indexOf(w) !== i),
    ),
  ];
  if (dupes.length > 0) throw new AllocationConflictError(dupes);

  const weeks = [...input.weekStarts].sort();
  const consentMode = input.consentMode ?? "notice";
  const scope = input.scope ?? { withTenant };

  const clashQuery = (tx: TenantClient) =>
    drizzleScoped(tx)
      .select({ weekStart: weekReservations.weekStart })
      .from(weekReservations)
      .where(
        and(
          eq(weekReservations.tenantId, input.tenantId),
          eq(weekReservations.cabinId, input.cabinId),
          inArray(weekReservations.weekStart, weeks),
        ),
      );

  return scope.withTenant(input.tenantId, async (tx) => {
    try {
      const clash = await clashQuery(tx);
      if (clash.length > 0) {
        throw new AllocationConflictError(clash.map((r) => r.weekStart));
      }

      let inserted: { id: string; weekStart: string }[];
      try {
        // Savepoint: a raced unique violation aborts only the insert, so the
        // transaction survives to re-query the exact clashing weeks.
        inserted = await tx.savepoint((sp) =>
          drizzleScoped(sp)
            .insert(weekReservations)
            .values(
              weeks.map((weekStart) => ({
                tenantId: input.tenantId,
                cabinId: input.cabinId,
                householdId: input.householdId,
                weekStart,
                consentMode,
              })),
            )
            .returning({
              id: weekReservations.id,
              weekStart: weekReservations.weekStart,
            }),
        );
      } catch (e) {
        if (sqlError(e)?.code === SQLSTATE_UNIQUE) {
          // Raced: the pre-check saw no clash, another transaction won the
          // week. Its rows are committed by now (the unique check only fails
          // once the concurrent inserter commits), so this query sees them.
          const raced = await clashQuery(tx);
          throw new AllocationConflictError(
            raced.length > 0 ? raced.map((r) => r.weekStart) : weeks,
          );
        }
        throw e;
      }

      return inserted.map((r) => r.id);
    } catch (e) {
      const db = sqlError(e);
      if (
        db?.code === SQLSTATE_FK &&
        (db.constraint === CABIN_FK || db.constraint === HOUSEHOLD_FK)
      ) {
        throw new CrossTenantRefError();
      }
      throw e;
    }
  });
}

export interface ReleaseWeeksInput extends ScopeInput {
  tenantId: string;
  cabinId: string;
  weekStarts: string[];
}

/**
 * Release the allocations (household-set rows) on `cabinId` for these
 * weeks. Returns the number of rows deleted; releasing an unallocated week
 * is a no-op counted 0, never an error. Open rows (household_id NULL) are
 * NOT allocations and are left alone — that surface is M2c's.
 */
export async function releaseWeeks(input: ReleaseWeeksInput): Promise<number> {
  // Only Tuesdays can ever have matched a row (the schema CHECK says every
  // week_start is a Tuesday); anything else is definitionally unallocated.
  const weeks = [...new Set(input.weekStarts.filter(isTuesdayStart))];
  if (weeks.length === 0) return 0;

  const scope = input.scope ?? { withTenant };
  const deleted = await scope.withTenant(input.tenantId, (tx) =>
    drizzleScoped(tx)
      .delete(weekReservations)
      .where(
        and(
          eq(weekReservations.tenantId, input.tenantId),
          eq(weekReservations.cabinId, input.cabinId),
          isNotNull(weekReservations.householdId),
          inArray(weekReservations.weekStart, weeks),
        ),
      )
      .returning({ id: weekReservations.id }),
  );
  return deleted.length;
}

export interface ListAllocationsInput extends ScopeInput {
  tenantId: string;
  cabinId: string;
  /** Keep only weeks whose ISO year (the season) equals this value. */
  seasonYear?: number;
}

/**
 * List the allocations on `cabinId`, ordered by week_start. The household
 * name is joined through the same tenant-scoped connection (so the join is
 * RLS-filtered too — a foreign tenant simply sees no rows).
 */
export async function listAllocations(
  input: ListAllocationsInput,
): Promise<Allocation[]> {
  const scope = input.scope ?? { withTenant };
  const rows = await scope.withTenant(input.tenantId, (tx) => {
    const db = drizzleScoped(tx);
    return db
      .select({
        weekStart: weekReservations.weekStart,
        householdId: weekReservations.householdId,
        householdName: households.name,
        consentMode: weekReservations.consentMode,
        ownerUserId: weekReservations.ownerUserId,
      })
      .from(weekReservations)
      .innerJoin(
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
          isNotNull(weekReservations.householdId),
          // Season filter: the ISO year of the week (a late-December week
          // whose Thursday is in January belongs to the NEXT season).
          ...(input.seasonYear === undefined
            ? []
            : [sql`extract(isoyear from ${weekReservations.weekStart}) = ${input.seasonYear}`]),
        ),
      )
      .orderBy(asc(weekReservations.weekStart));
  });

  return rows.map((row) => ({
    weekStart: row.weekStart,
    // The household_id IS NOT NULL filter + the inner join above make this
    // total; the column type just can't say so.
    householdId: row.householdId as string,
    householdName: row.householdName,
    consentMode: row.consentMode,
    ownerUserId: row.ownerUserId,
  }));
}
