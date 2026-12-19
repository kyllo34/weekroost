import { withTenant, type TenantScope } from "../db/client";
import {
  getDelivery,
  listPushTargets,
  listTenantMemberUserIds,
  persistDeliveryState,
  recordDelivery,
  setSubscriptionValid,
  type DeliveryRecord,
} from "../db/notifications";
import {
  applyDelivery,
  deliveryDedupeKey,
  type DeliveryChannel,
  type DeliveryState,
  type NotificationKind,
} from "../domain/notification";
import { loadVapidKeys, sendWebPush, type VapidKeys } from "./push";

/**
 * The notification DISPATCH layer (M4, PLAN §8) — composes the three pieces
 * the other modules own and none of them may import each other for:
 *
 *   - `src/domain/notification.ts`  — the PURE delivery machine (state,
 *     attempts, backoff, dead/DLQ verdicts);
 *   - `src/db/notifications.ts`    — the persistence service (dedupe row,
 *     state transitions, push targets);
 *   - `src/notifications/push.ts`  — the aes128gcm wire transport.
 *
 * The workflow stays machine-pure: it calls the `notify` ACTIVITY, whose body
 * runs `dispatchNotification` here. Two rules govern everything below:
 *
 *  1. NEVER FAIL THE BOOKING (m4.md ownership rule): every recipient ×
 *     channel is attempted inside its own try/catch; failures are collected
 *     into the summary's `errors` and the function always returns normally.
 *     A notification outage degrades the inbox, never the consent workflow.
 *  2. DEDUPE IS THE ONLY GATE (PLAN §9 extended): the row is created with
 *     UNIQUE (tenant, dedupe_key) BEFORE any send is attempted, so signal
 *     redelivery, activity retry, workflow replay and a manual re-send all
 *     collide on ONE row — `created=false` means "already notified, do not
 *     send again".
 *
 * Channel availability (the DLQ stays meaningful):
 *  - in_app   — the row IS the delivery (the inbox renders it); applied
 *               `delivered` immediately after creation.
 *  - web_push — requires VAPID keys AND at least one valid subscription
 *               endpoint; when either is missing NO row is created (a row
 *               that could never be delivered is DLQ noise, not a delivery —
 *               the in_app row already carries the notification, and past
 *               events cannot be pushed to a subscription created later).
 *               With live infrastructure, send results feed the machine:
 *               accepted → `delivered`; ALL endpoints gone → retire them and
 *               count the send as delivered (push.ts adjudication); any
 *               retryable error → `failed` with exponential backoff, and the
 *               MAXth failure lands `dead` in the DLQ.
 *  - email    — reserved vocabulary; no sender ships in M4, so like an
 *               unavailable push there is no row until one does.
 */

export interface NotifyDispatchInput {
  tenantId: string;
  kind: NotificationKind;
  /** Week-ref components: the dedupe key + payloadRef address THIS booking. */
  cabinId: string;
  weekStart: string;
  /** Composed human text; defaults from the kind template when omitted. */
  title?: string;
  body?: string;
  /** Extra machine context merged into the payload (e.g. the reminder's dueAt). */
  extraPayload?: Record<string, unknown>;
  /** WHO caused the notification when a human did (approver/vetoer/booker). */
  actorUserId?: string | null;
  /** Default: every member of the tenant (see listTenantMemberUserIds). */
  recipientUserIds?: string[];
  /** Default: ["in_app"]. */
  channels?: DeliveryChannel[];
  scope?: Pick<TenantScope, "withTenant">;
  /** Test seam / explicit override; default: lazy env read (flag-off = null). */
  vapidKeys?: VapidKeys | null;
  /** Test seam for the wire transport; production never passes it. */
  fetchImpl?: typeof fetch;
  /** The machine's clock instant (ISO); default: now. Signals/replays pass
   *  their own instant exactly like the booking machine does. */
  now?: string;
}

