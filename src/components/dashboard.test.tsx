import { renderToStaticMarkup } from "react-dom/server";

import { describe, expect, it } from "vitest";

import type { ConsentMode } from "../domain/policy";
import {
  ApprovalQueueList,
  MyWeeksList,
  UpcomingList,
  approvalViewFrom,
  myWeekViewFrom,
  upcomingViewFrom,
  weekLabel,
  type ApprovalView,
  type MyWeekView,
  type UpcomingView,
} from "./dashboard";

/**
 * Component/contract tests for the member dashboard panels (M5a Phase 2),
 * same lane as inbox.test.tsx / dlq.test.tsx: presentational Server Components
 * rendered to static markup on the Vitest node runner. The load-bearing
 * contract: every panel renders an HONEST EMPTY STATE, populated rows carry
 * their state chips, and nothing here mutates (links only).
 */

const TENANT = "e2e0e2e0-0000-4000-8000-00000000000a";

const myWeek = (over: Partial<MyWeekView> = {}): MyWeekView => ({
  weekStart: "2027-01-05",
  label: "Week 1 · season 2027",
  cabinName: "Pinecrest Cabin",
  holderText: "Yours",
  heldByViewer: true,
  consentMode: "notice" satisfies ConsentMode,
  upcoming: true,
  ...over,
});

const approval = (over: Partial<ApprovalView> = {}): ApprovalView => ({
  weekStart: "2027-01-26",
  label: "Week 4 · season 2027",
  cabinName: "Pinecrest Cabin",
  requestedAtLabel: "2027-01-20 09:00 UTC",
  dueAtLabel: "2027-02-02 00:00 UTC",
  eventCount: 2,
  ...over,
});

const upcoming = (over: Partial<UpcomingView> = {}): UpcomingView => ({
  weekStart: "2027-01-05",
  label: "Week 1 · season 2027",
  cabinName: "Pinecrest Cabin",
  holderText: "Held by 1b1b1b1b…",
  heldByViewer: false,
  ...over,
});

describe("weekLabel", () => {
  it("labels a canonical week start deterministically", () => {
    // 2027-01-05 is the first Tuesday of ISO season 2027 → week 1.
    expect(weekLabel("2027-01-05")).toBe("Week 1 · season 2027");
    expect(weekLabel("2027-01-12")).toBe("Week 2 · season 2027");
  });
});

describe("mappers", () => {
  it("myWeekViewFrom carries holder + flag state through", () => {
    const view = myWeekViewFrom({
      weekStart: "2027-01-12",
      cabinName: "Pinecrest Cabin",
      holderUserId: null,
      heldByViewer: false,
      consentMode: "auto",
      upcoming: false,
    });
    expect(view.holderText).toBe("Unheld — first come");
    expect(view.upcoming).toBe(false);
    expect(view.label).toBe("Week 2 · season 2027");
  });

  it("approvalViewFrom formats instants and keeps a null deadline honest", () => {
    const view = approvalViewFrom({
      weekStart: "2027-01-26",
      cabinName: "Pinecrest Cabin",
      requestedAt: new Date("2027-01-20T09:00:00.000Z"),
      dueAt: null,
      eventCount: 1,
    });
    expect(view.requestedAtLabel).toBe("2027-01-20 09:00 UTC");
    expect(view.dueAtLabel).toBeNull();
    expect(view.eventCount).toBe(1);
  });

  it("upcomingViewFrom marks the viewer's own stay", () => {
    const view = upcomingViewFrom({
      weekStart: "2027-01-05",
      cabinName: "Pinecrest Cabin",
      holderUserId: "1a1a1a1a-0000-4000-8000-00000000000a",
      heldByViewer: true,
    });
    expect(view.holderText).toBe("Yours");
  });
});

describe("MyWeeksList", () => {
  it("renders household weeks with holder chips and links to the grid", () => {
    const html = renderToStaticMarkup(
      <MyWeeksList
        rows={[myWeek(), myWeek({ weekStart: "2027-01-12", holderText: "Unheld — first come", heldByViewer: false, upcoming: false })]}
        tenantId={TENANT}
      />,
    );
    expect(html).toContain('data-testid="my-weeks"');
    expect(html.match(/data-testid="my-week-item"/g)).toHaveLength(2);
    expect(html).toContain("Yours");
    expect(html).toContain("Past");
    expect(html).toContain(`/t/${TENANT}/week-grid`);
    expect(html).not.toContain("/dlq"); // no admin surface on a member page
  });

  it("renders the honest empty state", () => {
    const html = renderToStaticMarkup(
      <MyWeeksList rows={[]} tenantId={TENANT} />,
    );
    expect(html).toContain('data-testid="my-weeks"');
    expect(html).toContain("No weeks are tied to your family line yet");
    expect(html).not.toContain('data-testid="my-week-item"');
  });
});

describe("ApprovalQueueList", () => {
  it("renders requests with their asked/deadline labels and an inbox link", () => {
    const html = renderToStaticMarkup(
      <ApprovalQueueList rows={[approval()]} tenantId={TENANT} />,
    );
    expect(html).toContain('data-testid="approval-queue"');
    expect(html).toContain("Needs your answer");
    expect(html).toContain("asked 2027-01-20 09:00 UTC");
    expect(html).toContain("answer by 2027-02-02 00:00 UTC");
    expect(html).toContain("2 events");
    expect(html).toContain(`/t/${TENANT}/inbox`);
  });

  it("omits the deadline clause when none was stamped", () => {
    const html = renderToStaticMarkup(
      <ApprovalQueueList
        rows={[approval({ dueAtLabel: null, eventCount: 1 })]}
        tenantId={TENANT}
      />,
    );
    expect(html).not.toContain("answer by");
    expect(html).not.toContain("events");
  });

  it("renders the honest empty state", () => {
    const html = renderToStaticMarkup(
      <ApprovalQueueList rows={[]} tenantId={TENANT} />,
    );
    expect(html).toContain("Nothing needs your approval right now.");
    expect(html).not.toContain('data-testid="approval-item"');
  });
});

describe("UpcomingList", () => {
  it("renders confirmed stays soonest-first with holder chips", () => {
    const html = renderToStaticMarkup(
      <UpcomingList
        rows={[upcoming(), upcoming({ weekStart: "2027-01-19", holderText: "Yours", heldByViewer: true })]}
        tenantId={TENANT}
      />,
    );
    expect(html).toContain('data-testid="upcoming-bookings"');
    expect(html.match(/data-testid="upcoming-item"/g)).toHaveLength(2);
    expect(html).toContain("Held by 1b1b1b1b…");
    expect(html).toContain("Yours");
  });

  it("renders the honest empty state", () => {
    const html = renderToStaticMarkup(
      <UpcomingList rows={[]} tenantId={TENANT} />,
    );
    expect(html).toContain("No confirmed stays are coming up yet.");
    expect(html).not.toContain('data-testid="upcoming-item"');
  });
});