import { randomUUID } from "node:crypto";

import postgres, { type Sql } from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createTenantScope, type TenantScope } from "./client";
import {
  getCabin,
  getActorFacts,
  listSeasonWeeks,
  materializeSeason,
  EmptySeasonError,
} from "./grid";
import {
  allocateWeeks,
  CrossTenantRefError,
  InvalidWeekError,
} from "./allocations";
import { dropScratch, recreateScratch, type Scratch } from "./testenv";

/**
 * M2c acceptance: open-week materialization + the season grid read, against a
 * REAL Postgres on the scratch-DB pattern of tenant.test.ts / allocations.test.ts
 * (same canonical bootstrap, same disposable fictional fixtures, PLAN §11).
 *
 * Proves (PLAN §3/§5):
 *  1. materializeSeason creates one open (household-NULL, auto) row per week of
 *     a cabin's season, is idempotent, and NEVER disturbs an existing allocation
 *     (ON CONFLICT DO NOTHING gap-fill);
 *  2. the JS season math agrees with Postgres: every materialized week is a
 *     Tuesday (isodow 2) whose ISO year (isoyear) is the season — including the
 *     late-December week that belongs to the NEXT season;
 *  3. listSeasonWeeks returns allocated AND open weeks with the lineage join
 *     (name + anchor), filtered to the requested season;
 *  4. getActorFacts resolves role + anchor-lineage under RLS (and null for
 *     non-members), and a non-anchor member resolves to a null household (the
 *     documented schema limitation);
 *  5. isolation: a foreign tenant materializes nothing into A (composite FK),
 *     and A's materialized rows are invisible to B under RLS.
 */

const SCRATCH_DB = "weekroost_m2c_test";

// Season fixtures. 2027 = 52 weeks; 2043 = 53 weeks (Jan 1 is a Thursday), and
// its first week starts on the calendar date 2042-12-30.
const SEASON_2027 = 2027;
const WEEK_COUNT_2027 = 52;
const SEASON_FIRST_2027 = "2027-01-05";
const SEASON_LAST_2027 = "2027-12-28";
const SEASON_2043 = 2043;
const SEASON_LAST_BOUNDARY = "2042-12-30"; // Tuesday, but season 2043
const SEASON_2042 = 2042;

let scratch: Scratch | undefined;
let seed: Sql | undefined;
let scope: TenantScope | undefined;

const tenantA = "0a0a0a0a-0000-4000-8000-00000000000a";
const tenantB = "0b0b0b0b-0000-4000-8000-00000000000b";
const userA = "1a1a1a1a-0000-4000-8000-00000000000a"; // anchors line A, admin
const userB = "1b1b1b1b-0000-4000-8000-00000000000b"; // anchors line B, admin
const userC = "1c1c1c1c-0000-4000-8000-00000000000c"; // plain member of A, no line
let cabinA = "";
let householdA = "";

/**
 * recreateScratch with the parallel-bootstrap guard the sibling DB suites need
 * (see allocations.test.ts): their bootstraps update shared cluster catalog
 * rows and can answer "tuple concurrently updated" when they overlap. Start
 * late + retry the idempotent recreate.
 */
const BOOTSTRAP_SETTLE_MS = 2_500;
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

  seed = postgres(scratch.ownerUrl, { max: 1 });
  await seed`
    insert into "user" (id, name, email, email_verified) values
      (${userA}, 'ana@example.com', 'ana@example.com', true),
      (${userB}, 'beau@example.com', 'beau@example.com', true),
      (${userC}, 'cy@example.com', 'cy@example.com', true)`;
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
  const lines: { id: string; tenant_id: string }[] = await seed`
    insert into households (tenant_id, name, anchor_user_id) values
      (${tenantA}, 'Rivera — Elena line', ${userA}),
      (${tenantB}, 'Okafor — Tunde line', ${userB})
    returning id, tenant_id`;
  householdA = lines.find((h) => h.tenant_id === tenantA)!.id;
  await seed`
    insert into memberships (tenant_id, user_id, role) values
      (${tenantA}, ${userA}, 'admin'),
      (${tenantA}, ${userC}, 'member'),
      (${tenantB}, ${userB}, 'admin')`;

  scope = createTenantScope(scratch.appUrl);
}, 90_000);

afterAll(async () => {
  await scope?.end();
  await seed?.end();
  if (scratch) await dropScratch(scratch);
}, 30_000);

const materialize = (tenantId: string, cabinId: string, seasonYear: number) =>
  materializeSeason({ tenantId, cabinId, seasonYear, scope: scope! });

