import crypto, { randomUUID } from "node:crypto";

import postgres, { type Sql } from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createTenantScope, type TenantScope } from "../db/client";
import {
  DeliveryRecipientError,
  countUnread,
  getDelivery,
  listInbox,
  listPushTargets,
  listTenantDeliveries,
  persistDeliveryState,
  recordDelivery,
  retirePushSubscriptionByEndpoint,
  upsertPushSubscription,
} from "../db/notifications";
import { deliveryDedupeKey } from "../domain/notification";
import { dropScratch, recreateScratch, type Scratch } from "../db/testenv";
import {
  composeNotification,
  dispatchNotification,
  payloadRefFor,
  redeliverDelivery,
} from "./dispatch";

/**
 * M4 Phase-1 acceptance for the DISPATCH layer over a REAL Postgres
 * (scratch-DB pattern of bookings.test.ts: canonical role bootstrap,
 * disposable fictional fixtures, PLAN §11).
 *
 * Proves:
 *  1. reminder fan-out — one `delivered` in_app row per tenant member,
 *     visible through listInbox/countUnread;
 *  2. the double-notification rule (PLAN §9 extended): re-dispatching the
 *     SAME event collides on the dedupe row — `skipped`, zero new rows,
 *     nothing re-sent;
 *  3. push flag-off leaves NO web_push rows (unavailable, DLQ stays quiet);
 *  4. push on: accepted → delivered; GONE → endpoint retired + delivered;
 *     retryable failure → `failed` with backoff + last_error;
 *  5. the DLQ manual-retry path (redeliverDelivery): dead → reopened →
 *     sent; delivered/pending are no-ops; missing row is not-found;
 *  6. isolation: tenant B sees none of A's deliveries, and A's service
 *     rejects B's users as recipients (fail-closed membership check);
 *  7. migration 0002's guarantees end-to-end: CHECK vocabularies reject
 *     garbage, and the request role CANNOT DELETE (append-only audit trail).
 *
 * Requires `npm run services:up`; disposable dev credentials.
 */

const SCRATCH_DB = "weekroost_m4_dispatch_test";
const NOW = "2027-01-19T12:00:00.000Z"; // the machine clock for every call
const WEEK = "2027-01-19";
const CABIN = "cab-fixture-0001";

// Fixed fixture ids (sibling-suite convention; fictional identities only).
const tenantA = "0a0a0a0a-0000-4000-8000-00000000000a";
const tenantB = "0b0b0b0b-0000-4000-8000-00000000000b";
const userA1 = "1a1a1a1a-0000-4000-8000-00000000000a"; // admin of A
const userA2 = "1a1a1a1a-0000-4000-8000-000000000002"; // member of A
const userA3 = "1a1a1a1a-0000-4000-8000-000000000003"; // member of A
const userB1 = "1b1b1b1b-0000-4000-8000-00000000000b"; // admin of B (= non-member of A)

let scratch: Scratch | undefined;
let seed: Sql | undefined;
let scope: TenantScope | undefined;

/** Parallel-bootstrap guard (allocations/bookings suites): their bootstraps
 *  touch shared catalog rows and can answer "tuple concurrently updated". */
async function recreateScratchSerialized(db: string): Promise<Scratch> {
  await new Promise((r) => setTimeout(r, 3_000));
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await recreateScratch(db);
    } catch (e) {
      const message = String((e as Error)?.message ?? e);
      if (attempt >= 8 || !/concurrently updated/.test(message)) throw e;
      await new Promise((r) => setTimeout(r, 250 * attempt));
    }
  }
}

beforeAll(async () => {
  scratch = await recreateScratchSerialized(SCRATCH_DB);
  seed = postgres(scratch.ownerUrl, { max: 1 });
  await seed`
    insert into "user" (id, name, email, email_verified) values
      (${userA1}, 'ana@example.com', 'ana@example.com', true),
      (${userA2}, 'bo@example.com', 'bo@example.com', true),
      (${userA3}, 'cy@example.com', 'cy@example.com', true),
      (${userB1}, 'dee@example.com', 'dee@example.com', true)`;
  await seed`
    insert into tenants (id, name, timezone) values
      (${tenantA}, 'Fixture Family A', 'UTC'),
      (${tenantB}, 'Fixture Family B', 'UTC')`;
  await seed`
    insert into memberships (tenant_id, user_id, role) values
      (${tenantA}, ${userA1}, 'admin'),
      (${tenantA}, ${userA2}, 'member'),
      (${tenantA}, ${userA3}, 'member'),
      (${tenantB}, ${userB1}, 'admin')`;
  scope = createTenantScope(scratch.appUrl);
}, 90_000);

