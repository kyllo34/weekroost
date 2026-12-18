import {
  condition,
  defineQuery,
  defineSignal,
  proxyActivities,
  setHandler,
  sleep,
} from "@temporalio/workflow";

import {
  apply,
  isTerminal,
  nextTimer,
  type BookingEvent,
  type BookingState,
} from "../domain/booking";
// Type-only: the activity PROXY needs the signatures, and `import type` is
// erased at compile time, so the DB-importing implementation module never
// enters this bundle (the sandbox would reject `postgres`/node builtins).
import type { BookingActivities } from "../activities/booking";
import type { NotifyActivities } from "../activities/notify";

/**
 * `BookingWorkflow` (M3c) — the durable lifecycle owner for one booking.
 *
 * Seeded with the `BookingState` that `bookWeek` returned (M3b's standing
 * rule: pending booking state lives HERE, in Temporal — never in a DB
 * column). The workflow is a thin deterministic shell around the pure M3b
 * machine:
 *
 *  - TIMERS come SOLELY from `nextTimer(state, now)`. The machine is the only
 *    timer authority — the 48 h notice window, the +5 d reminder and the 7 d
 *    approval deadline are NOT (and must never be) hardcoded here. A timer
 *    wake-up is classified by re-asking the machine: if `nextTimer` still has
 *    a deadline ahead at the fired instant, this was an INTERMEDIATE timer
 *    (the reminder); if it returns `null`, the consent window has LAPSED and
 *    the machine's `expire` event decides the outcome (notice → auto-confirm,
 *    approval → expired).
 *  - SIGNALS (`veto` / `approve` / `decline` / `finalize`) carry an actor and
 *    an ISO timestamp and are applied through the pure `apply()` — late or
 *    duplicate deliveries are idempotent no-ops by machine contract, which is
 *    exactly what signal redelivery and workflow replay need.
 *  - COMMIT happens on a TRANSITION to `confirmed` inside this run (notice
 *    window lapse, or an approve): the `finalizeBooking` activity. A seed
 *    that is ALREADY `confirmed` (bookWeek's `auto` path committed inline)
 *    runs NO commit — that would double-write the holder. `cancelled` /
 *    `declined` / `expired` / `denied` run no DB activity at all: the pending
 *    state was never in the DB, so there is nothing to undo.
 *  - The reminder deadline fires the `notify` ACTIVITY (M4 swapped the M3c
 *    marker for real delivery): inbox rows + web push when the flag is on —
 *    the workflow stays machine-pure; the activity body owns every I/O and
 *    can never fail this run's consent logic.
 *
 * Authorization boundaries (review I-2): signal AUTHORIZATION is not here —
 * it lives in the activity layer (`src/activities/booking.ts` re-checks the
 * finalize actor before committing). Who may veto/approve/decline is the
 * M4 user-facing surface's job (it sends signals only through authorized
 * actions); this workflow merely records what the machine would do with each
 * event, and the machine itself is consent-matrix-pure.
 */

/** The row this booking addresses — exactly `finalizeBooking`'s addressing. */
export interface WeekRef {
  tenantId: string;
  cabinId: string;
  weekStart: string;
}

/** Signal payload: WHO acted and AT WHICH ISO instant (the machine's clock
 *  input — window-gated events are judged against this, not wall time). */
export interface BookingSignal {
  actorUserId: string;
  at: string;
}

export interface BookingWorkflowArgs {
  /** The seed M3b's `bookWeek` returned (any non-denied status). */
  booking: BookingState;
  /** The week row to commit on confirmation. */
  week: WeekRef;
  /** The booking actor — the holder the commit names. */
  actorUserId: string;
}

/** Terminal outcome (the machine's final state, for history/UI/reconciliation). */
export interface BookingWorkflowResult {
  state: BookingState;
  /** True when THIS run performed the DB commit (confirmed was reached here,
   *  not in the seed). */
  finalized: boolean;
}

export const vetoSignal = defineSignal<[BookingSignal]>("veto");
export const approveSignal = defineSignal<[BookingSignal]>("approve");
export const declineSignal = defineSignal<[BookingSignal]>("decline");
export const finalizeSignal = defineSignal<[BookingSignal]>("finalize");

/** Live machine state while pending (for the M4 UI; gone once the workflow
 *  completes — the result is then authoritative). */
export const bookingStatusQuery = defineQuery<BookingState>("bookingStatus");

const activities = proxyActivities<BookingActivities>({
  // A commit is a short, idempotent DB transaction; the machine's windows
  // (hours/days) are handled by Temporal timers, never by stretching this.
  startToCloseTimeout: "30 seconds",
  retry: {
    maximumAttempts: 5,
    // Typed service errors are verdicts, not hiccups — never retry them.
    nonRetryableErrorTypes: [
      "BookingConflictError",
      "BookingDeniedError",
      "InvalidWeekError",
      "CrossTenantRefError",
    ],
  },
});

