/**
 * The annual-draft machine (M5b-1, PLAN §6) — pure.
 *
 * Companion to `src/domain/booking.ts`: facts-in / state-out with zero I/O —
 * no DB, no tenant context, no clock of its own. Every instant that matters
 * (`at`) rides on the event, so the machine is deterministic and unit-testable
 * at every boundary; the M5b-2 Temporal workflow supplies the real clock and
 * drives the per-session deadlines (Temporal determinism depends on this module
 * being pure: same inputs ⇒ same states ⇒ same history replay).
 *
 * Rule set (the controller-decided architecture for M5b-1):
 *
 *  1. Priority is a deterministic ROTATION: households are sorted canonically
 *     by id; `priorityOrder(count, seasonYear)` places household `i` at slot
 *     `(i + seasonYear) % count`. Same input ⇒ same order, forever.
 *  2. Sessions are SEQUENTIAL TURNS in priority order, each with its own
 *     deadline (the workflow models timing; this module models only state):
 *     per household `pending → submitted | expired`. A submitted pick is a
 *     CLAIM; later turns and fallbacks see the claim.
 *  3. Fallback = last season's weeks (supplied at `startDraft`), UNCLAIMED
 *     ones only, computed at expiry in priority order — the claim set
 *     accumulates from ALL higher-priority submissions AND earlier fallbacks.
 *  4. The draft is closed (publish-ready) exactly when every session has
 *     resolved; `publishPlan` then projects the resolved weeks, provably
 *     collision-free (no week appears twice).
 *
 * Idempotence (PLAN §9, the booking machine's contract): an event that does
 * not apply returns the SAME state object reference with `applied: false` and
 * a typed rejection reason — a re-delivered signal changes nothing and replays
 * converge. Unlike the booking machine (whose events are bare names and whose
 * clock is a separate argument), each draft event CARRIES its own `at`, so
 * `apply` reads the instant from the event — one source of truth per event.
 */

import { isTuesdayStart } from "./weeks";

/** How a session resolved: an explicit pick submission or an auto-fallback. */
export type PickSource = "picked" | "fallback";

/** One household's session lifecycle (architecture rule 2). */
export type SessionStatus = "pending" | "submitted" | "expired";

/** An event the workflow applies to the draft. Each carries its own clock
 *  instant (`at` — the signal/decision time, stamped server-side upstream). */
export type DraftEvent =
  | {
      readonly type: "submitPicks";
      readonly householdId: string;
      /** The weeks this household claims (must all be canonical Tuesdays). */
      readonly weekStarts: readonly string[];
      readonly at: string;
    }
  | {
      readonly type: "expireSession";
      readonly householdId: string;
      readonly at: string;
    };

/** Typed rejection reasons (an event that does not apply). */
export type DraftRejection =
  /** Every session resolved — the draft is closed to further events. */
  | "draft_closed"
  /** The household is not part of this draft's roster. */
  | "unknown_household"
  /** The session already resolved (duplicate submit, late expire). */
  | "already_resolved"
  /** Sequential turns: this household is not the next pending one. */
  | "not_your_turn"
  /** A week_start is not a canonical Tuesday (PLAN §3). */
  | "invalid_week"
  /** The week is already claimed by an earlier turn/fallback — or listed
   *  twice within this very submission (it would claim itself). */
  | "week_claimed";

/** The outcome of applying an event: the (possibly unchanged) state plus the
 *  verdict. On rejection `state` is the SAME reference (identity preserved —
 *  replay-safe no-op, the booking machine's contract). */
export interface ApplyResult {
  readonly state: DraftState;
  readonly applied: boolean;
  readonly rejection: DraftRejection | null;
}

/** The durable value of one household's session. Immutable. */
export interface DraftSession {
  readonly status: SessionStatus;
  /** The resolved weeks (sorted ascending for `submitted`, candidate order
   *  minus claims for `expired`); EMPTY while pending. */
  readonly weekStarts: readonly string[];
  /** How the session resolved; null while pending. */
  readonly source: PickSource | null;
  /** The instant the session resolved (`event.at`); null while pending. */
  readonly at: string | null;
}