export interface DispatchSummary {
  /** Rows newly created (first notification for this dedupe key). */
  created: number;
  /** Dedupe hits — a prior notification owns the row; nothing re-sent. */
  skipped: number;
  /** Rows moved to `delivered` by this call. */
  delivered: number;
  /** Rows moved to `failed` or `dead` by this call (backoff/DLQ). */
  failed: number;
  /** Push/email requested but unavailable (no VAPID keys / no endpoints):
   *  NO row created — see the channel-availability note above. */
  unavailable: number;
  /** Endpoints retired (GONE) during this call. */
  retired: number;
  /** Per recipient/channel problems — collected, never thrown. */
  errors: string[];
}

/** The payloadRef convention (schema header): what the notification points at. */
export const payloadRefFor = (cabinId: string, weekStart: string): string =>
  `booking:${cabinId}:${weekStart}`;

/** Kind → human text. Kept here (not in the UI) so the inbox RENDERS stored
 *  payloads and every producer composes identically. Fictional-neutral copy
 *  only (PLAN §11): no names, no addresses. */
export function composeNotification(
  kind: NotificationKind,
  ctx: { weekStart: string },
): { title: string; body: string } {
  switch (kind) {
    case "notice_started":
      return {
        title: `Notice period open — week of ${ctx.weekStart}`,
        body: "A new booking request is in its 48-hour veto window.",
      };
    case "approval_requested":
      return {
        title: `Approval needed — week of ${ctx.weekStart}`,
        body: "A booking request needs an answer within the 7-day window.",
      };
    case "reminder":
      return {
        title: `Reminder — week of ${ctx.weekStart}`,
        body: "The booking request is still awaiting an answer; it expires when the 7-day window lapses.",
      };
    case "booking_confirmed":
      return {
        title: `Booking confirmed — week of ${ctx.weekStart}`,
        body: "The consent window lapsed or was approved; the week is booked.",
      };
    case "booking_cancelled":
      return {
        title: `Booking cancelled — week of ${ctx.weekStart}`,
        body: "The request was vetoed inside the notice window.",
      };
    case "booking_declined":
      return {
        title: `Booking declined — week of ${ctx.weekStart}`,
        body: "An approver declined the request.",
      };
    case "booking_expired":
      return {
        title: `Booking expired — week of ${ctx.weekStart}`,
        body: "The approval window lapsed unanswered.",
      };
    // M5c-2 draft kinds: CANONICAL FALLBACK pairs only (week-free, fictional-
    // neutral). The draft path always composes its own richer copy upstream
    // (composeDraftCopy) and passes it explicitly, so these arms backstop the
    // vocabulary rather than surface as visible copy.
    case "draft_turn_open":
      return {
        title: "Annual draft — your turn",
        body: "Your family line may submit week picks for this season's draft.",
      };
    case "draft_picked":
      return {
        title: "Annual draft — picks recorded",
        body: "Your family line's week picks were recorded for this season's draft.",
      };
    case "draft_expired":
      return {
        title: "Annual draft — turn expired",
        body: "Your family line's draft window lapsed; the draft moved on with fallback resolution.",
      };
    case "draft_rejected":
      return {
        title: "Annual draft — submission rejected",
        body: "A week-pick submission in this season's annual draft was rejected.",
      };
  }
}

/** The row's persisted columns projected back into the pure machine's state. */
function machineStateOf(row: DeliveryRecord): DeliveryState {
  return Object.freeze({
    status: row.state,
    attempts: row.attempts,
    nextAttemptAt: row.nextAttemptAt ? row.nextAttemptAt.toISOString() : null,
  });
}

const isoOrNull = (instant: string | null): Date | null =>
  instant === null ? null : new Date(instant);

interface AttemptContext {
  tenantId: string;
  scope: Pick<TenantScope, "withTenant">;
  vapid: VapidKeys | null;
  fetchImpl?: typeof fetch;
  now: string;
  nowSeconds: number;
}

/** One wire outcome normalized across sendWebPush's discriminated union. */
interface NormalizedOutcome {
  ok: boolean;
  gone: boolean;
  error: string;
}