// M4: the notification seam. Best-effort BY CONTRACT — the activity catches
// everything internally and always returns, so retries exist solely for the
// catastrophic path and are dedupe-safe (the deliveries' UNIQUE key collides
// on any re-run).
const notifyActivities = proxyActivities<NotifyActivities>({
  startToCloseTimeout: "30 seconds",
  retry: { maximumAttempts: 3 },
});

/** One queued signal: which machine event, with whose payload. */
interface QueuedSignal {
  event: BookingEvent;
  signal: BookingSignal;
}

export async function BookingWorkflow(
  args: BookingWorkflowArgs,
): Promise<BookingWorkflowResult> {
  let state = args.booking;
  const queue: QueuedSignal[] = [];
  let processed = 0;

  // Signal handlers only QUEUE — draining is serialized in the main loop so
  // every `apply` happens at a deterministic point (handlers firing mid-await
  // must never interleave transitions).
  setHandler(vetoSignal, (signal) => void queue.push({ event: "veto", signal }));
  setHandler(approveSignal, (signal) =>
    void queue.push({ event: "approve", signal }),
  );
  setHandler(declineSignal, (signal) =>
    void queue.push({ event: "decline", signal }),
  );
  setHandler(finalizeSignal, (signal) =>
    void queue.push({ event: "finalize", signal }),
  );
  setHandler(bookingStatusQuery, () => state);

  const drainSignals = (): void => {
    while (processed < queue.length) {
      const { event, signal } = queue[processed];
      processed += 1;
      // The machine judges window-gated events against the signal's own
      // instant; non-applicable events are identity no-ops (idempotence).
      state = apply(state, event, signal.at);
    }
  };

  while (!isTerminal(state)) {
    drainSignals();
    if (isTerminal(state)) break;

    // `Date.now()` is the sandbox's deterministic clock (server-provided,
    // replay-stable) — the ONLY wall-time read here, and only to feed
    // `nextTimer`, never to compute a window itself.
    const now = new Date(Date.now()).toISOString();
    const next = nextTimer(state, now);

    if (next === null) {
      // Seeded past every deadline: the machine's `expire` event judges the
      // window (notice → confirmed, approval → expired). The guard asserts the
      // FULL terminal contract (M3c review carry-forward, loop-guard minor):
      // a `null` timer in a non-terminal state must land the machine in a
      // TERMINAL state — neither a no-op spin nor a non-terminal "advance"
      // is reachable, and the suite proves the guard fires (fixture: a state
      // whose expire is a no-op throws here, it does not spin).
      const after = apply(state, "expire", now);
      if (after === state || !isTerminal(after)) {
        throw new Error(
          `booking machine: nextTimer gave null but expire did not reach a terminal state (status ${state.status})`,
        );
      }
      state = after;
      continue;
    }

    // The one timer: sleep until the machine's next deadline, waking early
    // for signals (the loop re-asks `nextTimer` after every wake-up, so
    // recomputation after a transition is automatic).
    const woke = await Promise.race([
      sleep(new Date(next).getTime() - Date.now()).then(() => "timer" as const),
      condition(() => queue.length > processed).then(() => "signal" as const),
    ]);

    if (woke === "timer") {
      const firedAt = new Date(Date.now()).toISOString();
      if (nextTimer(state, firedAt) !== null) {
        // Intermediate deadline (the approval reminder at start+5 d): the
        // machine still has the final deadline ahead. M4 swapped the marker
        // for the REAL notification activity — inbox rows for the tenant's
        // members (+ web push when the flag is on), deduped per
        // (week-ref, event, channel, recipient). The workflow stays
        // machine-pure: delivery state lives in the deliveries table, and
        // nothing here can fail on a notification outage.
        await notifyActivities.notify({
          tenantId: args.week.tenantId,
          cabinId: args.week.cabinId,
          weekStart: args.week.weekStart,
          actorUserId: args.actorUserId,
          kind: "reminder",
          dueAt: next,
        });
      }
      // Else: the consent window lapsed — the next iteration reads
      // `nextTimer` === null and applies `expire`.
    }
  }

  // Commit ONLY a confirmed TRANSITION. A confirmed seed (bookWeek's `auto`
  // path) already wrote the holder; cancelling/declining/expiring/denying
  // touches no DB (the pending state was never there).
  let finalized = false;
  if (state.status === "confirmed" && args.booking.status !== "confirmed") {
    await activities.finalizeBooking({
      tenantId: args.week.tenantId,
      cabinId: args.week.cabinId,
      weekStart: args.week.weekStart,
      actorUserId: args.actorUserId,
      start: state.start,
    });
    finalized = true;
  }

  return { state, finalized };
}
