CREATE TYPE "public"."care_plan_status" AS ENUM('draft', 'active', 'archived');--> statement-breakpoint
CREATE TYPE "public"."care_plan_version_status" AS ENUM('draft', 'approved', 'superseded');--> statement-breakpoint
CREATE TYPE "public"."care_team_removed_reason" AS ENUM('lead_removed', 'owner_removed', 'profile_deactivated', 'admin_removed');--> statement-breakpoint
CREATE TYPE "public"."care_team_role" AS ENUM('lead', 'doctor', 'physiotherapist', 'nutrition', 'coach', 'ancillary');--> statement-breakpoint
CREATE TYPE "public"."care_team_status" AS ENUM('pending_consent', 'active', 'removed');--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "care_plan_versions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"care_plan_id" uuid NOT NULL,
	"version" integer NOT NULL,
	"status" "care_plan_version_status" DEFAULT 'draft' NOT NULL,
	"title" varchar(200) NOT NULL,
	"summary" text,
	"items" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"notes_for_patient" text,
	"created_by" uuid NOT NULL,
	"approved_by" uuid,
	"approved_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "care_plan_versions_plan_version_unique" UNIQUE("care_plan_id","version")
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "care_plans" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"profile_id" uuid NOT NULL,
	"status" "care_plan_status" DEFAULT 'draft' NOT NULL,
	"current_version" integer DEFAULT 1 NOT NULL,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "care_team_audit" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"membership_id" uuid NOT NULL,
	"profile_id" uuid NOT NULL,
	"action" varchar(30) NOT NULL,
	"actor_user_id" uuid NOT NULL,
	"metadata" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "care_team_member" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"profile_id" uuid NOT NULL,
	"provider_user_id" uuid NOT NULL,
	"role" "care_team_role" NOT NULL,
	"is_lead" boolean DEFAULT false NOT NULL,
	"status" "care_team_status" DEFAULT 'pending_consent' NOT NULL,
	"consent_id" uuid,
	"added_by" uuid NOT NULL,
	"removed_by" uuid,
	"removed_at" timestamp with time zone,
	"removed_reason" "care_team_removed_reason",
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "care_plan_versions_plan_idx" ON "care_plan_versions" USING btree ("care_plan_id","status");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "care_plans_profile_status_idx" ON "care_plans" USING btree ("profile_id","status");--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "care_plans_one_active_idx" ON "care_plans" USING btree ("profile_id") WHERE "care_plans"."status" = 'active';--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "care_team_audit_profile_idx" ON "care_team_audit" USING btree ("profile_id","created_at");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "care_team_audit_membership_idx" ON "care_team_audit" USING btree ("membership_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "care_team_member_profile_status_idx" ON "care_team_member" USING btree ("profile_id","status");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "care_team_member_provider_status_idx" ON "care_team_member" USING btree ("provider_user_id","status");--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "care_team_member_one_lead_idx" ON "care_team_member" USING btree ("profile_id") WHERE "care_team_member"."is_lead" = true AND "care_team_member"."status" = 'active';--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "care_team_member_live_seat_idx" ON "care_team_member" USING btree ("profile_id","provider_user_id") WHERE "care_team_member"."status" <> 'removed';