/** The whole draft: roster, this season's rotation, per-household sessions,
 *  and each household's fallback candidates (last season's weeks, as supplied
 *  by the roster load — the machine never derives dates of its own). */
export interface DraftState {
  readonly seasonYear: number;
  /** Canonical household order (ids sorted ascending) — the rotation base. */
  readonly households: readonly string[];
  /** This season's pick order: `priorityOrder(households, seasonYear)`. */
  readonly priorityOrder: readonly string[];
  /** Per-household session records keyed by household id (every roster
   *  household has one, `pending` until its turn resolves). */
  readonly sessions: Readonly<Record<string, DraftSession>>;
  /** Fallback candidates per household (validated at the door: canonical
   *  Tuesdays, no duplicates), keyed by household id. */
  readonly fallbackCandidates: Readonly<Record<string, readonly string[]>>;
}

/** Arguments of `startDraft`. `fallbackWeeks` maps each household id to its
 *  last season's weeks (the roster load's output); households absent from the
 *  map simply have no fallback candidates (an expired session resolves empty). */
export interface StartDraftArgs {
  readonly seasonYear: number;
  /** Household ids; canonicalized internally (sorted ascending). */
  readonly households: readonly string[];
  readonly fallbackWeeks?: Readonly<Record<string, readonly string[]>>;
}

/** Parse an ISO instant to epoch ms; throws on a malformed stamp (the
 *  booking machine's boundary-validation convention). */
function instant(label: string, value: string): number {
  const ms = Date.parse(value);
  if (Number.isNaN(ms)) {
    throw new Error(
      `annualDraft: ${label} must be a parseable ISO 8601 timestamp, got ${JSON.stringify(value)}`,
    );
  }
  return ms;
}

/** True when `value` is a well-formed, non-duplicate-id roster entry list. */
function assertValidRoster(households: readonly string[]): void {
  const seen = new Set<string>();
  for (const id of households) {
    if (typeof id !== "string" || id.length === 0) {
      throw new Error(`annualDraft: household ids must be non-empty strings`);
    }
    if (seen.has(id)) {
      throw new Error(`annualDraft: duplicate household id ${JSON.stringify(id)}`);
    }
    seen.add(id);
  }
}

/** Validate one fallback-candidate list at the door: canonical Tuesdays, no
 *  duplicates (a duplicated candidate would claim itself at expiry). */
function assertValidCandidateList(label: string, weeks: readonly string[]): void {
  const invalid = weeks.filter((w) => !isTuesdayStart(w));
  if (invalid.length > 0) {
    throw new Error(
      `annualDraft: ${label} contains non-Tuesday week starts: ${invalid.join(", ")}`,
    );
  }
  const dupes = weeks.filter((w, i) => weeks.indexOf(w) !== i);
  if (dupes.length > 0) {
    throw new Error(
      `annualDraft: ${label} contains duplicate weeks: ${[...new Set(dupes)].join(", ")}`,
    );
  }
}

/**
 * The deterministic rotation (architecture rule 1): sort households canonically
 * by id; household `i` (canonical index) sits at slot `(i + seasonYear) %
 * count`. Pure and total — the modulo is normalized so even a negative season
 * year yields a stable permutation, and an empty roster yields an empty order.
 */
export function priorityOrder(
  households: readonly string[],
  seasonYear: number,
): readonly string[] {
  const canonical = [...households].sort();
  const count = canonical.length;
  const order: string[] = new Array(count);
  for (let i = 0; i < count; i += 1) {
    // ((x % n) + n) % n keeps the slot non-negative for any integer offset.
    const slot = (((i + seasonYear) % count) + count) % count;
    order[slot] = canonical[i];
  }
  return order;
}

