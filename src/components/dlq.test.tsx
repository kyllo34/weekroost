import { renderToStaticMarkup } from "react-dom/server";

import { describe, expect, it } from "vitest";

import type { DeliveryRecord } from "../db/notifications";
import type { DeliveryChannel, DeliveryStatus } from "../domain/notification";
import { MAX_DELIVERY_ATTEMPTS } from "../domain/notification";
import {
  DlqList,
  DlqRow,
  canManualRetry,
  channelLabel,
  deliveryStateLabel,
  dlqRowViewFrom,
  type DlqRowView,
} from "./dlq";

/**
 * Component/contract tests for the DLQ UI (M4 Phase 3), same lane as
 * inbox.test.tsx: presentational Server Components + the pure record→view
 * mapper rendered to static markup on the Vitest node runner. The retry
 * ACTION's authorization + idempotence are proven by their own seams
 * (authz suite + dispatch.test.ts redeliver cases); here the action is a
 * stand-in function that merely needs the right shape for the form wiring.
 */

const noopAction = async (): Promise<void> => {};

const RECIPIENT = "1a1a1a1a-1111-4111-8111-111111111111";

const record = (over: Partial<DeliveryRecord> = {}): DeliveryRecord => ({
  id: "del-1",
  tenantId: "0a0a0a0a-0000-4000-8000-00000000000a",
  userId: RECIPIENT,
  kind: "reminder",
  channel: "web_push",
  state: "dead",
  payload: {
    title: "Reminder — week of 2027-01-19",
    body: "The booking request is still awaiting an answer.",
  },
  payloadRef: "2027-01-19|reminder|web_push",
  attempts: 5,
  lastError: "push service returned 404 (subscription gone)",
  nextAttemptAt: null,
  dedupeKey: "2027-01-19|reminder|web_push",
  actorUserId: "1b1b1b1b-2222-4222-8222-222222222222",
  readAt: null,
  createdAt: new Date("2027-01-18T09:00:00.000Z"),
  updatedAt: new Date("2027-01-18T09:05:00.000Z"),
  ...over,
});

const row = (recordOver: Partial<DeliveryRecord> = {}): DlqRowView =>
  dlqRowViewFrom(record(recordOver));

describe("deliveryStateLabel / channelLabel / canManualRetry", () => {
  it("labels every delivery vocabulary entry", () => {
    const states: DeliveryStatus[] = [
      "pending",
      "delivered",
      "failed",
      "retrying",
      "dead",
    ];
    for (const state of states) {
      expect(deliveryStateLabel(state).length).toBeGreaterThan(0);
    }
    expect(deliveryStateLabel("dead")).toBe("Dead (DLQ)");
    // Unknown vocabulary falls back to the raw token (fail-visible, never blank).
    expect(deliveryStateLabel("future_state" as DeliveryStatus)).toBe(
      "future_state",
    );

    expect(channelLabel("in_app")).toBe("Inbox");
    expect(channelLabel("web_push")).toBe("Web push");
    expect(channelLabel("email")).toBe("Email");
    expect(channelLabel("future_channel" as DeliveryChannel)).toBe(
      "future_channel",
    );
  });

  it("offers manual retry exactly where the machine reopens the row", () => {
    // applyDelivery's manualRetry: failed/retrying/dead reopen with a fresh
    // budget; pending absorbs (already queued); delivered is terminal-success.
    expect(canManualRetry("failed")).toBe(true);
    expect(canManualRetry("retrying")).toBe(true);
    expect(canManualRetry("dead")).toBe(true);
    expect(canManualRetry("pending")).toBe(false);
    expect(canManualRetry("delivered")).toBe(false);
  });
});

