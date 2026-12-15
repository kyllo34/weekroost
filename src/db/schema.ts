import { sql } from "drizzle-orm";
import {
  check,
  date,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

/**
 * Weekroost core domain schema (PLAN.md §5, M1c slice).
 *
 * Ownership rules:
 *  - `tenants` is the tenant root; every other table here is tenant-owned
 *    (`tenant_id` column) and gets row-level security in the migrations.
 *  - Identity tables (users / sessions / ...) are owned by better-auth and
 *    created by its own migrator — deliberately absent here. The `*_user_id`
 *    columns are plain uuid references resolved at the app layer (the
 *    authorize() chokepoint, M1d) until the auth schema lands.
 *
 * Time model: weeks run Tuesday → Monday; `week_start` is always a Tuesday
 * (canonical, enforced by a CHECK on ISODOW = 2). "ISO week N" is display-only.
 */

export const tenants = pgTable("tenants", {
  id: uuid("id").primaryKey().defaultRandom(),
  name: text("name").notNull(),
  /** IANA zone, e.g. "America/Mazatlan". Each tenant has one timezone (PLAN §3). */
  timezone: text("timezone").notNull().default("UTC"),
  /** Free-form tenant settings (feature toggles, notice windows, ...). */
  settings: jsonb("settings").notNull().default({}),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .notNull()
    .defaultNow()
    .$onUpdate(() => new Date()),
});

/**
 * Households are lineages (PLAN §4). `anchorUserId` is the lineage anchor —
 * the sibling whose descendants get the `notice` tier and whose approval gates
 * every other line. No FK: resolves to the better-auth user once it exists.
 */
export const households = pgTable(
  "households",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    anchorUserId: uuid("anchor_user_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (t) => [uniqueIndex("households_tenant_name_key").on(t.tenantId, t.name)],
);

/** The shared place. v1 ships one cabin per tenant; the model allows more. */
export const cabins = pgTable(
  "cabins",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (t) => [uniqueIndex("cabins_tenant_name_key").on(t.tenantId, t.name)],
);

/**
 * A claimed week slot on a cabin (the M1c slice of PLAN's allocations +
 * bookings pair; the request/approval workflow tables arrive in M3).
 *
 * Consent matrix (PLAN §3) inputs encoded here:
 *  - `householdId` — the owning lineage; NULL means the week is unallocated
 *    (open).
 *  - `consentMode` — the mode required for a member to take the week, per the
 *    matrix at the lineage level: `auto` (owner / open week), `notice` (48 h
 *    veto window for that line's descendants), `approval` (any other line;
 *    durable approval workflow, M3). `denied` is computed by the policy
 *    function (M2) and never stored.
 *  - `ownerUserId` — the member currently holding the week (plain uuid, like
 *    anchorUserId).
 *
 * Unallocated weeks are first-come-first-served (`auto`) — encoded as a CHECK.
 * One claim per cabin per week: unique (tenant, cabin, week_start) is the
 * concurrency guard (PLAN §9).
 */
export const weekReservations = pgTable(
  "week_reservations",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: uuid("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    cabinId: uuid("cabin_id")
      .notNull()
      .references(() => cabins.id, { onDelete: "cascade" }),
    householdId: uuid("household_id").references(() => households.id, {
      onDelete: "set null",
    }),
    ownerUserId: uuid("owner_user_id"),
    /** Canonical Tuesday-start week date (Tue → Mon week, PLAN §3). */
    weekStart: date("week_start").notNull(),
    consentMode: text("consent_mode").notNull().default("auto"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (t) => [
    uniqueIndex("week_reservations_tenant_cabin_week_key").on(
      t.tenantId,
      t.cabinId,
      t.weekStart,
    ),
    // Tuesday-start canonical: every stored week starts on a Tuesday (ISODOW 2).
    check(
      "week_reservations_week_start_is_tuesday",
      sql`extract(isodow from ${t.weekStart}) = 2`,
    ),
    // The matrix never stores `denied`; only the three runtime modes exist.
    check(
      "week_reservations_consent_mode_valid",
      sql`${t.consentMode} in ('auto', 'notice', 'approval')`,
    ),
    // An unallocated (open) week is first-come-first-served: always `auto`.
    check(
      "week_reservations_open_week_is_auto",
      sql`(${t.householdId} is null and ${t.consentMode} = 'auto') or ${t.householdId} is not null`,
    ),
  ],
);

export type Tenant = typeof tenants.$inferSelect;
export type Household = typeof households.$inferSelect;
export type Cabin = typeof cabins.$inferSelect;
export type WeekReservation = typeof weekReservations.$inferSelect;