/**
 * Open a draft: canonicalize the roster, derive this season's rotation, seed
 * every session `pending`, and register the fallback candidates. Structural
 * garbage (non-integer season year, duplicate household ids, non-Tuesday or
 * duplicated fallback weeks, candidates for households outside the roster)
 * throws at the door — it must never enter the state.
 */
export function startDraft(args: StartDraftArgs): DraftState {
  if (!Number.isInteger(args.seasonYear)) {
    throw new Error(
      `annualDraft: seasonYear must be an integer, got ${String(args.seasonYear)}`,
    );
  }
  assertValidRoster(args.households);

  const canonical = [...args.households].sort();
  const roster = new Set(canonical);

  const fallbackCandidates: Record<string, readonly string[]> = {};
  for (const [householdId, weeks] of Object.entries(args.fallbackWeeks ?? {})) {
    if (!roster.has(householdId)) {
      throw new Error(
        `annualDraft: fallbackWeeks names household ${JSON.stringify(householdId)} outside the roster`,
      );
    }
    assertValidCandidateList(`fallbackWeeks[${householdId}]`, weeks);
    fallbackCandidates[householdId] = Object.freeze([...weeks]);
  }

  const sessions: Record<string, DraftSession> = {};
  for (const householdId of canonical) {
    sessions[householdId] = Object.freeze({
      status: "pending",
      weekStarts: Object.freeze([] as readonly string[]),
      source: null,
      at: null,
    });
  }

  return Object.freeze({
    seasonYear: args.seasonYear,
    households: Object.freeze(canonical),
    priorityOrder: Object.freeze(priorityOrder(canonical, args.seasonYear)),
    sessions: Object.freeze(sessions),
    fallbackCandidates: Object.freeze(fallbackCandidates),
  });
}

/** The household whose turn it is (the first pending session in priority
 *  order), or null when every session resolved. The workflow asks this to know
 *  whom to notify/wait for; the machine uses the same rule internally. */
export function currentTurn(state: DraftState): string | null {
  for (const householdId of state.priorityOrder) {
    if (state.sessions[householdId].status === "pending") return householdId;
  }
  return null;
}

/** True when every session resolved — the draft is closed to further events
 *  and publish-ready (`publishPlan`). NOTE: this is the MACHINE's closedness;
 *  the DB row's `closed` status is a separate, post-publish fact. */
export function isClosed(state: DraftState): boolean {
  return currentTurn(state) === null;
}

/** Every week claimed so far (all resolved sessions, any order — set usage). */
function claimedWeeks(state: DraftState): Set<string> {
  const claimed = new Set<string>();
  for (const session of Object.values(state.sessions)) {
    if (session.status !== "pending") {
      for (const week of session.weekStarts) claimed.add(week);
    }
  }
  return claimed;
}

/** One household's new session record after resolving it. */
function resolveSession(
  state: DraftState,
  householdId: string,
  weekStarts: readonly string[],
  source: PickSource,
  at: string,
): DraftSession {
  return Object.freeze({
    status: source === "picked" ? "submitted" : "expired",
    weekStarts: Object.freeze([...weekStarts]),
    source,
    at,
  });
}

/** Splice a resolved session into a copy of the state (immutability). */
function withResolvedSession(
  state: DraftState,
  householdId: string,
  session: DraftSession,
): DraftState {
  return Object.freeze({
    ...state,
    sessions: Object.freeze({ ...state.sessions, [householdId]: session }),
  });
}

/**
 * Apply `event` at the instant it carries (`event.at`), returning the next
 * state plus the verdict. Events that do not apply are typed rejections that
 * return the SAME state reference (PLAN §9 idempotence — a redelivered signal
 * changes nothing).
 *
 * Check order for `submitPicks` (documented because tests pin it): the clock
 * is validated first (throws on garbage even when the event would be rejected);
 * then draft-closed, unknown household, already-resolved, out-of-turn, THEN the
 * content checks (invalid week, claimed week). Turn gating dominates content:
 * an out-of-turn household learns about its turn before its week list is judged.
 */
