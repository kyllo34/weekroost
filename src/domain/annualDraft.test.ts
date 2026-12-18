import { describe, expect, it } from "vitest";

import {
  apply,
  currentTurn,
  isClosed,
  priorityOrder,
  publishPlan,
  startDraft,
  type DraftEvent,
  type DraftState,
} from "./annualDraft";

/**
 * Exhaustive coverage for the annual-draft machine (M5b-1, PLAN §6): the
 * rotation across season years (incl. the modulo wrap), sequential turns,
 * claim visibility, duplicate/late-event absorption with IDENTITY-preserved
 * no-ops, fallback filtering (claims dropped, order stable, earlier fallbacks
 * visible), the Tuesday gate, and the publish-plan contract. Mirrors the
 * hand-written-expectation style of booking.test.ts.
 *
 * Canonical Tuesday fixtures (PLAN §3): 2027-01-05 is a Tuesday; W1..W5 are
 * consecutive Tuesdays of season 2027. Behavior blocks that name WHICH
 * household acts use seasonYear 2028 — 2028 % 3 = 0, so the rotation is the
 * identity [H_A, H_B, H_C] and FIRST/SECOND/THIRD read as the fixture names.
 */

const W1 = "2027-01-05";
const W2 = "2027-01-12";
const W3 = "2027-01-19";
const W4 = "2027-01-26";
const W5 = "2027-02-02";
const WEDNESDAY = "2027-01-06"; // not a Tuesday
const OVERFLOWING = "2027-02-30"; // well-formed shape, invalid date

const T1 = "2027-06-01T10:00:00.000Z";
const T2 = "2027-06-01T11:00:00.000Z";
const T3 = "2027-06-01T12:00:00.000Z";

// A three-household roster with distinct ids so the rotation is observable.
const H_A = "a-household";
const H_B = "b-household";
const H_C = "c-household";
const ROSTER = [H_C, H_A, H_B]; // deliberately unsorted input

/** Submit at `at` for `householdId`. */
const submit = (
  householdId: string,
  weekStarts: readonly string[],
  at: string,
): DraftEvent => ({ type: "submitPicks", householdId, weekStarts, at });

/** Expire at `at` for `householdId`. */
const expire = (householdId: string, at: string): DraftEvent => ({
  type: "expireSession",
  householdId,
  at,
});

describe("priorityOrder — the deterministic rotation (architecture rule 1)", () => {
  it("sorts canonically by id and offsets slots by seasonYear", () => {
    // Canonical: [a, b, c]. count = 3.
    // seasonYear 0 → slots (i+0)%3: a→0, b→1, c→2 → [a, b, c]
    expect(priorityOrder(ROSTER, 0)).toEqual([H_A, H_B, H_C]);
    // seasonYear 1 → a→1, b→2, c→0 → [c, a, b]
    expect(priorityOrder(ROSTER, 1)).toEqual([H_C, H_A, H_B]);
    // seasonYear 2 → a→2, b→0, c→1 → [b, c, a]
    expect(priorityOrder(ROSTER, 2)).toEqual([H_B, H_C, H_A]);
    // seasonYear 3 → back to the identity permutation (3 % 3 = 0).
    expect(priorityOrder(ROSTER, 3)).toEqual([H_A, H_B, H_C]);
    // seasonYear 2028 → 2028 % 3 = 0 → identity (the behavior-block fixture).
    expect(priorityOrder(ROSTER, 2028)).toEqual([H_A, H_B, H_C]);
  });

  it("wraps modulo across large season years (the wrap case)", () => {
    // count = 3, seasonYear = 2027: 2027 % 3 = 2 → same as offset 2.
    expect(priorityOrder(ROSTER, 2027)).toEqual(priorityOrder(ROSTER, 2));
    // count = 4, seasonYear = 2026: 2026 % 4 = 2.
    const four = ["h1", "h2", "h3", "h4"];
    const wrapped = priorityOrder(four, 2026);
    expect(wrapped).toEqual(["h3", "h4", "h1", "h2"]);
    expect(wrapped).toEqual(priorityOrder(four, 2));
    // The slot formula itself, spelled out for i = 0..3 at offset 2026.
    const count = four.length;
    const canonical = [...four].sort();
    for (let i = 0; i < count; i += 1) {
      const expectedSlot = (((i + 2026) % count) + count) % count;
      expect(wrapped[expectedSlot]).toBe(canonical[i]);
    }
  });

  it("is stable: same input ⇒ same order, forever (Temporal determinism)", () => {
    const first = priorityOrder(ROSTER, 2031);
    const second = priorityOrder([...ROSTER].reverse(), 2031);
    expect(first).toEqual(second);
    expect(first).toEqual(priorityOrder(ROSTER, 2031));
  });

  it("normalizes negative offsets without breaking the permutation", () => {
    // (-1 % 3) would be -1 in JS; normalized to slot 2.
    const order = priorityOrder(ROSTER, -1);
    expect([...order].sort()).toEqual([...ROSTER].sort());
    // a (canonical index 0) lands at ((0 + -1) % 3 + 3) % 3 = 2.
    expect(order[2]).toBe(H_A);
  });

  it("handles the empty roster and singletons", () => {
    expect(priorityOrder([], 2027)).toEqual([]);
    expect(priorityOrder(["only"], 999)).toEqual(["only"]);
  });
});

