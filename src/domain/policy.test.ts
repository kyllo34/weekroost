import { describe, expect, it } from "vitest";

import {
  evaluate,
  type ActorFacts,
  type ConsentMode,
  type PolicyDecision,
  type ReasonCode,
  type WeekFacts,
} from "./policy";

/**
 * Exhaustive matrix for the PLAN §3 consent rules: stored lineage mode
 * {auto, notice, approval} × week shape {open, allocated+anchored,
 * allocated+no-anchor} × actor {anchor, same-line admin, same-line member,
 * other-line member, other-line admin, non-member} × held-by {nobody, actor,
 * someone else} = 162 cases, each with a hand-written expectation.
 *
 * Fictional ids only (PLAN §11 public-safety rule).
 */

const OWN_LINE = "hh-alpha";
const OTHER_LINE = "hh-beta";
const ANCHOR = "u-anchor";
const MEMBER = "u-sibling";
const ADMIN = "u-admin";
const OTHER_MEMBER = "u-beta-member";
const OTHER_ADMIN = "u-beta-admin";
/** Someone outside every actor in the matrix; used as a foreign holder. */
const FOREIGN_HOLDER = "u-holder";

type ActorKind =
  | "anchor"
  | "same-line admin"
  | "same-line member"
  | "other-line member"
  | "other-line admin"
  | "non-member";

const ACTORS: Record<ActorKind, ActorFacts> = {
  anchor: {
    isMember: true,
    membershipRole: "member",
    householdId: OWN_LINE,
    userId: ANCHOR,
  },
  "same-line admin": {
    isMember: true,
    membershipRole: "admin",
    householdId: OWN_LINE,
    userId: ADMIN,
  },
  "same-line member": {
    isMember: true,
    membershipRole: "member",
    householdId: OWN_LINE,
    userId: MEMBER,
  },
  "other-line member": {
    isMember: true,
    membershipRole: "member",
    householdId: OTHER_LINE,
    userId: OTHER_MEMBER,
  },
  "other-line admin": {
    isMember: true,
    membershipRole: "admin",
    householdId: OTHER_LINE,
    userId: OTHER_ADMIN,
  },
  "non-member": {
    isMember: false,
    membershipRole: "member",
    householdId: null,
    userId: FOREIGN_HOLDER,
  },
};

type WeekShape = "open" | "allocated+anchored" | "allocated+no-anchor";
type HeldBy = "nobody" | "actor" | "someone else";

const STORED_MODES: readonly ConsentMode[] = ["auto", "notice", "approval"];
const ACTOR_KINDS: readonly ActorKind[] = [
  "anchor",
  "same-line admin",
  "same-line member",
  "other-line member",
  "other-line admin",
  "non-member",
];
const WEEK_SHAPES: readonly WeekShape[] = [
  "open",
  "allocated+anchored",
  "allocated+no-anchor",
];
const HELD_BY: readonly HeldBy[] = ["nobody", "actor", "someone else"];

/** Build the week facts for one matrix cell (consent mode is passed through). */
function weekFor(
  consentMode: ConsentMode,
  shape: WeekShape,
  heldBy: HeldBy,
  actor: ActorKind,
): WeekFacts {
  const owner =
    heldBy === "nobody"
      ? null
      : heldBy === "actor"
        ? ACTORS[actor].userId
        : FOREIGN_HOLDER;
  return {
    householdId: shape === "open" ? null : OWN_LINE,
    anchorUserId: shape === "allocated+anchored" ? ANCHOR : null,
    ownerUserId: owner,
    consentMode,
  };
}

/**
 * A row's hand-written expectation: either a fixed decision/reason pair —
 * mode-independent — or MODE_GOVERNED, i.e. rule 4c where the stored lineage
 * mode passes through unchanged as the decision, reason `lineage_mode`.
 */
type Expectation = Readonly<{
  decision: PolicyDecision;
  reason: ReasonCode;
}>;

const DENIED: Expectation = { decision: "denied", reason: "not_a_member" };
const AUTO_OPEN: Expectation = { decision: "auto", reason: "open_week" };
const SELF_HELD: Expectation = { decision: "auto", reason: "self_held" };
const AUTO_ANCHOR: Expectation = { decision: "auto", reason: "lineage_anchor" };
const AUTO_ADMIN: Expectation = { decision: "auto", reason: "lineage_admin" };
const APPROVE_OTHER: Expectation = {
  decision: "approval",
  reason: "other_lineage",
};
/** Only marker allowed in place of a fixed pair: decision === stored mode. */
const MODE_GOVERNED = "lineage_mode" as const;

interface Row {
  shape: WeekShape;
  actor: ActorKind;
  heldBy: HeldBy;
  expect: Expectation | typeof MODE_GOVERNED;
}

const row = (
  shape: WeekShape,
  actor: ActorKind,
  heldBy: HeldBy,
  expect: Expectation | typeof MODE_GOVERNED,
): Row => ({ shape, actor, heldBy, expect });

