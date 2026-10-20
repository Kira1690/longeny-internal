CREATE TABLE IF NOT EXISTS "care_outcome_review" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"profile_id" uuid NOT NULL,
	"decision" varchar(40) NOT NULL,
	"note" text NOT NULL,
	"reviewed_by_user_id" uuid NOT NULL,
	"rro_state" "rro_state_value" NOT NULL,
	"plan_version" integer,
	"review_point" jsonb NOT NULL,
	"resolved_reassessment_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "care_outcome_review_decision_check" CHECK ("care_outcome_review"."decision" IN ('continue','adjust_plan','step_back_review','discharge_to_optimise_monitoring')),
	CONSTRAINT "care_outcome_review_note_check" CHECK (char_length(btrim("care_outcome_review"."note")) BETWEEN 1 AND 2000)
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "reassessment_trigger" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"profile_id" uuid NOT NULL,
	"reason" varchar(30) NOT NULL,
	"source_ref" varchar(120) NOT NULL,
	"status" varchar(10) DEFAULT 'pending' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"done_at" timestamp with time zone,
	"done_by_user_id" uuid,
	"done_note" text,
	"resolved_by_review_id" uuid,
	CONSTRAINT "reassessment_trigger_reason_check" CHECK ("reassessment_trigger"."reason" IN ('observation_period','new_report','check_in')),
	CONSTRAINT "reassessment_trigger_status_check" CHECK ("reassessment_trigger"."status" IN ('pending','done')),
	CONSTRAINT "reassessment_trigger_done_check" CHECK (("reassessment_trigger"."status" = 'pending' AND "reassessment_trigger"."done_at" IS NULL AND "reassessment_trigger"."done_by_user_id" IS NULL AND "reassessment_trigger"."done_note" IS NULL AND "reassessment_trigger"."resolved_by_review_id" IS NULL) OR ("reassessment_trigger"."status" = 'done' AND "reassessment_trigger"."done_at" IS NOT NULL AND "reassessment_trigger"."done_by_user_id" IS NOT NULL)),
	CONSTRAINT "reassessment_trigger_note_check" CHECK ("reassessment_trigger"."done_note" IS NULL OR char_length("reassessment_trigger"."done_note") BETWEEN 1 AND 2000)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "care_outcome_review_profile_idx" ON "care_outcome_review" USING btree ("profile_id","created_at");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "reassessment_trigger_profile_idx" ON "reassessment_trigger" USING btree ("profile_id","status","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "reassessment_trigger_one_pending_idx" ON "reassessment_trigger" USING btree ("profile_id","reason") WHERE "reassessment_trigger"."status" = 'pending';--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "reassessment_trigger_period_once_idx" ON "reassessment_trigger" USING btree ("profile_id","source_ref") WHERE "reassessment_trigger"."reason" = 'observation_period';--> statement-breakpoint
-- care_outcome_review is append-only: a review is never edited or deleted.
CREATE OR REPLACE FUNCTION care_outcome_review_guard() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'Table % is append-only: % is not permitted', TG_TABLE_NAME, TG_OP
    USING ERRCODE = 'insufficient_privilege';
END;
$$ LANGUAGE plpgsql;--> statement-breakpoint
DROP TRIGGER IF EXISTS care_outcome_review_guard ON care_outcome_review;--> statement-breakpoint
CREATE TRIGGER care_outcome_review_guard BEFORE UPDATE OR DELETE ON care_outcome_review FOR EACH ROW EXECUTE FUNCTION care_outcome_review_guard();--> statement-breakpoint
-- reassessment_trigger: DELETE is never allowed; the one UPDATE is pending -> done, and the
-- identity columns (profile, reason, source, created_at) never change. CHECK
-- reassessment_trigger_done_check makes "done" carry who and when.
CREATE OR REPLACE FUNCTION reassessment_trigger_guard() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Table % is append-only: DELETE is not permitted', TG_TABLE_NAME
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF OLD.status = 'pending' AND NEW.status = 'done'
     AND NEW.id = OLD.id
     AND NEW.profile_id = OLD.profile_id
     AND NEW.reason = OLD.reason
     AND NEW.source_ref = OLD.source_ref
     AND NEW.created_at = OLD.created_at THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'Table %: only pending -> done is permitted, and nothing else may change', TG_TABLE_NAME
    USING ERRCODE = 'insufficient_privilege';
END;
$$ LANGUAGE plpgsql;--> statement-breakpoint
DROP TRIGGER IF EXISTS reassessment_trigger_guard ON reassessment_trigger;--> statement-breakpoint
CREATE TRIGGER reassessment_trigger_guard BEFORE UPDATE OR DELETE ON reassessment_trigger FOR EACH ROW EXECUTE FUNCTION reassessment_trigger_guard();
