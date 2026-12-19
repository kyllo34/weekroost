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
  currentTurn,
  isClosed,
  type DraftEvent,
  type DraftRejection,
  type DraftState,
} from "../domain/annualDraft";
// Type-only: the activity PROXY needs the signatures, and `import type` is
// erased at compile time, so the DB-importing implementation module never
// enters this bundle (the sandbox would reject `postgres`/node builtins).
import type { AnnualDraftActivities } from "../activities/annualDraft";

/**
 * `AnnualDraftWorkflow` (M5b-2, PLAN §6) — the durable orchestration owner
 * for ONE tenant/season annual draft. Structural sibling of `booking.ts`:
 * a thin deterministic shell around the pure M5b-1 machine
 * (`src/domain/annualDraft.ts`), which decides EVERY domain rule (rotation,
 * turn order, claim visibility, fallback filtering, publish planning). This
 * workflow never re-derives a rule; it feeds the machine facts (picks,
 * expiries with their `at` instants) at the right real-world time, persists
 * each transition through activities, fans notifications out through the M4
 * dispatch seam, and closes with the all-or-nothing `publishDraft` activity.
 *
 *  - WORKFLOW ID: callers start this under the deterministic id
 *    `annual-draft-<tenantId>-<seasonYear>` (built by src/lib/draft.ts), so a
 *    second trigger for the same season hits the EXISTING run — the trigger
 *    route answers "already running" instead of minting a parallel draft
 *    (idempotent trigger; collision policy documented there).
 *  - TIMERS: the draft machine models STATE only (its header: "the workflow
 *    models timing"), so the session-deadline arithmetic lives HERE — the one
 *    place allowed to own it. Every session gets a fresh durable window of
 *    `SESSION_WINDOW_MS` anchored at the instant the PREVIOUS session
 *    resolved (or, for the first session, at workflow open); the anchor is
 *    always a history-recorded instant (an event's own `at` or the sandbox
 *    clock at open — the booking.ts precedent), so replays converge.
 *  - SIGNALS (`draftPickSubmitted`) carry `{householdId, weekStarts, at,
 *    actorUserId}` — routes stamp `at`/actor server-side (same contract as
 *    the booking signals: whoever stamps the clock controls the verdicts).
 *    Handlers only QUEUE; the main loop drains and applies the pure
 *    `apply(state, event)` — a REJECTION (out-of-turn, week claimed,
 *    non-Tuesday, draft closed) is RECORDED (query-visible) and ANSWERED
 *    (a best-effort notification to the submitter) but NEVER advances the
 *    turn; duplicates and late arrivals are identity no-ops by machine
 *    contract.
 *  - PERSISTENCE: every ACCEPTED transition is recorded through an activity
 *    (`recordPick` / `recordFallbacks`) BEFORE the loop moves on — the DB
 *    receipts are the durable truth that survives everything; expiry runs
 *    `recordFallbacks` with the machine-computed fallback claim set.
 *  - NOTIFICATIONS: after each accepted transition the household's anchor is
 *    notified ("your pick window opened/closed, here's what you hold")
 *    through the M4 dispatch seam; the deliveries' UNIQUE dedupe key makes
 *    retries/replays safe (one fact per draft+household+kind). Households
 *    without an anchor get no fan-out — the recorded anchor-only lineage
 *    limitation, surfaced honestly rather than spammed tenant-wide.
 *  - PUBLISH: when every session resolved, ONE activity calls `publishDraft`
 *    (all-or-nothing; the DB service re-checks every plan week and allocates
 *    through allocateWeeks). If it fails — a third party claimed a plan week
 *    in the meantime — the draft STAYS OPEN (`collecting`, receipts intact)
 *    and this run ends FAILED WITH THE REASON carried on the workflow
 *    failure (auditable in the Temporal history / UI); the typed conflict
 *    errors are marked non-retryable, so there is NO auto-retry loop.
 *  - QUERY `draftStatus`: the compact live view (season, per-household turn
 *    state + held weeks, collecting/closed, recent rejections). Queries read
 *    workflow memory only — never IO.
 */