/**
 * 54 rows × 3 stored modes = the full 162-cell cross product.
 *
 * The open-week rows deliberately cross shape "open" with `heldBy` "actor" /
 * "someone else": a week whose lineage pointer is null but whose holder
 * pointer is stale is malformed data, and the contract is that the open-week
 * rule (rule 2) still wins over the self-held rule (rule 3).
 */
const ROWS: readonly Row[] = [
  // --- open week (unallocated): rule 2 ahead of everything but membership ---
  row("open", "non-member", "nobody", DENIED),
  row("open", "non-member", "actor", DENIED),
  row("open", "non-member", "someone else", DENIED),
  row("open", "anchor", "nobody", AUTO_OPEN),
  row("open", "anchor", "actor", AUTO_OPEN),
  row("open", "anchor", "someone else", AUTO_OPEN),
  row("open", "same-line admin", "nobody", AUTO_OPEN),
  row("open", "same-line admin", "actor", AUTO_OPEN),
  row("open", "same-line admin", "someone else", AUTO_OPEN),
  row("open", "same-line member", "nobody", AUTO_OPEN),
  row("open", "same-line member", "actor", AUTO_OPEN),
  row("open", "same-line member", "someone else", AUTO_OPEN),
  row("open", "other-line member", "nobody", AUTO_OPEN),
  row("open", "other-line member", "actor", AUTO_OPEN),
  row("open", "other-line member", "someone else", AUTO_OPEN),
  row("open", "other-line admin", "nobody", AUTO_OPEN),
  row("open", "other-line admin", "actor", AUTO_OPEN),
  row("open", "other-line admin", "someone else", AUTO_OPEN),

  // --- allocated to the actor's line, anchor known: rules 3, 4a–4c ---
  row("allocated+anchored", "non-member", "nobody", DENIED),
  row("allocated+anchored", "non-member", "actor", DENIED),
  row("allocated+anchored", "non-member", "someone else", DENIED),
  row("allocated+anchored", "anchor", "nobody", AUTO_ANCHOR),
  row("allocated+anchored", "anchor", "actor", SELF_HELD),
  row("allocated+anchored", "anchor", "someone else", AUTO_ANCHOR),
  row("allocated+anchored", "same-line admin", "nobody", AUTO_ADMIN),
  row("allocated+anchored", "same-line admin", "actor", SELF_HELD),
  row("allocated+anchored", "same-line admin", "someone else", AUTO_ADMIN),
  row("allocated+anchored", "same-line member", "nobody", MODE_GOVERNED),
  row("allocated+anchored", "same-line member", "actor", SELF_HELD),
  row("allocated+anchored", "same-line member", "someone else", MODE_GOVERNED),
  row("allocated+anchored", "other-line member", "nobody", APPROVE_OTHER),
  row("allocated+anchored", "other-line member", "actor", SELF_HELD),
  row("allocated+anchored", "other-line member", "someone else", APPROVE_OTHER),
  row("allocated+anchored", "other-line admin", "nobody", APPROVE_OTHER),
  row("allocated+anchored", "other-line admin", "actor", SELF_HELD),
  row("allocated+anchored", "other-line admin", "someone else", APPROVE_OTHER),

  // --- allocated to the actor's line, anchor missing: rule 4a can never fire,
  // so the matrix's "anchor" actor degrades to a plain member of the line ---
  row("allocated+no-anchor", "non-member", "nobody", DENIED),
  row("allocated+no-anchor", "non-member", "actor", DENIED),
  row("allocated+no-anchor", "non-member", "someone else", DENIED),
  row("allocated+no-anchor", "anchor", "nobody", MODE_GOVERNED),
  row("allocated+no-anchor", "anchor", "actor", SELF_HELD),
  row("allocated+no-anchor", "anchor", "someone else", MODE_GOVERNED),
  row("allocated+no-anchor", "same-line admin", "nobody", AUTO_ADMIN),
  row("allocated+no-anchor", "same-line admin", "actor", SELF_HELD),
  row("allocated+no-anchor", "same-line admin", "someone else", AUTO_ADMIN),
  row("allocated+no-anchor", "same-line member", "nobody", MODE_GOVERNED),
  row("allocated+no-anchor", "same-line member", "actor", SELF_HELD),
  row("allocated+no-anchor", "same-line member", "someone else", MODE_GOVERNED),
  row("allocated+no-anchor", "other-line member", "nobody", APPROVE_OTHER),
  row("allocated+no-anchor", "other-line member", "actor", SELF_HELD),
  row("allocated+no-anchor", "other-line member", "someone else", APPROVE_OTHER),
  row("allocated+no-anchor", "other-line admin", "nobody", APPROVE_OTHER),
  row("allocated+no-anchor", "other-line admin", "actor", SELF_HELD),
  row("allocated+no-anchor", "other-line admin", "someone else", APPROVE_OTHER),
];

interface MatrixCase {
  title: string;
  actor: ActorFacts;
  week: WeekFacts;
  expected: Expectation;
}

