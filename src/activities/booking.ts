import { authorizeBookingFinalization } from "../db/booking-commands";
import { finalizeBooking as finalizeBookingRow } from "../db/bookings";

/**
 * The booking ACTIVITY implementations (M3c) — the only worker-side code
 * allowed to reach the DB commit path.
 *
 * Layering (the review's binding condition I-2, restated here where it is
 * enforced):
 *
 *  - `finalizeBooking` (the DB commit) is reached through exactly ONE call
 *    site: `finalizeBookingActivity` below, which `BookingWorkflow` runs ONLY
 *    on a transition to `confirmed`. Nothing under `src/app/` imports this
 *    module or `finalizeBooking` (the acceptance suite pins that with a
 *    static import scan).
 *  - SIGNAL AUTHORIZATION lives here, not in the workflow: before the commit,
 *    the activity RE-CHECKS the actor's right to conclude this booking via
 *    `authorizeBookingFinalization` (the authorize-shaped, read-only entry
 *    point in `src/db/booking-commands.ts`, which re-runs the service layer's
 *    policy logic on freshly loaded facts). A signal that reached the machine
 *    but no longer survives policy re-evaluation (e.g. the actor's membership
 *    lapsed mid-window) fails HERE — before any write — with the typed
 *    `BookingDeniedError`; `finalizeBookingRow` then re-evaluates a second
 *    time inside its own transaction (defense-in-depth, same layering as the
 *    sibling services).
 *
 * Worker-side only: this module is imported by `src/temporal/worker.ts` (and
 * type-only by the workflow for the activity proxy); the Next.js app never
 * bundles it.
 */

/** Everything one booking workflow needs to address the DB row and its
 *  actor — passed verbatim from the workflow's seed. */
export interface BookingActivityInput {
  tenantId: string;
  cabinId: string;
  weekStart: string;
  /** The booking actor — the member whose booking the workflow concludes. */
  actorUserId: string;
  /** The booking's ISO start instant (the consent-window anchor). */
  start: string;
}

/** What the workflow needs back from the commit — the machine's terminal
 *  status (the payload stays tiny; the DB state is the source of truth). */
export interface FinalizeActivityResult {
  status: "confirmed";
}

export interface ReminderMarkerInput {
  tenantId: string;
  cabinId: string;
  weekStart: string;
  actorUserId: string;
  /** The ISO instant the reminder deadline pointed at (from the machine). */
  dueAt: string;
}

export interface ReminderMarkerResult {
  kind: "booking_reminder";
  /** Always false today — M4 implements real delivery and flips it. */
  delivered: boolean;
  tenantId: string;
  cabinId: string;
  weekStart: string;
  actorUserId: string;
  dueAt: string;
}

/**
 * The activity signatures the workflow's `proxyActivities` mirrors. Declared
 * as an interface so the workflow depends on THIS type only (`import type`)
 * and the DB-importing implementation never enters the workflow bundle.
 */
export interface BookingActivities {
  finalizeBooking(input: BookingActivityInput): Promise<FinalizeActivityResult>;
  reminderMarker(input: ReminderMarkerInput): Promise<ReminderMarkerResult>;
}

/**
 * Commit a confirmed booking: authorize, then set the durable holder.
 *
 * The typed errors (`BookingDeniedError`, `BookingConflictError`,
 * `InvalidWeekError`, `CrossTenantRefError`) propagate as application errors
 * the workflow marks non-retryable — a policy denial or a lost first-come
 * race is permanent, not transient, and retries would just re-run the same
 * verdict.
 */
export const finalizeBookingActivity: BookingActivities["finalizeBooking"] =
  async (input) => {
    // (1) Signal authorization — re-check the actor's right to conclude
    //     BEFORE the commit is attempted (a denial writes nothing).
    await authorizeBookingFinalization({
      tenantId: input.tenantId,
      cabinId: input.cabinId,
      weekStart: input.weekStart,
      actorUserId: input.actorUserId,
    });

    // (2) The commit — the ONLY call to `finalizeBooking` anywhere in the
    //     worker. It re-evaluates policy again inside its transaction and
    //     applies the idempotent conditional owner-set (PLAN §9).
    const state = await finalizeBookingRow({
      tenantId: input.tenantId,
      cabinId: input.cabinId,
      weekStart: input.weekStart,
      actorUserId: input.actorUserId,
      start: input.start,
    });
    if (state.status !== "confirmed") {
      // Unreachable today (finalizeBooking's contract: terminal `confirmed`
      // or a typed throw) — pinned rather than cast so a future widening of
      // the service's return can never silently reach the workflow.
      throw new Error(`finalizeBooking returned ${state.status}`);
    }
    return { status: state.status };
  };

/**
 * Reminder marker — the NOTIFICATION SEAM (explicit M3c scope decision).
 *
 * PLAN §3 row 3 wants a reminder at T−2 d of an open approval request. Actual
 * delivery (inbox row / web push / email) is M4 (notifications + deliveries +
 * DLQ) and is deliberately NOT implemented here. This activity is the durable
 * marker that the reminder deadline fired: the workflow runs it once per
 * reminder, so M4 can either react to this activity's completion or replace
 * its body with real delivery — the timer authority (the machine) and the
 * wake-up schedule already are correct and need no change.
 *
 * Today it records the marker in the activity result (visible in the workflow
 * history via Temporal UI) and logs it. It performs no DB write and never
 * fails the booking.
 */
export const reminderMarkerActivity: BookingActivities["reminderMarker"] =
  async (input) => {
    const marker: ReminderMarkerResult = {
      kind: "booking_reminder",
      delivered: false, // M4 flips this by implementing real delivery here.
      ...input,
    };
    console.info(
      `booking reminder marker (delivery lands in M4): ${JSON.stringify(marker)}`,
    );
    return marker;
  };

/** The activity map the worker registers under the queue. */
export const activities = {
  finalizeBooking: finalizeBookingActivity,
  reminderMarker: reminderMarkerActivity,
};
