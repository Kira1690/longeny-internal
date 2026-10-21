CREATE TABLE IF NOT EXISTS "gdpr_erasure_certificate" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"request_id" uuid,
	"subject_hash" varchar(64) NOT NULL,
	"executed_by" varchar(10) NOT NULL,
	"profile_count" integer NOT NULL,
	"report" jsonb NOT NULL,
	"registry_digest" varchar(64) NOT NULL,
	"started_at" timestamp with time zone NOT NULL,
	"completed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "gdpr_erasure_certificate_executed_by_check" CHECK ("gdpr_erasure_certificate"."executed_by" IN ('subject','admin','system')),
	CONSTRAINT "gdpr_erasure_certificate_hash_check" CHECK ("gdpr_erasure_certificate"."subject_hash" ~ '^[0-9a-f]{64}$')
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "gdpr_privileged_target" (
	"table_name" varchar(63) NOT NULL,
	"column_name" varchar(63) NOT NULL,
	"operation" varchar(6) NOT NULL,
	"settable" jsonb
);
--> statement-breakpoint
ALTER TABLE "consent_verification_audit" DROP CONSTRAINT "consent_verification_audit_action_check";--> statement-breakpoint
ALTER TABLE "consent_verification" ALTER COLUMN "recipient_email" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "consent_verification" ALTER COLUMN "token_hash" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "care_team_member" ADD COLUMN "consent_basis" varchar(20) DEFAULT 'caregiver_consent' NOT NULL;--> statement-breakpoint
ALTER TABLE "caregiver_consent" ADD COLUMN "verification_method" varchar(24) DEFAULT 'self_attested' NOT NULL;--> statement-breakpoint
ALTER TABLE "consent_verification" ADD COLUMN "verification_method" varchar(24) DEFAULT 'verified_email' NOT NULL;--> statement-breakpoint
ALTER TABLE "consent_verification" ADD COLUMN "attestation_category" varchar(30);--> statement-breakpoint
ALTER TABLE "consent_verification" ADD COLUMN "attestation_reason" text;--> statement-breakpoint
ALTER TABLE "consent_verification" ADD COLUMN "attestation_declaration_version" varchar(20);--> statement-breakpoint
ALTER TABLE "gdpr_erasure_requests" ADD COLUMN "certificate_id" uuid;--> statement-breakpoint
ALTER TABLE "gdpr_erasure_requests" ADD COLUMN "executed_by" varchar(10);--> statement-breakpoint
ALTER TABLE "gdpr_erasure_requests" ADD COLUMN "last_error" text;--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "gdpr_erasure_certificate_subject_idx" ON "gdpr_erasure_certificate" USING btree ("subject_hash");--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "gdpr_privileged_target_pk" ON "gdpr_privileged_target" USING btree ("table_name","column_name","operation");--> statement-breakpoint
ALTER TABLE "care_team_member" ADD CONSTRAINT "care_team_member_consent_basis_check" CHECK ("care_team_member"."consent_basis" IN ('caregiver_consent','verified_consent'));--> statement-breakpoint
ALTER TABLE "caregiver_consent" ADD CONSTRAINT "caregiver_consent_method_check" CHECK ("caregiver_consent"."verification_method" IN ('self_attested','verified_email','guardian_attestation','document'));--> statement-breakpoint
ALTER TABLE "consent_verification" ADD CONSTRAINT "consent_verification_method_check" CHECK ("consent_verification"."verification_method" IN ('verified_email','guardian_attestation'));--> statement-breakpoint
ALTER TABLE "consent_verification" ADD CONSTRAINT "consent_verification_method_coherence_check" CHECK (("consent_verification"."verification_method" = 'verified_email' AND "consent_verification"."token_hash" IS NOT NULL AND "consent_verification"."recipient_email" IS NOT NULL AND "consent_verification"."attestation_category" IS NULL AND "consent_verification"."attestation_reason" IS NULL AND "consent_verification"."attestation_declaration_version" IS NULL)
        OR ("consent_verification"."verification_method" = 'guardian_attestation' AND "consent_verification"."status" = 'verified' AND "consent_verification"."token_hash" IS NULL AND "consent_verification"."revoke_token_hash" IS NULL AND "consent_verification"."attestation_category" IN ('minor_no_email','incapacity','deceased_guardian','other_cannot_respond') AND char_length("consent_verification"."attestation_reason") >= 20 AND "consent_verification"."attestation_declaration_version" IS NOT NULL));--> statement-breakpoint
