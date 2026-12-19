/**
 * The notification-delivery lifecycle (M4, PLAN §5/§6/§8) — pure.
 *
 * Companion to `src/domain/booking.ts`: the booking machine owns WHAT the
 * consent workflow does; this machine owns how one DELIVERY (a notification
 * reaching one recipient over one channel — the `notifications → deliveries`
 * pipeline of PLAN §8) fares while trying to get there. Same house pattern:
 * facts in / state out, zero I/O, every clock instant passed in by the
 * caller, non-applicable events are identity no-ops (idempotence — the same
 * property that makes signal redelivery and activity retry safe), and the
 * whole transition table is machine-tested (see `notification.test.ts`).
 *
 * Lifecycle (PLAN §6: "after N attempts a delivery is `dead` and visible in
 * the inbox UI"; PLAN §8: the inbox RENDERS attempts + the DLQ — failure
 * semantics are a visible product surface, never a hidden retry loop):
 *
 *   pending    the row exists; the first attempt has not run yet.
 *   delivered  an attempt succeeded (terminal, success).
 *   failed     an attempt failed and a retry is scheduled — `nextAttemptAt`
 *              carries the backoff instant (exponential, bounded).
 *   retrying   the scheduled retry is IN FLIGHT (`failed --retryDue-->`);
 *              a stuck `retrying` row is reconciliation fuel (manual retry).
 *   dead       MAX_DELIVERY_ATTEMPTS attempts failed (terminal, the DLQ
 *              state the UI shows with its `attempts` + `last_error`).
 *
 * The events are the ONLY transitions; anything else is a no-op returning
 * the SAME object, which is what lets the retry driver, the DLQ button and
 * the workflow marker activities race or replay without double-effects.
 */

/** Delivery lifecycle states (the `notification_deliveries.state` column). */
export type DeliveryStatus =
  | "pending"
  | "delivered"
  | "failed"
  | "retrying"
  | "dead";

/** Notification kinds (the `kind` column). Fixed vocabulary; the UI renders
 *  labels from these — payload carries the composed text. */
export type NotificationKind =
  /** §3 row 2: the anchor's 48 h veto window opened. */
  | "notice_started"
  /** §3 row 3: an approval request needs an answer. */
  | "approval_requested"
  /** §3 row 3: the T−2 d reminder on an unanswered request. */
  | "reminder"
  /** Booking reached `confirmed` in this run. */
  | "booking_confirmed"
  /** The anchor vetoed. */
  | "booking_cancelled"
  /** An approver declined. */
  | "booking_declined"
  /** The approval window lapsed unanswered. */
  | "booking_expired"
  /** M5c-2: the annual draft opened a household's pick turn. */
  | "draft_turn_open"
  /** M5c-2: a household's pick was recorded. */
  | "draft_picked"
  /** M5c-2: a household's pick window lapsed (fallback applied). */
  | "draft_expired"
  /** M5c-2: a submission was rejected by the draft machine. */
  | "draft_rejected";

/** Delivery channels (PLAN §8 — the `channel` column). */
export type DeliveryChannel = "in_app" | "web_push" | "email";

/**
 * Attempt budget before a delivery goes `dead` (the DLQ). Five mirrors the
 * booking workflow's activity `maximumAttempts: 5` — one vocabulary for
 * "we tried and gave up" across the system.
 */
export const MAX_DELIVERY_ATTEMPTS = 5;

/**
 * Exponential backoff: the pause AFTER attempt `attempt` (1-based) before
 * the retry is scheduled — 1, 2, 4, 8 minutes; the fourth delay is the last
 * one ever used (attempt 5 failing means `dead`, no next attempt). Minutes,
 * not days: delivery retries are operational (endpoint flapped, worker
 * restarted), not consent windows — those belong to the booking machine.
 */
export function retryDelayMs(attempt: number): number {
  const minute = 60_000;
  const exponent = Math.min(Math.max(attempt, 1), 4) - 1;
  return minute * 2 ** exponent;
}

/** The durable value of one delivery. Immutable, like `BookingState`. */
export interface DeliveryState {
  readonly status: DeliveryStatus;
  /** Attempts that have COMPLETED (failed). A success records the attempt it
   *  succeeded on, so a delivered row shows how many tries it took. */
  readonly attempts: number;
  /** Backoff instant for a scheduled retry; set exactly in `failed`. */
  readonly nextAttemptAt: string | null;
}

/** Events the lifecycle understands. `error` is carried for the caller's
 *  `last_error` column — the machine itself only tracks state. */
export type DeliveryEvent =
  | { type: "delivered" }
  | { type: "failed"; error: string; now: string }
  | { type: "retryDue"; now: string }
  | { type: "manualRetry"; now: string };