/** The pick-session window every turn gets (workflow-owned policy: the draft
 *  machine models state only; nothing in the domain or schema expresses a
 *  window length). Seven days mirrors the approval window's human-task
 *  scale (PLAN §3). Exported for the suites/tests, never re-derived elsewhere. */
export const SESSION_WINDOW_MS = 7 * 24 * 60 * 60 * 1_000;

export interface AnnualDraftWorkflowArgs {
  tenantId: string;
  /** The season being drafted (positive integer; the schema CHECK agrees). */
  seasonYear: number;
  /** The admin user who triggered the draft (stored on the opening record). */
  startedBy: string;
}

/** Signal payload: WHO submitted WHICH weeks AT WHICH instant (server-stamped
 *  upstream — the machine judges every event against its own `at`). */
export interface DraftPickSignal {
  householdId: string;
  /** The weeks this household claims (canonical Tuesday starts). */
  weekStarts: readonly string[];
  at: string;
  actorUserId: string;
}

/** One household's session as the status query projects it. */
export interface DraftSessionView {
  householdId: string;
  status: "pending" | "submitted" | "expired";
  /** The weeks held (sorted ascending when picked; candidate-order-minus-
   *  claims when expired); EMPTY while pending. */
  weekStarts: readonly string[];
  source: "picked" | "fallback" | null;
  /** When the session resolved; null while pending. */
  at: string | null;
}

/** A recorded machine rejection (answered to its submitter, never silent). */
export interface DraftRejectionFact {
  householdId: string;
  rejection: DraftRejection;
  /** The signal's own stamped instant (the machine judged against it). */
  at: string;
  actorUserId: string;
}

/** The compact live view (the M5b-2 draft page + the operator surfaces read
 *  it; queries read state only, never IO). */
export interface DraftStatusView {
  seasonYear: number;
  /** Null until the opening activity's result is established. */
  draftId: string | null;
  /** The MACHINE's closedness: `closed` once every session resolved
   *  (publish-ready); the DB row's own `closed` status is a post-publish
   *  fact the workflow reports through its RESULT, not here. */
  status: "collecting" | "closed";
  /** This season's rotation (the machine's priority order). */
  priorityOrder: readonly string[];
  /** Whose turn it is; null when every session resolved. */
  currentTurn: string | null;
  /** The CURRENT turn's session deadline (ISO); null pre-boot / when closed.
   *  The page shows it so the holding household knows when its window lapses
   *  (the machine models state only — the workflow owns this timing). */
  sessionDeadline: string | null;
  /** Per-household sessions IN PRIORITY ORDER. */
  sessions: DraftSessionView[];
  /** The most recent rejections (bounded; oldest dropped past the cap). */
  rejections: DraftRejectionFact[];
}

/** One household's contribution to the published calendar (the DB service's
 *  projection — kept structural here so the workflow bundle stays type-only
 *  against the activity module). */
export interface PublishedPlanEntry {
  householdId: string;
  weekStarts: readonly string[];
  source: "picked" | "fallback";
}

export interface AnnualDraftWorkflowResult {
  draftId: string;
  seasonYear: number;
  /** `published` = THIS run landed the plan; `already_published` = a replay
   *  of a run whose publish already landed (clean no-op, the DB contract). */
  outcome: "published" | "already_published";
  /** The plan derived from the recorded receipts (what landed / stands). */
  plan: PublishedPlanEntry[];
  allocatedWeekCount: number;
}

export const draftPickSignal = defineSignal<[DraftPickSignal]>(
  "draftPickSubmitted",
);

export const draftStatusQuery = defineQuery<DraftStatusView>("draftStatus");

const activities = proxyActivities<AnnualDraftActivities>({
  // Short, idempotent DB transactions; the DURABLE windows are Temporal
  // timers, never stretched activity timeouts.
  startToCloseTimeout: "30 seconds",
  retry: {
    maximumAttempts: 5,
    // Typed service errors are verdicts, not hiccups — never retry them (the
    // booking workflow's convention). AllocationConflictError covers the
    // third-party-claim publish failure: it fails the run ONCE, visibly.
    nonRetryableErrorTypes: [
      "DraftNotFoundError",
      "DraftNotCollectingError",
      "DuplicatePickError",
      "InvalidDraftStateError",
      "NoCabinError",
      "AllocationConflictError",
      "CrossTenantRefError",
      "InvalidWeekError",
    ],
  },
});