ALTER TABLE "consent_verification_audit" ADD CONSTRAINT "consent_verification_audit_action_check" CHECK ("consent_verification_audit"."action" IN ('requested','reminded','resent','verified','declined','expired','revoked','attested'));--> statement-breakpoint
-- ─────────────────────────────────────────────────────────────────────────────────────────────
-- V-W14-1: GDPR erasure of append-only tables.
--
-- Decision (docs/37, G180): the append-only triggers STAY. Nothing drops or disables them. A
-- dedicated NOLOGIN role, `longeny_gdpr_eraser`, owns ONE SECURITY DEFINER function,
-- gdpr_privileged_apply(), and every trigger function lets that role (and only that role) through.
-- Inside the function `current_user` is the eraser; everywhere else it is the application role, so:
--   * an application statement (UPDATE/DELETE, an ORM mistake, `SET longeny.something = 'on'`)
--     is still refused by the trigger;
--   * the function itself only touches (table, column, operation) triples listed in
--     gdpr_privileged_target, a table the application role cannot write when it is not a superuser;
--   * it deletes by a key column the caller names, and an update may only blank the columns the
--     allow-list names, with a fixed vocabulary of values. It cannot be asked to change anything else.
-- Why not DROP/CREATE TRIGGER inside the erase transaction: DROP TRIGGER takes an ACCESS EXCLUSIVE
-- lock on the table until commit (every clinician write waits for an erasure) and it would require the
-- application role to OWN the tables, which is exactly the privilege an append-only guarantee exists
-- to remove. Why not a session flag the trigger reads: any statement can set it.
-- Rollback: drop the function and the two tables, restore the trigger functions from 0008/0010/0012/0014.
-- ─────────────────────────────────────────────────────────────────────────────────────────────
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'longeny_gdpr_eraser') THEN
    CREATE ROLE longeny_gdpr_eraser NOLOGIN;
  END IF;
END $$;--> statement-breakpoint
DO $$
BEGIN
  -- On managed Postgres the migrating role must be a member to hand ownership to the eraser.
  EXECUTE format('GRANT longeny_gdpr_eraser TO %I', current_user);
EXCEPTION WHEN OTHERS THEN
  NULL; -- a superuser needs no membership
END $$;--> statement-breakpoint
CREATE OR REPLACE FUNCTION reject_audit_mutation() RETURNS trigger AS $$
BEGIN
  IF current_user = 'longeny_gdpr_eraser' THEN
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'Table % is append-only: % is not permitted', TG_TABLE_NAME, TG_OP
    USING ERRCODE = 'insufficient_privilege';
END;
$$ LANGUAGE plpgsql;--> statement-breakpoint
CREATE OR REPLACE FUNCTION care_outcome_review_guard() RETURNS trigger AS $$
BEGIN
  IF current_user = 'longeny_gdpr_eraser' THEN
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'Table % is append-only: % is not permitted', TG_TABLE_NAME, TG_OP
    USING ERRCODE = 'insufficient_privilege';
END;
$$ LANGUAGE plpgsql;--> statement-breakpoint
CREATE OR REPLACE FUNCTION profile_domain_goal_guard() RETURNS trigger AS $$
BEGIN
  IF current_user = 'longeny_gdpr_eraser' THEN
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'Table % is append-only: % is not permitted', TG_TABLE_NAME, TG_OP
    USING ERRCODE = 'insufficient_privilege';
END;
$$ LANGUAGE plpgsql;--> statement-breakpoint
CREATE OR REPLACE FUNCTION profile_red_flags_guard() RETURNS trigger AS $$
BEGIN
  IF current_user = 'longeny_gdpr_eraser' THEN
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
  END IF;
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
CREATE OR REPLACE FUNCTION reassessment_trigger_guard() RETURNS trigger AS $$
BEGIN
  IF current_user = 'longeny_gdpr_eraser' THEN
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
  END IF;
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
DROP TRIGGER IF EXISTS gdpr_erasure_certificate_append_only ON gdpr_erasure_certificate;--> statement-breakpoint
CREATE TRIGGER gdpr_erasure_certificate_append_only BEFORE UPDATE OR DELETE ON gdpr_erasure_certificate FOR EACH ROW EXECUTE FUNCTION reject_audit_mutation();--> statement-breakpoint
-- Allow-list: the only (table, key column, operation) triples the function will act on.
INSERT INTO gdpr_privileged_target (table_name, column_name, operation, settable) VALUES
  ('clinician_note',        'profile_id', 'delete', NULL),
  ('care_plan_check_in',    'profile_id', 'delete', NULL),
  ('care_outcome_review',   'profile_id', 'delete', NULL),
  ('profile_domain_goal',   'profile_id', 'delete', NULL),
  ('profile_red_flags',     'profile_id', 'delete', NULL),
  ('reassessment_trigger',  'profile_id', 'delete', NULL),
  ('phi_access_log',        'profile_id', 'update', '["ip","user_agent"]'::jsonb),
  ('phi_access_log',        'actor_id',   'update', '["ip","user_agent"]'::jsonb)
