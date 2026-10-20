CREATE INDEX IF NOT EXISTS "care_outcome_review_created_idx" ON "care_outcome_review" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "profile_outcome_period_end_idx" ON "profile_outcome" USING btree ("period_end");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "rro_transition_created_idx" ON "rro_transition" USING btree ("created_at");