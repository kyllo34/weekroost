import { randomUUID } from "node:crypto";

import { and, eq, inArray } from "drizzle-orm";
import postgres, { type Sql } from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  DuplicatePickError,
  DraftNotFoundError,
  DraftNotCollectingError,
  InvalidDraftStateError,
  loadRoster,
  NoCabinError,
  publishDraft,
  recordFallbacks,
  recordPick,
  startDraft,
  type PublishPlanEntry,
} from "./annualDrafts";
import {
  AllocationConflictError,
  CrossTenantRefError,
  InvalidWeekError,
  allocateWeeks,
} from "./allocations";
import { createTenantScope, drizzleScoped, type TenantScope } from "./client";
import { weekReservations } from "./schema";
import { dropScratch, recreateScratch, type Scratch } from "./testenv";

/**
 * M5b-1 acceptance: the annual-draft data plane, against a REAL Postgres on
 * the scratch-DB pattern of allocations.test.ts — same canonical bootstrap
 * (compose/init/001-roles.sql), same owner-role seeding, same disposable
 * fixture data (PLAN §11: fictional names only). Migration 0003 lands here
 * through `recreateScratch`, proving the generated DDL + the hand-written RLS
 * appendix apply cleanly from zero.
 *
 * Proves (brief Phase 2):
 *  1. startDraft is idempotent — a double open RETURNS the existing row
 *     (opening record intact), distinct seasons stay distinct;
 *  2. recordPick/recordFallbacks write `picked`/`fallback` receipts behind the
 *     collecting gate, with the Tuesday guard, the duplicate guards, and the
 *     cross-tenant belts (RLS invisibility) + FK rejections;
 *  3. publish allocates EXACTLY the recorded plan through allocateWeeks,
 *     closes the draft atomically, and replays as a clean no-op;
 *  4. a third party claiming a plan week between resolution and publish fails
 *     the WHOLE publish (typed error) and leaves the draft `collecting` with
 *     no partial allocation; corrupt receipts refuse to publish;
 *  5. concurrent double-publish converges on exactly-one landing;
 *  6. loadRoster returns households + last-season weeks (ISO-year filtered,
 *     boundary-safe) + the cabin, canonically ordered;
 *  7. RLS itself (predicate-free scans) hides foreign drafts/picks, the request
 *     role cannot DELETE pick receipts, and the Tuesday CHECK lives in the DB.
 *
 * Scenario isolation: every publish/claim scenario opens its OWN draft season
 * (UNIQUE (tenant, season) allows one draft per season), and every scenario's
 * weeks are disjoint, so shared cabinA state never perturbs a later block.
 *
 * Requires `npm run services:up`; disposable dev credentials.
 */

const SCRATCH_DB = "weekroost_m5b_test";

// Canonical Tuesday-start weeks (PLAN §3; every literal below verified as a
// Tuesday, incl. the leap-day 2028-02-29). Draft weeks live in season 2028;
// roster fixtures use the PRIOR season (2026) plus boundary probes.
const P1 = "2028-01-04"; // happy-path picks (household A1)
const P2 = "2028-01-11";
const P3 = "2028-01-18"; // happy-path picks (household A2)
const P4 = "2028-01-25";
const C1 = "2028-02-01"; // third-party-claim scenario
const C2 = "2028-02-08";
const M1 = "2028-02-15"; // mixed-source corruption scenario
const M2 = "2028-02-22";
const X1 = "2028-02-29"; // plan-collision scenario (leap-day Tuesday; claimed by BOTH households)
const F1 = "2028-03-07"; // foreign-cabin scenario
const R1 = "2028-03-14"; // concurrent double-publish
const RK1 = "2028-04-04"; // recordPick happy + duplicate scenarios
const WEDNESDAY = "2028-01-05"; // NOT a Tuesday (guard probe)
const OVERFLOWING = "2028-02-30"; // well-formed shape, invalid date

// Prior-season (2026) roster fixtures. 2025-12-30 belongs to ISO season 2026
// (its Thursday is 2026-01-01) — the calendar-year/season-year trap.
const PREV1 = "2025-12-30";
const PREV2 = "2026-01-06";
const PREV3 = "2026-01-13";
const EXCL_NEXT_SEASON = "2027-01-05"; // ISO season 2027 — must NOT appear in a
                                        // roster whose previous season is 2026.

const T_OPEN = "2028-06-01T09:00:00.000Z";
const T_SUBMIT = "2028-06-02T10:00:00.000Z";
const T_EXPIRE = "2028-06-02T11:00:00.000Z";

let scratch: Scratch | undefined;
let seed: Sql | undefined;
let scope: TenantScope | undefined;

// Fixed ids keep the assertions readable (same fixture convention as
// allocations.test.ts / tenant.test.ts).
const tenantA = "0a0a0a0a-0000-4000-8000-00000000000a";
const tenantB = "0b0b0b0b-0000-4000-8000-00000000000b";
// A tenant with households but NO cabin (publish must refuse with NoCabinError).
const tenantN = "0c0c0c0c-0000-4000-8000-00000000000c";
const userA = "1a1a1a1a-0000-4000-8000-00000000000a";
const userB = "1b1b1b1b-0000-4000-8000-00000000000b";
let cabinA = "";
let cabinB = "";
let householdA1 = "";
let householdA2 = "";
let householdB1 = "";
let householdN1 = "";