/**
 * One delivery attempt for an EXISTING row (created moments ago by the caller
 * or reopened by `redeliverDelivery`). `targets` are the push endpoints the
 * CALLER resolved (dispatch gates row creation on their existence; a manual
 * retry resolves them fresh). Mutates the summary counters; never throws
 * beyond what the DB/service layers throw (the caller's per-recipient catch
 * is the last line of defence).
 */
async function attemptDelivery(
  delivery: DeliveryRecord,
  message: { title: string; body: string; tag: string; url: string },
  ctx: AttemptContext,
  summary: DispatchSummary,
  targets: { id: string; endpoint: string; p256dh: string; auth: string }[],
): Promise<void> {
  if (delivery.channel === "in_app") {
    // The inbox row IS the delivery: success on the first attempt.
    const next = applyDelivery(machineStateOf(delivery), { type: "delivered" });
    await persistDeliveryState({
      tenantId: ctx.tenantId,
      deliveryId: delivery.id,
      state: next.status,
      attempts: next.attempts,
      nextAttemptAt: isoOrNull(next.nextAttemptAt),
      lastError: null,
      scope: ctx.scope,
    });
    summary.delivered += 1;
    return;
  }

  if (delivery.channel === "web_push") {
    if (targets.length === 0 || ctx.vapid === null) {
      // Endpoint disappeared between row creation and the attempt (or the
      // flag went off mid-flight): leave the row `pending` — reconciliation /
      // the DLQ button can reopen it when infrastructure returns.
      summary.unavailable += 1;
      return;
    }

    const outcomes: NormalizedOutcome[] = [];
    for (const target of targets) {
      const result = await sendWebPush(
        { endpoint: target.endpoint, p256dh: target.p256dh, auth: target.auth },
        message,
        ctx.vapid,
        { fetchImpl: ctx.fetchImpl, now: ctx.nowSeconds },
      );
      outcomes.push(result.ok ? { ok: true, gone: false, error: "" } : result);
    }

    const anyAccepted = outcomes.some((o) => o.ok);
    const allGone = outcomes.every((o) => !o.ok && o.gone);

    if (anyAccepted || allGone) {
      if (allGone) {
        // Retire every dead endpoint instead of deleting it (append-only
        // history; migration revoked DELETE from the request role).
        for (const target of targets) {
          await setSubscriptionValid({
            tenantId: ctx.tenantId,
            subscriptionId: target.id,
            valid: false,
            scope: ctx.scope,
          });
          summary.retired += 1;
        }
      }
      const next = applyDelivery(machineStateOf(delivery), { type: "delivered" });
      await persistDeliveryState({
        tenantId: ctx.tenantId,
        deliveryId: delivery.id,
        state: next.status,
        attempts: next.attempts,
        nextAttemptAt: isoOrNull(next.nextAttemptAt),
        lastError: allGone
          ? "every endpoint was retired by the push service (GONE)"
          : null,
        scope: ctx.scope,
      });
      summary.delivered += 1;
      return;
    }

    // Retryable failure(s): feed the machine — it decides `failed` (backoff)
    // vs `dead` (DLQ) from the attempt budget.
    const firstError =
      outcomes.find((o) => !o.ok && !o.gone)?.error ?? "push send failed";
    const next = applyDelivery(machineStateOf(delivery), {
      type: "failed",
      error: firstError,
      now: ctx.now,
    });
    await persistDeliveryState({
      tenantId: ctx.tenantId,
      deliveryId: delivery.id,
      state: next.status,
      attempts: next.attempts,
      nextAttemptAt: isoOrNull(next.nextAttemptAt),
      lastError: firstError,
      scope: ctx.scope,
    });
    summary.failed += 1;
    return;
  }

  // email (and any future channel): reserved vocabulary, no sender in M4 —
  // the row stays `pending` for a future reconciliation pass.
  summary.unavailable += 1;
}

/**
 * Dispatch one notification event to its recipients across channels. ALWAYS
 * resolves with a summary — see the layering rules at the top of this file.
 */
