import { describe, expect, it } from "vitest";

import {
  applyDelivery,
  deliveryDedupeKey,
  isDeliveryTerminal,
  MAX_DELIVERY_ATTEMPTS,
  nextDeliveryTimer,
  retryDelayMs,
  startDelivery,
  type DeliveryEvent,
  type DeliveryState,
  type DeliveryStatus,
} from "./notification";

/**
 * Exhaustive transition matrix for the delivery lifecycle (M4, PLAN §6/§8) —
 * the same hand-written-expectation style as `booking.test.ts`: every
 * reachable state × every event, with the retry policy (backoff, the
 * MAX-delivers-to-dead path), the boundary semantics of `retryDue`, the
 * terminal/absorb guarantees, and the identity-no-op idempotence contract
 * that makes redelivery and replay double-effect-free.
 */

const T0 = "2027-01-19T00:00:00.000Z";
const MINUTE = 60_000;
const iso = (offsetMs: number) =>
  new Date(Date.parse(T0) + offsetMs).toISOString();

const failedAt = (attempts: number, now = T0): DeliveryState =>
  Object.freeze({ status: "failed", attempts, nextAttemptAt: iso(retryDelayMs(attempts)) });

/** One failed attempt at T0 from a fresh start: the canonical `failed` row. */
const FAILED_1 = applyDelivery(startDelivery(), { type: "failed", error: "boom", now: T0 });

// Reachable states, opened through the machine's own entry points (the
// fixtures exercise the transitions too, as in booking.test.ts):
const PENDING = startDelivery(); // pending
const DELIVERED = applyDelivery(PENDING, { type: "delivered" }); // attempts 1
const FAILED = FAILED_1; // failed, attempts 1, backoff +1 min
const FAILED_4 = failedAt(4); // one failure short of the budget
const RETRYING = applyDelivery(FAILED, { type: "retryDue", now: FAILED.nextAttemptAt! });
const DEAD = applyDelivery(FAILED_4, { type: "failed", error: "boom", now: T0 }); // attempts 5

const fail = (now: string): DeliveryEvent => ({ type: "failed", error: "boom", now });

/** Marker for "this event is a no-op — the same state object comes back". */
const SAME = "«same»" as const;

interface TransitionCase {
  title: string;
  state: DeliveryState;
  event: DeliveryEvent;
  expect: DeliveryStatus | typeof SAME;
}

const t = (
  state: DeliveryState,
  event: DeliveryEvent,
  expect_: TransitionCase["expect"],
): TransitionCase => ({
  title: `${state.status} --${event.type}--> ${expect_}`,
  state,
  event,
  expect: expect_,
});

const TRANSITIONS: readonly TransitionCase[] = [
  // ---- pending: the first attempt has not run yet ----
  t(PENDING, { type: "delivered" }, "delivered"),
  t(PENDING, fail(T0), "failed"),
  t(PENDING, { type: "retryDue", now: T0 }, SAME), // nothing was scheduled
  t(PENDING, { type: "manualRetry", now: T0 }, SAME), // already queued

  // ---- delivered: success is terminal for automatic events ----
  t(DELIVERED, { type: "delivered" }, SAME),
  t(DELIVERED, fail(T0), SAME), // a LATE failure never un-delivers
  t(DELIVERED, { type: "retryDue", now: T0 }, SAME),
  t(DELIVERED, { type: "manualRetry", now: T0 }, SAME), // re-pinging a success is inert

  // ---- failed: a retry is scheduled at nextAttemptAt ----
  t(FAILED, { type: "delivered" }, "delivered"), // the retry already succeeded
  t(FAILED, fail(T0), "failed"), // raced re-failure: attempts advance
  t(FAILED, { type: "retryDue", now: iso(30_000) }, SAME), // 30 s in — not yet due
  t(FAILED, { type: "retryDue", now: FAILED.nextAttemptAt! }, "retrying"), // boundary counts as DUE
  t(FAILED, { type: "manualRetry", now: T0 }, "pending"),

  // ---- retrying: an attempt is in flight ----
  t(RETRYING, { type: "delivered" }, "delivered"),
  t(RETRYING, fail(T0), "failed"), // failed again — reschedule
  t(RETRYING, { type: "retryDue", now: T0 }, SAME),
  t(RETRYING, { type: "manualRetry", now: T0 }, "pending"),

  // ---- dead: the DLQ absorbs everything but the operator's button ----
  t(DEAD, { type: "delivered" }, SAME),
  t(DEAD, fail(T0), SAME),
  t(DEAD, { type: "retryDue", now: T0 }, SAME),
  t(DEAD, { type: "manualRetry", now: T0 }, "pending"), // deliberate reopening
];

describe("applyDelivery — the full transition table", () => {
  it.each(TRANSITIONS)("$title", ({ state, event, expect: want }) => {
    const after = applyDelivery(state, event);
    if (want === SAME) {
      expect(after).toBe(state); // identity — the idempotence contract
    } else {
      expect(after.status).toBe(want);
      expect(after).not.toBe(state);
    }
  });
});