/**
 * recreateScratch() with the cluster-bootstrap-race defenses documented in
 * allocations.test.ts (settle delay + bounded retries against the shared
 * ALTER ROLE / GRANT CONNECT tuples the parallel suites re-apply).
 */
const BOOTSTRAP_SETTLE_MS = 1_500;
const BOOTSTRAP_ATTEMPTS = 8;

async function recreateScratchSerialized(db: string): Promise<Scratch> {
  await new Promise((r) => setTimeout(r, BOOTSTRAP_SETTLE_MS));
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await recreateScratch(db);
    } catch (e) {
      const message = String((e as Error)?.message ?? e);
      if (attempt >= BOOTSTRAP_ATTEMPTS || !/concurrently updated/.test(message)) {
        throw e;
      }
      await new Promise((r) => setTimeout(r, 250 * attempt));
    }
  }
}

beforeAll(async () => {
  scratch = await recreateScratchSerialized(SCRATCH_DB);

  // Seed tenants + users + cabins + lineages as the OWNER role (the
  // provisioning path; tenantN deliberately gets NO cabin).
  seed = postgres(scratch.ownerUrl, { max: 1 });
  await seed`
    insert into "user" (id, name, email, email_verified) values
      (${userA}, 'ana@example.com', 'ana@example.com', true),
      (${userB}, 'beau@example.com', 'beau@example.com', true)`;
  await seed`
    insert into tenants (id, name, timezone) values
      (${tenantA}, 'Rivera Family', 'America/Mazatlan'),
      (${tenantB}, 'Okafor Family', 'America/Mazatlan'),
      (${tenantN}, 'Novak Family', 'America/Mazatlan')`;
  const cabins: { id: string; tenant_id: string }[] = await seed`
    insert into cabins (tenant_id, name) values
      (${tenantA}, 'Pinecrest Cabin'),
      (${tenantB}, 'Birchwood Cabin')
    returning id, tenant_id`;
  cabinA = cabins.find((c) => c.tenant_id === tenantA)!.id;
  cabinB = cabins.find((c) => c.tenant_id === tenantB)!.id;
  const lineages: { id: string; tenant_id: string; name: string }[] = await seed`
    insert into households (tenant_id, name, anchor_user_id) values
      (${tenantA}, 'Rivera — Elena line', ${userA}),
      (${tenantA}, 'Rivera — Marcus line', null),
      (${tenantB}, 'Okafor — Tunde line', ${userB}),
      (${tenantN}, 'Novak — Iris line', null)
    returning id, tenant_id, name`;
  const aLineages = lineages.filter((h) => h.tenant_id === tenantA);
  householdA1 = aLineages.find((h) => h.name === "Rivera — Elena line")!.id;
  householdA2 = aLineages.find((h) => h.name === "Rivera — Marcus line")!.id;
  householdB1 = lineages.find((h) => h.tenant_id === tenantB)!.id;
  householdN1 = lineages.find((h) => h.tenant_id === tenantN)!.id;

  scope = createTenantScope(scratch.appUrl);
}, 90_000);

afterAll(async () => {
  await scope?.end();
  await seed?.end();
  if (scratch) await dropScratch(scratch);
}, 30_000);

/* ─── Shared helpers ───────────────────────────────────────────────────────── */

/** Pick receipts for a draft, oldest-week-first (raw SQL under A's scope;
 *  week_start cast to text — the raw driver parser hands back Date objects,
 *  while the typed queries hand back canonical strings). */
async function pickReceipts(draftId: string): Promise<
  { household_id: string; week_start: string; source: string }[]
> {
  return scope!.withTenant(tenantA, (tx) =>
    tx`
      select household_id, week_start::text as week_start, source
      from annual_draft_picks
      where draft_id = ${draftId}
      order by week_start, household_id`,
  );
}

/** Reservation rows for the given weeks on cabinA (typed, tenant-scoped). */
async function cabinAReservations(
  weeks: string[],
): Promise<{ weekStart: string; householdId: string | null; consentMode: string }[]> {
  if (weeks.length === 0) return [];
  return scope!.withTenant(tenantA, (tx) =>
    drizzleScoped(tx)
      .select({
        weekStart: weekReservations.weekStart,
        householdId: weekReservations.householdId,
        consentMode: weekReservations.consentMode,
      })
      .from(weekReservations)
      .where(
        and(
          eq(weekReservations.tenantId, tenantA),
          eq(weekReservations.cabinId, cabinA),
          inArray(weekReservations.weekStart, weeks),
        ),
      )
      .then((rows) => rows.map((r) => ({ ...r }))),
  );
}