describe("materializeSeason", () => {
  it("creates one open row per season week, all auto/unallocated", async () => {
    const created = await materialize(tenantA, cabinA, SEASON_2027);
    expect(created).toHaveLength(WEEK_COUNT_2027);
    expect(created).toContain(SEASON_FIRST_2027);
    expect(created).toContain(SEASON_LAST_2027);

    const weeks = await listSeasonWeeks({
      tenantId: tenantA,
      cabinId: cabinA,
      seasonYear: SEASON_2027,
      scope: scope!,
    });
    expect(weeks).toHaveLength(WEEK_COUNT_2027);
    for (const w of weeks) {
      expect(w.householdId, `${w.weekStart} open`).toBeNull();
      expect(w.householdName).toBeNull();
      expect(w.anchorUserId).toBeNull();
      expect(w.consentMode, `${w.weekStart} auto`).toBe("auto");
    }
  });

  it("materialized weeks are canonical Tuesdays of the season, per Postgres", async () => {
    // Cross-check the JS season math against the DB's own ISO calendar.
    const rows = await scope!.withTenant(tenantA, (tx) => tx`
      select week_start,
             extract(isodow from week_start)::int as isodow,
             extract(isoyear from week_start)::int as isoyear
      from week_reservations
      where cabin_id = ${cabinA}`);
    expect(rows).toHaveLength(WEEK_COUNT_2027);
    for (const row of rows) {
      expect(row.isodow, `${row.week_start} isodow`).toBe(2);
      expect(row.isoyear, `${row.week_start} isoyear`).toBe(SEASON_2027);
    }
  });

  it("is idempotent — a second pass creates nothing", async () => {
    const again = await materialize(tenantA, cabinA, SEASON_2027);
    expect(again).toEqual([]);

    const weeks = await listSeasonWeeks({
      tenantId: tenantA,
      cabinId: cabinA,
      seasonYear: SEASON_2027,
      scope: scope!,
    });
    expect(weeks).toHaveLength(WEEK_COUNT_2027);
  });

  it("never disturbs an existing allocation (gap-fill only)", async () => {
    // Fresh cabin so the season is untouched, then allocate the first week.
    const inserted: { id: string }[] = await seed!`
      insert into cabins (tenant_id, name) values (${tenantA}, 'Cedar Cabin')
      returning id`;
    const freshCabin = inserted[0].id;

    await allocateWeeks({
      tenantId: tenantA,
      cabinId: freshCabin,
      householdId: householdA,
      weekStarts: [SEASON_FIRST_2027],
      consentMode: "notice",
      scope: scope!,
    });

    const created = await materialize(tenantA, freshCabin, SEASON_2027);
    // One week already existed as an allocation → only the other 51 fill in.
    expect(created).toHaveLength(WEEK_COUNT_2027 - 1);

    const weeks = await listSeasonWeeks({
      tenantId: tenantA,
      cabinId: freshCabin,
      seasonYear: SEASON_2027,
      scope: scope!,
    });
    expect(weeks).toHaveLength(WEEK_COUNT_2027);
    const allocated = weeks.find((w) => w.weekStart === SEASON_FIRST_2027);
    // Still the allocation: lineage kept, name joined, not overwritten to open.
    expect(allocated).toMatchObject({
      householdId: householdA,
      householdName: "Rivera — Elena line",
      consentMode: "notice",
    });
  });

  it("rejects a non-Tuesday explicit week list before writing", async () => {
    await expect(
      materializeSeason({
        tenantId: tenantA,
        cabinId: cabinA,
        weekStarts: ["2027-01-06"], // Wednesday
        scope: scope!,
      }),
    ).rejects.toBeInstanceOf(InvalidWeekError);
  });

  it("needs a season year or an explicit week list", async () => {
    await expect(
      materializeSeason({ tenantId: tenantA, cabinId: cabinA, scope: scope! }),
    ).rejects.toBeInstanceOf(EmptySeasonError);
  });

  it("maps an FK violation to the typed CrossTenantRefError", async () => {
    // A well-formed but nonexistent cabin inside the actor's own tenant: the
    // request passes RLS (the tenant scope is legitimate) and fails only at
    // the composite (tenant_id, cabin_id) FK. M2c follow-up #2 requires the
    // same typed error allocations.ts raises for its FK constraints — never
    // the raw driver error — for every FK-rejected materialization.
    await expect(
      materializeSeason({
        tenantId: tenantA,
        cabinId: randomUUID(),
        seasonYear: SEASON_2027,
        scope: scope!,
      }),
    ).rejects.toBeInstanceOf(CrossTenantRefError);
  });

  it("honours the season boundary (a Dec week whose Thursday is in January)", async () => {
    await materialize(tenantA, cabinA, SEASON_2043);
    const season2043 = await listSeasonWeeks({
      tenantId: tenantA,
      cabinId: cabinA,
      seasonYear: SEASON_2043,
      scope: scope!,
    });
    // The 2043 season opens on the calendar date 2042-12-30.
    expect(season2043[0].weekStart).toBe(SEASON_LAST_BOUNDARY);

    // And 2042's season does NOT include that boundary week.
    const season2042 = await listSeasonWeeks({
      tenantId: tenantA,
      cabinId: cabinA,
      seasonYear: SEASON_2042,
      scope: scope!,
    });
    expect(season2042.map((w) => w.weekStart)).not.toContain(SEASON_LAST_BOUNDARY);
  });
});