describe("startDraft — the door", () => {
  it("canonicalizes the roster and seeds pending sessions", () => {
    const state = startDraft({ seasonYear: 2027, households: ROSTER });
    expect(state.households).toEqual([H_A, H_B, H_C]);
    expect(state.priorityOrder).toEqual(priorityOrder(ROSTER, 2027));
    expect(Object.keys(state.sessions).sort()).toEqual([H_A, H_B, H_C]);
    for (const session of Object.values(state.sessions)) {
      expect(session.status).toBe("pending");
      expect(session.weekStarts).toEqual([]);
      expect(session.source).toBeNull();
      expect(session.at).toBeNull();
    }
    expect(isClosed(state)).toBe(false);
    expect(currentTurn(state)).toBe(state.priorityOrder[0]);
  });

  it("rejects a non-integer season year", () => {
    expect(() => startDraft({ seasonYear: 2027.5, households: ROSTER })).toThrow(
      /integer/,
    );
    expect(() =>
      startDraft({ seasonYear: Number.NaN, households: ROSTER }),
    ).toThrow(/integer/);
  });

  it("rejects duplicate household ids", () => {
    expect(() =>
      startDraft({ seasonYear: 2027, households: [H_A, H_A] }),
    ).toThrow(/duplicate household/);
  });

  it("rejects non-Tuesday or duplicated fallback candidates", () => {
    expect(() =>
      startDraft({
        seasonYear: 2027,
        households: ROSTER,
        fallbackWeeks: { [H_A]: [W1, WEDNESDAY] },
      }),
    ).toThrow(/non-Tuesday/);
    expect(() =>
      startDraft({
        seasonYear: 2027,
        households: ROSTER,
        fallbackWeeks: { [H_A]: [W1, W1] },
      }),
    ).toThrow(/duplicate/);
    expect(() =>
      startDraft({
        seasonYear: 2027,
        households: ROSTER,
        fallbackWeeks: { [H_A]: [OVERFLOWING] },
      }),
    ).toThrow(/non-Tuesday/);
  });

  it("rejects fallback candidates for households outside the roster", () => {
    expect(() =>
      startDraft({
        seasonYear: 2027,
        households: ROSTER,
        fallbackWeeks: { stranger: [W1] },
      }),
    ).toThrow(/outside the roster/);
  });

  it("accepts an empty roster as a trivially-closed draft", () => {
    const state = startDraft({ seasonYear: 2027, households: [] });
    expect(state.priorityOrder).toEqual([]);
    expect(isClosed(state)).toBe(true);
    expect(publishPlan(state)).toEqual([]);
  });
});