/** Normalize a publish plan for comparison: household-sorted, weeks sorted. */
function normalizePlan(plan: PublishPlanEntry[]) {
  return [...plan]
    .sort((a, b) => a.householdId.localeCompare(b.householdId))
    .map((entry) => ({
      householdId: entry.householdId,
      weekStarts: [...entry.weekStarts].sort(),
      source: entry.source,
    }));
}

/* ─── startDraft: idempotent open ──────────────────────────────────────────── */

describe("startDraft — idempotent open (UNIQUE tenant+season)", () => {
  let draft2029: Awaited<ReturnType<typeof startDraft>>;

  it("opens a collecting draft with the opening record", async () => {
    draft2029 = await startDraft({
      tenantId: tenantA,
      seasonYear: 2029,
      sessionDeadline: T_OPEN,
      startedBy: userA,
      scope: scope!,
    });
    expect(draft2029.id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
    );
    expect(draft2029.status).toBe("collecting");
    expect(draft2029.seasonYear).toBe(2029);
    expect(draft2029.sessionDeadline).toBe(T_OPEN);
    expect(draft2029.startedBy).toBe(userA);
    expect(draft2029.closedAt).toBeNull();
  });

  it("a DOUBLE OPEN returns the existing row — not an error, not rewritten", async () => {
    const again = await startDraft({
      tenantId: tenantA,
      seasonYear: 2029,
      sessionDeadline: "2030-01-01T00:00:00.000Z", // a different stamp...
      startedBy: null, // ...and a different starter
      scope: scope!,
    });
    expect(again.id).toBe(draft2029.id);
    // The OPENING record stands: neither the deadline nor the starter changed.
    expect(again.sessionDeadline).toBe(T_OPEN);
    expect(again.startedBy).toBe(userA);
    expect(again.status).toBe("collecting");
  });

  it("keeps distinct seasons distinct", async () => {
    const other = await startDraft({
      tenantId: tenantA,
      seasonYear: 2030,
      sessionDeadline: T_OPEN,
      scope: scope!,
    });
    expect(other.id).not.toBe(draft2029.id);
    expect(other.seasonYear).toBe(2030);
  });

  it("scopes per tenant: B's 2029 draft is a different row", async () => {
    const bDraft = await startDraft({
      tenantId: tenantB,
      seasonYear: 2029,
      sessionDeadline: T_OPEN,
      startedBy: userB,
      scope: scope!,
    });
    expect(bDraft.id).not.toBe(draft2029.id);
    expect(bDraft.tenantId).toBe(tenantB);
  });

  it("rejects non-positive / non-integer seasons and malformed deadlines", async () => {
    for (const bad of [0, -3, 2028.5, Number.NaN]) {
      await expect(
        startDraft({
          tenantId: tenantA,
          seasonYear: bad,
          sessionDeadline: T_OPEN,
          scope: scope!,
        }),
      ).rejects.toThrow(/positive integer/);
    }
    await expect(
      startDraft({
        tenantId: tenantA,
        seasonYear: 2031,
        sessionDeadline: "not-a-date",
        scope: scope!,
      }),
    ).rejects.toThrow(/ISO 8601/);
  });
});

/* ─── recordPick: receipts behind the collecting gate ──────────────────────── */

