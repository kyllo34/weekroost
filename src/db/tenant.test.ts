import postgres, { type Sql } from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createTenantScope, drizzleScoped, type TenantScope } from "./client";
import * as schema from "./schema";
import { dropScratch, recreateScratch, type Scratch } from "./testenv";

/**
 * M1c acceptance (extended at M1d): cross-tenant isolation is enforced by
 * the database.
 *
 * Proves against a REAL Postgres (compose stack):
 *  1. the migrations apply clean from an empty database;
 *  2. tenant A writes → tenant B reads: denied/empty (cross-tenant writes
 *     are filtered the same way);
 *  3. no tenant context → the request role sees nothing and writes nothing
 *     (fail-closed policies);
 *  4. M1d: cross-tenant REFERENCES fail at the database too — composite FKs
 *     on (tenant_id, ref) close the hole RLS leaves open (ARCHITECTURE
 *     "Cross-tenant reference integrity").
 *
 * The suite creates a scratch database bootstrapped with the canonical
 * compose/init/001-roles.sql. Requires `npm run services:up`.
 */

const SCRATCH_DB = "weekroost_m1c_test";

// Canonical Tuesday-start weeks (PLAN §3). 2027-01-05 is a Tuesday.
const TUESDAY = "2027-01-05";
const WEDNESDAY = "2027-01-06";

let scratch: Scratch | undefined;
let seed: Sql | undefined;
let scope: TenantScope | undefined;

// Fixed ids keep the assertions readable.
const tenantA = "0a0a0a0a-0000-4000-8000-00000000000a";
const tenantB = "0b0b0b0b-0000-4000-8000-00000000000b";
const userA = "1a1a1a1a-0000-4000-8000-00000000000a";
const userB = "1b1b1b1b-0000-4000-8000-00000000000b";
let cabinA = "";
let cabinB = "";
let householdA = "";

beforeAll(async () => {
  scratch = await recreateScratch(SCRATCH_DB);

  // Seed two tenants + cabins + one lineage as the OWNER role: the
  // provisioning path. The dev superuser owner bypasses RLS by convenience;
  // the production shape is proven in identity.test.ts. (provision.ts is the
  // production path and is exercised there.)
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
  const households: { id: string }[] = await seed`
    insert into households (tenant_id, name, anchor_user_id)
    values (${tenantA}, 'Rivera — Elena line', ${userA}) returning id`;
  householdA = households[0].id;
  await seed`
    insert into memberships (tenant_id, user_id, role) values
      (${tenantA}, ${userA}, 'admin'),
      (${tenantB}, ${userB}, 'admin')`;

  scope = createTenantScope(scratch.appUrl);
}, 60_000);

afterAll(async () => {
  await scope?.end();
  await seed?.end();
  if (scratch) await dropScratch(scratch);
}, 30_000);

describe("migrations", () => {
  it("apply clean from an empty database", async () => {
    const tables = await seed!`
      select table_name from information_schema.tables
      where table_schema = 'public' order by table_name`;
    expect(tables.map((t) => t.table_name)).toEqual([
      "account",
      "annual_draft_picks", // M5b-1 (migration 0003) — append-only receipts
      "annual_drafts", // M5b-1 (migration 0003)
      "cabins",
      "households",
      "memberships",
      "notification_deliveries", // M4 (migration 0002)
      "push_subscriptions", // M4 (migration 0002)
      "session",
      "tenants",
      "user",
      "verification",
      "week_reservations",
    ]);
  });

  it("enables and FORCES row-level security on every tenant table", async () => {
    const rels = await seed!`
      select relname, relrowsecurity, relforcerowsecurity
      from pg_class
      where relname = any(${[
        "tenants",
        "households",
        "cabins",
        "memberships",
        "week_reservations",
        "notification_deliveries", // M4 (migration 0002) — append-only, DELETE revoked
        "push_subscriptions", // M4 (migration 0002) — history kept via valid=false
        "annual_drafts", // M5b-1 (migration 0003)
        "annual_draft_picks", // M5b-1 (migration 0003) — append-only, DELETE revoked
      ]}) and relkind = 'r'`;
    expect(rels).toHaveLength(9);
    for (const rel of rels) {
      expect(rel.relrowsecurity, `${rel.relname} RLS`).toBe(true);
      expect(rel.relforcerowsecurity, `${rel.relname} FORCE RLS`).toBe(true);
    }
  });
});

describe("withTenant scoping", () => {
  it("runs on the RLS-bound request role with app.tenant_id set", async () => {
    const row = await scope!.withTenant(tenantA, (tx) => tx`
      select current_user as role, current_setting('app.tenant_id', true) as tenant`);
    expect(row[0].role).toBe("weekroost_app");
    expect(row[0].tenant).toBe(tenantA);
  });

  it("rejects non-uuid tenant ids before touching the database", async () => {
    await expect(
      scope!.withTenant("anything", () => Promise.resolve(1)),
    ).rejects.toThrow(/UUID/);
  });
});