describe("apply — sequential turns and rejections (architecture rule 2)", () => {
  // seasonYear 2028 → identity rotation: FIRST = H_A, SECOND = H_B, THIRD = H_C.
  const STATE = startDraft({ seasonYear: 2028, households: ROSTER });
  const [FIRST, SECOND, THIRD] = STATE.priorityOrder;

  it("derives the identity order for the fixture season", () => {
    expect(FIRST).toBe(H_A);
    expect(SECOND).toBe(H_B);
    expect(THIRD).toBe(H_C);
  });

  it("accepts the FIRST household's submission and advances the turn", () => {
    const result = apply(STATE, submit(FIRST, [W1, W2], T1));
    expect(result.applied).toBe(true);
    expect(result.rejection).toBeNull();
    const session = result.state.sessions[FIRST];
    expect(session.status).toBe("submitted");
    expect(session.source).toBe("picked");
    expect(session.weekStarts).toEqual([W1, W2]); // stored sorted ascending
    expect(session.at).toBe(T1);
    expect(currentTurn(result.state)).toBe(SECOND);
    expect(isClosed(result.state)).toBe(false);
  });

  it("stores submitted weeks sorted regardless of input order", () => {
    const result = apply(STATE, submit(FIRST, [W3, W1, W2], T1));
    expect(result.state.sessions[FIRST].weekStarts).toEqual([W1, W2, W3]);
  });

  it("accepts an EMPTY submission (a household may pass its turn)", () => {
    const result = apply(STATE, submit(FIRST, [], T1));
    expect(result.applied).toBe(true);
    expect(result.state.sessions[FIRST].status).toBe("submitted");
    expect(result.state.sessions[FIRST].weekStarts).toEqual([]);
    expect(currentTurn(result.state)).toBe(SECOND);
  });

  it("rejects an out-of-turn submission with no state change (identity)", () => {
    // Nobody has moved yet: only FIRST is in turn.
    const result = apply(STATE, submit(SECOND, [W1], T1));
    expect(result.applied).toBe(false);
    expect(result.rejection).toBe("not_your_turn");
    expect(result.state).toBe(STATE); // SAME reference — replay-safe no-op
  });

  it("rejects an out-of-turn expiry too", () => {
    const result = apply(STATE, expire(THIRD, T1));
    expect(result.rejection).toBe("not_your_turn");
    expect(result.state).toBe(STATE);
  });

  it("advances the turn as sessions resolve (strict sequence)", () => {
    let state = apply(STATE, submit(FIRST, [W1], T1)).state;
    expect(currentTurn(state)).toBe(SECOND);
    state = apply(state, expire(SECOND, T2)).state;
    expect(currentTurn(state)).toBe(THIRD);
    state = apply(state, submit(THIRD, [W2], T3)).state;
    expect(currentTurn(state)).toBeNull();
    expect(isClosed(state)).toBe(true);
  });

  it("rejects a DUPLICATE submit on a resolved session (already_resolved)", () => {
    const afterFirst = apply(STATE, submit(FIRST, [W1], T1)).state;
    const result = apply(afterFirst, submit(FIRST, [W2], T2));
    expect(result.rejection).toBe("already_resolved");
    expect(result.state).toBe(afterFirst); // identity preserved
    // The first claim stands untouched.
    expect(result.state.sessions[FIRST].weekStarts).toEqual([W1]);
  });

  it("rejects a LATE expire on a submitted session", () => {
    const afterFirst = apply(STATE, submit(FIRST, [W1], T1)).state;
    const result = apply(afterFirst, expire(FIRST, T2));
    expect(result.rejection).toBe("already_resolved");
    expect(result.state).toBe(afterFirst);
  });

  it("reports already_resolved before not_your_turn for a resolved non-turn household", () => {
    // FIRST resolved; SECOND resolved; THIRD pending. Re-submitting to FIRST
    // (resolved AND no longer in turn) must report already_resolved — the
    // session-level fact dominates the turn gate.
    let state = apply(STATE, submit(FIRST, [W1], T1)).state;
    state = apply(state, submit(SECOND, [W2], T2)).state;
    const result = apply(state, submit(FIRST, [W3], T3));
    expect(result.rejection).toBe("already_resolved");
    expect(result.state).toBe(state);
  });

  it("rejects events for households outside the roster", () => {
    const r1 = apply(STATE, submit("stranger", [W1], T1));
    expect(r1.rejection).toBe("unknown_household");
    expect(r1.state).toBe(STATE);
    const r2 = apply(STATE, expire("stranger", T1));
    expect(r2.rejection).toBe("unknown_household");
    expect(r2.state).toBe(STATE);
  });

  it("rejects a malformed clock instant even on reject paths", () => {
    expect(() => apply(STATE, submit(FIRST, [W1], "not-a-date"))).toThrow(
      /ISO 8601/,
    );
    expect(() => apply(STATE, expire(FIRST, ""))).toThrow(/ISO 8601/);
  });

  it("rejects every event once the draft is closed (draft_closed)", () => {
    // Resolve all three turns in order.
    let state = apply(STATE, submit(FIRST, [W1], T1)).state;
    state = apply(state, expire(SECOND, T2)).state;
    state = apply(state, submit(THIRD, [W4], T3)).state;
    expect(isClosed(state)).toBe(true);
    const r1 = apply(state, submit(FIRST, [W2], T3));
    expect(r1.rejection).toBe("draft_closed");
    expect(r1.state).toBe(state);
    const r2 = apply(state, expire(SECOND, T3));
    expect(r2.rejection).toBe("draft_closed");
    expect(r2.state).toBe(state);
  });
});

