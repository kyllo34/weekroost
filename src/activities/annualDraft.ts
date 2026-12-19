import { eq } from "drizzle-orm";

import {
  DraftNotCollectingError,
  loadRoster,
  publishDraft,
  recordFallbacks,
  recordPick,
  startDraft,
  type AnnualDraftStatus,
  type FallbackAssignment,
  type PublishDraftResult,
} from "../db/annualDrafts";
import { drizzleScoped, withTenant } from "../db/client";
import { households } from "../db/schema";
import {
  startDraft as buildDraftState,
  type DraftRejection,
  type DraftState,
} from "../domain/annualDraft";
import { isoWeekOfWeekStart, seasonWeekStarts } from "../domain/weeks";
import type { NotificationKind } from "../domain/notification";
import {
  dispatchNotification,
  type DispatchSummary,
} from "../notifications/dispatch";
import { loadVapidKeys } from "../notifications/push";

/**
 * The annual-draft ACTIVITY implementations (M5b-2) — the worker-side seam
 * between the pure M5b-1 machine and the durable data plane + notification
 * pipeline. Layering rules (same house shape as activities/booking.ts):
 *
 *  - This module is the ONLY worker-side caller of the M5b-1 DB services for
 *    drafts (`startDraft`/`recordPick`/`recordFallbacks`/`publishDraft`); the
 *    web surface never reaches them (the static scan in workflows/booking.test.ts
 *    pins that nothing under src/app touches the worker graph).
 *  - `openDraft` composes the two startDraft halves in ONE call: the roster
 *    load (households + last-season weeks + cabin), the PURE machine's
 *    `startDraft(args)` (the initial DraftState — rotation, sessions, fallback
 *    candidates), and the DB service's idempotent `startDraft(input)` (the
 *    durable header row). The workflow rehydrates its initial state from this
 *    recorded activity result on replay.
 *  - `draftNotify` fans ONE turn event out through the M4 DISPATCH SEAM
 *    (`dispatchNotification`) — dedupe/channels/delivery-states/DLQ all ride
 *    M4; this activity only addresses recipients and composes copy. NEVER
 *    FAILS THE DRAFT (the notify contract, m4.md): every problem lands in the
 *    returned summary/error and the workflow proceeds as if notifications were
 *    unavailable. Retries are safe because the deliveries' UNIQUE
 *    (tenant, dedupe_key) collides on re-runs.
 *
 * Worker-side only: registered by src/temporal/worker.ts and imported
 * type-only by the workflow, so the sandbox never sees postgres/node builtins
 * through this module.
 */

/* ─── openDraft ────────────────────────────────────────────────────────────── */

export interface OpenDraftInput {
  tenantId: string;
  seasonYear: number;
  /** ISO instant: the first session's deadline stamp the workflow opened with. */
  sessionDeadline: string;
  startedBy: string;
}

export interface OpenDraftResult {
  draftId: string;
  status: AnnualDraftStatus;
  /** The PURE machine's initial state (roster + rotation + pending sessions +
   *  fallback candidates) — what the workflow drives from here. */
  state: DraftState;
  /** The tenant's cabin (null when it has none — publish would then refuse). */
  cabinId: string | null;
  /** householdId -> display name (notification copy). */
  householdNames: Record<string, string>;
  /** householdId -> anchor user id (null = no anchor; the fan-out skips
   *  anchor-less households honestly instead of spammed tenant-wide). */
  anchors: Record<string, string | null>;
}