describe("dlqRowViewFrom", () => {
  it("maps a delivery record to its view (labels, truncation-free ids, refs)", () => {
    const view = dlqRowViewFrom(
      record({
        nextAttemptAt: new Date("2027-01-18T10:30:00.000Z"),
      }),
    );
    expect(view.id).toBe("del-1");
    expect(view.kind).toBe("reminder");
    expect(view.channel).toBe("web_push");
    expect(view.state).toBe("dead");
    expect(view.attempts).toBe(MAX_DELIVERY_ATTEMPTS);
    expect(view.lastError).toContain("404");
    expect(view.nextAttemptAtLabel).toBe("2027-01-18 10:30 UTC");
    expect(view.title).toBe("Reminder — week of 2027-01-19");
    expect(view.body).toContain("awaiting an answer");
    expect(view.recipientUserId).toBe(RECIPIENT);
    expect(view.createdAtLabel).toBe("2027-01-18 09:00 UTC");
    expect(view.canRetry).toBe(true);
  });

  it("renders missing payload text and absent schedule as empty/null, not crashes", () => {
    // Defensive mapping: a row whose payload lost its text fields (schema drift,
    // partial fixture) must render empties instead of crashing the page.
    const view = dlqRowViewFrom(
      record({
        payload: {} as DeliveryRecord["payload"],
        lastError: null,
        nextAttemptAt: null,
        state: "failed",
      }),
    );
    expect(view.title).toBe("");
    expect(view.body).toBe("");
    expect(view.lastError).toBeNull();
    expect(view.nextAttemptAtLabel).toBeNull();
  });
});

describe("DlqRow", () => {
  it("renders a dead row with chips, attempt history, error and retry form", () => {
    const html = renderToStaticMarkup(
      <DlqRow row={row()} tenantId="tenant-a" redeliverAction={noopAction} />,
    );
    expect(html).toContain('data-testid="dlq-row"');
    expect(html).toContain('data-delivery-id="del-1"');
    expect(html).toContain('data-state="dead"');
    expect(html).toContain('data-channel="web_push"');
    expect(html).toContain('data-kind="reminder"');
    expect(html).toContain("Dead (DLQ)"); // state chip
    expect(html).toContain("Web push"); // channel chip
    expect(html).toContain(`attempts ${MAX_DELIVERY_ATTEMPTS}/${MAX_DELIVERY_ATTEMPTS}`);
    expect(html).toContain('data-testid="dlq-last-error"');
    expect(html).toContain("subscription gone");
    // Recipient shown admin-truncated (first 8 chars + ellipsis marker).
    expect(html).toContain(`recipient ${RECIPIENT.slice(0, 8)}…`);
    // The retry form carries references only; identity comes from the session
    // inside the action.
    expect(html).toContain('name="tenantId"');
    expect(html).toContain('value="tenant-a"');
    expect(html).toContain('name="deliveryId"');
    expect(html).toContain('value="del-1"');
    expect(html).toContain('data-testid="dlq-retry"');
    expect(html).toContain("Retry delivery");
  });

  it("omits the retry button when the machine would absorb the event", () => {
    const html = renderToStaticMarkup(
      <DlqRow
        row={row({ state: "delivered" })}
        tenantId="tenant-a"
        redeliverAction={noopAction}
      />,
    );
    expect(html).not.toContain('data-testid="dlq-retry"');
    expect(html).toContain("Delivered");
  });
});

describe("DlqList", () => {
  it("shows the headline counts and every listed row", () => {
    const html = renderToStaticMarkup(
      <DlqList
        rows={[row(), row({ id: "del-2", state: "failed" })]}
        deadCount={1}
        failedCount={1}
        tenantId="tenant-a"
        redeliverAction={noopAction}
      />,
    );
    expect(html).toContain('data-testid="dlq-list"');
    expect(html).toContain('data-dead-count="1"');
    expect(html).toContain('data-failed-count="1"');
    expect(html).toContain("2 deliveries · 1 dead · 1 failed");
    expect(html.match(/data-testid="dlq-row"/g)).toHaveLength(2);
    expect(html).toContain('data-delivery-id="del-2"');
  });

  it("renders an empty state with no rows", () => {
    const html = renderToStaticMarkup(
      <DlqList
        rows={[]}
        deadCount={0}
        failedCount={0}
        tenantId="tenant-a"
        redeliverAction={noopAction}
      />,
    );
    expect(html).toContain("No deliveries yet");
    expect(html).not.toContain('data-testid="dlq-row"');
  });
});