/** Terminal (absorbing) states — except by the operator's `manualRetry`,
 *  which is a deliberate human reopening of `dead`, not an automatic event. */
const TERMINAL: ReadonlySet<DeliveryStatus> = new Set([
  "delivered",
  "dead",
]);

function instant(label: string, value: string): number {
  const ms = Date.parse(value);
  if (Number.isNaN(ms)) {
    throw new Error(
      `delivery: ${label} must be a parseable ISO 8601 timestamp, got ${JSON.stringify(value)}`,
    );
  }
  return ms;
}

/** A brand-new delivery row: the attempt loop starts at `pending`. */
export function startDelivery(): DeliveryState {
  return Object.freeze({ status: "pending", attempts: 0, nextAttemptAt: null });
}

/**
 * Apply `event` at its own instant, returning the next state. Non-applicable
 * events return the SAME object (identity — the repo's idempotence contract,
 * cf. booking's `apply`).
 *
 * The two success/failure events are keyed to the state an attempt can run
 * from: `pending` (first try), `failed` (the scheduled retry — arriving here
 * re-fails, advancing attempts and rescheduling), and `retrying` (the
 * in-flight attempt reporting its result). `delivered`/`dead` absorb both.
 */
export function applyDelivery(
  state: DeliveryState,
  event: DeliveryEvent,
): DeliveryState {
  switch (event.type) {
    case "delivered": {
      switch (state.status) {
        // Record the attempt the success landed on (attempts+1 when the
        // pending first try succeeds → a one-shot delivery reads attempts: 1).
        case "pending":
          return Object.freeze({ ...state, status: "delivered", attempts: state.attempts + 1, nextAttemptAt: null });
        case "failed":
        case "retrying":
          return Object.freeze({ ...state, status: "delivered", nextAttemptAt: null });
        default:
          return state;
      }
    }

    case "failed": {
      instant("event.now", event.now);
      switch (state.status) {
        case "pending":
        case "failed":
        case "retrying": {
          const attempts = state.attempts + 1;
          if (attempts >= MAX_DELIVERY_ATTEMPTS) {
            return Object.freeze({ status: "dead", attempts, nextAttemptAt: null });
          }
          return Object.freeze({
            status: "failed",
            attempts,
            nextAttemptAt: new Date(
              instant("event.now", event.now) + retryDelayMs(attempts),
            ).toISOString(),
          });
        }
        default:
          return state; // delivered/dead absorb — a late failure changes nothing
      }
    }

    case "retryDue": {
      const nowMs = instant("event.now", event.now);
      if (state.status !== "failed" || state.nextAttemptAt === null) return state;
      // Boundary semantics match the booking machine: the deadline instant
      // itself counts as DUE.
      if (nowMs < instant("nextAttemptAt", state.nextAttemptAt)) return state;
      return Object.freeze({ ...state, status: "retrying", nextAttemptAt: null });
    }

    case "manualRetry": {
      // The DLQ button: a human re-opens the attempt loop with a FRESH
      // attempt budget (the recorded `attempts` stand as the history that
      // killed it; the operator says "try again" — the budget restarts, else
      // the button would be inert against the MAX it is meant to override).
      instant("event.now", event.now);
      switch (state.status) {
        case "failed":
        case "retrying":
        case "dead":
          return Object.freeze({ status: "pending", attempts: 0, nextAttemptAt: null });
        default:
          return state; // pending (already queued) / delivered absorb
      }
    }
  }
}

/** True when no automatic event can change this state again (`dead` leaves
 *  only through the operator's `manualRetry`). */
export function isDeliveryTerminal(state: DeliveryState): boolean {
  return TERMINAL.has(state.status);
}

/** The next instant the delivery pipeline must wake for this row — the sole
 *  timer source, mirroring booking's `nextTimer`: a scheduled retry, or
 *  nothing. */
export function nextDeliveryTimer(state: DeliveryState): string | null {
  return state.status === "failed" ? state.nextAttemptAt : null;
}

/**
 * The delivery dedupe key (the table's UNIQUE `(tenant_id, dedupe_key)`),
 * exactly as the M4 brief specifies: booking week-ref × event × channel.
 * Signal redelivery, workflow replay that re-runs a marker, or a manual
 * re-send all collide on ONE row — the DB makes double-notification
 * structurally impossible (PLAN §9's double-tap rule extended to delivery).
 */
export function deliveryDedupeKey(input: {
  weekStart: string;
  event: NotificationKind;
  channel: DeliveryChannel;
  recipientUserId: string;
}): string {
  return [
    input.weekStart,
    input.event,
    input.channel,
    input.recipientUserId,
  ].join(":");
}
