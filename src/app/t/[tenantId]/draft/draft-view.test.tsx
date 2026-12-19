import { renderToStaticMarkup } from "react-dom/server";

import { describe, expect, it } from "vitest";

import { seasonWeekStarts } from "../../../../domain/weeks";
import type { DraftBoard } from "../../../../lib/draft";
import {
  DraftBoardSection,
  DraftNotice,
  DraftPickForm,
  formatInstant,
  weekLabel,
} from "./draft-view";

/**
 * Node-lane contract tests for the draft view layer (M5b-2 Phase 2), same
 * lane as tenant-nav.test.tsx: presentational Server Components rendered to
 * static markup. What is pinned here:
 *
 *  - the pick form renders EXACTLY one checkbox per canonical Tuesday of the
 *    season and carries only references (tenant + season) — never identity;
 *  - the board tells the truth about its source: a live board shows the turn
 *    deadline, a fallback board says "live state unavailable" and shows NO
 *    timing (the workflow owns it; nothing is guessed);
 *  - session statuses, rejections and the published badge render as labeled,
 *    machine-vocabulary facts.
 */

const HH_A = "e2e0e2e0-0000-4000-8000-0000000000b1";
const HH_B = "e2e0e2e0-0000-4000-8000-0000000000b2";

function baseBoard(overrides: Partial<DraftBoard> = {}): DraftBoard {
  return {
    seasonYear: 2027,
    draftId: "d3ad0e2e-0000-4000-8000-0000000000c1",
    rowStatus: "collecting",
    published: false,
    machineStatus: "collecting",
    live: true,
    unavailableReason: null,
    currentTurn: HH_B,
    sessionDeadline: "2027-03-02T10:00:00.000Z",
    households: [
      { id: HH_A, name: "Alpha line", anchorUserId: "u1" },
      { id: HH_B, name: "Bravo line", anchorUserId: null },
    ],
    sessions: [
      {
        householdId: HH_A,
        householdName: "Alpha line",
        status: "submitted",
        weekStarts: ["2027-01-05", "2027-01-12"],
        source: "picked",
        at: "2027-01-04T09:30:00.000Z",
      },
      {
        householdId: HH_B,
        householdName: "Bravo line",
        status: "pending",
        weekStarts: [],
        source: null,
        at: null,
      },
    ],
    rejections: [],
    ...overrides,
  };
}

describe("DraftPickForm", () => {
  it("renders one checkbox per canonical Tuesday and only references as hidden fields", () => {
    const weeks = seasonWeekStarts(2027);
    const html = renderToStaticMarkup(
      <DraftPickForm
        tenantId="e2e0e2e0-0000-4000-8000-00000000000a"
        seasonYear={2027}
        weeks={weeks}
        submitAction={async () => {}}
      />,
    );
    expect(html).toContain('data-testid="draft-pick-form"');
    const checkboxes = [...html.matchAll(/name="weekStarts"/g)];
    expect(checkboxes).toHaveLength(weeks.length);
    // Every season week appears exactly once as a checkbox value.
    for (const week of weeks) {
      expect(html).toContain(`value="${week}"`);
    }
    // References only — the action resolves identity from the session.
    expect(html).toContain('name="tenantId"');
    expect(html).toContain('name="seasonYear" value="2027"');
    expect(html).toContain("Submit picks");
    expect(html).toContain(weekLabel(weeks[0]));
  });
});

describe("DraftBoardSection", () => {
  it("shows the live turn deadline and every session with its machine status", () => {
    const html = renderToStaticMarkup(
      <DraftBoardSection board={baseBoard()} />,
    );
    expect(html).toContain('data-testid="draft-board"');
    expect(html).toContain("Season 2027");
    expect(html).toContain("Current turn:");
    expect(html).toContain("window closes 2027-03-02 10:00 UTC");
    const rows = [...html.matchAll(/data-testid="draft-session-row"/g)];
    expect(rows).toHaveLength(2);
    expect(html).toContain("picked");
    expect(html).toContain("waiting its turn");
    // A live board never claims unavailability.
    expect(html).not.toContain("Live draft state unavailable");
  });

  it("says so honestly when the live source is down and shows NO timing", () => {
    const html = renderToStaticMarkup(
      <DraftBoardSection
        board={baseBoard({
          live: false,
          unavailableReason: "connect ECONNREFUSED 127.0.0.1:7233",
          sessionDeadline: null,
          currentTurn: HH_B,
          sessions: [
            {
              householdId: HH_A,
              householdName: "Alpha line",
              status: "expired",
              weekStarts: ["2027-01-05"],
              source: "fallback",
              at: "2027-01-04T09:30:00.000Z",
            },
            {
              householdId: HH_B,
              householdName: "Bravo line",
              status: "pending",
              weekStarts: [],
              source: null,
              at: null,
            },
          ],
        })}
      />,
    );
    expect(html).toContain("Live draft state unavailable");
    expect(html).toContain("connect ECONNREFUSED 127.0.0.1:7233");
    expect(html).toContain("window lapsed (fallback)");
    // Timing is workflow-owned: no live source, no deadline claim.
    expect(html).not.toContain("data-testid=\"draft-deadline\"");
  });

  it("labels the opening state, the published badge and rejections", () => {
    const opening = renderToStaticMarkup(
      <DraftBoardSection
        board={baseBoard({ draftId: null, sessions: [], currentTurn: null })}
      />,
    );
    expect(opening).toContain('data-testid="draft-opening"');
    expect(opening).toContain('data-testid="draft-no-sessions"');

    const published = renderToStaticMarkup(
      <DraftBoardSection board={baseBoard({ published: true, rowStatus: "closed" })} />,
    );
    expect(published).toContain("published");

    const rejected = renderToStaticMarkup(
      <DraftBoardSection
        board={baseBoard({
          rejections: [
            {
              householdId: HH_A,
              householdName: "Alpha line",
              rejection: "not_your_turn",
              at: "2027-01-04T09:31:00.000Z",
              actorUserId: "u1",
            },
          ],
        })}
      />,
    );
    expect(rejected).toContain('data-testid="draft-rejections"');
    expect(rejected).toContain("not_your_turn");
  });
});

describe("DraftNotice + pure helpers", () => {
  it("renders the redirect-carried notice verbatim", () => {
    const html = renderToStaticMarkup(
      <DraftNotice message="Pick submitted - watch the live view." />,
    );
    expect(html).toContain('data-testid="draft-notice"');
    expect(html).toContain("Pick submitted - watch the live view.");
  });

  it("formats instants deterministically (UTC, no locale drift)", () => {
    expect(formatInstant("2027-03-02T10:00:00.000Z")).toBe("2027-03-02 10:00 UTC");
    expect(weekLabel("2027-01-05")).toBe("Week 1 - 2027-01-05");
  });
});