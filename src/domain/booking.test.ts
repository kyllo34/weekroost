import { describe, expect, it } from "vitest";

import {
  apply,
  isTerminal,
  nextTimer,
  startBooking,
  type BookingEvent,
  type BookingState,
  type BookingStatus,
} from "./booking";
import type { PolicyDecision } from "./policy";

/**
 * Exhaustive matrix for the booking lifecycle (M3b, PLAN §3): every reachable
 * state × every event, at window-open / window-boundary / window-lapsed
 * instants, plus the timer contract, idempotence, and the terminal-state
 * guarantees. Mirrors the hand-written-expectation style of policy.test.ts.
 *
 * The canonical booking opens at a UTC midnight on a season Tuesday; every
 * window landmark is a fixed offset from it (PLAN §3: 48 h notice, 7-day
 * approval, reminder at start + 5 d = "T−2 d").
 */

const START = "2027-01-19T00:00:00.000Z";
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const iso = (offsetMs: number) =>
  new Date(Date.parse(START) + offsetMs).toISOString();

// Notice window (48 h) landmarks.
const NOTICE_OPEN = iso(24 * HOUR); // window still open
const NOTICE_END = iso(48 * HOUR); // exactly +48 h — boundary (lapsed)
const NOTICE_PAST = iso(48 * HOUR + 1); // just past the window

// Approval window (7-day) landmarks.
const APPROVAL_OPEN = iso(2 * DAY); // window still open
const REMIND = iso(5 * DAY); // exactly +5 d — reminder due
const APPROVAL_END = iso(7 * DAY); // exactly +7 d — boundary (lapsed)
const APPROVAL_PAST = iso(7 * DAY + 1); // just past the window

const EVENTS: readonly BookingEvent[] = [
  "veto",
  "approve",
  "decline",
  "expire",
  "finalize",
];

// Reachable states, opened through the machine's own entry points.
const PENDING_NOTICE = startBooking("notice", START); // pending_notice
const AWAITING = startBooking("approval", START); // awaiting_approval
const CONFIRMED = startBooking("auto", START); // confirmed
const DENIED = startBooking("denied", START); // denied
// Terminal states reached via transitions (built with `apply`, so the fixtures
// themselves exercise the machine too):
const CANCELLED = apply(PENDING_NOTICE, "veto", NOTICE_OPEN); // cancelled
const DECLINED = apply(AWAITING, "decline", APPROVAL_OPEN); // declined
const EXPIRED = apply(AWAITING, "expire", APPROVAL_END); // expired

describe("startBooking — one entry point per policy decision (PLAN §3)", () => {
  it.each([
    ["auto", "confirmed"],
    ["notice", "pending_notice"],
    ["approval", "awaiting_approval"],
    ["denied", "denied"],
  ] as const)("startBooking(%s) → %s", (decision, status) => {
    const state = startBooking(decision as PolicyDecision, START);
    expect(state).toEqual({ status, decision, start: START });
  });

  it("rejects a malformed start instant", () => {
    for (const bad of ["not-a-date", "", "2027-13-45", "2027-01-19T99:99:99Z"]) {
      expect(() => startBooking("notice", bad)).toThrow(/ISO 8601/);
    }
  });
});

/** Marker for "this event is a no-op — the same state object comes back". */
const SAME = "«same»" as const;

interface TransitionCase {
  title: string;
  state: BookingState;
  event: BookingEvent;
  now: string;
  /** A status string (transition) or `SAME` (idempotent no-op). */
  expect: BookingStatus | typeof SAME;
}

const t = (
  state: BookingState,
  event: BookingEvent,
  now: string,
  at: string,
  expect_: TransitionCase["expect"],
): TransitionCase => ({
  title: `${state.status} --${event}--> (${at}) ${expect_}`,
  state,
  event,
  now,
  expect: expect_,
});

