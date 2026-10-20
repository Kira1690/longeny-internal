CREATE TABLE IF NOT EXISTS "profile_red_flags" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"profile_id" uuid NOT NULL,
	"flag_key" varchar(60) NOT NULL,
	"source" varchar(20) NOT NULL,
	"raised_by_auth_id" uuid,
	"raised_at" timestamp with time zone DEFAULT now() NOT NULL,
	"note" text,
	"classification_id" uuid,
	"status" varchar(10) DEFAULT 'open' NOT NULL,
	"cleared_by_auth_id" uuid,
	"cleared_at" timestamp with time zone,
	"clear_note" text,
	CONSTRAINT "profile_red_flags_key_check" CHECK ("profile_red_flags"."flag_key" IN ('very_abnormal_glucose','severe_hypertension','acute_neurological_symptoms','unexplained_weight_loss','gi_bleeding','major_deterioration','severe_depression_or_suicidality','suspected_serious_disease','significant_medication_complication','acute','other')),
	CONSTRAINT "profile_red_flags_source_check" CHECK ("profile_red_flags"."source" IN ('classifier','clinician')),
	CONSTRAINT "profile_red_flags_status_check" CHECK ("profile_red_flags"."status" IN ('open','cleared')),
	CONSTRAINT "profile_red_flags_cleared_check" CHECK (("profile_red_flags"."status" = 'cleared' AND "profile_red_flags"."cleared_by_auth_id" IS NOT NULL AND "profile_red_flags"."cleared_at" IS NOT NULL AND "profile_red_flags"."clear_note" IS NOT NULL AND char_length("profile_red_flags"."clear_note") BETWEEN 1 AND 2000) OR ("profile_red_flags"."status" = 'open' AND "profile_red_flags"."cleared_by_auth_id" IS NULL AND "profile_red_flags"."cleared_at" IS NULL AND "profile_red_flags"."clear_note" IS NULL)),
	CONSTRAINT "profile_red_flags_source_fields_check" CHECK (("profile_red_flags"."source" = 'clinician' AND "profile_red_flags"."raised_by_auth_id" IS NOT NULL AND "profile_red_flags"."classification_id" IS NULL) OR ("profile_red_flags"."source" = 'classifier' AND "profile_red_flags"."classification_id" IS NOT NULL AND "profile_red_flags"."raised_by_auth_id" IS NULL)),
	CONSTRAINT "profile_red_flags_note_check" CHECK (("profile_red_flags"."note" IS NULL OR char_length("profile_red_flags"."note") <= 2000) AND ("profile_red_flags"."flag_key" <> 'other' OR ("profile_red_flags"."note" IS NOT NULL AND char_length("profile_red_flags"."note") >= 1))),
	CONSTRAINT "profile_red_flags_acute_classifier_check" CHECK ("profile_red_flags"."flag_key" <> 'acute' OR "profile_red_flags"."source" = 'classifier')
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "profile_red_flags_profile_status_idx" ON "profile_red_flags" USING btree ("profile_id","status");--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "profile_red_flags_classification_flag_idx" ON "profile_red_flags" USING btree ("profile_id","classification_id","flag_key") WHERE "profile_red_flags"."classification_id" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "profile_red_flags_open_classifier_idx" ON "profile_red_flags" USING btree ("profile_id","flag_key") WHERE "profile_red_flags"."status" = 'open' AND "profile_red_flags"."source" = 'classifier';--> statement-breakpoint
-- Append-only, with one exception: an open flag may be cleared once (open -> cleared, with who,
-- when and why), and nothing else about the row may change. DELETE is never allowed. The CHECK
-- profile_red_flags_cleared_check makes "cleared" carry its three clearing fields.
CREATE OR REPLACE FUNCTION profile_red_flags_guard() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Table % is append-only: DELETE is not permitted', TG_TABLE_NAME
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF OLD.status = 'open' AND NEW.status = 'cleared'
     AND NEW.id = OLD.id
     AND NEW.profile_id = OLD.profile_id
     AND NEW.flag_key = OLD.flag_key
     AND NEW.source = OLD.source
     AND NEW.raised_by_auth_id IS NOT DISTINCT FROM OLD.raised_by_auth_id
     AND NEW.raised_at = OLD.raised_at
     AND NEW.note IS NOT DISTINCT FROM OLD.note
     AND NEW.classification_id IS NOT DISTINCT FROM OLD.classification_id THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'Table %: only open -> cleared is permitted, and nothing else may change', TG_TABLE_NAME
    USING ERRCODE = 'insufficient_privilege';
END;
$$ LANGUAGE plpgsql;--> statement-breakpoint
DROP TRIGGER IF EXISTS profile_red_flags_guard ON profile_red_flags;--> statement-breakpoint
CREATE TRIGGER profile_red_flags_guard BEFORE UPDATE OR DELETE ON profile_red_flags FOR EACH ROW EXECUTE FUNCTION profile_red_flags_guard();
