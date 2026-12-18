import { and, asc, gte, inArray, isNotNull, eq } from "drizzle-orm";

import type { ConsentMode } from "../domain/policy";
import { isTuesdayStart } from "../domain/weeks";
import { drizzleScoped, withTenant, type TenantScope } from "./client";
import { getActorFacts } from "./grid";
import {
  cabins,
  households,
  notificationDeliveries,
  weekReservations,
} from "./schema";

/**
 * The member-dashboard query module (M5a, PLAN §6/§8) — three plain,
 * tenant-scoped reads for the member landing page: MY WEEKS (the viewer's
 * household's booked weeks), AWAITING MY APPROVAL (approval requests THIS
 * viewer must answer) and UPCOMING (the tenant's confirmed bookings,
 * soonest-first). Everything runs through the RLS-bound request role via
 * withTenant + drizzleScoped, carries the repo's `scope` test seam, and adds
 * NO tables/migrations (the brief forbids them unless a query is impossible
 * otherwise — see the derivation notes below).
 *
 * Derivation notes (what the DB can honestly say about each panel):
 *
 *  - Standing rule (M3b/M3c): a PENDING booking is durable WORKFLOW STATE
 *    owned by BookingWorkflow — never a DB column. The web surface cannot
 *    reach the worker graph (the static scan in workflows/booking.test.ts
 *    fails the suite otherwise), so no panel may query Temporal state here.
 *
 *  - MY WEEKS therefore reads the durable outcomes: `week_reservations` rows
 *    whose `household_id` is the viewer's household. Household resolution
 *    REUSES `getActorFacts` (grid.ts) — the same anchor-only lineage link the
 *    policy/grid layers use — so a non-anchor member resolves to no household
 *    and gets an honest empty list (the recorded schema limitation, not a bug
 *    to work around here). Holder state + upcoming/past derive from the row
 *    itself; consent-window deadlines are workflow state and stay out of this
 *    panel (they arrive with the signal routes, not the dashboard).
 *
 *  - AWAITING MY APPROVAL derives from the M4 notification seam: the ONLY
 *    DB-durable trace that an approval-requested booking exists is the
 *    `approval_requested` / `reminder` delivery rows the pipeline writes
 *    (PLAN §6: approval → fan-out notification; the workflow's reminder timer
 *    fires exactly while a request is unanswered). Query shape reuses the
 *    inbox's recipient-pinned read (notifications.ts's listInbox contract);
 *    each payloadRef (`booking:<cabinId>:<weekStart>` — the convention the
 *    schema header + dispatch's payloadRefFor define) is resolved back to its
 *    week row UNDER RLS, and the viewer is shown a request only when they are
 *    the OWNING LINEAGE'S ANCHOR — the human gate that answers every other
 *    line's request (households.anchorUserId's schema contract; policy rule 5
 *    grants nobody else authority over another line, tenant admins included).
 *    Fail closed everywhere: a malformed or RLS-invisible week ref drops its
 *    row rather than guessing. A request RESOLVES out of the panel once the
 *    week carries a durable holder (the confirm commit landed); a declined or
 *    expired request leaves no DB trace until its terminal-kind producer
 *    ships (M4's recorded deferral) — recorded here, not silently patched.
 *
 *  - UPCOMING is the tenant-wide CONFIRMED view: rows with a durable holder
 *    whose week has not ended yet (week_start >= the current week's Tuesday),
 *    soonest-first. Member-visible scope is exactly what authorizeTenant +
 *    RLS already allow — every member of the tenant sees the tenant's own
 *    confirmed bookings (same breadth class as the week grid's season read),
 *    and nothing wider: the tenant filter is explicit AND RLS-backed.
 */

/** The scope seam, shared by every entry point (see file header). */
interface ScopeInput {
  scope?: Pick<TenantScope, "withTenant">;
}

/** Kinds whose delivery rows mark a booking request as awaiting an answer. */
const APPROVAL_EVENT_KINDS = ["approval_requested", "reminder"] as const;

/** Parse a delivery payloadRef (`booking:<cabinId>:<weekStart>`, the
 *  convention documented in the schema header and produced by the dispatch
 *  layer's payloadRefFor). Returns null on ANY malformed shape — callers
 *  drop the row fail-closed instead of guessing at a week. */