afterAll(async () => {
  await scope?.end();
  await seed?.end();
  if (scratch) await dropScratch(scratch);
}, 30_000);

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** A well-formed subscription fixture (real P-256 material — the transport
 *  validates points before any HTTP call). */
function subscriptionFixture() {
  const pair = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const point = Buffer.from(
    pair.publicKey.export({ type: "spki", format: "der" }).subarray(-65),
  );
  return {
    p256dh: point.toString("base64url"),
    auth: crypto.randomBytes(16).toString("base64url"),
    endpoint: `https://push.example.test/send/${randomUUID()}`,
  };
}

const VAPID = (() => {
  const pair = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  return {
    publicKey: Buffer.from(pair.publicKey.export({ type: "spki", format: "der" })).toString("base64url"),
    privateKey: pair.privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
  };
})();

/** fetchImpl seam: records every POST and answers with a fixed status. */
function recordingFetch(status: number) {
  const calls: { url: string; body: Uint8Array | undefined }[] = [];
  const impl = (async (url: string | URL, init?: RequestInit) => {
    calls.push({ url: String(url), body: init?.body as Uint8Array | undefined });
    return new Response(null, { status });
  }) as unknown as typeof fetch;
  return { calls, impl };
}

const dispatch = (over: Partial<Parameters<typeof dispatchNotification>[0]> = {}) =>
  dispatchNotification({
    tenantId: tenantA,
    kind: "reminder",
    cabinId: CABIN,
    weekStart: WEEK,
    scope: scope!,
    now: NOW,
    ...over,
  });

// ---------------------------------------------------------------------------
// 1 + 2: fan-out and the double-notification rule
// ---------------------------------------------------------------------------

describe("dispatchNotification — in_app fan-out and dedupe", () => {
  it("creates ONE delivered inbox row per tenant member", async () => {
    const summary = await dispatch({ recipientUserIds: [userA1, userA2, userA3] });
    expect(summary).toMatchObject({
      created: 3,
      skipped: 0,
      delivered: 3,
      failed: 0,
      unavailable: 0,
      errors: [],
    });

    for (const userId of [userA1, userA2, userA3]) {
      const inbox = await listInbox({ tenantId: tenantA, userId, scope: scope! });
      expect(inbox).toHaveLength(1);
      expect(inbox[0]).toMatchObject({
        kind: "reminder",
        channel: "in_app",
        state: "delivered",
        attempts: 1,
        payloadRef: payloadRefFor(CABIN, WEEK),
      });
      expect(inbox[0]!.payload.title).toContain(WEEK);
    }
    expect(await countUnread({ tenantId: tenantA, userId: userA2, scope: scope! })).toBe(1);
  });

  it("re-dispatching the SAME event notifies nobody twice (PLAN §9)", async () => {
    // The first dispatch above already owns the three dedupe rows.
    const again = await dispatch({ recipientUserIds: [userA1, userA2, userA3] });
    expect(again).toMatchObject({ created: 0, skipped: 3, delivered: 0 });

    for (const userId of [userA1, userA2, userA3]) {
      const inbox = await listInbox({ tenantId: tenantA, userId, scope: scope! });
      expect(inbox).toHaveLength(1); // still ONE row — no duplicate
    }
  });

  it("a DIFFERENT event or channel is a different row (dedupe granularity)", async () => {
    const confirmed = await dispatch({
      kind: "booking_confirmed",
      recipientUserIds: [userA2],
    });
    expect(confirmed.created).toBe(1);

    const pushed = await dispatch({
      kind: "reminder",
      channels: ["web_push"],
      recipientUserIds: [userA2],
      vapidKeys: null, // flag off → unavailable, no row
    });
    expect(pushed).toMatchObject({ created: 0, unavailable: 1 });
  });

  it("defaults the audience to every tenant member", async () => {
    const summary = await dispatch({ kind: "notice_started" });
    // A has exactly three members; notice_started dedupes per user.
    expect(summary).toMatchObject({ created: 3, delivered: 3 });
  });
});

