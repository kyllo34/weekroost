import { readFileSync } from "node:fs";
import { join } from "node:path";

import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import postgres, { type Sql } from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createTenantScope, type TenantClient, type TenantScope } from "./client";
import * as schema from "./schema";

/**
 * M1c acceptance: cross-tenant isolation is enforced by the database.
 *
 * Proves the brief's guarantees against a REAL Postgres (compose stack):
 *  1. the migrations apply clean from an empty database;
 *  2. tenant A writes → tenant B reads: denied/empty (cross-tenant writes
 *     are filtered the same way);
 *  3. no tenant context → the request role sees nothing and writes nothing
 *     (fail-closed policies).
 *
 * The suite creates a scratch database (weekroost_m1c_test), bootstraps it
 * with the very same compose/init/001-roles.sql the dev container runs, and
 * applies src/db/migrations there. Requires the dev stack up
 * (`npm run services:up`); credentials are the disposable dev defaults.
 */

/**
 * vitest, unlike `next dev`, does not load .env — but the env contract is
 * the repo's (DATABASE_URL / DATABASE_APP_URL, see .env.example). Read it
 * here so `npm run test` honors whatever .env the machine has, then fall
 * back to the disposable compose/dev.yml defaults.
 */
function loadDevEnv(): void {
  try {
    for (const line of readFileSync(join(process.cwd(), ".env"), "utf8").split(/\r?\n/)) {
      const entry = /^\s*([A-Z0-9_]+)\s*=\s*(.*)$/.exec(line);
      if (entry && process.env[entry[1]] === undefined) {
        process.env[entry[1]] = entry[2].trim();
      }
    }
  } catch {
    // no .env — the defaults below are the compose stack's public dev values
  }
}
loadDevEnv();

const OWNER_URL =
  process.env.DATABASE_URL ??
  "postgresql://weekroost:weekroost@localhost:5432/weekroost";
const APP_URL =
  process.env.DATABASE_APP_URL ??
  "postgresql://weekroost_app:weekroost_app@localhost:5432/weekroost";

const SCRATCH_DB = "weekroost_m1c_test";
// Swap the database segment of the dev URLs for the scratch one.
const ownerScratchUrl = OWNER_URL.replace(/\/[^/?]+(?=\?|$)/, `/${SCRATCH_DB}`);
const appScratchUrl = APP_URL.replace(/\/[^/?]+(?=\?|$)/, `/${SCRATCH_DB}`);

// Canonical Tuesday-start weeks (PLAN §3). 2027-01-05 is a Tuesday.
const TUESDAY = "2027-01-05";
const WEDNESDAY = "2027-01-06";

let admin: Sql | undefined;
let seed: Sql | undefined;
let scope: TenantScope | undefined;

// Fixed ids keep the assertions readable. Identity columns arrive with
// better-auth (M1d); *_user_id is a plain uuid until then.
const tenantA = "0a0a0a0a-0000-4000-8000-00000000000a";
const tenantB = "0b0b0b0b-0000-4000-8000-00000000000b";
const userA = "1a1a1a1a-0000-4000-8000-00000000000a";
let cabinA = "";
let cabinB = "";
let householdA = "";

/**
 * drizzle over a withTenant transaction (the tx IS the scoped connection).
 *
 * The postgres-js driver reads `client.options.parsers/serializers`, which a
 * postgres@4 transaction handle does not expose (only pools do) — so wrap the
 * tx in an object that adds them and otherwise delegates via the prototype
 * chain (all driver calls are closures; they stay bound to the transaction).
 */
function scoped(tx: TenantClient) {
  const client = Object.assign(Object.create(tx as object), {
    options: { parsers: {}, serializers: {} },
  });
  return drizzle(client as unknown as Sql);
}

beforeAll(async () => {
  admin = postgres(OWNER_URL, { max: 1 });

  // Recreate the scratch database from zero on every run.
  await admin`select pg_terminate_backend(pid) from pg_stat_activity where datname = ${SCRATCH_DB}`;
  await admin`drop database if exists ${admin.identifier(SCRATCH_DB)} with (force)`;
  await admin`create database ${admin.identifier(SCRATCH_DB)}`;

  // Same bootstrap the dev container's entrypoint runs on first init.
  const bootstrap = readFileSync(
    join(process.cwd(), "compose", "init", "001-roles.sql"),
    "utf8",
  );
  const boot = postgres(ownerScratchUrl, { max: 1 });
  await boot.unsafe(bootstrap);
  // The bootstrap SQL names the dev database for CONNECT; cover the scratch.
  await boot`grant connect on database ${boot.identifier(SCRATCH_DB)} to weekroost_app`;
  await boot.end();

  // Migration acceptance: empty database → full schema, clean run.
  seed = postgres(ownerScratchUrl, { max: 1 });
  await migrate(drizzle(seed), {
    migrationsFolder: join(process.cwd(), "src/db/migrations"),
  });

  // Seed two tenants + cabins + one lineage as the OWNER role: the
  // provisioning path. The superuser owner bypasses RLS by design; tenant-
  // scoped application traffic (weekroost_app) never does.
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
    insert into households (tenant_id, name)
    values (${tenantA}, 'Rivera — Elena line') returning id`;
  householdA = households[0].id;

  scope = createTenantScope(appScratchUrl);
}, 60_000);

afterAll(async () => {
  await scope?.end();
  await seed?.end();
  if (admin) {
    await admin`select pg_terminate_backend(pid) from pg_stat_activity where datname = ${SCRATCH_DB}`;
    await admin`drop database if exists ${admin.identifier(SCRATCH_DB)} with (force)`;
    await admin.end();
  }
}, 30_000);

describe("migrations", () => {
  it("apply clean from an empty database", async () => {
    const tables = await seed!`
      select table_name from information_schema.tables
      where table_schema = 'public' order by table_name`;
    expect(tables.map((t) => t.table_name)).toEqual([
      "cabins",
      "households",
      "tenants",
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
        "week_reservations",
      ]}) and relkind = 'r'`;
    expect(rels).toHaveLength(4);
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
      const db = scoped(tx);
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

describe("no tenant context (fail-closed)", () => {
  let anon: Sql;

  beforeAll(() => {
    // Same request role, but WITHOUT withTenant — no app.tenant_id GUC.
    anon = postgres(appScratchUrl, { max: 1 });
  });

  afterAll(async () => {
    await anon?.end();
  });

  it("reads nothing", async () => {
    for (const table of [
      "tenants",
      "households",
      "cabins",
      "week_reservations",
    ] as const) {
      const rows = await anon`select id from ${anon.identifier(table)}`;
      expect(rows, table).toHaveLength(0);
    }
  });

  it("writes nothing", async () => {
    await expect(
      anon`insert into cabins (tenant_id, name) values (${tenantA}, 'Sneaky Cabin')`,
    ).rejects.toThrow(/row-level security/);
  });
});
