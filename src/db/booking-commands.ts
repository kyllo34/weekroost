import { and, eq } from "drizzle-orm";

import {
  evaluate,
  type ActorFacts,
  type PolicyDecision,
  type WeekFacts,
} from "../domain/policy";
import { isTuesdayStart } from "../domain/weeks";
import { InvalidWeekError } from "./allocations";
import { BookingConflictError, BookingDeniedError } from "./bookings";
import {
  drizzleScoped,
  withTenant,
  type TenantClient,
  type TenantScope,
} from "./client";
import { getActorFacts } from "./grid";
import { households, weekReservations } from "./schema";

/**
 * The authorize-shaped entry point for M3c's booking ACTIVITIES
 * (`src/activities/booking.ts`) — the one function `src/db/bookings.ts` does
 * not expose: an authorization check that performs NO write.
 *
 * Why this lives here and `src/db/bookings.ts` stays untouched (M3c brief
 * ownership): the review's binding condition (I-2) keeps `finalizeBooking`
 * callable only from the confirmed-transition path, and the activity layer
 * must re-check the actor's right to conclude a booking BEFORE it is allowed
 * to call it. That check re-uses the service layer's permission logic exactly
 * — the same `withTenant` RLS scope, the same `getActorFacts` fact load, the
 * same policy `evaluate` — but stops at the verdict. `finalizeBooking` keeps
 * its own internal re-evaluation, so the check is deliberate defense-in-depth
 * (the repo's layered fail-closed pattern), not a replacement.
 *
 * The shape mirrors `authorizeTenant()` in `src/lib/authz.ts` (verdict or
 * typed error, no data mutation), adapted to a workflow-supplied actor id:
 * there is no session/Headers here — the actor is the booking's member as
 * carried by the durable signal, and RLS is the tenant-scope backstop.
 */

/** The scope seam, same shape as every service entry point. */
interface ScopeInput {
  scope?: Pick<TenantScope, "withTenant">;
}

export interface AuthorizeFinalizeInput extends ScopeInput {
  tenantId: string;
  cabinId: string;
  weekStart: string;
  actorUserId: string;
}

/** One week row's facts for the policy evaluation, joined to its lineage
 *  anchor under the caller's tenant scope (mirrors the private read in
 *  `bookings.ts`; duplicated rather than exported from there per the M3c
 *  ownership rule that forbids touching that file). */
interface WeekRecord {
  householdId: string | null;
  anchorUserId: string | null;
  ownerUserId: string | null;
  consentMode: WeekFacts["consentMode"];
}

async function loadWeek(
  tx: TenantClient,
  tenantId: string,
  cabinId: string,
  weekStart: string,
): Promise<WeekRecord | null> {
  const rows = await drizzleScoped(tx)
    .select({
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
    householdId: row.householdId,
    anchorUserId: row.anchorUserId,
    ownerUserId: row.ownerUserId,
    consentMode: row.consentMode as WeekFacts["consentMode"],
  };
}

/**
 * May `actorUserId` conclude (finalize) this booking? Runs under `withTenant`
 * (RLS scope), loads actor + week facts fresh, and evaluates the consent
 * policy — the same permission logic `bookWeek`/`finalizeBooking` apply:
 *
 *   - no week row in this tenant scope   → BookingConflictError (fail-closed);
 *   - policy `denied` (e.g. not a member) → BookingDeniedError(reason);
 *   - anything else                      → the policy decision, read-only.
 *
 * A `notice`/`approval` decision is NOT a refusal here: the human gate lives
 * in the workflow, so a pending decision means the workflow's confirmed
 * transition cleared it. Only an outright `denied` — the same gate
 * `finalizeBooking` itself applies — blocks the commit.
 */
export async function authorizeBookingFinalization(
  input: AuthorizeFinalizeInput,
): Promise<PolicyDecision> {
  if (!isTuesdayStart(input.weekStart)) {
    throw new InvalidWeekError([input.weekStart]);
  }
  const scope = input.scope ?? { withTenant };

  return scope.withTenant(input.tenantId, async (tx) => {
    const week = await loadWeek(tx, input.tenantId, input.cabinId, input.weekStart);
    if (!week) {
      // Invisible under this scope: unmaterialized week or foreign cabin —
      // there is nothing here this actor could conclude a booking on.
      throw new BookingConflictError(input.weekStart);
    }

    const stored = await getActorFacts({
      tenantId: input.tenantId,
      userId: input.actorUserId,
      // Re-use the caller's open, RLS-scoped transaction (the same shim
      // bookings.ts uses: one connection, one scope, no nested BEGIN).
      scope: { withTenant: async (_t, fn) => fn(tx) },
    });
    const actor: ActorFacts = stored ?? {
      isMember: false,
      membershipRole: "member",
      householdId: null,
      userId: input.actorUserId,
    };

    const { decision, reason } = evaluate(actor, {
      householdId: week.householdId,
      anchorUserId: week.anchorUserId,
      ownerUserId: week.ownerUserId,
      consentMode: week.consentMode,
    });

    if (decision === "denied") throw new BookingDeniedError(reason);
    return decision;
  });
}
