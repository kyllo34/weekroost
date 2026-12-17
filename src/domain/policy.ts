/**
 * The consent policy engine — PLAN §3's decision matrix as one pure function.
 *
 * This module is the portfolio artifact PLAN §3 promises: every actor ×
 * week-ownership combination resolves to exactly one decision with one reason,
 * from facts alone. It must stay pure: no DB, no auth, no tenant context, no
 * I/O — the caller (M2b+ server actions / M3 workflow) supplies the facts it
 * already loaded under RLS.
 *
 * Rule order is the contract (first match wins):
 *   1. not a member of the tenant                  → denied
 *   2. unallocated (open) week                     → auto, first-come
 *   3. the week is already held by the actor        → auto, no-op claim
 *   4. the actor shares the week's lineage:
 *        a. the actor is the lineage anchor         → auto
 *        b. the actor is a tenant admin             → auto
 *        c. plain member of that line               → the stored lineage mode
 *   5. any other lineage (incl. malformed actor)    → approval
 *
 * Order matters at the boundaries: rule 2 beats rule 3 (an open week wins over
 * a stale holder pointer — the claim is first-come either way), and rule 3
 * beats the lineage rules (renewing a week you already hold changes nothing).
 * Rule 5 is fail-toward-human: nothing outside your own line can produce `auto`,
 * and tenant-admin status grants nothing over another line's consent (§14-style
 * least-privilege; see the named edge tests in policy.test.ts).
 */

/** Consent modes that can be stored (the schema CHECK on the lineage level). */
export type ConsentMode = "auto" | "notice" | "approval";

/** The computed outcome; `denied` is never stored, only computed. */
export type PolicyDecision = ConsentMode | "denied";

export interface ActorFacts {
  isMember: boolean;
  membershipRole: "admin" | "member";
  /** The actor's lineage; null only when `isMember` is false, or on malformed data. */
  householdId: string | null;
  userId: string;
}

export interface WeekFacts {
  /** null = open / unallocated. */
  householdId: string | null;
  /** Lineage anchor (households.anchor_user_id). */
  anchorUserId: string | null;
  /** Current holder of the week. */
  ownerUserId: string | null;
  /** Stored lineage-level mode; consulted only by rule 4c. */
  consentMode: ConsentMode;
}

export type ReasonCode =
  | "not_a_member"
  | "open_week"
  | "self_held"
  | "lineage_anchor"
  | "lineage_admin"
  | "lineage_mode"
  | "other_lineage";

export interface PolicyOutcome {
  decision: PolicyDecision;
  reason: ReasonCode;
}

/**
 * Resolve a booking/renewal attempt by `actor` against `week`.
 * Total: every input combination yields a decision and a reason.
 */
export function evaluate(
  actor: ActorFacts,
  week: WeekFacts,
): PolicyOutcome {
  // 1. Non-members have no claim anywhere.
  if (!actor.isMember) {
    return { decision: "denied", reason: "not_a_member" };
  }

  // 2. An open week is first-come for any member (PLAN §3 row 4).
  if (week.householdId === null) {
    return { decision: "auto", reason: "open_week" };
  }

  // 3. Claiming a week the actor already holds is a no-op (renewal).
  if (week.ownerUserId !== null && week.ownerUserId === actor.userId) {
    return { decision: "auto", reason: "self_held" };
  }

  // 4. Same lineage (PLAN §3 rows 1–3).
  if (actor.householdId !== null && actor.householdId === week.householdId) {
    // 4a. The lineage anchor always governs their own line's weeks.
    if (week.anchorUserId !== null && week.anchorUserId === actor.userId) {
      return { decision: "auto", reason: "lineage_anchor" };
    }
    // 4b. Tenant admin inside their own line: PLAN §3 row 1.
    if (actor.membershipRole === "admin") {
      return { decision: "auto", reason: "lineage_admin" };
    }
    // 4c. Plain member of the line: the stored lineage-level mode governs —
    // notice by default, approval if the allocation demanded it, auto if the
    // line explicitly granted it.
    return { decision: week.consentMode, reason: "lineage_mode" };
  }

  // 5. Another lineage — including a malformed actor whose householdId is
  // null — fails toward a human decision. Admin-ness only counts inside one's
  // own line; tenant admins never override another line's consent.
  return { decision: "approval", reason: "other_lineage" };
}
