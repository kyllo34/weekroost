/**
 * The booking lifecycle machine (M3b, PLAN §3) — pure.
 *
 * Companion to `src/domain/policy.ts`: `evaluate()` decides HOW a booking may
 * be taken (`auto | notice | approval | denied`); this module is what happens
 * next — the durable lifecycle that decision starts. Like the policy engine it
 * is facts-in / state-out with zero I/O: no DB, no tenant context, and no
 * clock of its own. Every instant that matters (`start`, `now`) is passed in by
 * the caller, so the machine is deterministic and unit-testable at every
 * boundary (the M3c Temporal workflow supplies the real clock and drives the
 * timers it derives from `nextTimer`).
 *
 * Durable-pending state lives HERE as a value, not in the database (the brief
 * is explicit: NO new tables): a `pending_notice` / `awaiting_approval` booking
 * is workflow state owned by M3c's `BookingWorkflow`. The DB service
 * (`src/db/bookings.ts`) only commits the two *terminal* outcomes that have a
 * DB-visible effect — a confirmed holder and a released holder.
 *
 * Rule set, each cited to PLAN §3:
 *
 *   auto    → CONFIRMED immediately.            §3 row 1 (owner/admin) & row 4
 *             (open week, first-come).             (Instant booking)
 *   notice  → PENDING_NOTICE. A 48 h veto window runs from `start`; the lineage
 *             anchor may VETO inside the window → CANCELLED. When the window
 *             lapses with no veto the booking AUTO-FINALIZES → CONFIRMED.
 *                                                  §3 row 2 (48 h notice window)
 *   approval→ AWAITING_APPROVAL. A 7-day durable window runs from `start`;
 *             APPROVE → CONFIRMED, DECLINE → DECLINED, and window lapse with no
 *             answer → EXPIRED. A reminder is due at start + 5 d (= 2 d before
 *             the deadline, PLAN's "reminder at T−2 d").
 *                                                  §3 row 3 (7-day timer)
 *   denied  → DENIED, terminal, no transitions.   (policy-computed; §3)
 *
 * Idempotence (PLAN §9 "workflow signals are idempotent"): an event that does
 * not apply to the current state is a no-op that returns the SAME state object
 * (identity-equal). A re-delivered signal — a double-tapped approve, a retried
 * expire — therefore changes nothing. This is what lets M3c replay history and
 * retry safely.
 */

import type { PolicyDecision } from "./policy";

/** A lifecycle event M3c (or a user action it fronts) applies to a booking. */
export type BookingEvent = "veto" | "approve" | "decline" | "expire" | "finalize";

/**
 * The machine's status vocabulary.
 *
 * These names follow PLAN §5's booking-status sketch with two adjudications
 * (recorded in the handoff; §5 is a sketch and the policy signature was already
 * allowed to supersede it — decision log 2026-12-16):
 *  - the notice veto is `cancelled` (the brief's word for "a veto ends the
 *    booking") rather than §5's `vetoed`;
 *  - `denied` (never stored as a booking in §5) is the machine's terminal
 *    "no booking was ever opened" state, and `declined` names an approval a
 *    human explicitly turned down.
 */
export type BookingStatus =
  | "confirmed"
  | "pending_notice"
  | "awaiting_approval"
  | "cancelled"
  | "declined"
  | "expired"
  | "denied";

/** The durable value of a booking: its status, its start instant, and the
 *  policy decision that opened it. Immutable — every transition returns a new
 *  object (or the same one, for a no-op). */
export interface BookingState {
  readonly status: BookingStatus;
  /** The policy decision this booking started from (a full `PolicyDecision`). */
  readonly decision: PolicyDecision;
  /** ISO 8601 instant the booking (and its consent window) began. */
  readonly start: string;
}

/** Notice veto window: 48 h (PLAN §3 row 2). */
const NOTICE_WINDOW_MS = 48 * 60 * 60 * 1000;
/** Approval durable window: 7 days (PLAN §3 row 3). */
const APPROVAL_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
/** Approval reminder: 5 days after start = 2 days before the 7-day deadline
 *  (PLAN §3 row 3 "reminder at T−2 d"). */
const REMINDER_OFFSET_MS = 5 * 24 * 60 * 60 * 1000;

/** Terminal (absorbing) states: no event ever leaves them. */
const TERMINAL: ReadonlySet<BookingStatus> = new Set([
  "confirmed",
  "cancelled",
  "declined",
  "expired",
  "denied",
]);

/** Parse an ISO instant to epoch ms; throws on a malformed stamp. */
function instant(label: string, value: string): number {
  const ms = Date.parse(value);
  if (Number.isNaN(ms)) {
    throw new Error(`booking: ${label} must be a parseable ISO 8601 timestamp, got ${JSON.stringify(value)}`);
  }
  return ms;
}

/** The end of a window that began at `startMs`. */
function windowEnd(startMs: number, windowMs: number): number {
  return startMs + windowMs;
}