export const openDraftActivity: AnnualDraftActivities["openDraft"] = async (
  input,
) => {
  // (1) The roster: every household + its last-season (seasonYear − 1) weeks
  //     + the cabin — one RLS-scoped read (the M5b-1 service).
  const roster = await loadRoster({
    tenantId: input.tenantId,
    seasonYear: input.seasonYear,
  });

  // (2) The PURE machine's opening: canonical roster, this season's rotation,
  //     every session pending, fallback candidates registered.
  //
  //     FALLBACK-CANDIDATE MAPPING (the M5b-1 service header delegates it to
  //     the workflow side): the roster supplies LAST season's literal week
  //     starts; the new season's equivalents are derived by ISO week number
  //     through the pure domain helpers (seasonWeekStarts/isoWeekOfWeekStart),
  //     so claims and candidates live in ONE season space — the machine's
  //     "fallback = candidates minus accumulated claims" filtering only means
  //     something that way, and the published plan lands on the drafted season.
  //     A prior-season week whose ISO number exceeds the new season's length
  //     (a 53-week prior season drafting onto a 52-week one) cannot exist in
  //     the target season and drops out honestly.
  const seasonWeeks = seasonWeekStarts(input.seasonYear);
  const fallbackWeeks: Record<string, readonly string[]> = {};
  const householdIds: string[] = [];
  for (const h of roster.households) {
    householdIds.push(h.householdId);
    fallbackWeeks[h.householdId] = h.lastSeasonWeekStarts
      .map((week) => {
        const isoWeek = isoWeekOfWeekStart(week);
        return isoWeek >= 1 && isoWeek <= seasonWeeks.length
          ? seasonWeeks[isoWeek - 1]
          : null;
      })
      .filter((week): week is string => week !== null);
  }
  const state = buildDraftState({
    seasonYear: input.seasonYear,
    households: householdIds,
    fallbackWeeks,
  });

  // (3) The durable header — IDEMPOTENT (UNIQUE (tenant, season)): an existing
  //     row comes back untouched. A row already `closed` refuses to reopen:
  //     a published season is history, not a re-runnable draft.
  const row = await startDraft({
    tenantId: input.tenantId,
    seasonYear: input.seasonYear,
    sessionDeadline: input.sessionDeadline,
    startedBy: input.startedBy,
  });
  if (row.status !== "collecting") {
    throw new DraftNotCollectingError(
      `The annual draft for season ${input.seasonYear} is already published; refusing to reopen it`,
    );
  }

  // (4) Anchor resolution for the fan-out. No DB SERVICE exposes
  //     household→anchor publicly (the membership link is the recorded schema
  //     limitation), so this read-only lookup runs here — same tx pattern as
  //     the authz chokepoint — instead of widening any owned service.
  const anchorRows = await withTenant(input.tenantId, (tx) =>
    drizzleScoped(tx)
      .select({ id: households.id, anchorUserId: households.anchorUserId })
      .from(households)
      .where(eq(households.tenantId, input.tenantId)),
  );
  const anchors: Record<string, string | null> = {};
  const householdNames: Record<string, string> = {};
  for (const h of roster.households) householdNames[h.householdId] = h.householdName;
  for (const r of anchorRows) anchors[r.id] = r.anchorUserId;

  return {
    draftId: row.id,
    status: row.status,
    state,
    cabinId: roster.cabin?.id ?? null,
    householdNames,
    anchors,
  };
};

/* ─── receipts ─────────────────────────────────────────────────────────────── */

export interface RecordPickInput {
  tenantId: string;
  draftId: string;
  householdId: string;
  /** Machine-validated upstream; the DB service re-checks (defense in depth). */
  weekStarts: readonly string[];
  /** The machine event's own instant (the submission time). */
  submittedAt: string;
}

export interface RecordReceiptResult {
  persisted: true;
}

export const recordPickActivity: AnnualDraftActivities["recordPick"] = async (
  input,
) => {
  await recordPick({
    tenantId: input.tenantId,
    draftId: input.draftId,
    householdId: input.householdId,
    weekStarts: input.weekStarts,
    submittedAt: input.submittedAt,
  });
  return { persisted: true as const };
};

export interface RecordFallbacksInput {
  tenantId: string;
  draftId: string;
  /** Bulk API (one statement); the workflow expires ONE session per call. */
  fallbacks: readonly FallbackAssignment[];
  /** The expiry events' timestamp. */
  submittedAt: string;
}

export const recordFallbacksActivity: AnnualDraftActivities["recordFallbacks"] =
  async (input) => {
    await recordFallbacks({
      tenantId: input.tenantId,
      draftId: input.draftId,
      fallbacks: input.fallbacks,
      submittedAt: input.submittedAt,
    });
    return { persisted: true as const };
  };

/* ─── publish ──────────────────────────────────────────────────────────────── */

export interface PublishDraftActivityInput {
  tenantId: string;
  draftId: string;
}

export const publishDraftActivity: AnnualDraftActivities["publishDraft"] =
  async (input): Promise<PublishDraftResult> =>
    // Thin passthrough: the DB service owns the ALL-OR-NOTHING transaction,
    // the plan re-derivation and the race guards (its file header is the
    // adjudication record). Completeness gating happened in the workflow
    // (machine closedness) — exactly the split M5b-1 designed for.
    publishDraft({ tenantId: input.tenantId, draftId: input.draftId });