describe("recordPick — picked receipts", () => {
  let draft: Awaited<ReturnType<typeof startDraft>>;

  beforeAll(async () => {
    draft = await startDraft({
      tenantId: tenantA,
      seasonYear: 2032,
      sessionDeadline: T_OPEN,
      scope: scope!,
    });
  });

  it("inserts the household's rows with source 'picked' and the stamped instant", async () => {
    await recordPick({
      tenantId: tenantA,
      draftId: draft.id,
      householdId: householdA1,
      weekStarts: [RK1, "2028-04-11"],
      submittedAt: T_SUBMIT,
      scope: scope!,
    });
    const receipts = await pickReceipts(draft.id);
    expect(receipts).toEqual([
      // Ordered by week_start: 2028-04-04 (RK1) precedes 2028-04-11.
      { household_id: householdA1, week_start: RK1, source: "picked" },
      { household_id: householdA1, week_start: "2028-04-11", source: "picked" },
    ]);
  });

  it("an EMPTY week list records nothing and succeeds", async () => {
    await recordPick({
      tenantId: tenantA,
      draftId: draft.id,
      householdId: householdA2,
      weekStarts: [],
      submittedAt: T_SUBMIT,
      scope: scope!,
    });
    const receipts = await pickReceipts(draft.id);
    expect(receipts.every((r) => r.household_id !== householdA2)).toBe(true);
  });

  it("rejects non-Tuesday weeks BEFORE writing anything", async () => {
    const err = await recordPick({
      tenantId: tenantA,
      draftId: draft.id,
      householdId: householdA1,
      weekStarts: [RK1, WEDNESDAY, OVERFLOWING, "garbage"],
      submittedAt: T_SUBMIT,
      scope: scope!,
    }).catch((e) => e);
    expect(err).toBeInstanceOf(InvalidWeekError);
    expect((err as InvalidWeekError).weekStarts).toEqual([
      WEDNESDAY,
      OVERFLOWING,
      "garbage",
    ]);
    // Nothing new wrote (the two valid rows from the first test stand).
    const receipts = await pickReceipts(draft.id);
    expect(receipts).toHaveLength(2);
  });

  it("rejects a week listed twice in one call (self-clash)", async () => {
    const err = await recordPick({
      tenantId: tenantA,
      draftId: draft.id,
      householdId: householdA2,
      weekStarts: ["2028-05-02", "2028-05-02"],
      submittedAt: T_SUBMIT,
      scope: scope!,
    }).catch((e) => e);
    expect(err).toBeInstanceOf(DuplicatePickError);
    expect((err as DuplicatePickError).weekStarts).toEqual(["2028-05-02"]);
    const receipts = await pickReceipts(draft.id);
    expect(receipts).toHaveLength(2); // nothing inserted
  });

  it("re-recording an already-recorded week collides on the UNIQUE key", async () => {
    const err = await recordPick({
      tenantId: tenantA,
      draftId: draft.id,
      householdId: householdA1,
      weekStarts: [RK1], // RK1 stands from the first test
      submittedAt: T_SUBMIT,
      scope: scope!,
    }).catch((e) => e);
    expect(err).toBeInstanceOf(DuplicatePickError);
    // The exact clashing week, named by the constraint-path re-query.
    expect((err as DuplicatePickError).weekStarts).toEqual([RK1]);
  });

  it("refuses when the draft is missing or foreign (RLS belt)", async () => {
    await expect(
      recordPick({
        tenantId: tenantA,
        draftId: randomUUID(),
        householdId: householdA1,
        weekStarts: [RK1],
        submittedAt: T_SUBMIT,
        scope: scope!,
      }),
    ).rejects.toBeInstanceOf(DraftNotFoundError);

    // B's draft is invisible under A's scope → the same fail-closed verdict.
    const bDraft = await startDraft({
      tenantId: tenantB,
      seasonYear: 2032,
      sessionDeadline: T_OPEN,
      scope: scope!,
    });
    await expect(
      recordPick({
        tenantId: tenantA,
        draftId: bDraft.id,
        householdId: householdA1,
        weekStarts: [RK1],
        submittedAt: T_SUBMIT,
        scope: scope!,
      }),
    ).rejects.toBeInstanceOf(DraftNotFoundError);
  });

  it("rejects another tenant's household at the composite FK (belt)", async () => {
    const err = await recordPick({
      tenantId: tenantA,
      draftId: draft.id,
      householdId: householdB1,
      weekStarts: ["2028-05-09"],
      submittedAt: T_SUBMIT,
      scope: scope!,
    }).catch((e) => e);
    expect(err).toBeInstanceOf(CrossTenantRefError);
    // And an unknown household id hits the same FK.
    await expect(
      recordPick({
        tenantId: tenantA,
        draftId: draft.id,
        householdId: randomUUID(),
        weekStarts: ["2028-05-16"],
        submittedAt: T_SUBMIT,
        scope: scope!,
      }),
    ).rejects.toBeInstanceOf(CrossTenantRefError);
    const receipts = await pickReceipts(draft.id);
    expect(receipts).toHaveLength(2); // nothing inserted
  });
});

/* ─── recordFallbacks: bulk fallback receipts ──────────────────────────────── */

describe("recordFallbacks — fallback receipts", () => {
  let draft: Awaited<ReturnType<typeof startDraft>>;

  beforeAll(async () => {
    draft = await startDraft({
      tenantId: tenantA,
      seasonYear: 2033,
      sessionDeadline: T_OPEN,
      scope: scope!,
    });
  });

  it("bulk-inserts expired sessions' weeks with source 'fallback'", async () => {
    await recordFallbacks({
      tenantId: tenantA,
      draftId: draft.id,
      fallbacks: [
        { householdId: householdA1, weekStarts: ["2028-06-06", "2028-06-13"] },
        { householdId: householdA2, weekStarts: ["2028-06-20"] },
      ],
      submittedAt: T_EXPIRE,
      scope: scope!,
    });
    const receipts = await pickReceipts(draft.id);
    expect(receipts).toEqual([
      { household_id: householdA1, week_start: "2028-06-06", source: "fallback" },
      { household_id: householdA1, week_start: "2028-06-13", source: "fallback" },
      { household_id: householdA2, week_start: "2028-06-20", source: "fallback" },
    ]);
  });

  it("refuses a household listed twice in one batch", async () => {
    const err = await recordFallbacks({
      tenantId: tenantA,
      draftId: draft.id,
      fallbacks: [
        { householdId: householdA1, weekStarts: ["2028-06-27"] },
        { householdId: householdA1, weekStarts: ["2028-07-04"] },
      ],
      submittedAt: T_EXPIRE,
      scope: scope!,
    }).catch((e) => e);
    expect(err).toBeInstanceOf(InvalidDraftStateError);
    const receipts = await pickReceipts(draft.id);
    expect(receipts).toHaveLength(3); // nothing inserted
  });

  it("collects every invalid week across entries into one rejection", async () => {
    const err = await recordFallbacks({
      tenantId: tenantA,
      draftId: draft.id,
      fallbacks: [
        { householdId: householdA1, weekStarts: [WEDNESDAY] },
        { householdId: householdA2, weekStarts: [OVERFLOWING] },
      ],
      submittedAt: T_EXPIRE,
      scope: scope!,
    }).catch((e) => e);
    expect(err).toBeInstanceOf(InvalidWeekError);
    expect((err as InvalidWeekError).weekStarts).toEqual([WEDNESDAY, OVERFLOWING]);
  });

  it("applies the same collecting gate + cross-tenant FK as recordPick", async () => {
    await expect(
      recordFallbacks({
        tenantId: tenantA,
        draftId: randomUUID(),
        fallbacks: [{ householdId: householdA1, weekStarts: ["2028-07-11"] }],
        submittedAt: T_EXPIRE,
        scope: scope!,
      }),
    ).rejects.toBeInstanceOf(DraftNotFoundError);
    await expect(
      recordFallbacks({
        tenantId: tenantA,
        draftId: draft.id,
        fallbacks: [{ householdId: householdB1, weekStarts: ["2028-07-11"] }],
        submittedAt: T_EXPIRE,
        scope: scope!,
      }),
    ).rejects.toBeInstanceOf(CrossTenantRefError);
  });
});