describe("startDelivery / delivered bookkeeping", () => {
  it("starts pending with zero attempts and no timer", () => {
    expect(startDelivery()).toEqual({
      status: "pending",
      attempts: 0,
      nextAttemptAt: null,
    });
    expect(nextDeliveryTimer(startDelivery())).toBeNull();
  });

  it("a first-try success records attempts: 1", () => {
    expect(DELIVERED).toEqual({ status: "delivered", attempts: 1, nextAttemptAt: null });
  });

  it("a retry success keeps the attempt count it had earned", () => {
    expect(applyDelivery(FAILED, { type: "delivered" })).toEqual({
      status: "delivered",
      attempts: 1,
      nextAttemptAt: null,
    });
  });

  it("states are frozen values", () => {
    expect(Object.isFrozen(startDelivery())).toBe(true);
    expect(Object.isFrozen(FAILED)).toBe(true);
  });
});

describe("retry policy — bounded exponential backoff into a visible DLQ", () => {
  it("backoff after attempts 1..4 is 1/2/4/8 minutes (capped)", () => {
    expect([1, 2, 3, 4, 9].map((a) => retryDelayMs(a) / MINUTE)).toEqual([1, 2, 4, 8, 8]);
  });

  it("failure schedules nextAttemptAt = now + backoff(attemptsSoFar)", () => {
    expect(FAILED).toEqual({
      status: "failed",
      attempts: 1,
      nextAttemptAt: iso(MINUTE),
    });
    expect(nextDeliveryTimer(FAILED)).toBe(FAILED.nextAttemptAt);
    // the sole timer source: only `failed` has a timer.
    for (const state of [PENDING, DELIVERED, RETRYING, DEAD]) {
      expect(nextDeliveryTimer(state)).toBeNull();
    }
  });

  it(`the ${MAX_DELIVERY_ATTEMPTS}th consecutive failure lands on dead — with no further timer`, () => {
    let state = startDelivery();
    for (let attempt = 1; attempt <= MAX_DELIVERY_ATTEMPTS; attempt += 1) {
      const before = state;
      state = applyDelivery(state, fail(T0));
      expect(state).not.toBe(before);
      expect(state.attempts).toBe(attempt);
      if (attempt < MAX_DELIVERY_ATTEMPTS) {
        expect(state.status).toBe("failed");
        state = applyDelivery(state, {
          type: "retryDue",
          now: state.nextAttemptAt!,
        });
        expect(state.status).toBe("retrying");
      }
    }
    expect(state).toEqual({ status: "dead", attempts: MAX_DELIVERY_ATTEMPTS, nextAttemptAt: null });
    expect(isDeliveryTerminal(state)).toBe(true);
  });

  it("manualRetry reopens dead with a FRESH budget (documented adjudication)", () => {
    const reopened = applyDelivery(DEAD, { type: "manualRetry", now: T0 });
    expect(reopened).toEqual({ status: "pending", attempts: 0, nextAttemptAt: null });
    // …and a failure on the reopened loop starts climbing again, it does
    // not instantly re-dead.
    expect(applyDelivery(reopened, fail(T0)).status).toBe("failed");
    expect(applyDelivery(reopened, fail(T0)).attempts).toBe(1);
  });
});

describe("terminal states and instant validation", () => {
  it("delivered and dead are terminal; the working states are not", () => {
    for (const state of [DELIVERED, DEAD]) expect(isDeliveryTerminal(state)).toBe(true);
    for (const state of [PENDING, FAILED, RETRYING])
      expect(isDeliveryTerminal(state)).toBe(false);
  });

  it("rejects malformed instants on every clock-carrying event", () => {
    const bad = "not-a-date";
    expect(() => applyDelivery(PENDING, { type: "failed", error: "x", now: bad })).toThrow(/ISO 8601/);
    expect(() => applyDelivery(FAILED, { type: "retryDue", now: bad })).toThrow(/ISO 8601/);
    expect(() => applyDelivery(DEAD, { type: "manualRetry", now: bad })).toThrow(/ISO 8601/);
  });
});

describe("deliveryDedupeKey — the DB-level double-notification guard", () => {
  const base = {
    weekStart: "2027-01-19",
    event: "reminder" as const,
    channel: "in_app" as const,
    recipientUserId: "user-1",
  };

  it("the same (week-ref, event, channel, recipient) always yields ONE key", () => {
    expect(deliveryDedupeKey(base)).toBe(deliveryDedupeKey({ ...base }));
  });

  it("any one of the four components changing changes the key", () => {
    const key = deliveryDedupeKey(base);
    for (const variant of [
      { ...base, weekStart: "2027-01-26" },
      { ...base, event: "booking_confirmed" as const },
      { ...base, channel: "web_push" as const },
      { ...base, recipientUserId: "user-2" },
    ]) {
      expect(deliveryDedupeKey(variant)).not.toBe(key);
    }
  });
});
