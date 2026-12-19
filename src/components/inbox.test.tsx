import { renderToStaticMarkup } from "react-dom/server";

import { describe, expect, it } from "vitest";

import type { NotificationKind } from "../domain/notification";
import {
  InboxItem,
  InboxList,
  formatInstant,
  notificationKindLabel,
  type InboxRowView,
} from "./inbox";

/**
 * Component/contract tests for the inbox UI (M4 Phase 1), same lane as
 * week-grid.test.tsx: presentational Server Components rendered to static
 * markup on the Vitest node runner. The read-receipt ACTIONS are exercised by
 * their own authorization + persistence seams elsewhere; here the props are
 * stand-in async functions that merely record they were wired in.
 */

/** Stand-in for the server actions (rendering never invokes them; they only
 *  need to be FUNCTIONS of the right shape for the form wiring). */
const noopAction = async (): Promise<void> => {};

const row = (over: Partial<InboxRowView> = {}): InboxRowView => ({
  id: "del-1",
  kind: "reminder",
  title: "Reminder — week of 2027-01-19",
  body: "The booking request is still awaiting an answer.",
  createdAtLabel: "2027-01-18 09:00 UTC",
  unread: true,
  ...over,
});

describe("notificationKindLabel / formatInstant", () => {
  it("labels every domain vocabulary entry", () => {
    const kinds: NotificationKind[] = [
      "notice_started",
      "approval_requested",
      "reminder",
      "booking_confirmed",
      "booking_cancelled",
      "booking_declined",
      "booking_expired",
      "draft_turn_open",
      "draft_picked",
      "draft_expired",
      "draft_rejected",
    ];
    for (const kind of kinds) {
      expect(notificationKindLabel(kind).length).toBeGreaterThan(0);
    }
    // Unknown vocabulary falls back to the raw token (fail-visible, never blank).
    expect(notificationKindLabel("future_kind" as NotificationKind)).toBe(
      "future_kind",
    );
  });

  it("formats instants deterministically in UTC", () => {
    expect(formatInstant("2027-01-19T12:34:56.000Z")).toBe("2027-01-19 12:34 UTC");
    expect(formatInstant(new Date("2027-01-19T00:00:00.000Z"))).toBe(
      "2027-01-19 00:00 UTC",
    );
  });
});

describe("InboxItem", () => {
  it("renders an unread row with its marker, chip, text and receipt form", () => {
    const html = renderToStaticMarkup(
      <InboxItem row={row()} tenantId="tenant-a" markReadAction={noopAction} />,
    );
    expect(html).toContain('data-testid="inbox-item"');
    expect(html).toContain('data-delivery-id="del-1"');
    expect(html).toContain('data-kind="reminder"');
    expect(html).toContain('data-unread="true"');
    expect(html).toContain("Reminder"); // kind chip label
    expect(html).toContain("Reminder — week of 2027-01-19"); // composed title
    expect(html).toContain("2027-01-18 09:00 UTC"); // timestamp label
    // The receipt form carries the references only (identity comes from the
    // session inside the action) and posts to the server action.
    expect(html).toContain('name="tenantId"');
    expect(html).toContain('value="tenant-a"');
    expect(html).toContain('name="deliveryId"');
    expect(html).toContain('value="del-1"');
    expect(html).toContain("Mark read");
  });

  it("renders a read row without the unread marker or receipt form", () => {
    const html = renderToStaticMarkup(
      <InboxItem
        row={row({ unread: false })}
        tenantId="tenant-a"
        markReadAction={noopAction}
      />,
    );
    expect(html).toContain('data-unread="false"');
    expect(html).not.toContain("Mark read");
    expect(html).not.toContain("●");
  });
});

describe("InboxList", () => {
  it("shows the unread badge and mark-all control when unread rows exist", () => {
    const html = renderToStaticMarkup(
      <InboxList
        rows={[row(), row({ id: "del-2", kind: "booking_confirmed", unread: false })]}
        unreadCount={1}
        tenantId="tenant-a"
        markReadAction={noopAction}
        markAllAction={noopAction}
      />,
    );
    expect(html).toContain('data-testid="unread-badge"');
    expect(html).toContain("1 unread");
    expect(html).toContain("Mark all read");
    expect(html).toContain('data-unread-count="1"');
    // Both rows render.
    expect(html.match(/data-testid="inbox-item"/g)).toHaveLength(2);
  });

  it("shows the caught-up state with no mark-all control when nothing is unread", () => {
    const html = renderToStaticMarkup(
      <InboxList
        rows={[row({ unread: false })]}
        unreadCount={0}
        tenantId="tenant-a"
        markReadAction={noopAction}
        markAllAction={noopAction}
      />,
    );
    // The apostrophe is HTML-escaped in static markup — assert the stable part.
    expect(html).toContain("all caught up.");
    expect(html).not.toContain("Mark all read");
  });

  it("renders an empty state", () => {
    const html = renderToStaticMarkup(
      <InboxList
        rows={[]}
        unreadCount={0}
        tenantId="tenant-a"
        markReadAction={noopAction}
        markAllAction={noopAction}
      />,
    );
    expect(html).toContain("Nothing yet");
    expect(html).not.toContain('data-testid="inbox-item"');
  });
});