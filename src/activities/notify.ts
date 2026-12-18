import type { NotificationKind } from "../domain/notification";
import {
  dispatchNotification,
  type DispatchSummary,
} from "../notifications/dispatch";
import { loadVapidKeys } from "../notifications/push";

/**
 * The NOTIFICATION ACTIVITY (M4 Phase 1) — the workflow-side seam that keeps
 * `BookingWorkflow` machine-pure: the workflow decides WHEN something should
 * be said (the machine's timers judge the windows); this activity decides
 * nothing — it carries the message to the dispatch layer, which owns dedupe,
 * channel availability, delivery states and the DLQ.
 *
 * Contract (m4.md): notify activities NEVER fail the booking. Everything —
 * audience resolution, DB writes, push sends — runs inside dispatch's own
 * per-recipient catch PLUS this module's outer catch: the worst case is a
 * returned result carrying `error`, and the workflow proceeds exactly as if
 * notifications were unavailable. Retries are safe because the deliveries'
 * UNIQUE (tenant, dedupe_key) collides on re-runs (PLAN §9 extended to
 * delivery).
 *
 * Worker-side only: registered by src/temporal/worker.ts and imported
 * type-only by the workflow, so the sandbox never sees postgres/node builtins
 * through this module.
 */

export interface NotifyActivityInput {
  tenantId: string;
  cabinId: string;
  weekStart: string;
  /** The booking actor — recorded as the notification's human context. */
  actorUserId: string;
  /** Which event this is (the domain/notification vocabulary). */
  kind: NotificationKind;
  /** Producer-held machine context (e.g. the reminder deadline instant). */
  dueAt?: string;
  /** Override the composed kind template when the caller has better text. */
  title?: string;
  body?: string;
}

export interface NotifyActivityResult {
  kind: NotificationKind;
  /** True when the notification EXISTS for at least one recipient: delivered
   *  on this call, or already present from an earlier one (dedupe hit —
   *  replay/redelivery counted as "already notified", never re-sent). */
  delivered: boolean;
  /** The dispatch summary — counts + collected per-recipient errors. */
  summary: DispatchSummary;
  /** Set only when dispatch itself failed catastrophically (e.g. the DB was
   *  unreachable); the booking workflow is unaffected either way. */
  error?: string;
}

export interface NotifyActivities {
  notify(input: NotifyActivityInput): Promise<NotifyActivityResult>;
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

export const notifyActivity: NotifyActivities["notify"] = async (input) => {
  try {
    // The push flag: VAPID keys present → fan out to web_push as well;
    // absent (the `next build`-clean default) → inbox only, zero DLQ noise.
    const vapid = loadVapidKeys();
    const summary = await dispatchNotification({
      tenantId: input.tenantId,
      kind: input.kind,
      cabinId: input.cabinId,
      weekStart: input.weekStart,
      actorUserId: input.actorUserId,
      title: input.title,
      body: input.body,
      extraPayload: input.dueAt === undefined ? undefined : { dueAt: input.dueAt },
      channels: vapid === null ? ["in_app"] : ["in_app", "web_push"],
      vapidKeys: vapid, // resolved once here; dispatch never re-reads env
    });
    return {
      kind: input.kind,
      delivered: summary.delivered > 0 || summary.skipped > 0,
      summary,
    };
  } catch (e) {
    // The never-fail-the-booking guarantee, last line of defence.
    return {
      kind: input.kind,
      delivered: false,
      summary: emptySummary(),
      error: String((e as Error)?.message ?? e),
    };
  }
};

/** The activity map the worker registers next to the booking activities. */
export const activities = {
  notify: notifyActivity,
};