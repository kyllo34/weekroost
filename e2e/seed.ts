import { randomUUID } from "node:crypto";

import { hashPassword } from "better-auth/crypto";
import postgres from "postgres";

import { OWNER_URL } from "../src/db/testenv";
import { seasonWeekStarts } from "../src/domain/weeks";

/**
 * The e2e fixture seed (M3a browser lane).
 *
 * Unlike the Vitest DB suites — which recreate dedicated scratch databases —
 * the browser lane must seed the database the running `next start` server
 * reads (playwright.config.ts points the server at the very same URLs this
 * module derives), so fixtures are seeded into the dev database and removed
 * again after the run. Fixed fictional identities from the suites' Rivera/
 * Okafor universe (PLAN §11 — fictional demo families only), with
 * delete-before-insert so reruns are deterministic no matter how a previous
 * run ended.
 *
 * The shape is deliberately built for the isolation assertions in
 * week-grid.spec.ts: two tenants with distinct marker strings, a lineage
 * whose anchor and a non-anchor member derive DIFFERENT policy badges on the
 * same allocated week, and one user who is a member of BOTH tenants (the
 * dual-member is what makes a per-request tenant-scope leak observable).
 *
 * Since M5c phase 2 the week-grid GET is READ-ONLY (materialization moved
 * into an admin-gated action — M2c follow-up #3), so the season's open weeks
 * are seeded HERE: the spec seeds what it asserts instead of riding a
 * read-time side effect.
 */

// Fixed fixture ids (the `e2e` prefix keeps them unmistakable in the dev DB).
export const SEED = {
  tenantA: "e2e0e2e0-0000-4000-8000-00000000000a",
  tenantB: "e2e0e2e0-0000-4000-8000-00000000000b",
  userA: "e2e0e2e0-1000-4000-8000-00000000000a", // admin of A, anchors line A
  userB: "e2e0e2e0-1000-4000-8000-00000000000b", // admin of B, anchors line B
  userC: "e2e0e2e0-1000-4000-8000-00000000000c", // plain member of A, no line
  userD: "e2e0e2e0-1000-4000-8000-00000000000d", // member of A AND B
  emailA: "ana@e2e.example.com",
  emailB: "beau@e2e.example.com",
  emailC: "cy@e2e.example.com",
  emailD: "dua@e2e.example.com",
  password: "e2e-weekroost-password", // ≥ the minPasswordLength policy (10)
  season: 2027,
  seasonWeekCount: 52, // 2027 is a 52-week ISO season
  firstWeek: "2027-01-05", // season's first canonical Tuesday
  openWeek: "2027-01-12",
  cabinA: "Pinecrest Cabin",
  cabinB: "Birchwood Cabin",
  lineA: "Rivera — Elena line",
  lineB: "Okafor — Tunde line",
} as const;

/** Drop every fixture row (children first; the tenants cascade covers the
 *  tenant-owned tables, identity rows go explicitly). Idempotent. */
export async function cleanFixtures(): Promise<void> {
  const sql = postgres(OWNER_URL, { max: 1 });
  try {
    const tenants = [SEED.tenantA, SEED.tenantB];
    const users = [SEED.userA, SEED.userB, SEED.userC, SEED.userD];
    await sql`delete from week_reservations where tenant_id in ${sql(tenants)}`;
    await sql`delete from households where tenant_id in ${sql(tenants)}`;
    await sql`delete from cabins where tenant_id in ${sql(tenants)}`;
    await sql`delete from memberships where tenant_id in ${sql(tenants)}`;
    await sql`delete from tenants where id in ${sql(tenants)}`;
    await sql`delete from session where user_id in ${sql(users)}`;
    await sql`delete from account where user_id in ${sql(users)}`;
    await sql`delete from "user" where id in ${sql(users)}`;
  } finally {
    await sql.end();
  }
}