export function apply(state: DraftState, event: DraftEvent): ApplyResult {
  // Validate the clock even on paths that reject, so a malformed `at` is
  // caught consistently (the booking machine's convention).
  instant("event.at", event.at);

  if (isClosed(state)) {
    return { state, applied: false, rejection: "draft_closed" };
  }
  if (!Object.prototype.hasOwnProperty.call(state.sessions, event.householdId)) {
    return { state, applied: false, rejection: "unknown_household" };
  }
  const session = state.sessions[event.householdId];
  if (session.status !== "pending") {
    return { state, applied: false, rejection: "already_resolved" };
  }
  if (currentTurn(state) !== event.householdId) {
    return { state, applied: false, rejection: "not_your_turn" };
  }

  if (event.type === "submitPicks") {
    const invalid = event.weekStarts.filter((w) => !isTuesdayStart(w));
    if (invalid.length > 0) {
      return { state, applied: false, rejection: "invalid_week" };
    }
    // Self-duplicates would claim the same week twice — same meaning as a
    // clash with an earlier claim.
    const dupes = event.weekStarts.filter(
      (w, i) => event.weekStarts.indexOf(w) !== i,
    );
    if (dupes.length > 0) {
      return { state, applied: false, rejection: "week_claimed" };
    }
    const claimed = claimedWeeks(state);
    const clash = event.weekStarts.find((w) => claimed.has(w));
    if (clash !== undefined) {
      return { state, applied: false, rejection: "week_claimed" };
    }
    // Stored sorted ascending: canonical form keeps replays/diffs stable
    // (lexicographic YYYY-MM-DD is chronological).
    const weekStarts = [...event.weekStarts].sort();
    return {
      state: withResolvedSession(
        state,
        event.householdId,
        resolveSession(state, event.householdId, weekStarts, "picked", event.at),
      ),
      applied: true,
      rejection: null,
    };
  }

  // expireSession: the fallback = last season's candidates minus every claim
  // accumulated from higher-priority submissions AND earlier fallbacks, in
  // candidate order (stable filtering — the order of the roster load stands).
  const claimed = claimedWeeks(state);
  const candidates = state.fallbackCandidates[event.householdId] ?? [];
  const fallback = candidates.filter((w) => !claimed.has(w));
  return {
    state: withResolvedSession(
      state,
      event.householdId,
      resolveSession(state, event.householdId, fallback, "fallback", event.at),
    ),
    applied: true,
    rejection: null,
  };
}

/** One household's resolved contribution to the published calendar. */
export interface PlanEntry {
  readonly householdId: string;
  /** Sorted ascending (picked) / candidate-order-minus-claims (fallback). */
  readonly weekStarts: readonly string[];
  readonly source: PickSource;
}

/**
 * Project the publish plan: every household's resolved weeks, in PRIORITY
 * order (the draft's narrative order). Throws unless every session resolved —
 * the machine's own precondition for closing (the workflow gates the publish
 * activity on this; the DB service re-derives the plan from the recorded
 * receipts independently). Includes a defense-in-depth collision proof: a week
 * appearing in two plans is an internal invariant breach and throws.
 */
export function publishPlan(state: DraftState): PlanEntry[] {
  if (!isClosed(state)) {
    throw new Error(
      "annualDraft: publishPlan requires every session resolved (not all turns complete)",
    );
  }
  const seen = new Set<string>();
  const plan: PlanEntry[] = [];
  for (const householdId of state.priorityOrder) {
    const session = state.sessions[householdId];
    for (const week of session.weekStarts) {
      if (seen.has(week)) {
        throw new Error(
          `annualDraft: publishPlan collision — week ${week} claimed twice (machine invariant breached)`,
        );
      }
      seen.add(week);
    }
    plan.push(
      Object.freeze({
        householdId,
        weekStarts: Object.freeze([...session.weekStarts]),
        source: session.source ?? "picked", // resolved by the guard above
      }),
    );
  }
  return plan;
}