function parseWeekRef(
  payloadRef: string,
): { cabinId: string; weekStart: string } | null {
  const parts = payloadRef.split(":");
  if (parts.length !== 3 || parts[0] !== "booking") return null;
  const cabinId = parts[1];
  const weekStart = parts[2];
  if (!cabinId || !isTuesdayStart(weekStart)) return null;
  return { cabinId, weekStart };
}

/** The canonical Tuesday starting the UTC week containing `instant` — the
 *  "this week is still upcoming" boundary for the date flags. Mirrors the UTC
 *  arithmetic of src/domain/weeks.ts (whose helpers are not exported; that
 *  module sits outside this brief's ownership, so the tiny sibling stays
 *  local rather than cross-importing). */
function tuesdayOf(instant: string): string {
  const date = new Date(instant);
  if (Number.isNaN(date.getTime())) {
    throw new Error(
      `dashboard: now must be a parseable ISO 8601 timestamp, got ${JSON.stringify(instant)}`,
    );
  }
  const isoDay = ((date.getUTCDay() + 6) % 7) + 1; // Monday=1 … Sunday=7
  const tuesday = Date.UTC(
    date.getUTCFullYear(),
    date.getUTCMonth(),
    date.getUTCDate() + (2 - isoDay),
  );
  return new Date(tuesday).toISOString().slice(0, 10);
}

/* ─── Panel 1: MY WEEKS ────────────────────────────────────────────────────── */

export interface ListMyWeeksInput extends ScopeInput {
  tenantId: string;
  userId: string;
  /** Injected clock instant (ISO) for the upcoming/past flags; default now. */
  now?: string;
}

/** One household week row projected for the dashboard. */
export interface MyWeekRow {
  weekStart: string;
  /** Null only if the cabin row is RLS-invisible (cannot happen under the
   *  composite FK cascade — kept nullable so the UI degrades visibly). */
  cabinName: string | null;
  /** The durable holder, or null when the allocated week is still unheld. */
  holderUserId: string | null;
  heldByViewer: boolean;
  /** The stored lineage-level consent mode (policy rule 4c's input). */
  consentMode: ConsentMode;
  /** True when the week starts today or later (UTC week comparison). */
  upcoming: boolean;
}

/**
 * The requesting user's household's weeks: week, cabin, holder state and the
 * upcoming/past flag. Household resolution goes through getActorFacts (the
 * anchor-only lineage link — the recorded schema limitation), inside ONE
 * RLS-scoped transaction (the same tx-reuse shim bookings.ts uses: one
 * connection, one scope, no nested BEGIN).
 */
export async function listMyWeeks(
  input: ListMyWeeksInput,
): Promise<MyWeekRow[]> {
  const scope = input.scope ?? { withTenant };
  const cutoff = tuesdayOf(input.now ?? new Date().toISOString());

  return scope.withTenant(input.tenantId, async (tx) => {
    const facts = await getActorFacts({
      tenantId: input.tenantId,
      userId: input.userId,
      // Re-use the caller's open, RLS-scoped transaction (bookings.ts shim).
      scope: { withTenant: async (_t, fn) => fn(tx) },
    });
    // No membership, or no lineage link (the anchor-only limitation): the
    // viewer has no household weeks to show — an honest empty list, which the
    // UI renders as its empty state. Never widen this to "all tenant weeks".
    if (!facts || facts.householdId === null) return [];

    const rows = await drizzleScoped(tx)
      .select({
        weekStart: weekReservations.weekStart,
        cabinName: cabins.name,
        holderUserId: weekReservations.ownerUserId,
        consentMode: weekReservations.consentMode,
      })
      .from(weekReservations)
      .leftJoin(
        cabins,
        and(
          eq(cabins.id, weekReservations.cabinId),
          eq(cabins.tenantId, weekReservations.tenantId),
        ),
      )
      .where(
        and(
          eq(weekReservations.tenantId, input.tenantId),
          eq(weekReservations.householdId, facts.householdId),
        ),
      )
      .orderBy(asc(weekReservations.weekStart));

    return rows.map((row) => ({
      weekStart: row.weekStart,
      cabinName: row.cabinName,
      holderUserId: row.holderUserId,
      heldByViewer: row.holderUserId === input.userId,
      // The column is text; the schema CHECK restricts it to the three modes.
      consentMode: row.consentMode as ConsentMode,
      upcoming: row.weekStart >= cutoff, // canonical YYYY-MM-DD compares lexically
    }));
  });
}