/** Most rejections kept query-visible (the history keeps all of them). */
const REJECTION_CAP = 20;

/** One queued signal awaiting the deterministic drain point. */
interface QueuedPick {
  signal: DraftPickSignal;
}

/** Build the status view from workflow memory (pure; replay-safe). */
function buildStatusView(
  seasonYear: number,
  draftId: string | null,
  state: DraftState | null,
  rejections: DraftRejectionFact[],
  sessionDeadline: string | null,
): DraftStatusView {
  if (state === null) {
    return {
      seasonYear,
      draftId: null,
      status: "collecting",
      priorityOrder: [],
      currentTurn: null,
      sessionDeadline: null,
      sessions: [],
      rejections: [...rejections],
    };
  }
  const sessions: DraftSessionView[] = state.priorityOrder.map(
    (householdId) => {
      const session = state.sessions[householdId];
      return {
        householdId,
        status: session.status,
        weekStarts: [...session.weekStarts],
        source: session.source,
        at: session.at,
      };
    },
  );
  return {
    seasonYear,
    draftId,
    status: isClosed(state) ? "closed" : "collecting",
    priorityOrder: [...state.priorityOrder],
    currentTurn: currentTurn(state),
    sessionDeadline,
    sessions,
    rejections: [...rejections],
  };
}