describe("getActorFacts", () => {
  it("resolves role and the line the user anchors", async () => {
    const facts = await getActorFacts({
      tenantId: tenantA,
      userId: userA,
      scope: scope!,
    });
    expect(facts).toEqual({
      isMember: true,
      membershipRole: "admin",
      householdId: householdA,
      userId: userA,
    });
  });

  it("a non-anchor member resolves to a null household (schema limitation)", async () => {
    const facts = await getActorFacts({
      tenantId: tenantA,
      userId: userC,
      scope: scope!,
    });
    expect(facts).toMatchObject({ isMember: true, membershipRole: "member", householdId: null });
  });

  it("returns null for a non-member and for a cross-tenant lookup", async () => {
    expect(
      await getActorFacts({ tenantId: tenantA, userId: userB, scope: scope! }),
    ).toBeNull(); // B is not a member of A
    expect(
      await getActorFacts({ tenantId: tenantB, userId: userA, scope: scope! }),
    ).toBeNull(); // A is not a member of B
    expect(
      await getActorFacts({
        tenantId: tenantA,
        userId: randomUUID(),
        scope: scope!,
      }),
    ).toBeNull();
  });
});

describe("getCabin", () => {
  it("resolves the tenant's cabin, deterministic by name", async () => {
    // Multiple of A's cabins may exist by now; the contract is "the
    // alphabetically-first cabin under RLS," so compare against the same order
    // computed from the fixture data rather than a hardcoded name.
    const all: { id: string; name: string }[] = await seed!`
      select id, name from cabins where tenant_id = ${tenantA} order by name`;
    const expected = all[0];

    const cabin = await getCabin({ tenantId: tenantA, scope: scope! });
    expect(cabin).toEqual({ id: expected.id, name: expected.name });
  });

  it("returns null for a tenant with no cabin (fail-closed)", async () => {
    expect(
      await getCabin({ tenantId: randomUUID(), scope: scope! }),
    ).toBeNull();
  });
});

describe("isolation", () => {
  it("a foreign tenant cannot materialize into another tenant's cabin", async () => {
    const countBefore = await scope!.withTenant(tenantA, (tx) =>
      tx`select id from week_reservations where cabin_id = ${cabinA}`,
    );

    // tenantB's scope + tenantA's cabin → the composite (tenant, cabin) FK
    // rejects the insert; RLS WITH CHECK alone would not (it only fixes
    // tenant_id, not the cabin pointer). M2c follow-up #2: the FK violation
    // is mapped to the typed CrossTenantRefError — the same error shape the
    // allocations service uses — so callers never see the raw driver error.
    await expect(
      materializeSeason({
        tenantId: tenantB,
        cabinId: cabinA,
        seasonYear: 2030,
        scope: scope!,
      }),
    ).rejects.toBeInstanceOf(CrossTenantRefError);

    const countAfter = await scope!.withTenant(tenantA, (tx) =>
      tx`select id from week_reservations where cabin_id = ${cabinA}`,
    );
    expect(countAfter).toHaveLength(countBefore.length); // nothing was written
  });

  it("tenant A's materialized rows are invisible to tenant B under RLS", async () => {
    const visibleToB = await scope!.withTenant(tenantB, (tx) =>
      tx`select id from week_reservations`,
    );
    expect(visibleToB).toHaveLength(0);

    const visibleToA = await scope!.withTenant(tenantA, (tx) =>
      tx`select id from week_reservations`,
    );
    expect(visibleToA.length).toBeGreaterThan(0);
  });
});

describe("grid read reflects an allocation + open mix", () => {
  it("a season shows both the allocated week and open weeks with the join", async () => {
    // Self-contained: its own cabin, one allocated first week, rest open.
    const inserted: { id: string }[] = await seed!`
      insert into cabins (tenant_id, name) values (${tenantA}, 'Maple Cabin')
      returning id`;
    const cabin = inserted[0].id;
    await allocateWeeks({
      tenantId: tenantA,
      cabinId: cabin,
      householdId: householdA,
      weekStarts: [SEASON_FIRST_2027],
      scope: scope!,
    });
    await materializeSeason({
      tenantId: tenantA,
      cabinId: cabin,
      seasonYear: SEASON_2027,
      scope: scope!,
    });

    const weeks = await listSeasonWeeks({
      tenantId: tenantA,
      cabinId: cabin,
      seasonYear: SEASON_2027,
      scope: scope!,
    });
    const allocated = weeks.filter((w) => w.householdId !== null);
    const open = weeks.filter((w) => w.householdId === null);
    expect(allocated).toHaveLength(1);
    expect(allocated[0]).toMatchObject({
      weekStart: SEASON_FIRST_2027,
      householdName: "Rivera — Elena line",
      anchorUserId: userA,
    });
    expect(open.length).toBe(WEEK_COUNT_2027 - 1);
    for (const w of open) {
      expect(w.anchorUserId).toBeNull();
      expect(w.consentMode).toBe("auto");
    }
  });
});