/**
 * Open a booking from a policy `decision`, at the ISO instant `start`.
 *
 *  - `auto`     → a CONFIRMED booking (already final).     §3 rows 1 & 4
 *  - `notice`   → PENDING_NOTICE (veto window open).        §3 row 2
 *  - `approval` → AWAITING_APPROVAL (approval window open). §3 row 3
 *  - `denied`   → DENIED (terminal).                        §3 (policy-computed)
 */
export function startBooking(decision: PolicyDecision, start: string): BookingState {
  // Validate the start instant at the door (the boundary math in `apply` and
  // `nextTimer` relies on it); the stored value is the original string.
  instant("start", start);
  let status: BookingStatus;
  switch (decision) {
    case "auto":
      status = "confirmed";
      break;
    case "notice":
      status = "pending_notice";
      break;
    case "approval":
      status = "awaiting_approval";
      break;
    case "denied":
      status = "denied";
      break;
  }
  return Object.freeze({ status, decision, start });
}

/**
 * Apply `event` at the ISO instant `now`, returning the next state.
 *
 * Transitions that do not apply to the current state are idempotent no-ops
 * returning the SAME `state` reference (PLAN §9: signals are idempotent — a
 * retried / double-delivered event must not re-open a finished booking or move
 * a pending one twice).
 *
 * Window-gated events (`veto`, `expire`, `finalize`) compare `now` to the
 * window end derived from `state.start`; a boundary instant (`now` exactly at
 * the end) counts as LAPSED, so a veto at exactly +48 h is too late and an
 * expire at exactly +7 d has lapsed.
 */
export function apply(state: BookingState, event: BookingEvent, now: string): BookingState {
  // Validate the clock even for a no-op path so a malformed `now` is caught
  // consistently across every event.
  const nowMs = instant("now", now);
  const startMs = instant("state.start", state.start);

  const confirm = (): BookingState => ({ ...state, status: "confirmed" });

  switch (state.status) {
    case "pending_notice": {
      const end = windowEnd(startMs, NOTICE_WINDOW_MS);
      switch (event) {
        // §3 row 2: the anchor may veto INSIDE the window; a veto at/after the
        // boundary is too late (the window already auto-confirmed) → no-op.
        case "veto":
          return nowMs < end ? { ...state, status: "cancelled" } : state;
        // §3 row 2: when the window lapses with no veto it auto-finalizes.
        case "expire":
          return nowMs >= end ? confirm() : state;
        // The commit command: allowed only once the veto window has lapsed
        // (never early — that would skip the anchor's veto right).
        case "finalize":
          return nowMs >= end ? confirm() : state;
        // approve / decline belong to the approval flow, not notice.
        default:
          return state;
      }
    }

    case "awaiting_approval": {
      const end = windowEnd(startMs, APPROVAL_WINDOW_MS);
      switch (event) {
        // §3 row 3: an explicit yes while the request is open (the window is
        // still open because the request has not expired). Answering with the
        // yes or the no is always honored — the auto-expire only fires if
        // UNANSWERED, so a late-delivered answer that reached us before the
        // expire event stands.
        case "approve":
          return confirm();
        case "decline":
          return { ...state, status: "declined" };
        // §3 row 3: auto-expire if UNANSWERED, but only once the window lapsed.
        case "expire":
          return nowMs >= end ? { ...state, status: "expired" } : state;
        // A pending approval is never finalized without an explicit approve —
        // `finalize` must not bypass the human gate → no-op.
        default:
          return state;
      }
    }

    // Every terminal state absorbs every event (idempotence, incl. a retried
    // finalize on an already-confirmed booking).
    default:
      return state;
  }
}

/**
 * The next instant M3c's workflow must wake for a timer, or `null` when there
 * is nothing further to wait for. This is the machine's only view into the
 * future and the contract the workflow drives durable timers from.
 *
 *  - pending_notice    → the 48 h veto-window deadline (its auto-finalize
 *                        timer). Once lapsed, `null`: the workflow's action is
 *                        to finalize, not to wait.                    §3 row 2
 *  - awaiting_approval → the reminder at start + 5 d while that is still ahead
 *                        of `now`, else the 7-day deadline while that is ahead,
 *                        else `null`.                                   §3 row 3
 *  - any terminal state→ `null`.
 */
export function nextTimer(state: BookingState, now: string): string | null {
  const nowMs = instant("now", now);
  const startMs = instant("state.start", state.start);

  switch (state.status) {
    case "pending_notice": {
      const end = windowEnd(startMs, NOTICE_WINDOW_MS);
      return nowMs < end ? new Date(end).toISOString() : null;
    }
    case "awaiting_approval": {
      const remind = startMs + REMINDER_OFFSET_MS;
      const end = windowEnd(startMs, APPROVAL_WINDOW_MS);
      if (nowMs < remind) return new Date(remind).toISOString();
      if (nowMs < end) return new Date(end).toISOString();
      return null;
    }
    default:
      return null;
  }
}

/** True when no event can ever change this state again. */
export function isTerminal(state: BookingState): boolean {
  return TERMINAL.has(state.status);
}
