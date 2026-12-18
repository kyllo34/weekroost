CREATE TABLE "annual_draft_picks" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"draft_id" uuid NOT NULL,
	"household_id" uuid NOT NULL,
	"week_start" date NOT NULL,
	"source" text NOT NULL,
	"submitted_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "annual_draft_picks_week_start_is_tuesday" CHECK (extract(isodow from "annual_draft_picks"."week_start") = 2),
	CONSTRAINT "annual_draft_picks_source_valid" CHECK ("annual_draft_picks"."source" in ('picked', 'fallback'))
);
--> statement-breakpoint
CREATE TABLE "annual_drafts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"season_year" integer NOT NULL,
	"status" text DEFAULT 'collecting' NOT NULL,
	"session_deadline" timestamp with time zone NOT NULL,
	"started_by" uuid,
	"closed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "annual_drafts_tenant_id_id_key" UNIQUE("tenant_id","id"),
	CONSTRAINT "annual_drafts_status_valid" CHECK ("annual_drafts"."status" in ('collecting', 'closed')),
	CONSTRAINT "annual_drafts_season_year_positive" CHECK ("annual_drafts"."season_year" > 0)
);
--> statement-breakpoint
ALTER TABLE "annual_draft_picks" ADD CONSTRAINT "annual_draft_picks_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "annual_draft_picks" ADD CONSTRAINT "annual_draft_picks_tenant_draft_fk" FOREIGN KEY ("tenant_id","draft_id") REFERENCES "public"."annual_drafts"("tenant_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "annual_draft_picks" ADD CONSTRAINT "annual_draft_picks_tenant_household_fk" FOREIGN KEY ("tenant_id","household_id") REFERENCES "public"."households"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "annual_drafts" ADD CONSTRAINT "annual_drafts_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "annual_drafts" ADD CONSTRAINT "annual_drafts_started_by_user_id_fk" FOREIGN KEY ("started_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "annual_draft_picks_draft_household_week_key" ON "annual_draft_picks" USING btree ("tenant_id","draft_id","household_id","week_start");--> statement-breakpoint
CREATE UNIQUE INDEX "annual_drafts_tenant_season_year_key" ON "annual_drafts" USING btree ("tenant_id","season_year");
--> statement-breakpoint

-- ─── Row-level security appendix (M5b-1, hand-written) ────────────────────────────
-- Same rules as the M1c/M1d/M4 appendices (PLAN §4, ARCHITECTURE "Tenancy &
-- authorization"): FORCE'd, GUC-keyed, fail-closed tenant isolation.
--  * Both new tables are tenant-owned → the standard tenant_isolation policy.
--  * Least privilege beyond the default grants (compose/init/001-roles.sql
--    gives weekroost_app SELECT/INSERT/UPDATE/DELETE on new tables): the picks
--    table is APPEND-ONLY — its rows are the durable receipt of what each
--    session decided, and corrections happen by publishing nothing or opening a
--    new draft, never by editing history. The request role gets DELETE revoked
--    there (same shape as M4's delivery/subscription revokes). `annual_drafts`
--    keeps full DML: its lifecycle IS an UPDATE (collecting → closed, via
--    publishDraft's conditional flip), and it is not an audit-trail table.

ALTER TABLE "annual_drafts" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "annual_drafts" FORCE ROW LEVEL SECURITY;
ALTER TABLE "annual_draft_picks" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "annual_draft_picks" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "annual_drafts" AS PERMISSIVE FOR ALL TO PUBLIC
  USING (tenant_id = current_setting('app.tenant_id', true)::uuid)
  WITH CHECK (tenant_id = current_setting('app.tenant_id', true)::uuid);
--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "annual_draft_picks" AS PERMISSIVE FOR ALL TO PUBLIC
  USING (tenant_id = current_setting('app.tenant_id', true)::uuid)
  WITH CHECK (tenant_id = current_setting('app.tenant_id', true)::uuid);
--> statement-breakpoint
REVOKE DELETE ON "annual_draft_picks" FROM weekroost_app;
