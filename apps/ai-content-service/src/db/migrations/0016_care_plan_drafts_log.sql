CREATE TABLE IF NOT EXISTS "care_plan_drafts_log" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"profile_id" uuid NOT NULL,
	"requested_by_auth_id" uuid NOT NULL,
	"provider" "ai_provider" NOT NULL,
	"model_id" varchar(100),
	"prompt_version" varchar(40) NOT NULL,
	"source_section_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"domain_classification_id" uuid,
	"plan_version_id" uuid,
	"items_count" integer NOT NULL,
	"fallback_from" varchar(20),
	"fallback_reason" varchar(200),
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "care_plan_drafts_log_profile_idx" ON "care_plan_drafts_log" USING btree ("profile_id","created_at");