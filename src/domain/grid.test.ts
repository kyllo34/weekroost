import { describe, expect, it } from "vitest";

import type { ActorFacts } from "./policy";
import { buildGridCells, decisionLabel, type WeekRowFacts } from "./grid";

/**
 * Unit tests for the grid view model. These exercise the wiring of
 * `evaluate(actor, week)` per cell across the matrix's distinct regions — the
 * full 162-cell enumeration is policy.test.ts's job; here we prove the grid
 * maps facts in and cells out correctly, and pre-formats the badge label.
 */

const HOUSE = "hh-elena";
const OTHER = "hh-tunde";
const ANNA = "user-anna";

const actor = (over: Partial<ActorFacts> = {}): ActorFacts => ({
  isMember: true,
  membershipRole: "member",
  householdId: HOUSE,
  userId: ANNA,
  ...over,
});

const week = (over: Partial<WeekRowFacts> = {}): WeekRowFacts => ({
  weekStart: "2027-01-05",
  householdId: HOUSE,
  householdName: "Elena line",
  anchorUserId: "user-anchor",
  ownerUserId: null,
  consentMode: "notice",
  ...over,
});

describe("buildGridCells — open weeks", () => {
  it("an open week is first-come auto for any member", () => {
    const [cell] = buildGridCells(actor(), [
      week({ householdId: null, householdName: null, anchorUserId: null }),
    ]);
    expect(cell.allocated).toBe(false);
    expect(cell.decision).toBe("auto");
    expect(cell.reason).toBe("open_week");
  });

  it("a non-member sees a non-member denial even on an open week", () => {
    const [cell] = buildGridCells(actor({ isMember: false, householdId: null }), [
      week({ householdId: null, householdName: null, anchorUserId: null }),
    ]);
    expect(cell.decision).toBe("denied");
    expect(cell.reason).toBe("not_a_member");
  });
});

describe("buildGridCells — allocated weeks", () => {
  it("a week the actor already holds renews (auto / self_held)", () => {
    const [cell] = buildGridCells(actor(), [week({ ownerUserId: ANNA })]);
    expect(cell.allocated).toBe(true);
    expect(cell.decision).toBe("auto");
    expect(cell.reason).toBe("self_held");
  });

  it("the lineage anchor auto-takes their line's week", () => {
    const anchorActor = actor({ userId: "user-anchor", membershipRole: "member" });
    const [cell] = buildGridCells(anchorActor, [week({ anchorUserId: "user-anchor" })]);
    expect(cell.decision).toBe("auto");
    expect(cell.reason).toBe("lineage_anchor");
  });

  it("a tenant admin inside their own line auto-takes", () => {
    const [cell] = buildGridCells(actor({ membershipRole: "admin" }), [week()]);
    expect(cell.decision).toBe("auto");
    expect(cell.reason).toBe("lineage_admin");
  });

  it("a plain member of the line gets the stored lineage mode", () => {
    const notice = buildGridCells(actor(), [week({ consentMode: "notice" })])[0];
    expect(notice).toMatchObject({ decision: "notice", reason: "lineage_mode" });

    const approval = buildGridCells(actor(), [week({ consentMode: "approval" })])[0];
    expect(approval).toMatchObject({ decision: "approval", reason: "lineage_mode" });

    const auto = buildGridCells(actor(), [week({ consentMode: "auto" })])[0];
    expect(auto).toMatchObject({ decision: "auto", reason: "lineage_mode" });
  });

  it("a member of another line needs approval (admin-ness grants nothing)", () => {
    const otherLineAdmin = actor({ householdId: OTHER, membershipRole: "admin" });
    const [cell] = buildGridCells(otherLineAdmin, [week()]);
    expect(cell.decision).toBe("approval");
    expect(cell.reason).toBe("other_lineage");
  });
});

describe("buildGridCells — shape and ordering", () => {
  it("returns one cell per week, input order preserved, with display fields", () => {
    const weeks = [
      week({ weekStart: "2027-01-05", householdName: "Elena line" }),
      week({ weekStart: "2027-01-12", householdId: null, householdName: null }),
    ];
    const cells = buildGridCells(actor(), weeks);
    expect(cells.map((c) => c.weekStart)).toEqual(["2027-01-05", "2027-01-12"]);
    expect(cells[0]).toMatchObject({
      allocated: true,
      householdName: "Elena line",
      consentMode: "notice",
    });
    expect(cells[1]).toMatchObject({ allocated: false, householdName: null });
  });
});

describe("decisionLabel", () => {
  it("labels every decision", () => {
    expect(decisionLabel("auto")).toBe("Book now");
    expect(decisionLabel("notice")).toBe("48h notice");
    expect(decisionLabel("approval")).toBe("Needs approval");
    expect(decisionLabel("denied")).toBe("Not available");
  });
});