/* ─── publishDraft: happy path, replay, post-close gate ────────────────────── */

describe("publishDraft — happy path + replay + closed gate", () => {
  let draft: Awaited<ReturnType<typeof startDraft>>;
  let published: Awaited<ReturnType<typeof publishDraft>>;

  beforeAll(async () => {
    draft = await startDraft({
      tenantId: tenantA,
      seasonYear: 2034,
      sessionDeadline: T_OPEN,
      startedBy: userA,
      scope: scope!,
    });
    await recordPick({
      tenantId: tenantA,
      draftId: draft.id,
      householdId: householdA1,
      weekStarts: [P2, P1], // deliberately unordered input
      submittedAt: T_SUBMIT,
      scope: scope!,
    });
    await recordPick({
      tenantId: tenantA,
      draftId: draft.id,
      householdId: householdA2,
      weekStarts: [P3, P4],
      submittedAt: T_SUBMIT,
      scope: scope!,
    });
    published = await publishDraft({
      tenantId: tenantA,
      draftId: draft.id,
      cabinId: cabinA,
      consentMode: "approval",
      scope: scope!,
    });
  });

  it("allocates EXACTLY the plan and reports it", async () => {
    expect(published.outcome).toBe("published");
    expect(published.draftId).toBe(draft.id);
    expect(published.allocatedWeekCount).toBe(4);
    // The fixture ids are random per scratch run, so the expectation must be
    // normalized the SAME way as the actual: household-sorted.
    const expectedPlan = [
      { householdId: householdA1, weekStarts: [P1, P2], source: "picked" },
      { householdId: householdA2, weekStarts: [P3, P4], source: "picked" },
    ].sort((a, b) => a.householdId.localeCompare(b.householdId));
    expect(normalizePlan(published.plan)).toEqual(expectedPlan);
  });

  it("the reservations carry the plan's households + the requested consent mode", async () => {
    const rows = await cabinAReservations([P1, P2, P3, P4]);
    expect(rows).toHaveLength(4);
    const byWeek = new Map(rows.map((r) => [r.weekStart, r]));
    expect(byWeek.get(P1)?.householdId).toBe(householdA1);
    expect(byWeek.get(P2)?.householdId).toBe(householdA1);
    expect(byWeek.get(P3)?.householdId).toBe(householdA2);
    expect(byWeek.get(P4)?.householdId).toBe(householdA2);
    for (const row of rows) expect(row.consentMode).toBe("approval");
  });

  it("flips the draft to closed with closed_at (read back via the idempotent open)", async () => {
    const reopened = await startDraft({
      tenantId: tenantA,
      seasonYear: 2034,
      sessionDeadline: T_OPEN,
      startedBy: userA,
      scope: scope!,
    });
    expect(reopened.id).toBe(draft.id);
    expect(reopened.status).toBe("closed");
    expect(reopened.closedAt).not.toBeNull();
    expect(Number.isNaN(Date.parse(reopened.closedAt!))).toBe(false);
  });

  it("a REPLAY is a clean no-op: already_published, nothing re-allocated", async () => {
    const replay = await publishDraft({
      tenantId: tenantA,
      draftId: draft.id,
      cabinId: cabinA,
      scope: scope!,
    });
    expect(replay.outcome).toBe("already_published");
    expect(replay.allocatedWeekCount).toBe(0);
    expect(normalizePlan(replay.plan)).toEqual(normalizePlan(published.plan));
    // Row count stable — the replay wrote nothing.
    const rows = await cabinAReservations([P1, P2, P3, P4]);
    expect(rows).toHaveLength(4);
  });

  it("picks AFTER close are rejected (DraftNotCollectingError)", async () => {
    await expect(
      recordPick({
        tenantId: tenantA,
        draftId: draft.id,
        householdId: householdA1,
        weekStarts: ["2028-08-01"],
        submittedAt: T_SUBMIT,
        scope: scope!,
      }),
    ).rejects.toBeInstanceOf(DraftNotCollectingError);
    await expect(
      recordFallbacks({
        tenantId: tenantA,
        draftId: draft.id,
        fallbacks: [{ householdId: householdA1, weekStarts: ["2028-08-01"] }],
        submittedAt: T_EXPIRE,
        scope: scope!,
      }),
    ).rejects.toBeInstanceOf(DraftNotCollectingError);
  });
});