// ---------------------------------------------------------------------------
// Fail-closed recipient handling (never fail the caller)
// ---------------------------------------------------------------------------

describe("dispatchNotification — recipient validation", () => {
  it("a non-member recipient lands in errors; the rest still notify", async () => {
    const summary = await dispatch({
      kind: "approval_requested",
      recipientUserIds: [userA2, userB1], // B's admin is NOT a member of A
    });
    expect(summary.created).toBe(1); // only A2's row
    expect(summary.errors).toHaveLength(1);
    expect(summary.errors[0]).toContain(userB1);

    const bInbox = await listInbox({ tenantId: tenantB, userId: userB1, scope: scope! });
    expect(bInbox).toHaveLength(0); // nothing leaked into B
    // And the typed error is what the service raised underneath:
    await expect(
      recordDelivery({
        tenantId: tenantA,
        recipientUserId: userB1,
        kind: "reminder",
        channel: "in_app",
        payload: { title: "t", body: "b" },
        payloadRef: payloadRefFor(CABIN, WEEK),
        dedupeKey: deliveryDedupeKey({
          weekStart: WEEK,
          event: "reminder",
          channel: "in_app",
          recipientUserId: userB1,
        }),
        scope: scope!,
      }),
    ).rejects.toBeInstanceOf(DeliveryRecipientError);
  });
});

// ---------------------------------------------------------------------------
// 3 + 4: web push availability, success, GONE, retryable failure
// ---------------------------------------------------------------------------

describe("dispatchNotification — web_push channel", () => {
  it("flag-off (no VAPID keys) creates NO push rows", async () => {
    const summary = await dispatch({
      kind: "reminder",
      channels: ["web_push"],
      recipientUserIds: [userA3],
      vapidKeys: null,
    });
    expect(summary).toMatchObject({ created: 0, unavailable: 1 });
    const rows = await listTenantDeliveries({ tenantId: tenantA, scope: scope! });
    expect(rows.filter((r) => r.channel === "web_push")).toHaveLength(0);
  });

  it("a recipient without endpoints gets no push row", async () => {
    const summary = await dispatch({
      kind: "reminder",
      channels: ["web_push"],
      recipientUserIds: [userA1], // never subscribed
      vapidKeys: VAPID,
    });
    expect(summary).toMatchObject({ created: 0, unavailable: 1 });
  });

  it("accepted push → delivered; the wire body really went out", async () => {
    const sub = subscriptionFixture();
    await upsertPushSubscription({
      tenantId: tenantA,
      userId: userA2,
      endpoint: sub.endpoint,
      p256dh: sub.p256dh,
      auth: sub.auth,
      scope: scope!,
    });
    const { calls, impl } = recordingFetch(200);

    const summary = await dispatch({
      kind: "reminder",
      channels: ["web_push"],
      recipientUserIds: [userA2],
      vapidKeys: VAPID,
      fetchImpl: impl,
    });
    expect(summary).toMatchObject({ created: 1, delivered: 1, failed: 0 });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(sub.endpoint);

    const rows = (
      await listTenantDeliveries({ tenantId: tenantA, scope: scope! })
    ).filter((r) => r.channel === "web_push");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ state: "delivered", attempts: 1, userId: userA2 });
  });

  it("GONE retires the endpoint and still counts the send delivered", async () => {
    const sub = subscriptionFixture();
    const { id } = await upsertPushSubscription({
      tenantId: tenantA,
      userId: userA3,
      endpoint: sub.endpoint,
      p256dh: sub.p256dh,
      auth: sub.auth,
      scope: scope!,
    });
    const { impl } = recordingFetch(410);

    const summary = await dispatch({
      kind: "booking_expired",
      channels: ["web_push"],
      recipientUserIds: [userA3],
      vapidKeys: VAPID,
      fetchImpl: impl,
    });
    expect(summary).toMatchObject({ created: 1, delivered: 1, retired: 1 });

    // The endpoint row survives (append-only) but flips valid=false; the
    // delivery row records the retirement as its last_error.
    const row = await findPushRow(userA3);
    expect(row).toMatchObject({ state: "delivered", kind: "booking_expired" });
    expect(row!.lastError).toContain("retired");
    const validCheck = await scope!.withTenant(tenantA, (tx) =>
      tx`select valid from push_subscriptions where id = ${id}`,
    );
    expect(validCheck[0].valid).toBe(false);
  });

  it("a retryable failure lands `failed` with backoff + last_error", async () => {
    const sub = subscriptionFixture();
    await upsertPushSubscription({
      tenantId: tenantA,
      userId: userA1,
      endpoint: sub.endpoint,
      p256dh: sub.p256dh,
      auth: sub.auth,
      scope: scope!,
    });
    const { impl } = recordingFetch(503);

    const summary = await dispatch({
      kind: "booking_declined",
      channels: ["web_push"],
      recipientUserIds: [userA1],
      vapidKeys: VAPID,
      fetchImpl: impl,
      now: NOW,
    });
    expect(summary).toMatchObject({ created: 1, failed: 1, delivered: 0 });

    const rows = (
      await listTenantDeliveries({ tenantId: tenantA, scope: scope! })
    ).filter((r) => r.userId === userA1 && r.channel === "web_push");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ state: "failed", attempts: 1 });
    expect(rows[0]!.lastError).toContain("503");
    // Backoff: attempt 1 → +1 minute (domain policy), anchored at NOW.
    expect(rows[0]!.nextAttemptAt).toEqual(new Date(Date.parse(NOW) + 60_000));
  });
});

