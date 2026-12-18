import { randomUUID } from "node:crypto";

import postgres, { type Sql } from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createTenantScope, type TenantScope } from "./client";
import {
  allocateWeeks,
  AllocationConflictError,
  CrossTenantRefError,
  InvalidWeekError,
  listAllocations,
  releaseWeeks,
} from "./allocations";
import { dropScratch, recreateScratch, type Scratch } from "./testenv";

/**
 * M2b acceptance: the allocations service (pre-allocate weeks to lineages),
 * against a REAL Postgres on the scratch-DB pattern of tenant.test.ts —
 * same canonical bootstrap (compose/init/001-roles.sql), same owner-role
 * seeding, same disposable fixture data (PLAN §11: fictional names only).
 *
 * Proves (PLAN §3/§5/§9):
 *  1. allocate → list → release round trips through the RLS-bound request
 *     role, with the lineage name joined through the tenant scope;
 *  2. non-Tuesday weeks are rejected before anything is written;
 *  3. the (tenant, cabin, week_start) guard produces the typed
 *     AllocationConflictError with exactly the clashing weeks, and two
 *     concurrent allocations of one week let exactly one win (all-or-nothing
 *     transactions throughout);
 *  4. cross-tenant references fail as CrossTenantRefError — from the
 *     composite FKs, not from RLS invisibility — and tenant B's allocations
 *     are invisible to tenant A.
 *
 * Requires `npm run services:up`; disposable dev credentials.
 */

const SCRATCH_DB = "weekroost_m2b_test";

// Canonical Tuesday-start weeks (PLAN §3). 2027-01-05 is a Tuesday.
const W1 = "2027-01-05";
const W2 = "2027-01-12";
const W3 = "2027-01-19";
const W4 = "2027-01-26";
const W6 = "2027-02-02";
const WEDNESDAY = "2027-01-06";
const MONDAY = "2027-01-04";
// Season boundary: the week starting Tue 2042-12-30 has its Thursday on
// 2043-01-01, so its ISO year — the season — is 2043, not 2042.
const SEASON_LAST = "2042-12-30";
const SEASON_MID = "2042-06-03";

let scratch: Scratch | undefined;
let seed: Sql | undefined;
let scope: TenantScope | undefined;

// Fixed ids keep the assertions readable (same fixture ids as tenant.test.ts).
const tenantA = "0a0a0a0a-0000-4000-8000-00000000000a";
const tenantB = "0b0b0b0b-0000-4000-8000-00000000000b";
const userA = "1a1a1a1a-0000-4000-8000-00000000000a";
const userB = "1b1b1b1b-0000-4000-8000-00000000000b";
let cabinA = "";
let cabinB = "";
let householdA = "";
let householdB = "";

const allocate = (
  tenantId: string,
  cabinId: string,
  householdId: string,
  weekStarts: string[],
  consentMode?: "auto" | "notice" | "approval",
) =>
  allocateWeeks({
    tenantId,
    cabinId,
    householdId,
    weekStarts,
    ...(consentMode === undefined ? {} : { consentMode }),
    scope: scope!,
  });

