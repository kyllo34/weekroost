import { randomUUID } from "node:crypto";

import { hashPassword } from "better-auth/crypto";
import type { ISql } from "postgres";

/**
 * Shared fixture helpers for the two seeders in this repo (M6a-1 extraction
 * from `e2e/seed.ts` — PLAN §11 fiction-safety applies to everything here):
 *
 *   - `e2e/seed.ts`          — the Playwright browser lane's fixture tenants
 *                             (delete-before-insert; the lane owns its own
 *                             cleanup semantics);
 *   - `src/db/seedDemo.ts`   — the nightly public-demo seeder (refuse-if-
 *                             exists; never destructive).
 *
 * Both seeders insert better-auth-shaped identity rows and gap-fill a season's
 * open weeks, so those two shapes live here once. Everything is plain SQL over
 * an OWNER-role connection (identity tables carry no RLS; tenant-root writes
 * stay inside each seeder's own `app.tenant_id` scope — standing decision #4,
 * ARCHITECTURE "Provisioning role shape"). Nothing here deletes anything:
 * cleanup/refusal policy belongs to the individual seeder.
 *
 * The handle type is `ISql` — the postgres-js base every connection shape
 * (pool AND transaction handle) accepts, so both seeders can pass what they
 * hold without casts.
 */

/** Insert one verified user + its better-auth credential account.
 *
 *  Mirrors the identity-suite seeding shape (and better-auth's drizzle adapter
 *  expectations): `account.account_id` carries the user id, the provider is
 *  `credential`, and `password` is better-auth's own hash of the plaintext.
 *  Idempotence is the CALLER's concern (fixed-id lanes delete first; the demo
 *  seeder refuses wholesale if its tenant already exists). */
export async function insertCredentialUser(
  sql: ISql,
  input: { id: string; name: string; email: string; password: string },
): Promise<void> {
  const hash = await hashPassword(input.password);
  await sql`
    insert into "user" (id, name, email, email_verified)
    values (${input.id}, ${input.name}, ${input.email}, true)`;
  await sql`
    insert into account (id, account_id, provider_id, user_id, password)
    values (${randomUUID()}, ${input.id}, 'credential', ${input.id}, ${hash})`;
}

/** Gap-fill the given canonical week starts as OPEN (unallocated) weeks on one
 *  cabin — exactly the shape `materializeSeason`'s ON CONFLICT half produces
 *  (open week ⇒ household NULL, consent `auto`; the schema CHECK enforces the
 *  pairing). Allocated/owned weeks inserted earlier stand untouched: the unique
 *  `(tenant_id, cabin_id, week_start)` index makes every collision a no-op, so
 *  this is safe to run against a partially seeded season (additive only). */
export async function materializeOpenWeeks(
  sql: ISql,
  input: { tenantId: string; cabinId: string; weeks: readonly string[] },
): Promise<void> {
  for (const weekStart of input.weeks) {
    await sql`
      insert into week_reservations
        (tenant_id, cabin_id, household_id, owner_user_id, consent_mode, week_start)
      values
        (${input.tenantId}, ${input.cabinId}, null, null, 'auto', ${weekStart})
      on conflict (tenant_id, cabin_id, week_start) do nothing`;
  }
}