async function findPushRow(userId: string) {
  const rows = await listTenantDeliveries({ tenantId: tenantA, scope: scope! });
  return rows.find((r) => r.userId === userId && r.channel === "web_push");
}

// ---------------------------------------------------------------------------
// 5: the DLQ manual-retry path
// ---------------------------------------------------------------------------

describe("redeliverDelivery — the DLQ button", () => {
  it("reopens a DEAD row with a fresh budget and sends it", async () => {
    // Force a dead row through the persistence seam (the automatic retry
    // driver that walks failed→…→dead is a later milestone; the DLQ UI and
    // its button must work against whatever state the row is in).
    const created = await recordDelivery({
      tenantId: tenantA,
      recipientUserId: userA2,
      kind: "reminder",
      channel: "in_app",
      payload: { title: "stale", body: "dlq fixture" },
      payloadRef: payloadRefFor(CABIN, "2027-02-02"),
      dedupeKey: deliveryDedupeKey({
        weekStart: "2027-02-02",
        event: "reminder",
        channel: "in_app",
        recipientUserId: userA2,
      }),
      scope: scope!,
    });
    await persistDeliveryState({
      tenantId: tenantA,
      deliveryId: created.delivery.id,
      state: "dead",
      attempts: 5,
      nextAttemptAt: null,
      lastError: "fixture: exhausted budget",
      scope: scope!,
    });

    const result = await redeliverDelivery({
      tenantId: tenantA,
      deliveryId: created.delivery.id,
      scope: scope!,
      now: NOW,
    });
    expect(result.action).toBe("reopened-and-sent");

    const row = await getDelivery({
      tenantId: tenantA,
      deliveryId: created.delivery.id,
      scope: scope!,
    });
    expect(row).toMatchObject({ state: "delivered", attempts: 1, lastError: null });
  });

  it("delivered and pending rows are honest no-ops; unknown ids are not-found", async () => {
    const live = await listInbox({ tenantId: tenantA, userId: userA2, scope: scope! });
    const deliveredRow = live.find((r) => r.state === "delivered")!;
    expect(
      (await redeliverDelivery({ tenantId: tenantA, deliveryId: deliveredRow.id, scope: scope! })).action,
    ).toBe("noop-delivered");

    const pending = await recordDelivery({
      tenantId: tenantA,
      recipientUserId: userA3,
      kind: "reminder",
      channel: "email", // reserved vocabulary: rows stay pending
      payload: { title: "queued", body: "for the future sender" },
      payloadRef: payloadRefFor(CABIN, WEEK),
      dedupeKey: deliveryDedupeKey({
        weekStart: WEEK,
        event: "reminder",
        channel: "email",
        recipientUserId: userA3,
      }),
      scope: scope!,
    });
    expect(
      (await redeliverDelivery({ tenantId: tenantA, deliveryId: pending.delivery.id, scope: scope! })).action,
    ).toBe("noop-pending");

    expect(
      (
        await redeliverDelivery({
          tenantId: tenantA,
          deliveryId: randomUUID(),
          scope: scope!,
        })
      ).action,
    ).toBe("not-found");
  });
});

