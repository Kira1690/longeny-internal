ALTER TABLE "rro_state" ADD COLUMN "suggested_classification_id" uuid;--> statement-breakpoint
ALTER TABLE "rro_state" ADD COLUMN "suggested_rationale" text;--> statement-breakpoint
-- Physician-confirm gate (framework section 13): the AI classifier only suggests, so no new
-- rro_transition row may name it as the source. NOT VALID keeps any history written before the
-- gate (production may hold some) while every INSERT and UPDATE from now on is checked.
-- Not declared in schema.ts: drizzle cannot express NOT VALID.
ALTER TABLE "rro_transition" ADD CONSTRAINT "rro_transition_no_ai_source" CHECK ("source" <> 'ai_classifier') NOT VALID;
