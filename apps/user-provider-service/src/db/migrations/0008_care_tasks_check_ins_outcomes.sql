CREATE TYPE "public"."care_plan_task_status" AS ENUM('active', 'superseded');--> statement-breakpoint
CREATE TYPE "public"."check_in_source" AS ENUM('patient', 'caregiver', 'clinician');--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "care_plan_check_in" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"profile_id" uuid NOT NULL,
	"care_plan_id" uuid NOT NULL,
	"checked_in_by_user_id" uuid NOT NULL,
	"check_in_date" date NOT NULL,
	"entries" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"wellbeing_score" smallint,
	"note" text,
	"source" "check_in_source" NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "care_plan_check_in_profile_date_unique" UNIQUE("profile_id","check_in_date"),
	CONSTRAINT "care_plan_check_in_wellbeing_range" CHECK ("care_plan_check_in"."wellbeing_score" IS NULL OR "care_plan_check_in"."wellbeing_score" BETWEEN 1 AND 5),
	CONSTRAINT "care_plan_check_in_note_length" CHECK ("care_plan_check_in"."note" IS NULL OR char_length("care_plan_check_in"."note") <= 2000)
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "care_plan_task" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"profile_id" uuid NOT NULL,
	"care_plan_id" uuid NOT NULL,
	"plan_version_id" uuid NOT NULL,
	"version" integer NOT NULL,
	"item_key" varchar(120) NOT NULL,
	"label" varchar(200) NOT NULL,
	"category" varchar(60),
	"frequency" varchar(20) NOT NULL,
	"target_count" integer NOT NULL,
	"instructions" text,
	"status" "care_plan_task_status" DEFAULT 'active' NOT NULL,
	"active_from" timestamp with time zone DEFAULT now() NOT NULL,
	"superseded_at" timestamp with time zone,
	CONSTRAINT "care_plan_task_plan_version_item_unique" UNIQUE("care_plan_id","version","item_key")
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "check_in_reminder_log" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"profile_id" uuid NOT NULL,
	"reminder_date" date NOT NULL,
	"notification_status" varchar(20) NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "check_in_reminder_log_profile_date_unique" UNIQUE("profile_id","reminder_date")
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "clinician_note" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"profile_id" uuid NOT NULL,
	"author_user_id" uuid NOT NULL,
	"author_role" "care_team_role" NOT NULL,
	"body" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "clinician_note_body_length" CHECK (char_length("clinician_note"."body") BETWEEN 1 AND 5000)
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "profile_outcome" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"profile_id" uuid NOT NULL,
	"period_start" date NOT NULL,
	"period_end" date NOT NULL,
	"adherence_pct" numeric(5, 2),
	"check_in_count" integer NOT NULL,
	"rro_state" "rro_state_value" NOT NULL,
	"domain_statuses" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"plan_version" integer,
	"computed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "profile_outcome_profile_period_unique" UNIQUE("profile_id","period_start","period_end")
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "care_plan_task_profile_status_idx" ON "care_plan_task" USING btree ("profile_id","status");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "clinician_note_profile_idx" ON "clinician_note" USING btree ("profile_id","created_at");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "profile_outcome_profile_idx" ON "profile_outcome" USING btree ("profile_id","period_end");--> statement-breakpoint
-- Plans approved before this migration have no task rows. Give the version in effect of every
-- active plan its tasks, dated from the approval, so check-ins work on existing plans.
INSERT INTO "care_plan_task" ("profile_id", "care_plan_id", "plan_version_id", "version", "item_key", "label", "category", "frequency", "target_count", "instructions", "status", "active_from")
SELECT p."profile_id", p."id", v."id", v."version", i->>'item_key', i->>'label', i->>'category', i->>'frequency', (i->>'target_count')::int, i->>'instructions', 'active', COALESCE(v."approved_at", now())
FROM "care_plans" p
JOIN "care_plan_versions" v ON v."care_plan_id" = p."id" AND v."version" = p."current_version" AND v."status" = 'approved'
CROSS JOIN LATERAL jsonb_array_elements(v."items") AS i
WHERE p."status" = 'active'
ON CONFLICT DO NOTHING;--> statement-breakpoint
-- Notes and check-ins are append-only in the database, not by convention (same function as
-- enforce-append-only.sql, which installs it for the audit tables).
CREATE OR REPLACE FUNCTION reject_audit_mutation() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'Table % is append-only: % is not permitted', TG_TABLE_NAME, TG_OP
    USING ERRCODE = 'insufficient_privilege';
END;
$$ LANGUAGE plpgsql;--> statement-breakpoint
DROP TRIGGER IF EXISTS clinician_note_append_only ON clinician_note;--> statement-breakpoint
CREATE TRIGGER clinician_note_append_only BEFORE UPDATE OR DELETE ON clinician_note FOR EACH ROW EXECUTE FUNCTION reject_audit_mutation();--> statement-breakpoint
DROP TRIGGER IF EXISTS care_plan_check_in_append_only ON care_plan_check_in;--> statement-breakpoint
CREATE TRIGGER care_plan_check_in_append_only BEFORE UPDATE OR DELETE ON care_plan_check_in FOR EACH ROW EXECUTE FUNCTION reject_audit_mutation();