// ---------------------------------------------------------------------------
// 5b: unsubscribe-by-endpoint (the DELETE /api/push/subscribe path)
// ---------------------------------------------------------------------------

describe("retirePushSubscriptionByEndpoint", () => {
  it("flips nothing on forged combinations; retires only the owner's row", async () => {
    const sub = subscriptionFixture();
    await upsertPushSubscription({
      tenantId: tenantA,
      userId: userA2,
      endpoint: sub.endpoint,
      p256dh: sub.p256dh,
      auth: sub.auth,
      scope: scope!,
    });

    // FORGED: userA1 IS a member of A but claims A2's endpoint — the WHERE
    // pins user_id, so zero rows flip and the caller learns nothing.
    const forged = await retirePushSubscriptionByEndpoint({
      tenantId: tenantA,
      userId: userA1,
      endpoint: sub.endpoint,
      scope: scope!,
    });
    expect(forged).toBe(false);

    // NON-MEMBER: B's admin is not a member of A → typed fail-closed error.
    await expect(
      retirePushSubscriptionByEndpoint({
        tenantId: tenantA,
        userId: userB1,
        endpoint: sub.endpoint,
        scope: scope!,
      }),
    ).rejects.toBeInstanceOf(DeliveryRecipientError);

    // LEGIT: the owner retires their own endpoint → valid=false, gone from
    // the target list (append-only: the row survives, history intact).
    const legit = await retirePushSubscriptionByEndpoint({
      tenantId: tenantA,
      userId: userA2,
      endpoint: sub.endpoint,
      scope: scope!,
    });
    expect(legit).toBe(true);
    const targets = await listPushTargets({
      tenantId: tenantA,
      userId: userA2,
      scope: scope!,
    });
    expect(targets.find((t) => t.endpoint === sub.endpoint)).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// 6: cross-tenant isolation of the delivery tables
// ---------------------------------------------------------------------------

describe("deliveries under RLS", () => {
  it("tenant B sees none of tenant A's deliveries", async () => {
    const bRows = await listTenantDeliveries({ tenantId: tenantB, scope: scope! });
    expect(bRows).toHaveLength(0);
    const bInbox = await listInbox({ tenantId: tenantB, userId: userB1, scope: scope! });
    expect(bInbox).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// 7: migration 0002 guarantees end-to-end
// ---------------------------------------------------------------------------

describe("migration 0002 guarantees", () => {
  /** Every message in the driver's cause chain — postgres-js wraps the DB
   *  error (where the CONSTRAINT NAME lives) under a "Failed query" shell. */
  const errorChain = (e: unknown): string => {
    const parts: string[] = [];
    for (
      let cur: unknown = e, depth = 0;
      depth < 6 && cur;
      depth += 1, cur = (cur as { cause?: unknown }).cause
    ) {
      if (cur instanceof Error) parts.push(cur.message);
    }
    return parts.join("\n");
  };

  it("CHECK vocabularies reject garbage kind/channel", async () => {
    const base = {
      tenantId: tenantA,
      recipientUserId: userA2,
      payload: { title: "t", body: "b" },
      payloadRef: payloadRefFor(CABIN, WEEK),
      scope: scope!,
    };
    const badKind = await recordDelivery({
      ...base,
      kind: "not_a_kind" as never,
      channel: "in_app",
      dedupeKey: randomUUID(),
    }).catch((e: unknown) => e);
    expect(badKind).toBeInstanceOf(Error);
    expect(errorChain(badKind)).toContain("notification_deliveries_kind_valid");

    const badChannel = await recordDelivery({
      ...base,
      kind: "reminder",
      channel: "telepathy" as never,
      dedupeKey: randomUUID(),
    }).catch((e: unknown) => e);
    expect(badChannel).toBeInstanceOf(Error);
    expect(errorChain(badChannel)).toContain(
      "notification_deliveries_channel_valid",
    );
  });

  it("the request role cannot DELETE delivery or subscription rows (append-only)", async () => {
    await expect(
      scope!.withTenant(tenantA, (tx) =>
        tx`delete from notification_deliveries`,
      ),
    ).rejects.toThrow(/permission denied/i);
    await expect(
      scope!.withTenant(tenantA, (tx) => tx`delete from push_subscriptions`),
    ).rejects.toThrow(/permission denied/i);
  });
});

// ---------------------------------------------------------------------------
// Pure composition helpers (no DB)
// ---------------------------------------------------------------------------

describe("composeNotification / payloadRefFor", () => {
  it("every kind composes human text mentioning the week", () => {
    for (const kind of [
      "notice_started",
      "approval_requested",
      "reminder",
      "booking_confirmed",
      "booking_cancelled",
      "booking_declined",
      "booking_expired",
    ] as const) {
      const composed = composeNotification(kind, { weekStart: WEEK });
      expect(composed.title).toContain(WEEK);
      expect(composed.body.length).toBeGreaterThan(0);
    }
  });

  it("payloadRef addresses the booking week", () => {
    expect(payloadRefFor(CABIN, WEEK)).toBe(`booking:${CABIN}:${WEEK}`);
  });
});

// ---------------------------------------------------------------------------
// M5c-2: dedicated draft kinds — canonical fallbacks + explicit-copy override
// ---------------------------------------------------------------------------

describe("composeNotification — M5c-2 draft fallback pairs (pure)", () => {
  // One test per draft kind, pinning the ADJUDICATED fallback pair exactly.
  // The draft path composes its own richer copy upstream and passes it
  // explicitly (composeDraftCopy), so these arms backstop the vocabulary —
  // week-free by construction (the week slot carries a draft token, never a
  // week_start), which the not.toContain assertions pin alongside the pairs.
  it("draft_turn_open falls back to the adjudicated pair", () => {
    const composed = composeNotification("draft_turn_open", { weekStart: WEEK });
    expect(composed.title).toBe("Annual draft — your turn");
    expect(composed.body).toBe(
      "Your family line may submit week picks for this season's draft.",
    );
    expect(composed.title).not.toContain(WEEK);
    expect(composed.body).not.toContain(WEEK);
  });

  it("draft_picked falls back to the adjudicated pair", () => {
    const composed = composeNotification("draft_picked", { weekStart: WEEK });
    expect(composed.title).toBe("Annual draft — picks recorded");
    expect(composed.body).toBe(
      "Your family line's week picks were recorded for this season's draft.",
    );
    expect(composed.title).not.toContain(WEEK);
    expect(composed.body).not.toContain(WEEK);
  });

  it("draft_expired falls back to the adjudicated pair", () => {
    const composed = composeNotification("draft_expired", { weekStart: WEEK });
    expect(composed.title).toBe("Annual draft — turn expired");
    expect(composed.body).toBe(
      "Your family line's draft window lapsed; the draft moved on with fallback resolution.",
    );
    expect(composed.title).not.toContain(WEEK);
    expect(composed.body).not.toContain(WEEK);
  });

  it("draft_rejected falls back to the adjudicated pair", () => {
    const composed = composeNotification("draft_rejected", { weekStart: WEEK });
    expect(composed.title).toBe("Annual draft — submission rejected");
    expect(composed.body).toBe(
      "A week-pick submission in this season's annual draft was rejected.",
    );
    expect(composed.title).not.toContain(WEEK);
    expect(composed.body).not.toContain(WEEK);
  });
});

describe("dispatchNotification — M5c-2 explicit copy overrides the fallback", () => {
  it("a draft-kind dispatch persists the caller's title/body, not the fallback", async () => {
    // Mirrors the production draft path: explicit composed copy in, a
    // draft-token week slot (never a real week_start), inbox-only fan-out.
    const weekSlot = `draft:m5c2-override:${randomUUID()}:picked`;
    const summary = await dispatch({
      kind: "draft_picked",
      cabinId: "draft",
      weekStart: weekSlot,
      title: "Pick recorded — explicit override",
      body: "The explicit body wins over the canonical fallback pair.",
      recipientUserIds: [userA2],
    });
    expect(summary).toMatchObject({ created: 1, delivered: 1, errors: [] });

    const inbox = await listInbox({ tenantId: tenantA, userId: userA2, scope: scope! });
    const mine = inbox.filter((r) => r.kind === "draft_picked");
    expect(mine).toHaveLength(1);
    expect(mine[0]).toMatchObject({ channel: "in_app", state: "delivered" });
    expect(mine[0]!.payload.title).toBe("Pick recorded — explicit override");
    expect(mine[0]!.payload.body).toBe(
      "The explicit body wins over the canonical fallback pair.",
    );
  });
});