/* ─── publishDraft: failure paths (all-or-nothing) ─────────────────────────── */

describe("publishDraft — a third party claimed a plan week", () => {
  it("fails the whole publish, leaves the draft collecting, allocates nothing", async () => {
    const draft = await startDraft({
      tenantId: tenantA,
      seasonYear: 2035,
      sessionDeadline: T_OPEN,
      scope: scope!,
    });
    await recordPick({
      tenantId: tenantA,
      draftId: draft.id,
      householdId: householdA1,
      weekStarts: [C1, C2],
      submittedAt: T_SUBMIT,
      scope: scope!,
    });
    // BETWEEN resolution and publish, someone else claims C2.
    await allocateWeeks({
      tenantId: tenantA,
      cabinId: cabinA,
      householdId: householdA2,
      weekStarts: [C2],
      scope: scope!,
    });

    const err = await publishDraft({
      tenantId: tenantA,
      draftId: draft.id,
      cabinId: cabinA,
      scope: scope!,
    }).catch((e) => e);
    expect(err).toBeInstanceOf(AllocationConflictError);
    // Exactly the clashing week is named.
    expect((err as AllocationConflictError).weekStarts).toEqual([C2]);

    // All-or-nothing: the non-clashing C1 was NOT allocated either.
    const rows = await cabinAReservations([C1]);
    expect(rows).toHaveLength(0);
    // The draft STAYS collecting; the receipts stand untouched.
    const reopened = await startDraft({
      tenantId: tenantA,
      seasonYear: 2035,
      sessionDeadline: T_OPEN,
      scope: scope!,
    });
    expect(reopened.status).toBe("collecting");
    expect(reopened.closedAt).toBeNull();
    const receipts = await pickReceipts(draft.id);
    expect(receipts).toHaveLength(2);
  });
});

describe("publishDraft — corrupt receipts refuse to publish", () => {
  it("one household carrying BOTH sources → InvalidDraftStateError, stays collecting", async () => {
    const draft = await startDraft({
      tenantId: tenantA,
      seasonYear: 2036,
      sessionDeadline: T_OPEN,
      scope: scope!,
    });
    await recordPick({
      tenantId: tenantA,
      draftId: draft.id,
      householdId: householdA1,
      weekStarts: [M1],
      submittedAt: T_SUBMIT,
      scope: scope!,
    });
    // The machine would never produce this mix; the receipts CAN be fed it
    // directly, and publish must refuse rather than guess.
    await recordFallbacks({
      tenantId: tenantA,
      draftId: draft.id,
      fallbacks: [{ householdId: householdA1, weekStarts: [M2] }],
      submittedAt: T_EXPIRE,
      scope: scope!,
    });

    const err = await publishDraft({
      tenantId: tenantA,
      draftId: draft.id,
      cabinId: cabinA,
      scope: scope!,
    }).catch((e) => e);
    expect(err).toBeInstanceOf(InvalidDraftStateError);
    const reopened = await startDraft({
      tenantId: tenantA,
      seasonYear: 2036,
      sessionDeadline: T_OPEN,
      scope: scope!,
    });
    expect(reopened.status).toBe("collecting");
    const rows = await cabinAReservations([M1, M2]);
    expect(rows).toHaveLength(0);
  });
});

describe("publishDraft — a week planned twice across households", () => {
  it("pre-check reports the clash before any write; stays collecting", async () => {
    const draft = await startDraft({
      tenantId: tenantA,
      seasonYear: 2037,
      sessionDeadline: T_OPEN,
      scope: scope!,
    });
    await recordPick({
      tenantId: tenantA,
      draftId: draft.id,
      householdId: householdA1,
      weekStarts: [X1],
      submittedAt: T_SUBMIT,
      scope: scope!,
    });
    await recordPick({
      tenantId: tenantA,
      draftId: draft.id,
      householdId: householdA2,
      weekStarts: [X1], // same week, other household (DB lets receipts stand)
      submittedAt: T_SUBMIT,
      scope: scope!,
    });

    const err = await publishDraft({
      tenantId: tenantA,
      draftId: draft.id,
      cabinId: cabinA,
      scope: scope!,
    }).catch((e) => e);
    expect(err).toBeInstanceOf(AllocationConflictError);
    expect((err as AllocationConflictError).weekStarts).toEqual([X1]);
    const rows = await cabinAReservations([X1]);
    expect(rows).toHaveLength(0);
    const reopened = await startDraft({
      tenantId: tenantA,
      seasonYear: 2037,
      sessionDeadline: T_OPEN,
      scope: scope!,
    });
    expect(reopened.status).toBe("collecting");
  });
});

