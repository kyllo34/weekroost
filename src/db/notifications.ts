import { and, desc, eq, isNull, or, sql } from "drizzle-orm";

import type {
  DeliveryChannel,
  DeliveryStatus,
  NotificationKind,
} from "../domain/notification";
import { CrossTenantRefError } from "./allocations";
import { drizzleScoped, withTenant, type TenantScope } from "./client";
import {
  memberships,
  notificationDeliveries,
  pushSubscriptions,
} from "./schema";

/**
 * The notifications/deliveries service (M4, PLAN §8) — the ONLY module that
 * touches `notification_deliveries` / `push_subscriptions`.
 *
 * Row ownership model: a delivery row is per (recipient × event × channel),
 * deduped by UNIQUE (tenant, dedupe_key) — `recordDelivery` is the
 * create-or-skip entry every producer (activity, inbox action, manual
 * retry) goes through, and "already notified" is literally a row that was
 * not created (the DB enforces the no-double-notification rule; callers
 * treat created=false as the redelivery case).
 *
 * Lifecycle authority lives in `src/domain/notification.ts` — this service
 * only persists the states the pure machine produced (see
 * `src/notifications/dispatch.ts`, which composes the two). Typed-error and
 * scope-seam conventions match the sibling services (allocations/grid/
 * bookings): RLS via withTenant, the `scope` test seam, SQLSTATE mapping
 * for FK violations, and no DELETE at all — the migration revokes DELETE
 * from the request role (append-only audit trail), so nothing here issues
 * one.
 */

const SQLSTATE_FK = "23503";

/** Raised when a delivery would address a non-member — the recipient MUST
 *  belong to the tenant (RLS hides foreign rows, but an FK on the global
 *  identity table alone cannot prove membership, so this service checks it
 *  inside the tenant scope: fail closed). */
export class DeliveryRecipientError extends Error {
  constructor(readonly userId: string) {
    super(`Recipient ${userId} is not a member of this tenant.`);
    this.name = "DeliveryRecipientError";
  }
}

/** Raised on a malformed channel/kind/state combination that the schema
 *  CHECKs would reject — surfaced typed instead of as a driver error. */
export class DeliveryShapeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DeliveryShapeError";
  }
}

interface ScopeInput {
  scope?: Pick<TenantScope, "withTenant">;
}

/** The payload the inbox UI renders: composed human text + machine context. */
export interface DeliveryPayload {
  title: string;
  body: string;
  [key: string]: unknown;
}

/** The view type this service exposes — the schema stores the domain
 *  vocabularies as checked text; the casts are the single narrowing point
 *  (same convention as grid.ts casting consentMode to ConsentMode). */