export async function AnnualDraftWorkflow(
  args: AnnualDraftWorkflowArgs,
): Promise<AnnualDraftWorkflowResult> {
  const { tenantId, seasonYear, startedBy } = args;

  let state: DraftState | null = null;
  let draftId: string | null = null;
  let cabinId: string | null = null;
  /** householdId -> display name + anchor (from the opening activity; the
   *  notification fan-out addresses the anchor — the anchor-only lineage
   *  link is the recorded schema limitation, not a bug to work around). */
  let householdNames: Record<string, string> = {};
  let anchors: Record<string, string | null> = {};
  /** The absolute ISO deadline of the CURRENT turn's session. */
  let deadline: string | null = null;
  /** The household whose open-window notification already fired (once/turn). */
  let notifiedTurn: string | null = null;
  const queue: QueuedPick[] = [];
  let processed = 0;
  const rejections: DraftRejectionFact[] = [];

  // Signal handlers only QUEUE — draining is serialized in the main loop so
  // every `apply` happens at a deterministic point (handlers firing mid-await
  // must never interleave transitions; the booking.ts pattern).
  setHandler(draftPickSignal, (signal) => void queue.push({ signal }));
  setHandler(draftStatusQuery, () =>
    buildStatusView(seasonYear, draftId, state, rejections, deadline),
  );

  /** Fan a turn notification out to the household's anchor (best-effort by
   *  contract — the activity never fails this run; households WITHOUT an
   *  anchor are skipped honestly rather than spammed tenant-wide). */
  const notifyHousehold = async (
    phase: "turn_open" | "picked" | "expired",
    householdId: string,
    weekStarts: readonly string[],
    at: string,
  ): Promise<void> => {
    const recipient = anchors[householdId];
    if (recipient === null || recipient === undefined) return; // anchor-less
    await activities.draftNotify({
      tenantId,
      draftId: draftId ?? "",
      cabinId,
      seasonYear,
      householdId,
      householdName: householdNames[householdId] ?? householdId,
      phase,
      weekStarts: [...weekStarts],
      at,
      deadline: phase === "turn_open" ? (deadline ?? at) : undefined,
      recipientUserIds: [recipient],
      actorUserId: null, // system-caused event
    });
  };

  /** Answer a rejected submission to ITS submitter (recorded AND answered —
   *  a rejection is never silent; best-effort like every notification). */
  const notifyRejection = async (fact: DraftRejectionFact): Promise<void> => {
    await activities.draftNotify({
      tenantId,
      draftId: draftId ?? "",
      cabinId,
      seasonYear,
      householdId: fact.householdId,
      householdName: householdNames[fact.householdId] ?? fact.householdId,
      phase: "rejected",
      rejection: fact.rejection,
      weekStarts: [],
      at: fact.at,
      recipientUserIds: [fact.actorUserId],
      actorUserId: fact.actorUserId,
    });
  };

  /** Process ONE queued signal at a deterministic point: apply the PURE
   *  machine, persist the ACCEPTED transition, record + answer rejections.
   *  One-per-call (not a full drain) so the loop top can announce each
   *  turn's open-window fan-out BEFORE that turn's pick is allowed to apply
   *  — a household always learns its window opened before its own submission
   *  closes it, however fast the signals arrive. */
  const drainOne = async (): Promise<void> => {
    if (state === null || processed >= queue.length) return; // pre-boot signal:
    // left queued for the first post-boot pass.
    const { signal } = queue[processed];
    processed += 1;
    const event: DraftEvent = {
      type: "submitPicks",
      householdId: signal.householdId,
      weekStarts: signal.weekStarts,
      at: signal.at,
    };
    const result = apply(state, event);
    if (!result.applied) {
      // A machine REJECTION: recorded (query-visible) and answered — it
      // does NOT advance the turn, and the state reference is UNCHANGED
      // (identity preserved — replay-convergent, PLAN §9).
      const fact: DraftRejectionFact = {
        householdId: signal.householdId,
        rejection: result.rejection ?? "draft_closed",
        at: signal.at,
        actorUserId: signal.actorUserId,
      };
      rejections.push(fact);
      if (rejections.length > REJECTION_CAP) rejections.shift();
      await notifyRejection(fact);
      return;
    }
    const session = result.state.sessions[signal.householdId];
    // Persist the receipt BEFORE the transition becomes query-visible: the
    // status view must never report a session resolved while its receipt is
    // still in flight. The DB rows are the durable truth (idempotent behind
    // the collecting gate + UNIQUE keys — a replayed persist collides
    // harmlessly), and readers of the query get state that is ALWAYS backed.
    await activities.recordPick({
      tenantId,
      draftId: draftId ?? "",
      householdId: signal.householdId,
      weekStarts: [...session.weekStarts],
      submittedAt: signal.at,
    });
    state = result.state;
    await notifyHousehold("picked", signal.householdId, session.weekStarts, signal.at);
    // The NEXT session's window anchors at THIS resolution's own instant.
    deadline = new Date(Date.parse(signal.at) + SESSION_WINDOW_MS).toISOString();
  };

  /** Settle EVERY queued signal (used when the deadline timer fires — past a
   *  lapsed deadline the per-turn announcement cadence is moot; the expiry
   *  verdict must see the full queue). */
  const drainAll = async (): Promise<void> => {
    while (processed < queue.length) {
      await drainOne();
    }
  };

  // ── Boot: roster + last-season weeks + the idempotent open (one activity:
  // loadRoster → domain startDraft → db startDraft). Replay rehydrates the
  // whole initial state from this recorded activity result — no DB reads
  // inside the workflow ever need to repeat. ────────────────────────────────
  const openAnchor = new Date(Date.now()).toISOString(); // sandbox clock: the
  // ONLY wall-time read besides timer math (the booking.ts precedent).
  const firstDeadline = new Date(
    Date.parse(openAnchor) + SESSION_WINDOW_MS,
  ).toISOString();
  const opened = await activities.openDraft({
    tenantId,
    seasonYear,
    sessionDeadline: firstDeadline,
    startedBy,
  });
  draftId = opened.draftId;
  cabinId = opened.cabinId;
  householdNames = opened.householdNames;
  anchors = opened.anchors;
  state = opened.state;
  deadline = firstDeadline;

  // ── The turn loop: sequential picks in the machine's priority order, each
  // turn racing its pick signal against its durable deadline. ────────────────
  // NO drain at the loop top: the RACE below is the only drain point, so a
  // queued signal can never be applied before the announcing iteration for
  // its turn has run (a household always learns its window opened before
  // its own submission closes it). Pre-boot / mid-notification arrivals are
  // simply already queued when the race arms — the condition resolves at once.
  while (state !== null && !isClosed(state)) {
    const household = currentTurn(state);
    if (household === null) break; // belt-and-braces (isClosed above)

    // Open-window notification fires ONCE per turn (dedupe-keyed anyway).
    if (notifiedTurn !== household) {
      notifiedTurn = household;
      await notifyHousehold("turn_open", household, [], deadline ?? openAnchor);
    }

    const woke = await Promise.race([
      sleep(Math.max(0, Date.parse(deadline!) - Date.now())).then(
        () => "timer" as const,
      ),
      condition(() => queue.length > processed).then(() => "signal" as const),
    ]);

    if (woke === "signal") {
      await drainOne();
      continue; // the loop re-asks currentTurn + re-arms the deadline
    }

    // Timer fired: settle the queue FIRST — a concurrently-landed signal may
    // have resolved the session in the same instant (the race is honest about
    // it; past the lapsed deadline every queued verdict is applied).
    await drainAll();
    const still = currentTurn(state);
    if (
      still !== null &&
      still === household &&
      state.sessions[household].status === "pending"
    ) {
      // The window lapsed: the machine emits the fallback claim set (last
      // season's weeks minus EVERY accumulated claim), and the activity
      // persists it.
      const firedAt = new Date(Date.now()).toISOString();
      const result = apply(state, {
        type: "expireSession",
        householdId: household,
        at: firedAt,
      });
      if (!result.applied) {
        // Unreachable: expireSession on the pending current turn ALWAYS
        // applies (machine contract). Pinned rather than assumed — an
        // invariant breach must fail loudly, never spin.
        throw new Error(
          `annualDraft machine: expireSession was rejected (${String(result.rejection)}) for the pending current turn ${household}`,
        );
      }
      const session = result.state.sessions[household];
      // Receipt first, visibility second — the SAME contract as the pick path:
      // the status view never reports a resolved session whose receipt is
      // still in flight. (Idempotent behind the UNIQUE keys on replay.)
      await activities.recordFallbacks({
        tenantId,
        draftId: draftId ?? "",
        fallbacks: [{ householdId: household, weekStarts: [...session.weekStarts] }],
        submittedAt: firedAt,
      });
      state = result.state;
      await notifyHousehold("expired", household, session.weekStarts, firedAt);
      deadline = new Date(Date.parse(firedAt) + SESSION_WINDOW_MS).toISOString();
    }
    // Else: a drained signal already resolved this session — the loop top
    // picks up the next turn with its freshly-anchored deadline.
  }

  if (state === null || !isClosed(state)) {
    // Unreachable: the loop exits exactly on machine-closedness. Pinned so a
    // future edit can never publish a half-resolved draft.
    throw new Error("annualDraft: internal loop exited before the draft closed");
  }

  // ── Publish: the closing activity, ALL-OR-NOTHING. A refusal (third party
  // claimed a plan week, corrupt receipts, no cabin) leaves the draft OPEN —
  // the run ends FAILED carrying the reason (standing decision 2: a visible
  // failed state, never a silent write); the typed verdicts are non-retryable
  // above, so there is NO auto-retry loop.
  //
  // The activity error propagates RAW on purpose: wrapping it in a fresh
  // Error here would reclassify the failure as a plain workflow-task error,
  // which the server RETRIES (each replay re-throws → endless task-retry
  // loop, observed empirically). An activity failure surfacing unwrapped is
  // terminal by contract — exactly booking.ts's finalizeBooking shape — and
  // the typed message ("Weeks already allocated…") is itself the auditable
  // reason in the history/UI. ────────────────────────────────────────────────
  const published = await activities.publishDraft({ tenantId, draftId });

  return {
    draftId,
    seasonYear,
    outcome: published.outcome,
    plan: published.plan,
    allocatedWeekCount: published.allocatedWeekCount,
  };
}