// Hand-written expectation for every reachable state × event. Window-gated
// events are pinned at open / boundary / lapsed instants; terminal states
// absorb every event regardless of the clock.
const TRANSITIONS: readonly TransitionCase[] = [
  // ---- pending_notice (notice, 48 h veto window) — §3 row 2 ----
  t(PENDING_NOTICE, "veto", NOTICE_OPEN, "open", "cancelled"),
  t(PENDING_NOTICE, "veto", NOTICE_END, "at +48h", SAME),
  t(PENDING_NOTICE, "veto", NOTICE_PAST, "past", SAME),
  t(PENDING_NOTICE, "approve", NOTICE_OPEN, "open", SAME),
  t(PENDING_NOTICE, "approve", NOTICE_PAST, "past", SAME),
  t(PENDING_NOTICE, "decline", NOTICE_OPEN, "open", SAME),
  t(PENDING_NOTICE, "decline", NOTICE_PAST, "past", SAME),
  t(PENDING_NOTICE, "expire", NOTICE_OPEN, "open", SAME),
  t(PENDING_NOTICE, "expire", NOTICE_END, "at +48h", "confirmed"),
  t(PENDING_NOTICE, "expire", NOTICE_PAST, "past", "confirmed"),
  t(PENDING_NOTICE, "finalize", NOTICE_OPEN, "open", SAME),
  t(PENDING_NOTICE, "finalize", NOTICE_END, "at +48h", "confirmed"),
  t(PENDING_NOTICE, "finalize", NOTICE_PAST, "past", "confirmed"),

  // ---- awaiting_approval (approval, 7-day window) — §3 row 3 ----
  t(AWAITING, "veto", APPROVAL_OPEN, "open", SAME),
  t(AWAITING, "veto", APPROVAL_END, "at +7d", SAME),
  t(AWAITING, "approve", APPROVAL_OPEN, "open", "confirmed"),
  t(AWAITING, "approve", APPROVAL_END, "at +7d", "confirmed"),
  t(AWAITING, "approve", APPROVAL_PAST, "past", "confirmed"),
  t(AWAITING, "decline", APPROVAL_OPEN, "open", "declined"),
  t(AWAITING, "decline", APPROVAL_END, "at +7d", "declined"),
  t(AWAITING, "decline", APPROVAL_PAST, "past", "declined"),
  t(AWAITING, "expire", APPROVAL_OPEN, "open", SAME),
  t(AWAITING, "expire", REMIND, "at +5d", SAME),
  t(AWAITING, "expire", APPROVAL_END, "at +7d", "expired"),
  t(AWAITING, "expire", APPROVAL_PAST, "past", "expired"),
  // finalize never bypasses the human approval gate, even at/after the window.
  t(AWAITING, "finalize", APPROVAL_OPEN, "open", SAME),
  t(AWAITING, "finalize", APPROVAL_END, "at +7d", SAME),
  t(AWAITING, "finalize", APPROVAL_PAST, "past", SAME),

  // ---- terminal states absorb every event (idempotence, now-independent) ----
  ...([CONFIRMED, DENIED, CANCELLED, DECLINED, EXPIRED] as const).flatMap(
    (state) =>
      EVENTS.map((event) =>
        t(state, event, APPROVAL_PAST, "lapsed", SAME),
      ),
  ),
];

describe("apply — full transition matrix (every state × every event)", () => {
  it("enumerates every reachable state against every event", () => {
    // 13 notice cases + 15 approval cases + 5 terminal states × 5 events.
    expect(TRANSITIONS).toHaveLength(13 + 15 + 5 * EVENTS.length);
    expect(new Set(TRANSITIONS.map((c) => c.title)).size).toBe(
      TRANSITIONS.length,
    );
  });

  it.each(TRANSITIONS)("$title", ({ state, event, now, expect: want }) => {
    const result = apply(state, event, now);
    if (want === SAME) {
      // A non-applicable event returns the SAME object (retried signals are
      // identity no-ops — PLAN §9).
      expect(result).toBe(state);
    } else {
      expect(result).not.toBe(state);
      expect(result.status).toBe(want);
      // A transition carries the identity forward; only the status changes.
      expect(result).toEqual({
        status: want,
        decision: state.decision,
        start: state.start,
      });
    }
  });
});

describe("boundary instants (PLAN §3 windows)", () => {
  it("a veto at exactly +48 h is too late (the window already lapsed)", () => {
    // One millisecond before the boundary the veto still lands …
    expect(apply(PENDING_NOTICE, "veto", iso(48 * HOUR - 1)).status).toBe(
      "cancelled",
    );
    // … at the boundary it is a no-op (auto-finalize wins).
    expect(apply(PENDING_NOTICE, "veto", NOTICE_END)).toBe(PENDING_NOTICE);
  });

  it("auto-finalizes at exactly +48 h (expire, and finalize once lapsed)", () => {
    expect(apply(PENDING_NOTICE, "expire", NOTICE_END).status).toBe("confirmed");
    expect(apply(PENDING_NOTICE, "finalize", NOTICE_END).status).toBe(
      "confirmed",
    );
    // A hair before the boundary the window is still open.
    expect(apply(PENDING_NOTICE, "expire", iso(48 * HOUR - 1))).toBe(
      PENDING_NOTICE,
    );
  });

  it("auto-expires an approval at exactly +7 d", () => {
    expect(apply(AWAITING, "expire", APPROVAL_END).status).toBe("expired");
    expect(apply(AWAITING, "expire", iso(7 * DAY - 1))).toBe(AWAITING);
  });
});