describe("claim visibility (architecture rule 2: a submitted pick is a claim)", () => {
  const STATE = startDraft({ seasonYear: 2028, households: ROSTER });
  const [FIRST, SECOND, THIRD] = STATE.priorityOrder;

  it("a week taken by an earlier turn cannot be picked by a later turn", () => {
    const afterFirst = apply(STATE, submit(FIRST, [W1, W2], T1)).state;
    const result = apply(afterFirst, submit(SECOND, [W2, W3], T2));
    expect(result.rejection).toBe("week_claimed");
    expect(result.state).toBe(afterFirst); // identity — nothing changed
    // SECOND must retry WITHOUT the claimed week to proceed.
    const retry = apply(afterFirst, submit(SECOND, [W3], T2));
    expect(retry.applied).toBe(true);
    expect(retry.state.sessions[SECOND].weekStarts).toEqual([W3]);
  });

  it("sees claims accumulated across multiple earlier turns", () => {
    let state = apply(STATE, submit(FIRST, [W1], T1)).state;
    state = apply(state, submit(SECOND, [W2], T2)).state;
    const clash = apply(state, submit(THIRD, [W1, W4], T3));
    expect(clash.rejection).toBe("week_claimed"); // W1 belongs to FIRST
    const ok = apply(state, submit(THIRD, [W3, W4], T3));
    expect(ok.applied).toBe(true);
  });

  it("a submission listing the same week twice is a self-claim → week_claimed", () => {
    const result = apply(STATE, submit(FIRST, [W1, W1], T1));
    expect(result.rejection).toBe("week_claimed");
    expect(result.state).toBe(STATE);
  });
});

describe("Tuesday gate (PLAN §3 via domain/weeks.ts)", () => {
  const STATE = startDraft({ seasonYear: 2028, households: ROSTER });
  const [FIRST, SECOND] = STATE.priorityOrder;

  it("rejects non-Tuesday week starts with the typed reason", () => {
    const result = apply(STATE, submit(FIRST, [W1, WEDNESDAY], T1));
    expect(result.rejection).toBe("invalid_week");
    expect(result.state).toBe(STATE); // no state change
  });

  it("rejects overflowing date literals", () => {
    const result = apply(STATE, submit(FIRST, [OVERFLOWING], T1));
    expect(result.rejection).toBe("invalid_week");
  });

  it("judges content only AFTER turn gating (documented check order)", () => {
    // SECOND is out of turn AND submits a bad week → not_your_turn wins.
    const result = apply(STATE, submit(SECOND, [WEDNESDAY], T1));
    expect(result.rejection).toBe("not_your_turn");
  });
});

