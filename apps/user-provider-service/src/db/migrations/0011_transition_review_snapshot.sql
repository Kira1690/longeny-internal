ALTER TABLE "rro_transition" ADD COLUMN "review_snapshot" jsonb;--> statement-breakpoint
ALTER TABLE "rro_transition" ADD COLUMN "override_of_review" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "rro_transition" ADD CONSTRAINT "rro_transition_override_has_snapshot" CHECK (NOT "rro_transition"."override_of_review" OR "rro_transition"."review_snapshot" IS NOT NULL);