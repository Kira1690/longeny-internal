CREATE TYPE "public"."rro_domain" AS ENUM('metabolic', 'cardiovascular', 'liver', 'gut', 'muscle_function', 'brain_mental', 'sleep_recovery', 'nutrition_lifestyle');--> statement-breakpoint
CREATE TYPE "public"."rro_domain_status" AS ENUM('reverse', 'restore', 'optimise', 'acute', 'insufficient_data');--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "rro_domain_state" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"profile_id" uuid NOT NULL,
	"domain" "rro_domain" NOT NULL,
	"score" smallint,
	"status" "rro_domain_status" DEFAULT 'insufficient_data' NOT NULL,
	"baseline_status" "rro_domain_status",
	"status_90d" "rro_domain_status",
	"goal_status" "rro_domain_status",
	"basis" jsonb,
	"set_by" varchar(50) DEFAULT 'system' NOT NULL,
	"set_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "rro_domain_state_profile_domain_unique" UNIQUE("profile_id","domain"),
	CONSTRAINT "rro_domain_state_score_range" CHECK ("rro_domain_state"."score" IS NULL OR "rro_domain_state"."score" BETWEEN 0 AND 4)
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "rro_domain_transition" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"profile_id" uuid NOT NULL,
	"domain" "rro_domain" NOT NULL,
	"from_status" "rro_domain_status",
	"to_status" "rro_domain_status" NOT NULL,
	"from_score" smallint,
	"to_score" smallint,
	"reason" text,
	"source" varchar(50) DEFAULT 'system' NOT NULL,
	"metadata" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "rro_state" ADD COLUMN "review_required" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "rro_state" ADD COLUMN "review_reason" text;--> statement-breakpoint
ALTER TABLE "rro_state" ADD COLUMN "suggested_state" "rro_state_value";--> statement-breakpoint
ALTER TABLE "rro_state" ADD COLUMN "suggested_by" varchar(50);--> statement-breakpoint
ALTER TABLE "rro_state" ADD COLUMN "suggested_at" timestamp with time zone;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "rro_domain_state_profile_idx" ON "rro_domain_state" USING btree ("profile_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "rro_domain_transition_profile_domain_idx" ON "rro_domain_transition" USING btree ("profile_id","domain","created_at");