import { randomUUID } from "node:crypto";

import postgres, { type Sql } from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { InvalidWeekError } from "../db/allocations";
import {
  DraftNotCollectingError,
  publishDraft,
} from "../db/annualDrafts";
import { createTenantScope, drizzleScoped, type TenantScope } from "../db/client";
import { annualDrafts, notificationDeliveries } from "../db/schema";
import {
  dropScratch,
  recreateScratch,
  type Scratch,
} from "../db/testenv";
import { isoWeekOfWeekStart, seasonWeekStarts } from "../domain/weeks";

import {
  draftDedupeToken,
  draftKindFor,
  openDraftActivity,
  recordPickActivity,
  draftNotifyActivity,
  rejectionPhrase,
  type DraftNotifyInput,
} from "./annualDraft";

/**
 * M5b-2 acceptance — the annual-draft ACTIVITY module against REAL scratch
 * Postgres (the sibling suites' canonical bootstrap). What the workflow suite
 * proves with spies, this suite proves for real:
 *
 *  1. `openDraft` COMPOSES the two startDraft halves correctly: the roster
 *     load feeds the pure machine state (rotation + pending sessions), the
 *     last-season weeks are MAPPED onto the drafted season by ISO week number
 *     (the M5b-1 service header delegates that mapping to the workflow side),
 *     and the durable header opens idempotently (a second open returns the
 *     SAME row untouched);
 *  2. a published season refuses to reopen (DraftNotCollectingError);
 *  3. the receipt passthroughs keep the service's gates (non-Tuesday refused);
 *  4. `draftNotify` fans out through the M4 dispatch seam for real: one
 *     in_app delivery per recipient with the composed copy, the dedupe key
 *     makes a re-run collide on ONE row (skipped, never re-sent), and the
 *     never-fail contract holds even against a broken recipient (the error is
 *     returned, never thrown — the draft cannot be failed by notifications);
 *  5. the pure helpers (kind mapping, rejection phrasing, dedupe tokens) pin
 *     their contracts without any database.
 */

const SCRATCH_DB = "weekroost_m5b2_act_test";

const tenantA = "0a0a0a0a-0000-4000-8000-00000000000a";
const userA = "1a1a1a1a-0000-4000-8000-00000000000a"; // admin, anchors lineA
const userB = "1b1b1b1b-0000-4000-8000-00000000000b"; // member, anchors lineB
let cabinA = "";
let lineA = "";
let lineB = "";

let scratch: Scratch | undefined;
let seedConn: Sql | undefined;
let scope: TenantScope | undefined;

beforeAll(async () => {
  await new Promise((r) => setTimeout(r, 3_000)); // bootstrap settle (pattern)
  scratch = await recreateScratch(SCRATCH_DB);

  seedConn = postgres(scratch.ownerUrl, { max: 1 });
  await seedConn!`
    insert into "user" (id, name, email, email_verified) values
      (${userA}, 'ana@example.com', 'ana@example.com', true),
      (${userB}, 'beau@example.com', 'beau@example.com', true)`;
  await seedConn!`
    insert into tenants (id, name, timezone) values (${tenantA}, 'Rivera Family', 'America/Mazatlan')`;
  const cabins: { id: string }[] = await seedConn!`
    insert into cabins (tenant_id, name) values (${tenantA}, 'Pinecrest Cabin') returning id`;
  cabinA = cabins[0].id;
  const lines: { id: string }[] = await seedConn!`
    insert into households (tenant_id, name, anchor_user_id) values
      (${tenantA}, 'Rivera — Elena line', ${userA}),
      (${tenantA}, 'Okafor — Tunde line', ${userB})
    returning id`;
  lineA = lines[0].id;
  lineB = lines[1].id;
  await seedConn!`
    insert into memberships (tenant_id, user_id, role) values
      (${tenantA}, ${userA}, 'admin'),
      (${tenantA}, ${userB}, 'member')`;

  // Last-season (2027) weeks = the fallback candidate pool for a 2028 draft.
  await seedConn!`
    insert into week_reservations (tenant_id, cabin_id, household_id, consent_mode, week_start) values
      (${tenantA}, ${cabinA}, ${lineA}, 'auto', '2027-01-05'),
      (${tenantA}, ${cabinA}, ${lineB}, 'auto', '2027-01-12')`;

  process.env.DATABASE_URL = scratch.ownerUrl;
  process.env.DATABASE_APP_URL = scratch.appUrl;
  process.env.BETTER_AUTH_SECRET ??= "m5b2-act-test-secret-0123456789abcdef";
  scope = createTenantScope(scratch.appUrl);
}, 120_000);