describe("cross-tenant isolation", () => {
  let reservationA: { id: string };

  it("tenant A writes a week reservation through the scoped client", async () => {
    const rows = await scope!.withTenant(tenantA, async (tx) => {
      const db = drizzleScoped(tx);
      return db
        .insert(schema.weekReservations)
        .values({
          tenantId: tenantA,
          cabinId: cabinA,
          householdId: householdA,
          ownerUserId: userA,
          weekStart: TUESDAY,
          consentMode: "notice",
        })
        .returning({ id: schema.weekReservations.id });
    });
    expect(rows).toHaveLength(1);
    reservationA = rows[0];
  });

  it("tenant B reads: A's rows are invisible", async () => {
    const reservations = await scope!.withTenant(tenantB, (tx) =>
      tx`select id from week_reservations`,
    );
    expect(reservations).toHaveLength(0);

    const cabinsVisibleToB = await scope!.withTenant(tenantB, (tx) =>
      tx`select id from cabins`,
    );
    expect(cabinsVisibleToB.map((c) => c.id)).toEqual([cabinB]);

    const targeted = await scope!.withTenant(tenantB, (tx) =>
      tx`select id from week_reservations where id = ${reservationA.id}`,
    );
    expect(targeted).toHaveLength(0);
  });

  it("tenant B cannot even see tenant A's tenant row", async () => {
    const rows = await scope!.withTenant(tenantB, (tx) =>
      tx`select id from tenants`,
    );
    expect(rows.map((r) => r.id)).toEqual([tenantB]);
  });

  it("tenant B updates: zero rows touched", async () => {
    const updated = await scope!.withTenant(tenantB, (tx) => tx`
      update week_reservations set consent_mode = 'approval'`);
    expect(updated).toHaveLength(0);
  });

  it("the same week in another tenant is independent", async () => {
    const rows = await scope!.withTenant(tenantB, (tx) =>
      tx`
        insert into week_reservations (tenant_id, cabin_id, week_start, consent_mode)
        values (${tenantB}, ${cabinB}, ${TUESDAY}, 'auto')
        returning id`,
    );
    expect(rows).toHaveLength(1);
  });

  it("canonical weeks: week_start must be a Tuesday", async () => {
    await expect(
      scope!.withTenant(tenantA, (tx) => tx`
        insert into week_reservations (tenant_id, cabin_id, week_start)
        values (${tenantA}, ${cabinA}, ${WEDNESDAY})`),
    ).rejects.toThrow(/week_reservations_week_start_is_tuesday/);
  });
});

describe("cross-tenant reference integrity (M1d)", () => {
  it("tenant A cannot reference tenant B's cabin", async () => {
    await expect(
      scope!.withTenant(tenantA, (tx) => tx`
        insert into week_reservations (tenant_id, cabin_id, week_start)
        values (${tenantA}, ${cabinB}, '2027-01-12')`),
    ).rejects.toThrow(/week_reservations_tenant_cabin_fk/);
  });

  it("tenant A cannot reference tenant B's household", async () => {
    const householdRows: { id: string }[] = await scope!.withTenant(tenantB, (tx) =>
      tx`
        insert into households (tenant_id, name)
        values (${tenantB}, 'Okafor — Tunde line') returning id`,
    );
    const householdB = householdRows[0].id;
    await expect(
      scope!.withTenant(tenantA, (tx) => tx`
        insert into week_reservations (tenant_id, cabin_id, household_id, week_start)
        values (${tenantA}, ${cabinA}, ${householdB}, '2027-01-19')`),
    ).rejects.toThrow(/week_reservations_tenant_household_fk/);
  });

  it("the same-cabin insert that matches the scope still works", async () => {
    // Guards against the denial above passing for the wrong reason: the ONLY
    // difference from the working insert is the referenced row's tenant.
    const rows = await scope!.withTenant(tenantB, (tx) => tx`
      insert into week_reservations (tenant_id, cabin_id, week_start)
      values (${tenantB}, ${cabinB}, '2027-01-12')
      returning id`);
    expect(rows).toHaveLength(1);
  });
});

describe("memberships under RLS", () => {
  it("a tenant sees only its own membership rows", async () => {
    const rowsA = await scope!.withTenant(tenantA, (tx) =>
      tx`select user_id, role from memberships`,
    );
    expect(rowsA).toEqual([{ user_id: userA, role: "admin" }]);

    const rowsB = await scope!.withTenant(tenantB, (tx) =>
      tx`select user_id, role from memberships`,
    );
    expect(rowsB).toEqual([{ user_id: userB, role: "admin" }]);
  });

  it("role vocabulary is checked at the database", async () => {
    await expect(
      scope!.withTenant(tenantA, (tx) => tx`
        insert into memberships (tenant_id, user_id, role)
        values (${tenantA}, ${userB}, 'owner')`),
    ).rejects.toThrow(/memberships_role_valid/);
  });
});

describe("identity tables are off-limits to the request role (M1d)", () => {
  let anon: Sql;

  beforeAll(() => {
    anon = postgres(scratch!.appUrl, { max: 1 });
  });

  afterAll(async () => {
    await anon?.end();
  });

  it("reads nothing", async () => {
    for (const table of ["tenants", "households", "cabins", "memberships", "week_reservations"] as const) {
      const rows = await anon`select id from ${anon.identifier(table)}`;
      expect(rows, table).toHaveLength(0);
    }
  });

  it("writes nothing", async () => {
    await expect(
      anon`insert into cabins (tenant_id, name) values (${tenantA}, 'Sneaky Cabin')`,
    ).rejects.toThrow(/row-level security/);
  });

  it("cannot even SELECT the identity tables (revoked, not just unscoped)", async () => {
    for (const table of ["user", "session", "account", "verification"] as const) {
      await expect(
        anon`select id from ${anon.identifier(table)}`,
        table,
      ).rejects.toThrow(/permission denied/);
    }
  });
});