export async function dispatchNotification(
  input: NotifyDispatchInput,
): Promise<DispatchSummary> {
  const scope = input.scope ?? { withTenant };
  const now = input.now ?? new Date().toISOString();
  const channels = input.channels ?? ["in_app"];
  const vapid = input.vapidKeys !== undefined ? input.vapidKeys : loadVapidKeys();
  const summary: DispatchSummary = {
    created: 0,
    skipped: 0,
    delivered: 0,
    failed: 0,
    unavailable: 0,
    retired: 0,
    errors: [],
  };
  const ctx: AttemptContext = {
    tenantId: input.tenantId,
    scope,
    vapid,
    fetchImpl: input.fetchImpl,
    now,
    nowSeconds: Math.floor(Date.parse(now) / 1000),
  };

  const recipients =
    input.recipientUserIds ??
    (await listTenantMemberUserIds({ tenantId: input.tenantId, scope }));

  for (const userId of recipients) {
    for (const channel of channels) {
      try {
        // ── Availability gates BEFORE row creation: an undeliverable row
        //    would pollute the DLQ instead of representing a delivery (the
        //    channel note at the top of this file).
        if (channel === "email") {
          summary.unavailable += 1;
          continue;
        }
        let pushTargets: {
          id: string;
          endpoint: string;
          p256dh: string;
          auth: string;
        }[] = [];
        if (channel === "web_push") {
          if (vapid === null) {
            summary.unavailable += 1; // push flag off
            continue;
          }
          pushTargets = await listPushTargets({
            tenantId: input.tenantId,
            userId,
            scope,
          });
          if (pushTargets.length === 0) {
            summary.unavailable += 1; // recipient has no live endpoint
            continue;
          }
        }

        const dedupeKey = deliveryDedupeKey({
          weekStart: input.weekStart,
          event: input.kind,
          channel,
          recipientUserId: userId,
        });
        const composed = composeNotification(input.kind, {
          weekStart: input.weekStart,
        });
        const { delivery, created } = await recordDelivery({
          tenantId: input.tenantId,
          recipientUserId: userId,
          kind: input.kind,
          channel,
          payload: {
            title: input.title ?? composed.title,
            body: input.body ?? composed.body,
            ...input.extraPayload,
          },
          payloadRef: payloadRefFor(input.cabinId, input.weekStart),
          dedupeKey,
          actorUserId: input.actorUserId ?? null,
          scope,
        });
        if (!created) {
          // Already notified for this (week-ref, event, channel, recipient):
          // the dedupe row owns it — never send again (PLAN §9).
          summary.skipped += 1;
          continue;
        }
        summary.created += 1;

        await attemptDelivery(
          delivery,
          {
            title: input.title ?? composed.title,
            body: input.body ?? composed.body,
            tag: `${input.kind}:${input.weekStart}`,
            url: `/t/${input.tenantId}/inbox`,
          },
          ctx,
          summary,
          pushTargets,
        );
      } catch (e) {
        summary.errors.push(
          `${channel}/${userId}: ${String((e as Error)?.message ?? e)}`,
        );
      }
    }
  }
  return summary;
}

export interface RedeliverInput {
  tenantId: string;
  deliveryId: string;
  scope?: Pick<TenantScope, "withTenant">;
  vapidKeys?: VapidKeys | null;
  fetchImpl?: typeof fetch;
  now?: string;
}

export interface RedeliverResult {
  ok: boolean;
  /** What happened — the DLQ UI renders this verbatim. */
  action:
    | "not-found"
    | "noop-pending" // already queued: nothing to reopen
    | "noop-delivered" // success is terminal for automatic events
    | "reopened-and-sent"
    | "reopened-awaiting-infrastructure";
  detail?: string;
}

/**
 * The DLQ manual-retry path (m4.md Phase 3): reopen ONE row through the
 * machine's `manualRetry` (fresh attempt budget — the recorded `attempts`
 * stand as history), then attempt the send once if its channel has live
 * infrastructure right now. Idempotent by construction: the row keeps its
 * dedupe key, so a concurrent re-dispatch of the same event still collides
 * on this ONE row instead of double-notifying.
 */