afterAll(async () => {
  await scope?.end();
  await seedConn?.end();
  if (scratch) await dropScratch(scratch);
}, 60_000);

describe("openDraft — composition, mapping and idempotence", () => {
  it("composes roster + mapped candidates + the machine state, and opens idempotently", async () => {
    const season = 2028;
    const opened = await openDraftActivity({
      tenantId: tenantA,
      seasonYear: season,
      sessionDeadline: "2028-06-01T09:00:00.000Z",
      startedBy: userA,
    });

    expect(opened.status).toBe("collecting");
    expect(opened.cabinId).toBe(cabinA);
    expect(opened.anchors[lineA]).toBe(userA);
    expect(opened.anchors[lineB]).toBe(userB);
    expect(opened.householdNames[lineA]).toBe("Rivera — Elena line");

    // The machine state: both sessions pending, rotation derived.
    expect(opened.state.seasonYear).toBe(season);
    expect(opened.state.households).toEqual([lineA, lineB].sort());
    expect(Object.values(opened.state.sessions).every((s) => s.status === "pending")).toBe(true);

    // The candidate MAPPING: last-season weeks projected onto 2028 by ISO
    // week number (recomputed here with the same pure helpers).
    const weeks2028 = seasonWeekStarts(season);
    const mappedA = weeks2028[isoWeekOfWeekStart("2027-01-05") - 1];
    const mappedB = weeks2028[isoWeekOfWeekStart("2027-01-12") - 1];
    expect(mappedA.startsWith("2028")).toBe(true);
    expect(mappedB.startsWith("2028")).toBe(true);
    expect(opened.state.fallbackCandidates[lineA]).toEqual([mappedA]);
    expect(opened.state.fallbackCandidates[lineB]).toEqual([mappedB]);

    // IDEMPOTENCE: a second open returns the SAME row untouched (the UNIQUE
    // key makes the double-open a fetch; the opening record stands — the
    // deliberately different deadline/startedBy of the second call never
    // rewrite it, exactly the M5b-1 contract).
    const again = await openDraftActivity({
      tenantId: tenantA,
      seasonYear: season,
      sessionDeadline: "2029-06-01T09:00:00.000Z", // deliberately different
      startedBy: userB,
    });
    expect(again.draftId).toBe(opened.draftId);
    const rows = await scope!.withTenant(tenantA, (tx) =>
      drizzleScoped(tx)
        .select({
          sessionDeadline: annualDrafts.sessionDeadline,
          startedBy: annualDrafts.startedBy,
        })
        .from(annualDrafts),
    );
    expect(rows).toHaveLength(1); // exactly one draft row for the tenant
    expect(rows[0].sessionDeadline.toISOString()).toBe("2028-06-01T09:00:00.000Z");
    expect(rows[0].startedBy).toBe(userA);
  });

  it("refuses to reopen an ALREADY PUBLISHED season", async () => {
    const season = 2029;
    const opened = await openDraftActivity({
      tenantId: tenantA,
      seasonYear: season,
      sessionDeadline: "2029-06-01T09:00:00.000Z",
      startedBy: userA,
    });
    // Land a minimal plan so publishDraft can close the row.
    const pickWeek = seasonWeekStarts(season)[0];
    await recordPickActivity({
      tenantId: tenantA,
      draftId: opened.draftId,
      householdId: lineA,
      weekStarts: [pickWeek],
      submittedAt: "2029-06-02T10:00:00.000Z",
    });
    await publishDraft({ tenantId: tenantA, draftId: opened.draftId, scope });

    await expect(
      openDraftActivity({
        tenantId: tenantA,
        seasonYear: season,
        sessionDeadline: "2030-06-01T09:00:00.000Z",
        startedBy: userA,
      }),
    ).rejects.toThrow(DraftNotCollectingError);
  });
});

describe("receipt passthroughs — the service's gates ride along", () => {
  it("a non-Tuesday week is refused before anything is written", async () => {
    const opened = await openDraftActivity({
      tenantId: tenantA,
      seasonYear: 2030,
      sessionDeadline: "2030-06-01T09:00:00.000Z",
      startedBy: userA,
    });
    await expect(
      recordPickActivity({
        tenantId: tenantA,
        draftId: opened.draftId,
        householdId: lineA,
        weekStarts: ["2030-01-02"], // Wednesday-ish probe: not a Tuesday
        submittedAt: "2030-06-02T10:00:00.000Z",
      }),
    ).rejects.toThrow(InvalidWeekError);
  });
});

