import { readFileSync } from "node:fs";
import { join } from "node:path";

import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import postgres, { type Sql } from "postgres";

/**
 * Shared scaffolding for the DB integration suites (tenant.test.ts,
 * identity.test.ts). Each suite creates its own scratch database, bootstraps
 * it with the very same compose/init/001-roles.sql the dev container runs
 * (single canonical bootstrap path), and applies src/db/migrations there.
 * Requires the dev stack up (`npm run services:up`); credentials are the
 * disposable dev defaults.
 */

/**
 * vitest, unlike `next dev`, does not load .env — but the env contract is
 * the repo's (DATABASE_URL / DATABASE_APP_URL, see .env.example). Read it
 * here so `npm run test` honors whatever .env the machine has, then fall
 * back to the disposable compose/dev.yml defaults.
 */
export function loadDevEnv(): void {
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

export const OWNER_URL =
  process.env.DATABASE_URL ??
  "postgresql://weekroost:weekroost@localhost:5432/weekroost";
export const APP_URL =
  process.env.DATABASE_APP_URL ??
  "postgresql://weekroost_app:weekroost_app@localhost:5432/weekroost";

/** Swap the database segment of a dev URL. */
export function withDatabase(url: string, db: string): string {
  return url.replace(/\/[^/?]+(?=\?|$)/, `/${db}`);
}

export interface Scratch {
  name: string;
  /** Owner-role URL of the scratch database. */
  ownerUrl: string;
  /** Request-role URL of the scratch database. */
  appUrl: string;
  /** Manager connection (the dev database) — keep for teardown. */
  admin: Sql;
}

/**
 * Recreate `db` from zero: drop, create, run the canonical role bootstrap,
 * grant the request role CONNECT on the scratch, and apply the migrations.
 */
export async function recreateScratch(db: string): Promise<Scratch> {
  const admin = postgres(OWNER_URL, { max: 1 });
  // The role bootstrap mutates CLUSTER-wide catalog rows; parallel test files
  // running this at once collide with "tuple concurrently updated" (observed
  // 2026-12-19/22/23). Serialize scratch creation with an advisory lock on
  // the dev database; each recreate is ~1s, so the serialization is cheap.
  await admin`select pg_advisory_lock(hashtext('weekroost-scratch-setup'))`;
  try {
    await admin`select pg_terminate_backend(pid) from pg_stat_activity where datname = ${db}`;
    await admin`drop database if exists ${admin.identifier(db)} with (force)`;
    await admin`create database ${admin.identifier(db)}`;

    const ownerUrl = withDatabase(OWNER_URL, db);
    const appUrl = withDatabase(APP_URL, db);

    // Same bootstrap the dev container's entrypoint runs on first init.
    const bootstrap = readFileSync(
      join(process.cwd(), "compose", "init", "001-roles.sql"),
      "utf8",
    );
    const boot = postgres(ownerUrl, { max: 1 });
    await boot.unsafe(bootstrap);
    // The bootstrap SQL names the dev database for CONNECT; cover the scratch.
    await boot`grant connect on database ${boot.identifier(db)} to weekroost_app`;
    await boot.end();

    // Migration acceptance: empty database → full schema, clean run.
    const seed = postgres(ownerUrl, { max: 1 });
    await migrate(drizzle(seed), {
      migrationsFolder: join(process.cwd(), "src/db/migrations"),
    });
    await seed.end();

    return { name: db, ownerUrl, appUrl, admin };
  } finally {
    await admin`select pg_advisory_unlock(hashtext('weekroost-scratch-setup'))`;
  }
}

/** Terminate stragglers and drop the scratch database. */
export async function dropScratch(scratch: Scratch): Promise<void> {
  await scratch.admin`select pg_terminate_backend(pid) from pg_stat_activity where datname = ${scratch.name}`;
  await scratch.admin`drop database if exists ${scratch.admin.identifier(scratch.name)} with (force)`;
  await scratch.admin.end();
}