export async function redeliverDelivery(
  input: RedeliverInput,
): Promise<RedeliverResult> {
  const scope = input.scope ?? { withTenant };
  const now = input.now ?? new Date().toISOString();
  const vapid =
    input.vapidKeys !== undefined ? input.vapidKeys : loadVapidKeys();

  const delivery = await getDelivery({
    tenantId: input.tenantId,
    deliveryId: input.deliveryId,
    scope,
  });
  if (!delivery) return { ok: false, action: "not-found" };

  const current = machineStateOf(delivery);
  const reopened = applyDelivery(current, { type: "manualRetry", now });
  if (reopened === current) {
    return {
      ok: true,
      action: current.status === "delivered" ? "noop-delivered" : "noop-pending",
    };
  }

  await persistDeliveryState({
    tenantId: input.tenantId,
    deliveryId: delivery.id,
    state: reopened.status,
    attempts: reopened.attempts,
    nextAttemptAt: isoOrNull(reopened.nextAttemptAt),
    lastError: null,
    scope,
  });

  // Resolve the channel's live infrastructure BEFORE attempting: a push row
  // reopened while the flag is off (or with no endpoints) stays `pending`
  // and reports that honestly instead of burning an attempt.
  let pushTargets: {
    id: string;
    endpoint: string;
    p256dh: string;
    auth: string;
  }[] = [];
  if (delivery.channel === "web_push") {
    if (vapid === null) {
      return {
        ok: true,
        action: "reopened-awaiting-infrastructure",
        detail: "push is not configured (no VAPID keys); the row stays pending",
      };
    }
    pushTargets = await listPushTargets({
      tenantId: input.tenantId,
      userId: delivery.userId,
      scope,
    });
    if (pushTargets.length === 0) {
      return {
        ok: true,
        action: "reopened-awaiting-infrastructure",
        detail: "the recipient has no valid endpoint; the row stays pending",
      };
    }
  }

  const composed = composeNotification(delivery.kind, {
    weekStart: payloadWeekStart(delivery.payloadRef),
  });
  const summary: DispatchSummary = {
    created: 0,
    skipped: 0,
    delivered: 0,
    failed: 0,
    unavailable: 0,
    retired: 0,
    errors: [],
  };
  await attemptDelivery(
    { ...delivery, ...reopenedProjection(reopened) },
    {
      title: String(delivery.payload.title ?? composed.title),
      body: String(delivery.payload.body ?? composed.body),
      tag: `${delivery.kind}:${payloadWeekStart(delivery.payloadRef)}`,
      url: `/t/${input.tenantId}/inbox`,
    },
    {
      tenantId: input.tenantId,
      scope,
      vapid,
      fetchImpl: input.fetchImpl,
      now,
      nowSeconds: Math.floor(Date.parse(now) / 1000),
    },
    summary,
    pushTargets,
  );

  if (summary.unavailable > 0) {
    return {
      ok: true,
      action: "reopened-awaiting-infrastructure",
      detail: "the channel lost its endpoint mid-attempt; the row stays pending",
    };
  }
  return {
    ok: true,
    action: "reopened-and-sent",
    detail: summary.errors.join("; ") || undefined,
  };
}

/** payloadRef is `booking:<cabinId>:<weekStart>` — pull the week back out
 *  for recomposing text on a manual retry (the payload already stores it). */
function payloadWeekStart(payloadRef: string): string {
  const parts = payloadRef.split(":");
  return parts.length >= 3 ? parts[parts.length - 1]! : "";
}

/** Project the machine's reopened state onto the row shape attemptDelivery
 *  reads (status/attempts/nextAttemptAt) without re-reading the DB. */
function reopenedProjection(state: DeliveryState): Partial<DeliveryRecord> {
  return {
    state: state.status,
    attempts: state.attempts,
    nextAttemptAt: isoOrNull(state.nextAttemptAt),
  };
}