/* ─── Panel 2: AWAITING MY APPROVAL ────────────────────────────────────────── */

export interface ListApprovalQueueInput extends ScopeInput {
  tenantId: string;
  userId: string;
  limit?: number;
}

/** One unresolved approval request projected for the dashboard. */
export interface ApprovalRequestRow {
  weekStart: string;
  cabinName: string | null;
  /** When the earliest request event for this week landed (asked-at). */
  requestedAt: Date;
  /** Producer-stamped answer deadline when one exists (reminder rows carry
   *  `dueAt` in their payload); null when the pipeline stamped none. */
  dueAt: string | null;
  /** How many distinct approval-event rows point at this week. */
  eventCount: number;
}

/**
 * Approval requests THIS viewer must answer, soonest-week-first. Derivation
 * and gates (see the file header): recipient-pinned delivery rows of the
 * approval kinds → payloadRef resolved to a visible week row under RLS →
 * the viewer must be the owning lineage's anchor → the week must still be
 * unheld (a durable holder means the request resolved into a confirmed
 * commit). Everything else drops out fail-closed.
 */
export async function listApprovalQueue(
  input: ListApprovalQueueInput,
): Promise<ApprovalRequestRow[]> {
  const scope = input.scope ?? { withTenant };

  return scope.withTenant(input.tenantId, async (tx) => {
    const db = drizzleScoped(tx);

    // The recipient-pinned read (listInbox's contract, narrowed to the
    // approval kinds): oldest first so `requestedAt` is the FIRST ask.
    const deliveries = await db
      .select({
        payloadRef: notificationDeliveries.payloadRef,
        payload: notificationDeliveries.payload,
        createdAt: notificationDeliveries.createdAt,
      })
      .from(notificationDeliveries)
      .where(
        and(
          eq(notificationDeliveries.tenantId, input.tenantId),
          eq(notificationDeliveries.userId, input.userId),
          eq(notificationDeliveries.channel, "in_app"),
          inArray(notificationDeliveries.kind, [...APPROVAL_EVENT_KINDS]),
        ),
      )
      .orderBy(asc(notificationDeliveries.createdAt))
      .limit(input.limit ?? 100);

    // Group by week-ref; malformed refs drop silently (fail closed).
    const groups = new Map<
      string,
      {
        cabinId: string;
        weekStart: string;
        requestedAt: Date;
        dueAt: string | null;
        eventCount: number;
      }
    >();
    for (const delivery of deliveries) {
      const ref = parseWeekRef(delivery.payloadRef);
      if (!ref) continue;
      const key = `${ref.cabinId}:${ref.weekStart}`;
      const group = groups.get(key) ?? {
        cabinId: ref.cabinId,
        weekStart: ref.weekStart,
        requestedAt: delivery.createdAt,
        dueAt: null,
        eventCount: 0,
      };
      group.eventCount += 1;
      if (group.dueAt === null) {
        // jsonb payload: the reminder producer stamps `dueAt` (the workflow's
        // nextTimer deadline); anything else is ignored, never trusted blindly.
        const due = (delivery.payload as { dueAt?: unknown } | null)?.dueAt;
        if (typeof due === "string") group.dueAt = due;
      }
      groups.set(key, group);
    }
    if (groups.size === 0) return [];

    const cabinIds = [...new Set([...groups.values()].map((g) => g.cabinId))];
    const weekStarts = [
      ...new Set([...groups.values()].map((g) => g.weekStart)),
    ];

    // Resolve the refs back to week rows UNDER RLS, with the lineage anchor
    // and cabin joined (the same composite-safe join shape bookings/grid use).
    const weeks = await db
      .select({
        cabinId: weekReservations.cabinId,
        weekStart: weekReservations.weekStart,
        cabinName: cabins.name,
        anchorUserId: households.anchorUserId,
        ownerUserId: weekReservations.ownerUserId,
      })
      .from(weekReservations)
      .leftJoin(
        households,
        and(
          eq(households.id, weekReservations.householdId),
          eq(households.tenantId, weekReservations.tenantId),
        ),
      )
      .leftJoin(
        cabins,
        and(
          eq(cabins.id, weekReservations.cabinId),
          eq(cabins.tenantId, weekReservations.tenantId),
        ),
      )
      .where(
        and(
          eq(weekReservations.tenantId, input.tenantId),
          inArray(weekReservations.cabinId, cabinIds),
          inArray(weekReservations.weekStart, weekStarts),
        ),
      );

    const result: ApprovalRequestRow[] = [];
    for (const week of weeks) {
      const group = groups.get(`${week.cabinId}:${week.weekStart}`);
      if (!group) continue; // belt-and-braces: exact pair only
      // THE approver gate: the owning lineage's anchor answers other lines'
      // requests (households.anchorUserId's contract; policy rule 5 grants no
      // one else — tenant admins included — authority over another line).
      if (week.anchorUserId === null || week.anchorUserId !== input.userId) {
        continue;
      }
      // Resolved check: a durable holder means the confirmed commit landed —
      // the request is no longer awaiting anyone. (Declined/expired requests
      // leave no DB trace until their terminal-kind producer ships — the
      // recorded M4 deferral; see the file header.)
      if (week.ownerUserId !== null) continue;
      result.push({
        weekStart: week.weekStart,
        cabinName: week.cabinName,
        requestedAt: group.requestedAt,
        dueAt: group.dueAt,
        eventCount: group.eventCount,
      });
    }

    // Soonest week first — the panel's natural reading order.
    result.sort((a, b) => a.weekStart.localeCompare(b.weekStart));
    return result;
  });
}