describe("nextTimer — the M3c timer contract", () => {
  it("pending_notice exposes only the 48 h deadline, then null", () => {
    expect(nextTimer(PENDING_NOTICE, START)).toBe(NOTICE_END);
    expect(nextTimer(PENDING_NOTICE, NOTICE_OPEN)).toBe(NOTICE_END);
    expect(nextTimer(PENDING_NOTICE, NOTICE_END)).toBeNull();
    expect(nextTimer(PENDING_NOTICE, NOTICE_PAST)).toBeNull();
  });

  it("awaiting_approval leads with the +5 d reminder, then the 7 d deadline", () => {
    expect(nextTimer(AWAITING, START)).toBe(REMIND);
    expect(nextTimer(AWAITING, APPROVAL_OPEN)).toBe(REMIND);
    // Exactly at the reminder instant the reminder is due, so the NEXT wake is
    // the deadline; a millisecond earlier it is still the reminder.
    expect(nextTimer(AWAITING, REMIND)).toBe(APPROVAL_END);
    expect(nextTimer(AWAITING, iso(5 * DAY - 1))).toBe(REMIND);
    expect(nextTimer(AWAITING, iso(6 * DAY))).toBe(APPROVAL_END);
    expect(nextTimer(AWAITING, APPROVAL_END)).toBeNull();
    expect(nextTimer(AWAITING, APPROVAL_PAST)).toBeNull();
  });

  it("returns null for confirmed and every terminal state", () => {
    for (const state of [CONFIRMED, DENIED, CANCELLED, DECLINED, EXPIRED]) {
      expect(nextTimer(state, APPROVAL_OPEN)).toBeNull();
    }
  });
});

describe("terminal state guarantees", () => {
  it("denied is terminal — no event moves it, at any instant", () => {
    for (const event of EVENTS) {
      expect(apply(DENIED, event, START)).toBe(DENIED);
      expect(apply(DENIED, event, APPROVAL_PAST)).toBe(DENIED);
    }
    expect(isTerminal(DENIED)).toBe(true);
    expect(nextTimer(DENIED, START)).toBeNull();
  });

  it("isTerminal separates the two pending states from the rest", () => {
    const pending = [PENDING_NOTICE, AWAITING];
    const terminal = [CONFIRMED, DENIED, CANCELLED, DECLINED, EXPIRED];
    for (const s of pending) expect(isTerminal(s)).toBe(false);
    for (const s of terminal) expect(isTerminal(s)).toBe(true);
  });
});

describe("idempotence (PLAN §9 — retried signals)", () => {
  it("re-applying an event after it took effect is a no-op", () => {
    const cancelled = apply(PENDING_NOTICE, "veto", NOTICE_OPEN);
    expect(apply(cancelled, "veto", NOTICE_OPEN)).toBe(cancelled);

    const confirmed = apply(AWAITING, "approve", APPROVAL_OPEN);
    expect(apply(confirmed, "approve", APPROVAL_OPEN)).toBe(confirmed);
    // A double-tapped approve after confirmation changes nothing.
    expect(apply(confirmed, "approve", APPROVAL_PAST)).toBe(confirmed);
  });

  it("a late answer that loses the race to a terminal state is ignored", () => {
    const declined = apply(AWAITING, "decline", APPROVAL_OPEN);
    expect(apply(declined, "approve", APPROVAL_PAST)).toBe(declined);
    const expired = apply(AWAITING, "expire", APPROVAL_END);
    expect(apply(expired, "approve", APPROVAL_PAST)).toBe(expired);
  });

  it("the whole terminal space is absorbing under every event", () => {
    for (const state of [CONFIRMED, DENIED, CANCELLED, DECLINED, EXPIRED]) {
      for (const event of EVENTS) {
        expect(apply(state, event, APPROVAL_PAST)).toBe(state);
      }
    }
  });
});

describe("purity (facts in, state out — no clock, no I/O)", () => {
  it("inputs are never mutated and equal inputs give equal results", () => {
    const snapshot = structuredClone(PENDING_NOTICE);
    const first = apply(PENDING_NOTICE, "expire", NOTICE_END);
    expect(PENDING_NOTICE).toEqual(snapshot); // input untouched
    const second = apply(PENDING_NOTICE, "expire", NOTICE_END);
    expect(second).toEqual(first); // deterministic
    expect(second).not.toBe(first); // a transition is a fresh object
    // A no-op is identity-equal, not a copy.
    expect(apply(PENDING_NOTICE, "approve", NOTICE_OPEN)).toBe(PENDING_NOTICE);
  });

  it("apply rejects a malformed now without touching the state", () => {
    expect(() => apply(PENDING_NOTICE, "veto", "garbage")).toThrow(/ISO 8601/);
    expect(() => apply(PENDING_NOTICE, "expire", "2027-13-45")).toThrow(
      /ISO 8601/,
    );
  });
});