describe("fallback at expiry (architecture rule 3)", () => {
  const CANDIDATES: Record<string, readonly string[]> = {
    [H_A]: [W1, W2, W3],
    [H_B]: [W2, W3, W4],
    [H_C]: [W3, W4],
  };
  // Identity rotation again: FIRST = H_A, SECOND = H_B, THIRD = H_C.
  const STATE = startDraft({
    seasonYear: 2028,
    households: ROSTER,
    fallbackWeeks: CANDIDATES,
  });
  const [FIRST, SECOND, THIRD] = STATE.priorityOrder;

  it("an expired session takes last season's weeks minus the claims so far", () => {
    // FIRST picks W1 + W2; SECOND expires → its candidates [W2, W3, W4] lose
    // W2 (claimed by FIRST) → [W3, W4], in candidate order (stable filter).
    const state = apply(STATE, submit(FIRST, [W1, W2], T1)).state;
    const result = apply(state, expire(SECOND, T2));
    expect(result.applied).toBe(true);
    const session = result.state.sessions[SECOND];
    expect(session.status).toBe("expired");
    expect(session.source).toBe("fallback");
    expect(session.weekStarts).toEqual([W3, W4]);
    expect(session.at).toBe(T2);
  });

  it("fallbacks SEE EARLIER FALLBACKS' CLAIMS", () => {
    // No submissions at all: everyone expires. FIRST takes [W1, W2, W3];
    // SECOND's [W2, W3, W4] loses all three → [W4]; THIRD's [W3, W4] is empty.
    let state = apply(STATE, expire(FIRST, T1)).state;
    expect(state.sessions[FIRST].weekStarts).toEqual([W1, W2, W3]);
    state = apply(state, expire(SECOND, T2)).state;
    expect(state.sessions[SECOND].weekStarts).toEqual([W4]);
    const third = apply(state, expire(THIRD, T3));
    expect(third.state.sessions[THIRD].weekStarts).toEqual([]);
    expect(isClosed(third.state)).toBe(true);
  });

  it("a household without fallback candidates resolves empty at expiry", () => {
    const bare = startDraft({ seasonYear: 2028, households: ROSTER });
    const result = apply(bare, expire(bare.priorityOrder[0], T1));
    expect(result.applied).toBe(true);
    expect(result.state.sessions[bare.priorityOrder[0]].weekStarts).toEqual([]);
  });

  it("keeps candidate order (stable filtering, never re-sorted)", () => {
    // Candidate list deliberately NOT sorted; the surviving order must stand.
    const unsorted = startDraft({
      seasonYear: 2028,
      households: ROSTER,
      fallbackWeeks: { [H_A]: [W3, W1, W2], [H_B]: [], [H_C]: [] },
    });
    const result = apply(unsorted, expire(unsorted.priorityOrder[0], T1));
    expect(result.state.sessions[unsorted.priorityOrder[0]].weekStarts).toEqual([
      W3,
      W1,
      W2,
    ]);
  });
});

