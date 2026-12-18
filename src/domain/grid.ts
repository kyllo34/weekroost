/**
 * The week-grid view model (M2c, PLAN §3) — pure.
 *
 * Turns one actor's facts plus the materialized week rows of a cabin/season
 * into one cell per week. Each cell's displayed state is exactly what
 * `evaluate(actor, week)` (src/domain/policy.ts) says for that actor and that
 * week; the DB layer supplies the raw facts, this module only maps them and
 * formats labels. No I/O, no policy logic of its own — the policy engine stays
 * the single source of truth (the 162-cell matrix lives in policy.test.ts).
 */

import {
  evaluate,
  type ActorFacts,
  type ConsentMode,
  type PolicyDecision,
  type ReasonCode,
} from "./policy";

/** One materialized week, with the facts `evaluate` needs plus display data. */
export interface WeekRowFacts {
  weekStart: string;
  /** null = open / unallocated (a materialized open row). */
  householdId: string | null;
  householdName: string | null;
  /** The lineage anchor (households.anchor_user_id); null for open weeks. */
  anchorUserId: string | null;
  /** The current holder, if any. */
  ownerUserId: string | null;
  /** Stored lineage-level consent mode. */
  consentMode: ConsentMode;
}

/** A single rendered grid cell. */
export interface GridCell {
  weekStart: string;
  /** The policy decision for the viewing actor against this week. */
  decision: PolicyDecision;
  /** Why the decision was reached (policy reason code). */
  reason: ReasonCode;
  /** True when the week is allocated to a lineage (household_id set). */
  allocated: boolean;
  /** The owning lineage's display name, or null for an open week. */
  householdName: string | null;
  /** Current holder user id, if any. */
  ownerUserId: string | null;
  /** The stored consent mode (display detail for an allocated week). */
  consentMode: ConsentMode;
}

/** Human label for a decision, for the grid badge (kept here so cells are
 *  fully pre-formatted and the components stay presentation-only). */
export function decisionLabel(decision: PolicyDecision): string {
  switch (decision) {
    case "auto":
      return "Book now";
    case "notice":
      return "48h notice";
    case "approval":
      return "Needs approval";
    case "denied":
      return "Not available";
  }
}

/**
 * Build one cell per week for `actor`. Order matches the input order, so the
 * DB layer controls the season ordering. `evaluate` is total, so every week
 * yields a decision — no cell is skipped.
 */
export function buildGridCells(
  actor: ActorFacts,
  weeks: readonly WeekRowFacts[],
): GridCell[] {
  return weeks.map((week) => {
    const { decision, reason } = evaluate(actor, {
      householdId: week.householdId,
      anchorUserId: week.anchorUserId,
      ownerUserId: week.ownerUserId,
      consentMode: week.consentMode,
    });
    return {
      weekStart: week.weekStart,
      decision,
      reason,
      allocated: week.householdId !== null,
      householdName: week.householdName,
      ownerUserId: week.ownerUserId,
      consentMode: week.consentMode,
    };
  });
}
