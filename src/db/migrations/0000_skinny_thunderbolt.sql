CREATE TABLE "cabins" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"name" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "households" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"name" text NOT NULL,
	"anchor_user_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "tenants" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"timezone" text DEFAULT 'UTC' NOT NULL,
	"settings" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "week_reservations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"cabin_id" uuid NOT NULL,
	"household_id" uuid,
	"owner_user_id" uuid,
	"week_start" date NOT NULL,
	"consent_mode" text DEFAULT 'auto' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "week_reservations_week_start_is_tuesday" CHECK (extract(isodow from "week_reservations"."week_start") = 2),
	CONSTRAINT "week_reservations_consent_mode_valid" CHECK ("week_reservations"."consent_mode" in ('auto', 'notice', 'approval')),
	CONSTRAINT "week_reservations_open_week_is_auto" CHECK (("week_reservations"."household_id" is null and "week_reservations"."consent_mode" = 'auto') or "week_reservations"."household_id" is not null)
);
--> statement-breakpoint
ALTER TABLE "cabins" ADD CONSTRAINT "cabins_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "households" ADD CONSTRAINT "households_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "week_reservations" ADD CONSTRAINT "week_reservations_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "week_reservations" ADD CONSTRAINT "week_reservations_cabin_id_cabins_id_fk" FOREIGN KEY ("cabin_id") REFERENCES "public"."cabins"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "week_reservations" ADD CONSTRAINT "week_reservations_household_id_households_id_fk" FOREIGN KEY ("household_id") REFERENCES "public"."households"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "cabins_tenant_name_key" ON "cabins" USING btree ("tenant_id","name");--> statement-breakpoint
CREATE UNIQUE INDEX "households_tenant_name_key" ON "households" USING btree ("tenant_id","name");--> statement-breakpoint
CREATE UNIQUE INDEX "week_reservations_tenant_cabin_week_key" ON "week_reservations" USING btree ("tenant_id","cabin_id","week_start");
--> statement-breakpoint

-- ─── Row-level security (hand-written appendix) ─────────────────────────────────
-- The installed drizzle-orm (0.45.x) cannot express RLS DDL, so the security
-- layer lives here as a reviewed appendix to the generated migration.
-- Rules (PLAN §4, ARCHITECTURE "Tenancy & authorization"):
--  * Every table in this schema is tenant-owned and gets RLS ENABLED + FORCED
--    (FORCE binds the table owner too, so enforcement never depends on the
--    owner being a separate superuser).
--  * Policies are keyed on the `app.tenant_id` GUC, set per transaction by
--    src/db/client.ts (withTenant → set_config(..., true)).
--  * Fail-closed: current_setting('app.tenant_id', true) is NULL when unset,
--    the comparison yields NULL, and the policy admits zero rows — with no
--    tenant context the request role can neither read nor write anything.
--  * `tenants` is the tenant root: its policy keys on the row's own id.
--  * Table privileges for weekroost_app come from compose/init/001-roles.sql
--    (ALTER DEFAULT PRIVILEGES), not from this migration.

ALTER TABLE "tenants" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "tenants" FORCE ROW LEVEL SECURITY;
ALTER TABLE "households" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "households" FORCE ROW LEVEL SECURITY;
ALTER TABLE "cabins" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "cabins" FORCE ROW LEVEL SECURITY;
ALTER TABLE "week_reservations" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "week_reservations" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "tenants" AS PERMISSIVE FOR ALL TO PUBLIC
  USING (id = current_setting('app.tenant_id', true)::uuid)
  WITH CHECK (id = current_setting('app.tenant_id', true)::uuid);
--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "households" AS PERMISSIVE FOR ALL TO PUBLIC
  USING (tenant_id = current_setting('app.tenant_id', true)::uuid)
  WITH CHECK (tenant_id = current_setting('app.tenant_id', true)::uuid);
--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "cabins" AS PERMISSIVE FOR ALL TO PUBLIC
  USING (tenant_id = current_setting('app.tenant_id', true)::uuid)
  WITH CHECK (tenant_id = current_setting('app.tenant_id', true)::uuid);
--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "week_reservations" AS PERMISSIVE FOR ALL TO PUBLIC
  USING (tenant_id = current_setting('app.tenant_id', true)::uuid)
  WITH CHECK (tenant_id = current_setting('app.tenant_id', true)::uuid);