/**
 * recreateScratch() with two defenses against the cluster-level race the
 * parallel DB suites create: every suite re-applies
 * compose/init/001-roles.sql, whose ALTER ROLE / GRANT CONNECT ON DATABASE
 * `weekroost` update SHARED cluster catalog rows — when two bootstraps
 * overlap, Postgres answers "tuple concurrently updated", and it can hit
 * EITHER suite (observed both directions). The other suites cannot be
 * edited to retry, so this one stays out of their way instead:
 *  1. a settle delay — the sibling suites' bootstraps are the first thing
 *     their workers do; starting late keeps this bootstrap out of that
 *     window (their later per-database work touches no shared tuples);
 *  2. bounded retries with backoff — the whole recreate (drop + create +
 *     bootstrap) is idempotent, so a collision simply means "try again".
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

  // Seed two tenants + cabins + lineages as the OWNER role (the provisioning
  // path; the production shape is proven in identity.test.ts).
  seed = postgres(scratch.ownerUrl, { max: 1 });
  await seed`
    insert into "user" (id, name, email, email_verified) values
      (${userA}, 'ana@example.com', 'ana@example.com', true),
      (${userB}, 'beau@example.com', 'beau@example.com', true)`;
  await seed`
    insert into tenants (id, name, timezone) values
      (${tenantA}, 'Rivera Family', 'America/Mazatlan'),
      (${tenantB}, 'Okafor Family', 'America/Mazatlan')`;
  const cabins: { id: string; tenant_id: string }[] = await seed`
    insert into cabins (tenant_id, name) values
      (${tenantA}, 'Pinecrest Cabin'),
      (${tenantB}, 'Birchwood Cabin')
    returning id, tenant_id`;
  cabinA = cabins.find((c) => c.tenant_id === tenantA)!.id;
  cabinB = cabins.find((c) => c.tenant_id === tenantB)!.id;
  const lineages: { id: string; tenant_id: string }[] = await seed`
    insert into households (tenant_id, name, anchor_user_id) values
      (${tenantA}, 'Rivera — Elena line', ${userA}),
      (${tenantB}, 'Okafor — Tunde line', ${userB})
    returning id, tenant_id`;
  householdA = lineages.find((h) => h.tenant_id === tenantA)!.id;
  householdB = lineages.find((h) => h.tenant_id === tenantB)!.id;

  scope = createTenantScope(scratch.appUrl);
}, 90_000);

afterAll(async () => {
  await scope?.end();
  await seed?.end();
  if (scratch) await dropScratch(scratch);
}, 30_000);

describe("allocate + list + release round trip", () => {
  it("allocates weeks and returns one id per week", async () => {
    const ids = await allocate(tenantA, cabinA, householdA, [W1, W2]);
    expect(ids).toHaveLength(2);
    for (const id of ids) {
      expect(id).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
      );
    }
  });

  it("lists allocations ordered by week_start, with the lineage join", async () => {
    const rows = await listAllocations({
      tenantId: tenantA,
      cabinId: cabinA,
      scope: scope!,
    });
    expect(rows).toEqual([
      {
        weekStart: W1,
        householdId: householdA,
        householdName: "Rivera — Elena line",
        consentMode: "notice", // the default: lineage weeks get the veto window
        ownerUserId: null,
      },
      {
        weekStart: W2,
        householdId: householdA,
        householdName: "Rivera — Elena line",
        consentMode: "notice",
        ownerUserId: null,
      },
    ]);
  });

  it("an explicit consentMode is stored", async () => {
    await allocate(tenantA, cabinA, householdA, [W3], "approval");
    const rows = await listAllocations({
      tenantId: tenantA,
      cabinId: cabinA,
      seasonYear: 2027,
      scope: scope!,
    });
    expect(rows.find((r) => r.weekStart === W3)?.consentMode).toBe("approval");
  });

  it("releases the allocated rows and counts them", async () => {
    expect(await releaseWeeks({ tenantId: tenantA, cabinId: cabinA, weekStarts: [W1], scope: scope! })).toBe(1);
    const rows = await listAllocations({
      tenantId: tenantA,
      cabinId: cabinA,
      scope: scope!,
    });
    expect(rows.map((r) => r.weekStart)).toEqual([W2, W3]);
  });

  it("releasing again is a no-op counted 0, never an error", async () => {
    expect(await releaseWeeks({ tenantId: tenantA, cabinId: cabinA, weekStarts: [W1], scope: scope! })).toBe(0);
  });

  it("releasing a never-allocated week is a no-op counted 0", async () => {
    expect(await releaseWeeks({ tenantId: tenantA, cabinId: cabinA, weekStarts: [W4], scope: scope! })).toBe(0);
  });
});

describe("Tuesday validation (PLAN §3)", () => {
  it("rejects a mixed list before inserting anything", async () => {
    const err = await allocate(
      tenantA,
      cabinA,
      householdA,
      [W6, WEDNESDAY, MONDAY, "2027-01-13"],
    ).catch((e) => e);
    expect(err).toBeInstanceOf(InvalidWeekError);
    // Exactly the non-Tuesdays, in input order, no duplicates.
    expect((err as InvalidWeekError).weekStarts).toEqual([
      WEDNESDAY,
      MONDAY,
      "2027-01-13",
    ]);

    const rows = await listAllocations({
      tenantId: tenantA,
      cabinId: cabinA,
      scope: scope!,
    });
    expect(rows.map((r) => r.weekStart)).toEqual([W2, W3]); // nothing inserted
  });

  it("rejects malformed dates through the same typed error", async () => {
    const err = await allocate(tenantA, cabinA, householdA, [
      "2027-02-30",
      "garbage",
    ]).catch((e) => e);
    expect(err).toBeInstanceOf(InvalidWeekError);
    expect((err as InvalidWeekError).weekStarts).toEqual([
      "2027-02-30",
      "garbage",
    ]);
  });
});

describe("duplicate weeks (PLAN §9 guard)", () => {
  it("a clash names exactly the clashing weeks and inserts nothing", async () => {
    const err = await allocate(tenantA, cabinA, householdA, [
      W3, // W2 is already released; W3 is held
      W6,
    ]).catch((e) => e);
    expect(err).toBeInstanceOf(AllocationConflictError);
    expect((err as AllocationConflictError).weekStarts).toEqual([W3]);

    // All-or-nothing: the non-clashing W6 was not inserted either.
    const rows = await listAllocations({
      tenantId: tenantA,
      cabinId: cabinA,
      scope: scope!,
    });
    expect(rows.map((r) => r.weekStart)).toEqual([W2, W3]);
  });

  it("a week listed twice in one request is a clash too", async () => {
    const err = await allocate(tenantA, cabinA, householdA, [W6, W6]).catch(
      (e) => e,
    );
    expect(err).toBeInstanceOf(AllocationConflictError);
    expect((err as AllocationConflictError).weekStarts).toEqual([W6]);
  });
});

describe("concurrent allocation of one week", () => {
  it("exactly one of two racing allocations succeeds", async () => {
    const results = await Promise.allSettled([
      allocate(tenantA, cabinA, householdA, [W4]),
      allocate(tenantA, cabinA, householdA, [W4]),
    ]);
    const ok = results.filter((r) => r.status === "fulfilled");
    const failed = results.filter((r) => r.status === "rejected");
    expect(ok).toHaveLength(1);
    expect(failed).toHaveLength(1);

    const err = (failed[0] as PromiseRejectedResult).reason;
    expect(err).toBeInstanceOf(AllocationConflictError);
    expect((err as AllocationConflictError).weekStarts).toEqual([W4]);

    // Exactly one W4 row exists — the winner's, and nothing else wrote in.
    const rows = await scope!.withTenant(tenantA, (tx) =>
      tx`select id from week_reservations where week_start = ${W4}`,
    );
    expect(rows).toHaveLength(1);
  });
});

describe("cross-tenant references", () => {
  it("tenant A cannot allocate against tenant B's cabin", async () => {
    const err = await allocate(tenantA, cabinB, householdA, [W6]).catch(
      (e) => e,
    );
    expect(err).toBeInstanceOf(CrossTenantRefError);
  });

  it("tenant A cannot allocate to tenant B's household", async () => {
    const err = await allocate(tenantA, cabinA, householdB, [W6]).catch(
      (e) => e,
    );
    expect(err).toBeInstanceOf(CrossTenantRefError);
  });

  it("a foreign cabin id and a foreign household id are each rejected", async () => {
    await expect(
      allocate(tenantA, randomUUID(), householdA, [W6]),
    ).rejects.toBeInstanceOf(CrossTenantRefError);
    await expect(
      allocate(tenantA, cabinA, randomUUID(), [W6]),
    ).rejects.toBeInstanceOf(CrossTenantRefError);

    // Both denials wrote nothing (W4 has been held since the concurrency test).
    const rows = await listAllocations({
      tenantId: tenantA,
      cabinId: cabinA,
      scope: scope!,
    });
    expect(rows.map((r) => r.weekStart)).toEqual([W2, W3, W4]);
  });

  it("tenant B's allocations are invisible to tenant A", async () => {
    await allocate(tenantB, cabinB, householdB, [W1]);

    // A sees none of B's rows on A's own cabin...
    const ownCabin = await listAllocations({
      tenantId: tenantA,
      cabinId: cabinA,
      scope: scope!,
    });
    expect(ownCabin.map((r) => r.householdId)).toEqual([
      householdA,
      householdA,
      householdA,
    ]);

    // ...and B's cabin is not even visible through A's scope (RLS).
    const foreignCabin = await listAllocations({
      tenantId: tenantA,
      cabinId: cabinB,
      scope: scope!,
    });
    expect(foreignCabin).toEqual([]);

    // A scope over an unknown tenant id reads nothing (fail-closed).
    const nowhere = await listAllocations({
      tenantId: randomUUID(),
      cabinId: cabinA,
      scope: scope!,
    });
    expect(nowhere).toEqual([]);
  });

  it("tenant A cannot release tenant B's allocation", async () => {
    const released = await releaseWeeks({
      tenantId: tenantA,
      cabinId: cabinB,
      weekStarts: [W1],
      scope: scope!,
    });
    expect(released).toBe(0);

    const stillThere = await listAllocations({
      tenantId: tenantB,
      cabinId: cabinB,
      scope: scope!,
    });
    expect(stillThere.map((r) => r.weekStart)).toEqual([W1]);
  });

  it("RLS itself (not just service predicates) hides another tenant's rows", async () => {
    // The list/release assertions above carry explicit tenant predicates, so
    // they would pass even with the policies dropped. This one runs under
    // A's scope with NO tenant/cabin predicate: only FORCE ROW LEVEL SECURITY
    // on the table can make it return nothing.
    const visible = await scope!.withTenant(tenantA, (tx) =>
      tx`select id from week_reservations`,
    );
    // A's own rows are visible to A ...
    expect(visible.length).toBeGreaterThan(0);
    // ... and B's rows never appear in A's unrestricted scan.
    const bRows = await scope!.withTenant(tenantB, (tx) =>
      tx`select id from week_reservations`,
    );
    const aIds = new Set(visible.map((r) => r.id));
    for (const row of bRows) {
      expect(aIds.has(row.id)).toBe(false);
    }
  });
});

describe("allocation-only surface", () => {
  it("release leaves open (unallocated) rows alone", async () => {
    // An open-materialization row (household_id NULL) is M2c's surface, not
    // an allocation — releasing its week must neither delete it nor count it.
    const open = await scope!.withTenant(tenantA, (tx) =>
      tx`
        insert into week_reservations (tenant_id, cabin_id, week_start, consent_mode)
        values (${tenantA}, ${cabinA}, ${W6}, 'auto')
        returning id`,
    );
    expect(open).toHaveLength(1);

    expect(await releaseWeeks({ tenantId: tenantA, cabinId: cabinA, weekStarts: [W6], scope: scope! })).toBe(0);

    const rows = await scope!.withTenant(tenantA, (tx) =>
      tx`select id from week_reservations where week_start = ${W6}`,
    );
    expect(rows).toHaveLength(1);
  });

  it("an empty week list is a no-op", async () => {
    expect((await allocate(tenantA, cabinA, householdA, [])).length).toBe(0);
    expect(await releaseWeeks({ tenantId: tenantA, cabinId: cabinA, weekStarts: [], scope: scope! })).toBe(0);
  });
});

describe("seasonYear filter", () => {
  beforeAll(async () => {
    await allocate(tenantA, cabinA, householdA, [SEASON_MID, SEASON_LAST]);
  });

  it("a Dec/Tue week whose Thursday is in January belongs to the NEXT season", async () => {
    const season2043 = await listAllocations({
      tenantId: tenantA,
      cabinId: cabinA,
      seasonYear: 2043,
      scope: scope!,
    });
    expect(season2043.map((r) => r.weekStart)).toEqual([SEASON_LAST]);

    const season2042 = await listAllocations({
      tenantId: tenantA,
      cabinId: cabinA,
      seasonYear: 2042,
      scope: scope!,
    });
    expect(season2042.map((r) => r.weekStart)).toEqual([SEASON_MID]);

    const other = await listAllocations({
      tenantId: tenantA,
      cabinId: cabinA,
      seasonYear: 2041,
      scope: scope!,
    });
    expect(other).toEqual([]);
  });

  it("without the filter both weeks list, ordered across the boundary", async () => {
    const rows = await listAllocations({
      tenantId: tenantA,
      cabinId: cabinA,
      seasonYear: undefined,
      scope: scope!,
    });
    expect(rows.map((r) => r.weekStart)).toEqual([
      W2,
      W3,
      W4,
      SEASON_MID,
      SEASON_LAST,
    ]);
  });
});

// ── Inherited M2c follow-ups (test-side only) ───────────────────────────────
//
// Placed last so they cannot perturb the assertions above. Both use dedicated
// fixtures so they never depend on — or change — the shared cabinA state that
// the season filter test asserts.

describe("releaseWeeks — mixed valid/invalid list (M2c follow-up)", () => {
  const W7 = "2027-03-02"; // a canonical Tuesday, allocated here
  const W8 = "2027-03-09"; // a canonical Tuesday, deliberately left unallocated
  let mixedCabin = "";

  beforeAll(async () => {
    const rows = await seed!`
      insert into cabins (tenant_id, name) values (${tenantA}, 'Mixed Cabin')
      returning id`;
    mixedCabin = rows[0].id;
    await allocate(tenantA, mixedCabin, householdA, [W7]);
  });

  it("deletes only the allocated Tuesdays; invalid + unallocated entries count as 0", async () => {
    // One real allocation (W7), two non-Tuesdays that can never match a row,
    // and a valid Tuesday that is not allocated (W8).
    const released = await releaseWeeks({
      tenantId: tenantA,
      cabinId: mixedCabin,
      weekStarts: [W7, "2027-03-03", "not-a-date", W8],
      scope: scope!,
    });
    expect(released).toBe(1); // only W7 corresponded to an allocation row

    const rows = await listAllocations({
      tenantId: tenantA,
      cabinId: mixedCabin,
      scope: scope!,
    });
    expect(rows).toEqual([]); // W7 released, W8 was never allocated
  });
});

describe("allocateWeeks — savepoint race branch (M2c follow-up)", () => {
  const WRACE = "2027-03-16"; // a free Tuesday

  it("a competitor committing between the pre-check and the insert takes the 23505 path", async () => {
    // (1) A competing transaction inserts the SAME (tenant, cabin, week) and
    //     stays OPEN — holding the unique row uncommitted. A committed
    //     competitor would be seen by the pre-check (the wrong branch); an
    //     uncommitted one is invisible to the pre-check but makes the insert
    //     block, which is exactly the savepoint race.
    let releaseHold!: () => void;
    const holdGate = new Promise<void>((resolve) => {
      releaseHold = resolve;
    });
    // ORDERING GATE (M4 repair): the competitor's INSERT must have REACHED
    // Postgres — and therefore hold the unique-index lock — before the
    // allocation starts. Without this the two transactions may interleave in
    // EITHER order under load: if the allocation commits first, the competitor
    // hits 23505 on its own insert and the "pre-check sees nothing" premise
    // silently breaks (this is what made the test time out under full-suite
    // parallelism). The gate also settles on failure so step (2) never hangs.
    let insertReachedDb!: () => void;
    const insertSettled = new Promise<void>((resolve) => {
      insertReachedDb = resolve;
    });
    const holding = scope!.withTenant(tenantA, async (tx) => {
      try {
        await tx`
          insert into week_reservations (tenant_id, cabin_id, week_start, consent_mode)
          values (${tenantA}, ${cabinA}, ${WRACE}, 'auto')`;
        insertReachedDb(); // the row + its lock are held from here
        await holdGate; // keep the transaction — and its row lock — open
      } finally {
        insertReachedDb(); // resolve even on failure: never strand step (2)
      }
    }).then(
      () => ({ ok: true as const }),
      (err: unknown) => ({ ok: false as const, err }),
    ); // settle handler: a competitor failure surfaces in the assertion below, never as an unhandled rejection
    await insertSettled;

    // (2) Start the allocation. The pre-check sees nothing; the insert blocks
    //     on the held row. Attach the settle handlers immediately so the
    //     eventual rejection is never "unhandled" while we drive the interleave.
    const allocating = allocate(tenantA, cabinA, householdA, [WRACE]).then(
      (ids) => ({ ok: true as const, ids }),
      (err: unknown) => ({ ok: false as const, err }),
    );

    // (3) Wait until Postgres reports the allocation's INSERT actively waiting
    //     on a lock — proof the pre-check already ran and the insert is inside
    //     the savepoint. Bounded so a wrong-branch slip fails loudly rather
    //     than silently.
    const sentinel = postgres(scratch!.appUrl, { max: 1 });
    try {
      let blocked = false;
      for (let i = 0; i < 200 && !blocked; i += 1) {
        const waiting = await sentinel`
          select pid from pg_stat_activity
          where datname = current_database()
            and pid <> pg_backend_pid()
            and state = 'active'
            and wait_event_type = 'Lock'
            and query ~* 'insert'
            and query ~* 'week_reservations'`;
        if (waiting.length > 0) blocked = true;
        else await new Promise((r) => setTimeout(r, 25));
      }
      expect(
        blocked,
        "the allocation INSERT should have reached the savepoint and blocked on the held row",
      ).toBe(true);

      // (4) Commit the competitor: the blocked INSERT now observes the committed
      //     row → unique violation inside the savepoint → the re-clash payload.
      releaseHold();
      const held = await holding;
      expect(
        held.ok,
        "the competitor's own insert+commit must succeed",
      ).toBe(true);
    } finally {
      await sentinel.end();
    }

    const result = await allocating;
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("allocation unexpectedly succeeded");
    const err = result.err;
    expect(err).toBeInstanceOf(AllocationConflictError);
    expect((err as AllocationConflictError).weekStarts).toEqual([WRACE]);

    // All-or-nothing held: the only surviving row is the competitor's open row;
    // the allocation wrote nothing.
    const rows = await scope!.withTenant(tenantA, (tx) =>
      tx`select household_id from week_reservations where week_start = ${WRACE}`,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].household_id).toBeNull();
    // Explicit budget: two transaction starts + the bounded lock-wait poll +
    // the commit interleave must fit under full-suite parallel load (the
    // 5s default was calibrated for an idle machine — M4 finding).
  }, 20_000);
});