/** Seed tenant A + tenant B the way the identity suites do: verified users
 *  with credential accounts (better-auth's own password hash), tenant roots
 *  inserted as the owner role, one allocation on A's cabin so the grid mixes
 *  an allocated week with materialized open weeks, and the full season's open
 *  weeks materialized on both cabins (the grid GET no longer writes — see the
 *  file header). */
export async function seedFixtures(): Promise<void> {
  await cleanFixtures();
  const sql = postgres(OWNER_URL, { max: 1 });
  try {
    const hash = await hashPassword(SEED.password);
    for (const [id, email] of [
      [SEED.userA, SEED.emailA],
      [SEED.userB, SEED.emailB],
      [SEED.userC, SEED.emailC],
      [SEED.userD, SEED.emailD],
    ] as const) {
      await sql`
        insert into "user" (id, name, email, email_verified)
        values (${id}, ${email}, ${email}, true)`;
      await sql`
        insert into account (id, account_id, provider_id, user_id, password)
        values (${randomUUID()}, ${id}, 'credential', ${id}, ${hash})`;
    }

    await sql`
      insert into tenants (id, name, timezone) values
        (${SEED.tenantA}, 'Rivera Family', 'America/Mazatlan'),
        (${SEED.tenantB}, 'Okafor Family', 'America/Mazatlan')`;
    const cabins: { id: string; tenant_id: string }[] = await sql`
      insert into cabins (tenant_id, name) values
        (${SEED.tenantA}, ${SEED.cabinA}),
        (${SEED.tenantB}, ${SEED.cabinB})
      returning id, tenant_id`;
    const cabinA = cabins.find((c) => c.tenant_id === SEED.tenantA)!.id;
    const cabinB = cabins.find((c) => c.tenant_id === SEED.tenantB)!.id;
    await sql`
      insert into households (tenant_id, name, anchor_user_id) values
        (${SEED.tenantA}, ${SEED.lineA}, ${SEED.userA}),
        (${SEED.tenantB}, ${SEED.lineB}, ${SEED.userB})`;
    await sql`
      insert into memberships (tenant_id, user_id, role) values
        (${SEED.tenantA}, ${SEED.userA}, 'admin'),
        (${SEED.tenantA}, ${SEED.userC}, 'member'),
        (${SEED.tenantA}, ${SEED.userD}, 'member'),
        (${SEED.tenantB}, ${SEED.userB}, 'admin'),
        (${SEED.tenantB}, ${SEED.userD}, 'member')`;

    // One allocation on A's cabin, consent `notice`: the anchor's badge and a
    // non-anchor member's badge must derive differently (policy rules 4a/5).
    // The household sub-select is tenant-filtered so a same-named household
    // under another tenant can never match (deterministic by construction,
    // not by fixture-name luck).
    await sql`
      insert into week_reservations
        (tenant_id, cabin_id, household_id, consent_mode, week_start)
      values
        (${SEED.tenantA}, ${cabinA},
         (select id from households
           where name = ${SEED.lineA} and tenant_id = ${SEED.tenantA}),
         'notice', ${SEED.firstWeek})`;

    // Materialize the season's open weeks on BOTH cabins — exactly what the
    // grid route used to guarantee on load (M2c follow-up #3 moved that write
    // into an admin-gated action, so the SEED now provides it: the spec seeds
    // what it asserts). ON CONFLICT DO NOTHING mirrors materializeSeason's
    // gap-fill semantics — the allocated week above stands untouched.
    const weeks = seasonWeekStarts(SEED.season);
    for (const [tenantId, cabinId] of [
      [SEED.tenantA, cabinA],
      [SEED.tenantB, cabinB],
    ] as const) {
      for (const weekStart of weeks) {
        await sql`
          insert into week_reservations
            (tenant_id, cabin_id, household_id, owner_user_id, consent_mode, week_start)
          values
            (${tenantId}, ${cabinId}, null, null, 'auto', ${weekStart})
          on conflict (tenant_id, cabin_id, week_start) do nothing`;
      }
    }
  } finally {
    await sql.end();
  }
}
