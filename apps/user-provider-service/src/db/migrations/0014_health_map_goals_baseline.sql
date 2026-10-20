CREATE TABLE IF NOT EXISTS "profile_domain_goal" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"profile_id" uuid NOT NULL,
	"domain" "rro_domain" NOT NULL,
	"target_status" varchar(20) NOT NULL,
	"note" text,
	"set_by_user_id" uuid NOT NULL,
	"set_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "profile_domain_goal_target_check" CHECK ("profile_domain_goal"."target_status" IN ('restore','optimise')),
	CONSTRAINT "profile_domain_goal_note_check" CHECK ("profile_domain_goal"."note" IS NULL OR char_length("profile_domain_goal"."note") BETWEEN 1 AND 1000)
);
--> statement-breakpoint
ALTER TABLE "rro_domain_state" ADD COLUMN "baseline_score" smallint;--> statement-breakpoint
ALTER TABLE "rro_domain_state" ADD COLUMN "baseline_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "rro_domain_state" ADD COLUMN "baseline_classification_id" uuid;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "profile_domain_goal_profile_domain_idx" ON "profile_domain_goal" USING btree ("profile_id","domain","set_at");--> statement-breakpoint
-- Backfill (V-W13-5): a baseline fixed before this migration has a status only. Its score and moment
-- come from the first clinician-written domain transition that reached that status; the classification
-- it cited was never recorded per domain, so baseline_classification_id stays NULL for those rows.
UPDATE "rro_domain_state" s
SET "baseline_at" = t."created_at", "baseline_score" = t."to_score"
FROM (
  SELECT DISTINCT ON (d."profile_id", d."domain") d."profile_id", d."domain", d."created_at", d."to_score"
  FROM "rro_domain_transition" d
  JOIN "rro_domain_state" st
    ON st."profile_id" = d."profile_id" AND st."domain" = d."domain" AND st."baseline_status" = d."to_status"
  WHERE d."source" = 'clinician'
  ORDER BY d."profile_id", d."domain", d."created_at" ASC, d."id" ASC
) t
WHERE s."profile_id" = t."profile_id" AND s."domain" = t."domain" AND s."baseline_status" IS NOT NULL AND s."baseline_at" IS NULL;--> statement-breakpoint
-- profile_domain_goal is append-only: a goal is never edited or deleted, a change of mind is a new row.
CREATE OR REPLACE FUNCTION profile_domain_goal_guard() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'Table % is append-only: % is not permitted', TG_TABLE_NAME, TG_OP
    USING ERRCODE = 'insufficient_privilege';
END;
$$ LANGUAGE plpgsql;--> statement-breakpoint
DROP TRIGGER IF EXISTS profile_domain_goal_guard ON profile_domain_goal;--> statement-breakpoint
CREATE TRIGGER profile_domain_goal_guard BEFORE UPDATE OR DELETE ON profile_domain_goal FOR EACH ROW EXECUTE FUNCTION profile_domain_goal_guard();--> statement-breakpoint
-- Latest wins: the goal in force is the newest row per profile and domain.
CREATE OR REPLACE VIEW "profile_domain_goal_current" AS
SELECT DISTINCT ON ("profile_id", "domain") "id", "profile_id", "domain", "target_status", "note", "set_by_user_id", "set_at"
FROM "profile_domain_goal"
ORDER BY "profile_id", "domain", "set_at" DESC, "id" DESC;