export interface DeliveryRecord {
  id: string;
  tenantId: string;
  userId: string;
  kind: NotificationKind;
  channel: DeliveryChannel;
  state: DeliveryStatus;
  payload: DeliveryPayload;
  payloadRef: string;
  attempts: number;
  lastError: string | null;
  nextAttemptAt: Date | null;
  dedupeKey: string;
  actorUserId: string | null;
  readAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

/** One user's valid push subscription (wire material — sensitive). */
export interface PushTarget {
  id: string;
  endpoint: string;
  p256dh: string;
  auth: string;
}

/** Pull the SQLSTATE off a driver error — the repo-standard cause walk. */
function sqlErrorCode(e: unknown): string | null {
  for (
    let cur: unknown = e, depth = 0;
    depth < 5 && cur && typeof cur === "object";
    depth += 1, cur = (cur as { cause?: unknown }).cause
  ) {
    const code = (cur as { code?: unknown }).code;
    if (typeof code === "string" && /^[0-9A-Z]{5}$/.test(code)) return code;
  }
  return null;
}

function asDelivery(row: typeof notificationDeliveries.$inferSelect): DeliveryRecord {
  return {
    ...row,
    kind: row.kind as NotificationKind,
    channel: row.channel as DeliveryChannel,
    state: row.state as DeliveryStatus,
    payload: row.payload as DeliveryPayload,
  };
}

export interface RecordDeliveryInput extends ScopeInput {
  tenantId: string;
  recipientUserId: string;
  kind: NotificationKind;
  channel: DeliveryChannel;
  payload: DeliveryPayload;
  payloadRef: string;
  dedupeKey: string;
  /** Who caused this notification, when a human did (approver/vetoer). */
  actorUserId?: string | null;
}

/**
 * Create the delivery row unless its dedupe key already exists — the
 * create-or-skip primitive behind "signal redelivery cannot double-notify".
 * Returns the row (existing or new) plus `created`; created=false means a
 * prior notification for the SAME (week-ref, event, channel, recipient)
 * already owns the row and the caller must NOT send again.
 */
export async function recordDelivery(
  input: RecordDeliveryInput,
): Promise<{ delivery: DeliveryRecord; created: boolean }> {
  const scope = input.scope ?? { withTenant };
  return scope.withTenant(input.tenantId, async (tx) => {
    const db = drizzleScoped(tx);

    // Recipient must be a member of THIS tenant (see the typed error).
    const member = await db
      .select({ one: memberships.userId })
      .from(memberships)
      .where(
        and(
          eq(memberships.tenantId, input.tenantId),
          eq(memberships.userId, input.recipientUserId),
        ),
      )
      .limit(1);
    if (member.length === 0) throw new DeliveryRecipientError(input.recipientUserId);

    const inserted = await db
      .insert(notificationDeliveries)
      .values({
        tenantId: input.tenantId,
        userId: input.recipientUserId,
        kind: input.kind,
        channel: input.channel,
        payload: input.payload,
        payloadRef: input.payloadRef,
        dedupeKey: input.dedupeKey,
        actorUserId: input.actorUserId ?? null,
      })
      .onConflictDoNothing({
        target: [
          notificationDeliveries.tenantId,
          notificationDeliveries.dedupeKey,
        ],
      })
      .returning();

    const row = inserted[0];
    if (row) return { delivery: asDelivery(row), created: true };

    const existing = await db
      .select()
      .from(notificationDeliveries)
      .where(
        and(
          eq(notificationDeliveries.tenantId, input.tenantId),
          eq(notificationDeliveries.dedupeKey, input.dedupeKey),
        ),
      )
      .limit(1);
    const row2 = existing[0];
    if (!row2) {
      // Invisible after a skipped insert: RLS oddity or a raced DELETE —
      // fail closed rather than pretend the row exists.
      throw new Error("recordDelivery: dedupe row vanished between insert and read");
    }
    return { delivery: asDelivery(row2), created: false };
  });
}

export interface ListTenantMemberUserIdsInput extends ScopeInput {
  tenantId: string;
}

/** Every member of the tenant — the DEFAULT notify audience (M4 Phase 1):
 *  until the user→household link exists, no surface can resolve WHO may
 *  answer an approval request more narrowly than "the tenant" (the M2c
 *  follow-up #4 rule cut both ways), so reminders fan out to all members and
 *  the answer-time policy re-evaluation decides who may act. Ordered for
 *  deterministic dispatch; RLS + the explicit tenant filter confine it by
 *  construction. */
export async function listTenantMemberUserIds(
  input: ListTenantMemberUserIdsInput,
): Promise<string[]> {
  const scope = input.scope ?? { withTenant };
  const rows = await scope.withTenant(input.tenantId, (tx) =>
    drizzleScoped(tx)
      .select({ userId: memberships.userId })
      .from(memberships)
      .where(eq(memberships.tenantId, input.tenantId))
      .orderBy(memberships.userId),
  );
  return rows.map((r) => r.userId);
}

export interface ListInboxInput extends ScopeInput {
  tenantId: string;
  userId: string;
  limit?: number;
}

/** The recipient's inbox — in_app rows only (PLAN §8: the inbox IS the
 *  in_app channel), newest first. RLS scopes the tenant; the user filter is
 *  the per-user half of the authorization (route level: authorizeTenant). */
export async function listInbox(
  input: ListInboxInput,
): Promise<DeliveryRecord[]> {
  const scope = input.scope ?? { withTenant };
  const rows = await scope.withTenant(input.tenantId, (tx) =>
    drizzleScoped(tx)
      .select()
      .from(notificationDeliveries)
      .where(
        and(
          eq(notificationDeliveries.tenantId, input.tenantId),
          eq(notificationDeliveries.userId, input.userId),
          eq(notificationDeliveries.channel, "in_app"),
        ),
      )
      .orderBy(desc(notificationDeliveries.createdAt))
      .limit(input.limit ?? 50),
  );
  return rows.map(asDelivery);
}

export interface CountUnreadInput extends ScopeInput {
  tenantId: string;
  userId: string;
}

/** The bell badge count: unread in_app deliveries. */
export async function countUnread(input: CountUnreadInput): Promise<number> {
  const scope = input.scope ?? { withTenant };
  const rows = await scope.withTenant(input.tenantId, (tx) =>
    drizzleScoped(tx)
      .select({ n: sql<number>`count(*)::int` })
      .from(notificationDeliveries)
      .where(
        and(
          eq(notificationDeliveries.tenantId, input.tenantId),
          eq(notificationDeliveries.userId, input.userId),
          eq(notificationDeliveries.channel, "in_app"),
          isNull(notificationDeliveries.readAt),
        ),
      ),
  );
  return rows[0]?.n ?? 0;
}

export interface MarkReadInput extends ScopeInput {
  tenantId: string;
  userId: string;
  deliveryId: string;
}

/** Read receipt for one's own in_app row (cross-user/cross-channel ids are
 *  invisible: the UPDATE's WHERE pins recipient + channel). */
export async function markRead(input: MarkReadInput): Promise<boolean> {
  const scope = input.scope ?? { withTenant };
  const updated = await scope.withTenant(input.tenantId, (tx) =>
    drizzleScoped(tx)
      .update(notificationDeliveries)
      .set({ readAt: new Date() })
      .where(
        and(
          eq(notificationDeliveries.tenantId, input.tenantId),
          eq(notificationDeliveries.userId, input.userId),
          eq(notificationDeliveries.id, input.deliveryId),
          eq(notificationDeliveries.channel, "in_app"),
          isNull(notificationDeliveries.readAt),
        ),
      )
      .returning({ id: notificationDeliveries.id }),
  );
  return updated.length > 0;
}

export interface MarkAllReadInput extends ScopeInput {
  tenantId: string;
  userId: string;
}

/** Read everything at once; returns how many rows it flipped. */
export async function markAllRead(input: MarkAllReadInput): Promise<number> {
  const scope = input.scope ?? { withTenant };
  const updated = await scope.withTenant(input.tenantId, (tx) =>
    drizzleScoped(tx)
      .update(notificationDeliveries)
      .set({ readAt: new Date() })
      .where(
        and(
          eq(notificationDeliveries.tenantId, input.tenantId),
          eq(notificationDeliveries.userId, input.userId),
          eq(notificationDeliveries.channel, "in_app"),
          isNull(notificationDeliveries.readAt),
        ),
      )
      .returning({ id: notificationDeliveries.id }),
  );
  return updated.length;
}

export interface ListTenantDeliveriesInput extends ScopeInput {
  tenantId: string;
  /** Restrict to the DLQ view (dead + failed) if desired; default: all. */
  states?: DeliveryStatus[];
  limit?: number;
}

/** The owner-visible deliveries/DLQ table (PLAN §8: "renders attempt counts
 *  and the DLQ"). Authorization (authorizeAdmin) lives at the route — RLS
 *  has already confined rows to the tenant scope. */
export async function listTenantDeliveries(
  input: ListTenantDeliveriesInput,
): Promise<DeliveryRecord[]> {
  const scope = input.scope ?? { withTenant };
  const stateFilter =
    input.states && input.states.length > 0
      ? or(...input.states.map((s) => eq(notificationDeliveries.state, s)))
      : undefined;
  const rows = await scope.withTenant(input.tenantId, (tx) =>
    drizzleScoped(tx)
      .select()
      .from(notificationDeliveries)
      .where(
        stateFilter
          ? and(eq(notificationDeliveries.tenantId, input.tenantId), stateFilter)
          : eq(notificationDeliveries.tenantId, input.tenantId),
      )
      .orderBy(desc(notificationDeliveries.createdAt))
      .limit(input.limit ?? 200),
  );
  return rows.map(asDelivery);
}

export interface GetDeliveryInput extends ScopeInput {
  tenantId: string;
  deliveryId: string;
}

export async function getDelivery(
  input: GetDeliveryInput,
): Promise<DeliveryRecord | null> {
  const scope = input.scope ?? { withTenant };
  const rows = await scope.withTenant(input.tenantId, (tx) =>
    drizzleScoped(tx)
      .select()
      .from(notificationDeliveries)
      .where(
        and(
          eq(notificationDeliveries.tenantId, input.tenantId),
          eq(notificationDeliveries.id, input.deliveryId),
        ),
      )
      .limit(1),
  );
  const row = rows[0];
  return row ? asDelivery(row) : null;
}

export interface PersistDeliveryStateInput extends ScopeInput {
  tenantId: string;
  deliveryId: string;
  /** The machine-produced next state — this service does NOT compute it. */
  state: DeliveryStatus;
  attempts: number;
  nextAttemptAt: Date | null;
  lastError: string | null;
}

/** Persist a machine transition. Also clears the read receipt on reopen
 *  (a retried delivery of a row the recipient already saw unread-resurfaces
 *  — the manual-retry story: "we'll try again" is worth a badge). */
export async function persistDeliveryState(
  input: PersistDeliveryStateInput,
): Promise<DeliveryRecord | null> {
  const scope = input.scope ?? { withTenant };
  const rows = await scope.withTenant(input.tenantId, (tx) =>
    drizzleScoped(tx)
      .update(notificationDeliveries)
      .set({
        state: input.state,
        attempts: input.attempts,
        nextAttemptAt: input.nextAttemptAt,
        lastError: input.lastError,
        readAt: input.state === "pending" ? null : undefined,
      })
      .where(
        and(
          eq(notificationDeliveries.tenantId, input.tenantId),
          eq(notificationDeliveries.id, input.deliveryId),
        ),
      )
      .returning(),
  );
  const row = rows[0];
  return row ? asDelivery(row) : null;
}

export interface ListPushTargetsInput extends ScopeInput {
  tenantId: string;
  userId: string;
}

/** The recipient's currently-valid push endpoints. */
export async function listPushTargets(
  input: ListPushTargetsInput,
): Promise<PushTarget[]> {
  const scope = input.scope ?? { withTenant };
  return scope.withTenant(input.tenantId, (tx) =>
    drizzleScoped(tx)
      .select({
        id: pushSubscriptions.id,
        endpoint: pushSubscriptions.endpoint,
        p256dh: pushSubscriptions.p256dh,
        auth: pushSubscriptions.auth,
      })
      .from(pushSubscriptions)
      .where(
        and(
          eq(pushSubscriptions.tenantId, input.tenantId),
          eq(pushSubscriptions.userId, input.userId),
          eq(pushSubscriptions.valid, true),
        ),
      ),
  );
}

export interface UpsertPushSubscriptionInput extends ScopeInput {
  tenantId: string;
  userId: string;
  endpoint: string;
  p256dh: string;
  auth: string;
}

/** (Re-)subscribe an endpoint — idempotent on (tenant, endpoint): renewed
 *  keys refresh in place and a previously-dead endpoint flips back to
 *  valid. Membership is enforced (same fail-closed rule as deliveries). */
export async function upsertPushSubscription(
  input: UpsertPushSubscriptionInput,
): Promise<{ id: string }> {
  const scope = input.scope ?? { withTenant };
  try {
    return await scope.withTenant(input.tenantId, async (tx) => {
      const db = drizzleScoped(tx);
      const member = await db
        .select({ one: memberships.userId })
        .from(memberships)
        .where(
          and(
            eq(memberships.tenantId, input.tenantId),
            eq(memberships.userId, input.userId),
          ),
        )
        .limit(1);
      if (member.length === 0) {
        throw new DeliveryRecipientError(input.userId);
      }
      const rows = await db
        .insert(pushSubscriptions)
        .values({
          tenantId: input.tenantId,
          userId: input.userId,
          endpoint: input.endpoint,
          p256dh: input.p256dh,
          auth: input.auth,
          valid: true,
        })
        .onConflictDoUpdate({
          target: [pushSubscriptions.tenantId, pushSubscriptions.endpoint],
          set: {
            userId: input.userId,
            p256dh: input.p256dh,
            auth: input.auth,
            valid: true,
          },
        })
        .returning({ id: pushSubscriptions.id });
      return { id: rows[0]!.id };
    });
  } catch (e) {
    if (e instanceof DeliveryRecipientError) throw e;
    if (sqlErrorCode(e) === SQLSTATE_FK) throw new CrossTenantRefError();
    throw e;
  }
}

export interface SetSubscriptionValidInput extends ScopeInput {
  tenantId: string;
  subscriptionId: string;
  valid: boolean;
}

/** Retirement instead of deletion (the table keeps its history; the
 *  migration revoked request-role DELETE). */
export async function setSubscriptionValid(
  input: SetSubscriptionValidInput,
): Promise<boolean> {
  const scope = input.scope ?? { withTenant };
  const rows = await scope.withTenant(input.tenantId, (tx) =>
    drizzleScoped(tx)
      .update(pushSubscriptions)
      .set({ valid: input.valid })
      .where(
        and(
          eq(pushSubscriptions.tenantId, input.tenantId),
          eq(pushSubscriptions.id, input.subscriptionId),
        ),
      )
      .returning({ id: pushSubscriptions.id }),
  );
  return rows.length > 0;
}

export interface RetireSubscriptionEndpointInput extends ScopeInput {
  tenantId: string;
  userId: string;
  /** The endpoint URL the viewer unsubscribed from (browser-reported). */
  endpoint: string;
}

/** Unsubscribe-by-endpoint: flips every row matching (tenant, user, endpoint)
 *  to valid=false. Membership + recipient pinning run INSIDE the tenant scope
 *  (fail closed, same rule as deliveries): a forged tenantId/userId/endpoint
 *  combination updates ZERO rows and reports false — it can neither retire
 *  another user's subscription nor prove which endpoints exist. Retirement
 *  instead of deletion keeps the append-only audit trail intact. */
export async function retirePushSubscriptionByEndpoint(
  input: RetireSubscriptionEndpointInput,
): Promise<boolean> {
  const scope = input.scope ?? { withTenant };
  return scope.withTenant(input.tenantId, async (tx) => {
    const db = drizzleScoped(tx);
    const member = await db
      .select({ one: memberships.userId })
      .from(memberships)
      .where(
        and(
          eq(memberships.tenantId, input.tenantId),
          eq(memberships.userId, input.userId),
        ),
      )
      .limit(1);
    if (member.length === 0) throw new DeliveryRecipientError(input.userId);

    const updated = await db
      .update(pushSubscriptions)
      .set({ valid: false })
      .where(
        and(
          eq(pushSubscriptions.tenantId, input.tenantId),
          eq(pushSubscriptions.userId, input.userId),
          eq(pushSubscriptions.endpoint, input.endpoint),
        ),
      )
      .returning({ id: pushSubscriptions.id });
    return updated.length > 0;
  });
}

export interface ListSubscriptionsForUserInput extends ScopeInput {
  tenantId: string;
  userId: string;
}

/** The account view of one's own endpoints (id/endpoint suffix only — the
 *  route must never echo keys; this returns ids + endpoint host labels). */
export async function listSubscriptionsForUser(
  input: ListSubscriptionsForUserInput,
): Promise<{ id: string; valid: boolean; createdAt: Date }[]> {
  const scope = input.scope ?? { withTenant };
  return scope.withTenant(input.tenantId, (tx) =>
    drizzleScoped(tx)
      .select({
        id: pushSubscriptions.id,
        valid: pushSubscriptions.valid,
        createdAt: pushSubscriptions.createdAt,
      })
      .from(pushSubscriptions)
      .where(
        and(
          eq(pushSubscriptions.tenantId, input.tenantId),
          eq(pushSubscriptions.userId, input.userId),
        ),
      )
      .orderBy(desc(pushSubscriptions.createdAt)),
  );
}