ON CONFLICT DO NOTHING;--> statement-breakpoint
CREATE OR REPLACE FUNCTION gdpr_privileged_apply(
  p_op text, p_table text, p_column text, p_ids text[], p_set jsonb
) RETURNS bigint
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp
AS $$
DECLARE
  target gdpr_privileged_target%ROWTYPE;
  affected bigint;
  k text;
  v text;
  expr text;
  sets text := '';
  needed text := '';
BEGIN
  SELECT * INTO target FROM gdpr_privileged_target
   WHERE table_name = p_table AND column_name = p_column AND operation = p_op;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'gdpr_privileged_apply: % on %.% is not allowed', p_op, p_table, p_column
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_ids IS NULL OR cardinality(p_ids) = 0 THEN
    RETURN 0;
  END IF;

  IF p_op = 'delete' THEN
    EXECUTE format('DELETE FROM %I WHERE %I::text = ANY($1)', p_table, p_column) USING p_ids;
    GET DIAGNOSTICS affected = ROW_COUNT;
    RETURN affected;
  END IF;

  IF p_set IS NULL OR p_set = '{}'::jsonb THEN
    RETURN 0;
  END IF;
  FOR k, v IN SELECT key, value FROM jsonb_each_text(p_set) LOOP
    IF NOT (target.settable ? k) THEN
      RAISE EXCEPTION 'gdpr_privileged_apply: column % of % may not be changed', k, p_table
        USING ERRCODE = 'insufficient_privilege';
    END IF;
    expr := CASE v
      WHEN 'null' THEN 'NULL'
      WHEN 'nil_uuid' THEN quote_literal('00000000-0000-0000-0000-000000000000')
      WHEN 'empty_object' THEN quote_literal('{}')
      WHEN 'erased_text' THEN quote_literal('[erased]')
      ELSE NULL END;
    IF expr IS NULL THEN
      RAISE EXCEPTION 'gdpr_privileged_apply: value % is not in the vocabulary', v
        USING ERRCODE = 'insufficient_privilege';
    END IF;
    sets := sets || CASE WHEN sets = '' THEN '' ELSE ', ' END || format('%I = %s', k, expr);
    needed := needed || CASE WHEN needed = '' THEN '' ELSE ' OR ' END
              || format('%I::text IS DISTINCT FROM (%s)::text', k, expr);
  END LOOP;
  EXECUTE format('UPDATE %I SET %s WHERE %I::text = ANY($1) AND (%s)', p_table, sets, p_column, needed)
    USING p_ids;
  GET DIAGNOSTICS affected = ROW_COUNT;
  RETURN affected;
END;
$$;--> statement-breakpoint
GRANT USAGE ON SCHEMA public TO longeny_gdpr_eraser;--> statement-breakpoint
GRANT SELECT ON gdpr_privileged_target TO longeny_gdpr_eraser;--> statement-breakpoint
GRANT SELECT, DELETE ON clinician_note, care_plan_check_in, care_outcome_review, profile_domain_goal, profile_red_flags, reassessment_trigger TO longeny_gdpr_eraser;--> statement-breakpoint
GRANT SELECT, UPDATE ON phi_access_log TO longeny_gdpr_eraser;--> statement-breakpoint
ALTER FUNCTION gdpr_privileged_apply(text, text, text, text[], jsonb) OWNER TO longeny_gdpr_eraser;--> statement-breakpoint
REVOKE ALL ON FUNCTION gdpr_privileged_apply(text, text, text, text[], jsonb) FROM PUBLIC;--> statement-breakpoint
DO $$
BEGIN
  -- The role that runs migrations is the application role in dev; elsewhere grant EXECUTE to the
  -- application role by hand (docs/37 runbook).
  EXECUTE format('GRANT EXECUTE ON FUNCTION gdpr_privileged_apply(text, text, text, text[], jsonb) TO %I', current_user);
END $$;