/* ─── draft notifications (the M4 dispatch seam) ───────────────────────────── */

/** The four fan-out facts a draft turn can produce — one DEDICATED
 *  notification kind each (M5c-2; the M5b-2 interim let draft events ride
 *  booking kinds through a documented mapping, now closed). Every payloadRef
 *  still carries a non-week token, so nothing leaks into other surfaces' reads. */
export type DraftNotifyPhase = "turn_open" | "picked" | "expired" | "rejected";

/** Phase → its dedicated draft kind (one-to-one: phase X maps to the kind
 *  naming exactly that draft fact). History, inbox labels and any future
 *  per-kind policy key off the kind ALONE — no shared accident with booking
 *  kinds. WHY THE DASHBOARD APPROVAL PANEL IS UNAFFECTED: it selects ONLY
 *  `approval_requested | reminder` (APPROVAL_EVENT_KINDS, src/db/dashboard.ts)
 *  and none of the four draft kinds is ever added there, so a draft fact cannot
 *  enter the panel by construction. */
export function draftKindFor(phase: DraftNotifyPhase): NotificationKind {
  switch (phase) {
    case "turn_open":
      return "draft_turn_open";
    case "picked":
      return "draft_picked";
    case "expired":
      return "draft_expired";
    case "rejected":
      return "draft_rejected";
  }
}

/** Human phrasing for each machine rejection (the answer to a submitter). */
export function rejectionPhrase(rejection: DraftRejection): string {
  switch (rejection) {
    case "draft_closed":
      return "the draft has already closed — every session resolved";
    case "unknown_household":
      return "that household is not part of this draft's roster";
    case "already_resolved":
      return "your family line's session already resolved (a duplicate or late submission)";
    case "not_your_turn":
      return "it is not your family line's turn yet — turns run in the draft's priority order";
    case "invalid_week":
      return "one of the selected weeks is not a canonical Tuesday of the season";
    case "week_claimed":
      return "one of the selected weeks was already claimed by an earlier turn or fallback";
  }
}

/** The dedupe-token convention: the M4 key is `week:event:channel:recipient`;
 *  for draft facts the WEEK slot carries a deterministic draft/household
 *  token, so retries/replays collide on ONE row per (draft, household, kind)
 *  — the brief's "one notification fact per (draft, household, kind)". The
 *  token is deliberately NOT a week_start, so every consumer that resolves
 *  refs back to weeks (the dashboard's approval panel) drops it fail-closed. */
export function draftDedupeToken(
  draftId: string,
  householdId: string,
  phase: DraftNotifyPhase,
  at?: string,
): string {
  // The phase rides in the token so each (draft, household, kind) owns ONE
  // deterministic address; rejections may repeat for one household+kind, and
  // their `at` keeps each DISTINCT rejection its own row while identical
  // duplicates still collide on it.
  const base = `draft:${draftId}:${householdId}:${phase}`;
  return phase === "rejected" ? `${base}:${at ?? ""}` : base;
}

export interface DraftNotifyInput {
  tenantId: string;
  draftId: string;
  /** The tenant's cabin when known (payloadRef context); null tolerated. */
  cabinId: string | null;
  seasonYear: number;
  householdId: string;
  householdName: string;
  phase: DraftNotifyPhase;
  /** Only set for `rejected` (the machine's typed verdict). */
  rejection?: DraftRejection;
  /** The weeks held/fallen-back-to (empty while pending / on rejection). */
  weekStarts: readonly string[];
  /** The event's own instant (server-stamped upstream). */
  at: string;
  /** turn_open's session deadline (when known). */
  deadline?: string;
  /** Resolved by the workflow from the opening activity's anchor map (or the
   *  submitter, for rejections) — this activity does NO audience IO. */
  recipientUserIds: readonly string[];
  /** Recorded as the notification's human context (null for system events). */
  actorUserId: string | null;
}

export interface DraftNotifyActivityResult {
  kind: NotificationKind;
  delivered: boolean;
  summary: DispatchSummary;
  /** Set only when dispatch failed catastrophically; the draft is unaffected. */
  error?: string;
}