describe("publishDraft — cabin resolution failures", () => {
  it("a tenant with no cabin → NoCabinError (nothing allocated)", async () => {
    const draft = await startDraft({
      tenantId: tenantN,
      seasonYear: 2038,
      sessionDeadline: T_OPEN,
      scope: scope!,
    });
    await recordPick({
      tenantId: tenantN,
      draftId: draft.id,
      householdId: householdN1,
      weekStarts: ["2028-09-05"],
      submittedAt: T_SUBMIT,
      scope: scope!,
    });
    await expect(
      publishDraft({
        tenantId: tenantN,
        draftId: draft.id,
        scope: scope!,
      }),
    ).rejects.toBeInstanceOf(NoCabinError);
    // Still collecting.
    const reopened = await startDraft({
      tenantId: tenantN,
      seasonYear: 2038,
      sessionDeadline: T_OPEN,
      scope: scope!,
    });
    expect(reopened.status).toBe("collecting");
  });

  it("another tenant's cabin → CrossTenantRefError at the composite FK", async () => {
    const draft = await startDraft({
      tenantId: tenantA,
      seasonYear: 2039,
      sessionDeadline: T_OPEN,
      scope: scope!,
    });
    await recordPick({
      tenantId: tenantA,
      draftId: draft.id,
      householdId: householdA1,
      weekStarts: [F1],
      submittedAt: T_SUBMIT,
      scope: scope!,
    });
    await expect(
      publishDraft({
        tenantId: tenantA,
        draftId: draft.id,
        cabinId: cabinB, // B's cabin: RLS-invisible rows, FK-rejected insert
        scope: scope!,
      }),
    ).rejects.toBeInstanceOf(CrossTenantRefError);
    const reopened = await startDraft({
      tenantId: tenantA,
      seasonYear: 2039,
      sessionDeadline: T_OPEN,
      scope: scope!,
    });
    expect(reopened.status).toBe("collecting");
    // Nothing landed on B's cabin either.
    const bRows = await scope!.withTenant(tenantB, (tx) =>
      tx`select id from week_reservations where week_start = ${F1}`,
    );
    expect(bRows).toHaveLength(0);
  });
});

describe("publishDraft — concurrent double-publish converges", () => {
  it("exactly one landing; the loser is typed or a clean replay; rows = plan once", async () => {
    const draft = await startDraft({
      tenantId: tenantA,
      seasonYear: 2040,
      sessionDeadline: T_OPEN,
      scope: scope!,
    });
    await recordPick({
      tenantId: tenantA,
      draftId: draft.id,
      householdId: householdA1,
      weekStarts: [R1],
      submittedAt: T_SUBMIT,
      scope: scope!,
    });

    const results = await Promise.allSettled([
      publishDraft({ tenantId: tenantA, draftId: draft.id, cabinId: cabinA, scope: scope! }),
      publishDraft({ tenantId: tenantA, draftId: draft.id, cabinId: cabinA, scope: scope! }),
    ]);
    const fulfilled = results.filter(
      (r): r is PromiseFulfilledResult<Awaited<ReturnType<typeof publishDraft>>> =>
        r.status === "fulfilled",
    );
    const rejected = results.filter(
      (r): r is PromiseRejectedResult => r.status === "rejected",
    );
    // At least one landed; every rejection is the typed claim conflict (the
    // unique-index arbiter), never a raw driver error; every fulfillment is a
    // published-or-replay verdict.
    expect(fulfilled.length).toBeGreaterThanOrEqual(1);
    for (const r of fulfilled) {
      expect(["published", "already_published"]).toContain(r.value.outcome);
    }
    for (const r of rejected) {
      expect(r.reason).toBeInstanceOf(AllocationConflictError);
    }
    // Exactly one 'published' verdict ever exists for this draft.
    const publishedCount = fulfilled.filter(
      (r) => r.value.outcome === "published",
    ).length;
    expect(publishedCount).toBe(1);
    // The week exists ONCE, owned by the plan's household.
    const rows = await cabinAReservations([R1]);
    expect(rows).toHaveLength(1);
    expect(rows[0].householdId).toBe(householdA1);
    // The draft ended closed.
    const reopened = await startDraft({
      tenantId: tenantA,
      seasonYear: 2040,
      sessionDeadline: T_OPEN,
      scope: scope!,
    });
    expect(reopened.status).toBe("closed");
  }, 20_000);
});

/* ─── loadRoster: the workflow's first activity ────────────────────────────── */

