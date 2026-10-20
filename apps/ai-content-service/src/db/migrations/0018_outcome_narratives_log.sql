CREATE TABLE IF NOT EXISTS "outcome_narratives_log" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"profile_id" uuid NOT NULL,
	"requested_by_auth_id" uuid NOT NULL,
	"provider" "ai_provider" NOT NULL,
	"model_id" varchar(100),
	"prompt_version" varchar(40) NOT NULL,
	"fallback_from" varchar(20),
	"fallback_reason" varchar(200),
	"narrative" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "outcome_narratives_log_profile_idx" ON "outcome_narratives_log" USING btree ("profile_id","created_at");