describe("draftNotify — the M4 dispatch seam, for real", () => {
  const notifyInput = (over: Partial<DraftNotifyInput> = {}): DraftNotifyInput => ({
    tenantId: tenantA,
    draftId: randomUUID(),
    cabinId: cabinA,
    seasonYear: 2028,
    householdId: lineA,
    householdName: "Rivera — Elena line",
    phase: "turn_open",
    weekStarts: [],
    at: "2028-06-01T09:00:00.000Z",
    deadline: "2028-06-08T09:00:00.000Z",
    recipientUserIds: [userA],
    actorUserId: null,
    ...over,
  });

  it("creates ONE in_app delivery for the recipient with the composed copy", async () => {
    const input = notifyInput({ phase: "picked", weekStarts: ["2028-01-04"] });
    const result = await draftNotifyActivity(input);

    expect(result.kind).toBe("draft_picked");
    expect(result.delivered).toBe(true);
    expect(result.summary.created).toBe(1);
    expect(result.summary.delivered).toBe(1);
    expect(result.error).toBeUndefined();

    const rows = await scope!.withTenant(tenantA, (tx) =>
      drizzleScoped(tx)
        .select({
          userId: notificationDeliveries.userId,
          kind: notificationDeliveries.kind,
          payload: notificationDeliveries.payload,
          payloadRef: notificationDeliveries.payloadRef,
          dedupeKey: notificationDeliveries.dedupeKey,
        })
        .from(notificationDeliveries),
    );
    const mine = rows.filter((r) => r.dedupeKey.startsWith(`draft:${input.draftId}:`));
    expect(mine).toHaveLength(1);
    expect(mine[0].userId).toBe(userA);
    expect(mine[0].kind).toBe("draft_picked");
    expect(
      String((mine[0].payload as { title?: unknown } | null)?.title),
    ).toContain("Pick recorded");
    // The week slot carries the DRAFT token — never a real week_start, so
    // week-resolving consumers drop it fail-closed (the approval panel).
    expect(mine[0].payloadRef).toBe(`booking:${cabinA}:${draftDedupeToken(input.draftId, lineA, "picked")}`);
  });

  it("a re-run collides on the SAME row — skipped, never re-sent (PLAN §9)", async () => {
    const input = notifyInput({ phase: "expired", weekStarts: ["2028-01-11"] });
    const first = await draftNotifyActivity(input);
    expect(first.summary.created).toBe(1);

    const second = await draftNotifyActivity(input);
    expect(second.summary.skipped).toBe(1); // the dedupe row owns it
    expect(second.summary.created).toBe(0);
    expect(second.delivered).toBe(true); // "already notified", counted honestly
  });

  it("the NEVER-FAIL contract holds against a broken recipient", async () => {
    // A nonexistent recipient trips recordDelivery's FK — dispatch collects it
    // per-recipient (or the activity's outer catch does): either way the call
    // RESOLVES with an honest summary, never throws at the workflow.
    const result = await draftNotifyActivity(
      notifyInput({ recipientUserIds: [randomUUID()] }), // no such user
    );
    expect(result.delivered).toBe(false);
    const collected =
      result.error !== undefined || result.summary.errors.length > 0;
    expect(collected, "the failure must be visible somewhere in the result").toBe(true);
  });

  it("pins the pure helpers: kind mapping, rejection phrasing, dedupe tokens", () => {
    // M5c-2: each phase carries its OWN dedicated draft kind (identity by
    // design — no more riding booking kinds via an interim mapping).
    expect(draftKindFor("turn_open")).toBe("draft_turn_open");
    expect(draftKindFor("picked")).toBe("draft_picked");
    expect(draftKindFor("expired")).toBe("draft_expired");
    expect(draftKindFor("rejected")).toBe("draft_rejected");

    expect(rejectionPhrase("not_your_turn")).toMatch(/not your family line's turn/i);
    expect(rejectionPhrase("week_claimed")).toMatch(/already claimed/i);

    // One fact per (draft, household, kind): the token is deterministic and
    // household/draft-scoped; rejections add their instant so distinct
    // rejections stay distinct while duplicates still collide.
    const t1 = draftDedupeToken("d1", "h1", "turn_open");
    expect(t1).toBe(draftDedupeToken("d1", "h1", "turn_open"));
    expect(draftDedupeToken("d1", "h2", "turn_open")).not.toBe(t1);
    expect(draftDedupeToken("d1", "h1", "picked")).not.toBe(t1);
    const r1 = draftDedupeToken("d1", "h1", "rejected", "2028-06-01T09:00:00.000Z");
    const r2 = draftDedupeToken("d1", "h1", "rejected", "2028-06-01T09:00:00.000Z");
    expect(r1).toBe(r2); // identical duplicate → same row
    expect(
      draftDedupeToken("d1", "h1", "rejected", "2028-06-02T09:00:00.000Z"),
    ).not.toBe(r1); // a distinct rejection → its own row
  });
});