describe("loadRoster — households + last-season weeks + cabin", () => {
  beforeAll(async () => {
    // A1 held these weeks in the PRIOR season (2026) — including the
    // calendar-year trap week 2025-12-30 (ISO season 2026). Plus a probe from
    // the NEXT season (2027) that a 2026-filtered roster must EXCLUDE.
    await allocateWeeks({
      tenantId: tenantA,
      cabinId: cabinA,
      householdId: householdA1,
      weekStarts: [PREV1, PREV2, PREV3, EXCL_NEXT_SEASON],
      scope: scope!,
    });
    // A2 held nothing last season.
  });

  it("returns every household canonically ordered, with its prior-season weeks", async () => {
    const roster = await loadRoster({
      tenantId: tenantA,
      seasonYear: 2027, // previous season = 2026
      scope: scope!,
    });
    expect(roster.cabin).toEqual({ id: cabinA, name: "Pinecrest Cabin" });
    expect(roster.households.map((h) => h.householdId)).toEqual(
      [householdA1, householdA2].sort(),
    );
    const a1 = roster.households.find((h) => h.householdId === householdA1)!;
    expect(a1.householdName).toBe("Rivera — Elena line");
    // ISO-year filtered: the three 2026 weeks stand; the 2027 probe drops out.
    expect(a1.lastSeasonWeekStarts).toEqual([PREV1, PREV2, PREV3]);
    const a2 = roster.households.find((h) => h.householdId === householdA2)!;
    expect(a2.lastSeasonWeekStarts).toEqual([]);
  });

  it("shows ONLY this tenant's households and cabin (RLS)", async () => {
    const roster = await loadRoster({
      tenantId: tenantB,
      seasonYear: 2027,
      scope: scope!,
    });
    expect(roster.households.map((h) => h.householdId)).toEqual([householdB1]);
    expect(roster.cabin).toEqual({ id: cabinB, name: "Birchwood Cabin" });
    // A scope over an unknown tenant reads nothing (fail-closed).
    const nowhere = await loadRoster({
      tenantId: randomUUID(),
      seasonYear: 2027,
      scope: scope!,
    });
    expect(nowhere.households).toEqual([]);
    expect(nowhere.cabin).toBeNull();
  });

  it("rejects a non-positive / non-integer season year", async () => {
    for (const bad of [0, -1, 2027.5]) {
      await expect(
        loadRoster({ tenantId: tenantA, seasonYear: bad, scope: scope! }),
      ).rejects.toThrow(/positive integer/);
    }
  });
});

/* ─── RLS + role boundaries (the structural proofs) ────────────────────────── */

describe("RLS + request-role boundaries", () => {
  it("predicate-free scans see ONLY the caller's drafts and picks", async () => {
    // No tenant predicate anywhere — only FORCE ROW LEVEL SECURITY can make
    // these scans come back tenant-local (the allocations.test.ts pattern).
    const aDrafts = await scope!.withTenant(tenantA, (tx) =>
      tx`select id, tenant_id from annual_drafts`,
    );
    const aPicks = await scope!.withTenant(tenantA, (tx) =>
      tx`select id, tenant_id from annual_draft_picks`,
    );
    expect(aDrafts.length).toBeGreaterThan(0);
    expect(aPicks.length).toBeGreaterThan(0);
    for (const row of [...aDrafts, ...aPicks]) {
      expect(row.tenant_id).toBe(tenantA);
    }
    const bDrafts = await scope!.withTenant(tenantB, (tx) =>
      tx`select id, tenant_id from annual_drafts`,
    );
    for (const row of bDrafts) expect(row.tenant_id).toBe(tenantB);
    const aIds = new Set(aDrafts.map((r) => r.id));
    const aPickIds = new Set(aPicks.map((r) => r.id));
    for (const row of bDrafts) expect(aIds.has(row.id)).toBe(false);
    const bPicks = await scope!.withTenant(tenantB, (tx) =>
      tx`select id, tenant_id from annual_draft_picks`,
    );
    for (const row of bPicks) {
      expect(row.tenant_id).toBe(tenantB);
      expect(aPickIds.has(row.id)).toBe(false);
    }
  });

  it("the request role cannot DELETE pick receipts (append-only contract)", async () => {
    // The migration appendix revokes DELETE on annual_draft_picks from
    // weekroost_app; any attempt dies at the privilege layer.
    await expect(
      scope!.withTenant(tenantA, (tx) =>
        tx`delete from annual_draft_picks`,
      ),
    ).rejects.toThrow(/permission denied/i);
  });

  it("the Tuesday CHECK lives in the DB, not just the service", async () => {
    // An OWNER-role insert bypasses the service entirely — the schema CHECK
    // still refuses a non-Tuesday week (constraint-name in the message).
    const draft = await seed!`
      select id from annual_drafts where tenant_id = ${tenantA} limit 1`;
    await expect(
      seed!`
        insert into annual_draft_picks
          (tenant_id, draft_id, household_id, week_start, source, submitted_at)
        values
          (${tenantA}, ${draft[0].id}, ${householdA1}, ${WEDNESDAY}, 'picked', now())`,
    ).rejects.toThrow(/annual_draft_picks_week_start_is_tuesday|check/i);
    // Nothing was written.
    const count = await seed!`
      select count(*)::int as n from annual_draft_picks
      where week_start = ${WEDNESDAY}`;
    expect(count[0].n).toBe(0);
  });
});