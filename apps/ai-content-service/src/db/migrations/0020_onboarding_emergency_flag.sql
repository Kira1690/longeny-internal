ALTER TABLE "onboarding_sessions" ADD COLUMN "emergency_flagged_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "onboarding_sessions" ADD COLUMN "emergency_cue" varchar(40);