describe("publishPlan — the close-out contract", () => {
  it("throws until every session resolved", () => {
    const state = startDraft({
      seasonYear: 2028,
      households: ROSTER,
      fallbackWeeks: { [H_A]: [W1], [H_B]: [W2], [H_C]: [W3] },
    });
    const partial = apply(state, submit(state.priorityOrder[0], [W1], T1)).state;
    expect(() => publishPlan(partial)).toThrow(/every session resolved/);
    expect(() => publishPlan(state)).toThrow(/every session resolved/);
  });

  it("projects every household's resolved weeks in PRIORITY order, with source", () => {
    const state = startDraft({
      seasonYear: 2028,
      households: ROSTER,
      fallbackWeeks: { [H_A]: [W2], [H_B]: [W3], [H_C]: [W4] },
    });
    const [FIRST, SECOND, THIRD] = state.priorityOrder;
    // Disjoint weeks: FIRST picks W1 (no candidates hold it), SECOND falls
    // back to its own candidate W3, THIRD picks W5 (disjoint from all).
    let s = apply(state, submit(FIRST, [W1], T1)).state; // picked
    s = apply(s, expire(SECOND, T2)).state; // fallback → [W3]
    s = apply(s, submit(THIRD, [W5], T3)).state; // picked
    const plan = publishPlan(s);
    expect(plan).toEqual([
      { householdId: FIRST, weekStarts: [W1], source: "picked" },
      { householdId: SECOND, weekStarts: [W3], source: "fallback" },
      { householdId: THIRD, weekStarts: [W5], source: "picked" },
    ]);
  });

  it("collision-free proof: no week appears in two plans (rich scenario)", () => {
    const state = startDraft({
      seasonYear: 2028,
      households: ROSTER,
      fallbackWeeks: {
        [H_A]: [W1, W2, W3, W4],
        [H_B]: [W1, W2, W3, W4],
        [H_C]: [W1, W2, W3, W4],
      },
    });
    const [FIRST, SECOND, THIRD] = state.priorityOrder;
    // Mixed resolutions: one picker, two expiries over the same pool.
    let s = apply(state, submit(FIRST, [W1, W2], T1)).state;
    s = apply(s, expire(SECOND, T2)).state;
    s = apply(s, expire(THIRD, T3)).state;
    const plan = publishPlan(s);
    const all = plan.flatMap((entry) => entry.weekStarts);
    expect(new Set(all).size).toBe(all.length); // no week twice
    expect(all).toEqual([W1, W2, W3, W4]); // every unclaimed week landed exactly once
  });

  it("an all-empty resolution still yields a complete, collision-free plan", () => {
    const state = startDraft({ seasonYear: 2028, households: ROSTER });
    let s = state;
    for (const householdId of state.priorityOrder) {
      s = apply(s, expire(householdId, T1)).state;
    }
    const plan = publishPlan(s);
    expect(plan).toHaveLength(3);
    for (const entry of plan) expect(entry.weekStarts).toEqual([]);
  });
});

describe("immutability + replay convergence", () => {
  it("freezes the state tree (no mutation path into history)", () => {
    const state = startDraft({
      seasonYear: 2028,
      households: ROSTER,
      fallbackWeeks: { [H_A]: [W1] },
    });
    expect(Object.isFrozen(state)).toBe(true);
    expect(Object.isFrozen(state.sessions)).toBe(true);
    expect(Object.isFrozen(state.sessions[H_A])).toBe(true);
    expect(Object.isFrozen(state.sessions[H_A].weekStarts)).toBe(true);
    expect(Object.isFrozen(state.fallbackCandidates)).toBe(true);
    expect(Object.isFrozen(state.priorityOrder)).toBe(true);
  });

  it("replaying the same event stream converges (redelivered signals)", () => {
    const build = (): DraftState => {
      let s: DraftState = startDraft({
        seasonYear: 2028,
        households: ROSTER,
      });
      const [FIRST, SECOND, THIRD] = s.priorityOrder;
      s = apply(s, submit(FIRST, [W1], T1)).state;
      // Redelivery #1 of FIRST's signal: absorbed, identity.
      const dup = apply(s, submit(FIRST, [W1], T1));
      expect(dup.rejection).toBe("already_resolved");
      expect(dup.state).toBe(s);
      s = apply(s, expire(SECOND, T2)).state;
      s = apply(s, submit(THIRD, [W2], T3)).state;
      return s;
    };
    expect(build()).toEqual(build());
    expect(isClosed(build())).toBe(true);
  });
});