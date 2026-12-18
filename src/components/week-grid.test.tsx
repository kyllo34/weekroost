import { renderToStaticMarkup } from "react-dom/server";

import { describe, expect, it } from "vitest";

import { buildGridCells, type GridCell } from "../domain/grid";
import type { ActorFacts } from "../domain/policy";
import { WeekGrid, WeekGridCell } from "./week-grid";

/**
 * Component/contract tests for the week-grid UI (M2c).
 *
 * No browser lane exists in this repo (no Playwright config), so the grid is
 * covered at the component level on the existing Vitest node runner by
 * rendering the presentational Server Components to static markup and asserting
 * on the emitted structure. This proves the components render the pre-computed
 * cells correctly; the wiring from `evaluate` through `buildGridCells` is
 * covered by the domain unit tests, and the data layer by the grid service
 * integration test. The end-to-end page (async RSC reading session + DB) is the
 * one surface this lane cannot reach — recorded as a deviation in the report.
 */

const actor: ActorFacts = {
  isMember: true,
  membershipRole: "member",
  householdId: "hh-1",
  userId: "user-1",
};

const cells: GridCell[] = buildGridCells(actor, [
  {
    weekStart: "2027-01-05",
    householdId: "hh-1",
    householdName: "Elena line",
    anchorUserId: "user-anchor",
    ownerUserId: null,
    consentMode: "notice",
  },
  {
    weekStart: "2027-01-12",
    householdId: null,
    householdName: null,
    anchorUserId: null,
    ownerUserId: null,
    consentMode: "auto",
  },
]);

describe("WeekGridCell", () => {
  it("renders an allocated cell with its lineage and decision badge", () => {
    const html = renderToStaticMarkup(
      <WeekGridCell cell={cells[0]} />,
    );
    expect(html).toContain("data-week-start=\"2027-01-05\"");
    expect(html).toContain("data-decision=\"notice\"");
    expect(html).toContain("Elena line");
    expect(html).toContain("48h notice"); // decision label for `notice`
  });

  it("renders an open cell as Open + Book now", () => {
    const html = renderToStaticMarkup(<WeekGridCell cell={cells[1]} />);
    expect(html).toContain("data-week-start=\"2027-01-12\"");
    expect(html).toContain("data-decision=\"auto\"");
    expect(html).toContain("Open");
    expect(html).toContain("Book now");
  });
});

describe("WeekGrid", () => {
  it("renders one cell per week and the season heading", () => {
    const html = renderToStaticMarkup(
      <WeekGrid cells={cells} seasonYear={2027} cabinName="Pinecrest Cabin" />,
    );
    expect(html).toContain("data-season-year=\"2027\"");
    expect(html).toContain("Pinecrest Cabin");
    expect(html.match(/data-week-start=/g)).toHaveLength(2);
  });

  it("shows an empty-state line when nothing is materialized", () => {
    const html = renderToStaticMarkup(
      <WeekGrid cells={[]} seasonYear={2027} cabinName="Pinecrest Cabin" />,
    );
    expect(html).toContain("No weeks materialized");
    expect(html.match(/data-week-start=/g)).toBeNull();
  });
});