/* ─── Panel 3: UPCOMING ────────────────────────────────────────────────────── */

export interface ListUpcomingBookingsInput extends ScopeInput {
  tenantId: string;
  userId: string;
  /** Injected clock instant (ISO) for the cutoff; default now. */
  now?: string;
  limit?: number;
}

/** One confirmed booking projected for the dashboard. */
export interface UpcomingBookingRow {
  weekStart: string;
  cabinName: string | null;
  /** Always set by definition (a confirmed booking carries a holder). */
  holderUserId: string;
  heldByViewer: boolean;
}

/**
 * The tenant's CONFIRMED bookings, soonest-first: rows with a durable holder
 * whose week has not ended yet (week_start >= the current week's Tuesday).
 * Member-visible scope is exactly authorizeTenant + RLS's breadth — every
 * member of THIS tenant sees THIS tenant's confirmed bookings; the explicit
 * tenant filter keeps it from ever going wider, and RLS makes foreign rows
 * invisible even if the filter were dropped.
 */
export async function listUpcomingBookings(
  input: ListUpcomingBookingsInput,
): Promise<UpcomingBookingRow[]> {
  const scope = input.scope ?? { withTenant };
  const cutoff = tuesdayOf(input.now ?? new Date().toISOString());

  const rows = await scope.withTenant(input.tenantId, (tx) => {
    const db = drizzleScoped(tx);
    return db
      .select({
        weekStart: weekReservations.weekStart,
        cabinName: cabins.name,
        holderUserId: weekReservations.ownerUserId,
      })
      .from(weekReservations)
      .innerJoin(
        cabins,
        and(
          eq(cabins.id, weekReservations.cabinId),
          eq(cabins.tenantId, weekReservations.tenantId),
        ),
      )
      .where(
        and(
          eq(weekReservations.tenantId, input.tenantId),
          isNotNull(weekReservations.ownerUserId), // confirmed ⇔ durable holder
          gte(weekReservations.weekStart, cutoff), // week not ended yet
        ),
      )
      .orderBy(asc(weekReservations.weekStart))
      .limit(input.limit ?? 20);
  });

  return rows.map((row) => ({
    weekStart: row.weekStart,
    cabinName: row.cabinName,
    // The WHERE pins a non-null holder; this is the single narrowing point
    // (same convention as notifications.ts's asDelivery).
    holderUserId: row.holderUserId as string,
    heldByViewer: row.holderUserId === input.userId,
  }));
}