export interface AnnualDraftActivities {
  openDraft(input: OpenDraftInput): Promise<OpenDraftResult>;
  recordPick(input: RecordPickInput): Promise<RecordReceiptResult>;
  recordFallbacks(input: RecordFallbacksInput): Promise<RecordReceiptResult>;
  publishDraft(input: PublishDraftActivityInput): Promise<PublishDraftResult>;
  draftNotify(input: DraftNotifyInput): Promise<DraftNotifyActivityResult>;
}

const emptySummary = (): DispatchSummary => ({
  created: 0,
  skipped: 0,
  delivered: 0,
  failed: 0,
  unavailable: 0,
  retired: 0,
  errors: [],
});

const weekList = (weeks: readonly string[]): string =>
  weeks.length === 0 ? "none" : weeks.join(", ");

/** Compose the turn copy (fiction-neutral, PLAN §11: no names, no addresses —
 *  the household NAME comes from the tenant's own fixture data). */
function composeDraftCopy(input: DraftNotifyInput): { title: string; body: string } {
  const season = `season ${input.seasonYear}`;
  switch (input.phase) {
    case "turn_open": {
      const deadline = input.deadline
        ? ` before ${input.deadline.replace("T", " ").replace(":00.000Z", " UTC")}`
        : " before the session deadline";
      return {
        title: `Annual draft — your pick window is open (${season})`,
        body: `${input.householdName}: choose this season's weeks${deadline}. Unclaimed picks fall back to last season's unclaimed weeks when the window lapses.`,
      };
    }
    case "picked":
      return {
        title: `Pick recorded — ${input.householdName} (${season})`,
        body: `Your family line holds: ${weekList(input.weekStarts)}. The next family line's window is opening now.`,
      };
    case "expired":
      return {
        title: `Pick window closed — fallback applied (${input.householdName}, ${season})`,
        body:
          input.weekStarts.length === 0
            ? "No picks were submitted in time, and every week from last season was already claimed — this line falls back to none."
            : `No picks were submitted in time; fallback weeks (last season's unclaimed): ${weekList(input.weekStarts)}.`,
      };
    case "rejected":
      return {
        title: `Pick not accepted (${season})`,
        body:
          input.rejection === undefined
            ? "The annual draft did not accept the submission. Your session state is unchanged."
            : `The annual draft did not accept the submission: ${rejectionPhrase(input.rejection)}. Your session state is unchanged.`,
      };
  }
}

export const draftNotifyActivity: AnnualDraftActivities["draftNotify"] =
  async (input) => {
    try {
      const kind = draftKindFor(input.phase);
      // Same flag semantics as the booking notify activity: VAPID present →
      // fan out to web_push as well; absent → inbox only, zero DLQ noise.
      const vapid = loadVapidKeys();
      const composed = composeDraftCopy(input);
      const summary = await dispatchNotification({
        tenantId: input.tenantId,
        kind,
        // payloadRef/dedupe addressing: the cabin slot rides the real cabin
        // when known ("draft" otherwise); the WEEK slot carries the draft
        // token (see draftDedupeToken).
        cabinId: input.cabinId ?? "draft",
        weekStart: draftDedupeToken(input.draftId, input.householdId, input.phase, input.at),
        recipientUserIds: [...input.recipientUserIds],
        actorUserId: input.actorUserId,
        title: composed.title,
        body: composed.body,
        extraPayload: {
          draftId: input.draftId,
          seasonYear: input.seasonYear,
          householdId: input.householdId,
          phase: input.phase,
          weekStarts: [...input.weekStarts],
          ...(input.deadline === undefined ? {} : { deadline: input.deadline }),
        },
        channels: vapid === null ? ["in_app"] : ["in_app", "web_push"],
        vapidKeys: vapid, // resolved once here; dispatch never re-reads env
        now: input.at,
      });
      return {
        kind,
        delivered: summary.delivered > 0 || summary.skipped > 0,
        summary,
      };
    } catch (e) {
      // The never-fail-the-draft guarantee, last line of defence.
      return {
        kind: draftKindFor(input.phase),
        delivered: false,
        summary: emptySummary(),
        error: String((e as Error)?.message ?? e),
      };
    }
  };

/** The activity map the worker registers next to the booking ones. */
export const activities: AnnualDraftActivities = {
  openDraft: openDraftActivity,
  recordPick: recordPickActivity,
  recordFallbacks: recordFallbacksActivity,
  publishDraft: publishDraftActivity,
  draftNotify: draftNotifyActivity,
};