const CASES: MatrixCase[] = ROWS.flatMap((row) =>
  STORED_MODES.map((mode) => {
    const actor = ACTORS[row.actor];
    const expected: Expectation =
      row.expect === MODE_GOVERNED
        ? { decision: mode, reason: MODE_GOVERNED }
        : row.expect;
    return {
      title: `mode=${mode} | ${row.shape} | ${row.actor} | held by ${row.heldBy}`,
      actor,
      week: weekFor(mode, row.shape, row.heldBy, row.actor),
      expected,
    };
  }),
);

describe("consent policy matrix (PLAN §3)", () => {
  it("covers the full stored-mode × week-shape × actor × held-by cross product", () => {
    expect(ROWS).toHaveLength(
      WEEK_SHAPES.length * ACTOR_KINDS.length * HELD_BY.length,
    );
    expect(CASES).toHaveLength(
      STORED_MODES.length *
        WEEK_SHAPES.length *
        ACTOR_KINDS.length *
        HELD_BY.length,
    );
    expect(new Set(CASES.map((c) => c.title)).size).toBe(CASES.length);
  });

  it.each(CASES)("$title", ({ actor, week, expected }) => {
    expect(evaluate(actor, week)).toEqual(expected);
  });
});

describe("consent policy edges", () => {
  const memberKinds = ACTOR_KINDS.filter((kind) => kind !== "non-member");

  it("(i) an open week is never anything but auto for a member", () => {
    for (const mode of STORED_MODES) {
      for (const heldBy of HELD_BY) {
        for (const kind of memberKinds) {
          const outcome = evaluate(
            ACTORS[kind],
            weekFor(mode, "open", heldBy, kind),
          );
          expect(outcome, `mode=${mode} ${kind} heldBy=${heldBy}`).toEqual({
            decision: "auto",
            reason: "open_week",
          });
        }
      }
    }
    // ...while the non-member is still denied on that same open week.
    expect(
      evaluate(ACTORS["non-member"], weekFor("notice", "open", "nobody", "non-member")),
    ).toEqual({ decision: "denied", reason: "not_a_member" });
  });

  it("(ii) an admin from another lineage still gets approval — no admin override", () => {
    for (const mode of STORED_MODES) {
      for (const shape of [
        "allocated+anchored",
        "allocated+no-anchor",
      ] as const) {
        for (const heldBy of ["nobody", "someone else"] as const) {
          expect(
            evaluate(
              ACTORS["other-line admin"],
              weekFor(mode, shape, heldBy, "other-line admin"),
            ),
            `mode=${mode} ${shape} heldBy=${heldBy}`,
          ).toEqual({ decision: "approval", reason: "other_lineage" });

          // The contrast that makes the point: the identical role inside one's
          // own line is auto, so admin-ness is what changes, not the mode.
          expect(
            evaluate(
              ACTORS["same-line admin"],
              weekFor(mode, shape, heldBy, "same-line admin"),
            ),
            `same-line contrast: mode=${mode} ${shape} heldBy=${heldBy}`,
          ).toEqual({ decision: "auto", reason: "lineage_admin" });
        }
      }
    }
  });

  it("(iii) a malformed member (householdId null) against an allocated week fails toward approval, never auto", () => {
    const malformed: ActorFacts = {
      isMember: true,
      membershipRole: "member",
      householdId: null,
      userId: MEMBER,
    };
    const malformedAdmin: ActorFacts = {
      ...malformed,
      membershipRole: "admin",
      userId: ADMIN,
    };
    for (const actor of [malformed, malformedAdmin]) {
      for (const mode of STORED_MODES) {
        for (const shape of [
          "allocated+anchored",
          "allocated+no-anchor",
        ] as const) {
          for (const heldBy of ["nobody", "someone else"] as const) {
            const outcome = evaluate(
              actor,
              weekFor(mode, shape, heldBy, "same-line member"),
            );
            expect(
              outcome,
              `${actor.membershipRole} mode=${mode} ${shape} heldBy=${heldBy}`,
            ).toEqual({ decision: "approval", reason: "other_lineage" });
            expect(outcome.decision).not.toBe("auto");
            expect(outcome.decision).not.toBe("denied");
          }
        }
      }
    }
  });

  it("is pure: same facts, same answer, inputs untouched", () => {
    const actor: ActorFacts = {
      isMember: true,
      membershipRole: "member",
      householdId: OWN_LINE,
      userId: MEMBER,
    };
    const week: WeekFacts = {
      householdId: OWN_LINE,
      anchorUserId: ANCHOR,
      ownerUserId: null,
      consentMode: "notice",
    };
    const actorSnapshot = structuredClone(actor);
    const weekSnapshot = structuredClone(week);

    const first = evaluate(actor, week);
    const second = evaluate(actor, week);

    expect(second).toEqual(first);
    expect(first).toEqual({ decision: "notice", reason: "lineage_mode" });
    expect(actor).toEqual(actorSnapshot);
    expect(week).toEqual(weekSnapshot);
    // The outcome is a fresh object, never a shared reference.
    expect(evaluate(actor, week)).not.toBe(first);
  });
});
