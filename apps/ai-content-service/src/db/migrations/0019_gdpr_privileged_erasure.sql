CREATE TABLE IF NOT EXISTS "gdpr_privileged_target" (
	"table_name" varchar(63) NOT NULL,
	"column_name" varchar(63) NOT NULL,
	"operation" varchar(6) NOT NULL,
	"settable" jsonb
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "gdpr_privileged_target_pk" ON "gdpr_privileged_target" USING btree ("table_name","column_name","operation");--> statement-breakpoint
-- ─────────────────────────────────────────────────────────────────────────────────────────────
-- V-W14-1: GDPR erasure of append-only tables. Same mechanism as user-provider migration 0020
-- (read its header; docs/37): the triggers stay, a dedicated NOLOGIN role owns one SECURITY DEFINER
-- function, and the trigger function lets that role through. The append-only triggers are also
-- installed here (they were only in enforce-append-only.sql, a manual step), so a fresh database has
-- the guarantee the erasure is designed around.
-- Rollback: drop gdpr_privileged_apply and gdpr_privileged_target; restore reject_audit_mutation()
-- from enforce-append-only.sql.
-- ─────────────────────────────────────────────────────────────────────────────────────────────
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'longeny_gdpr_eraser') THEN
    CREATE ROLE longeny_gdpr_eraser NOLOGIN;
  END IF;
END $$;--> statement-breakpoint
DO $$
BEGIN
  EXECUTE format('GRANT longeny_gdpr_eraser TO %I', current_user);
EXCEPTION WHEN OTHERS THEN
  NULL;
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
DROP TRIGGER IF EXISTS phi_access_log_append_only ON phi_access_log;--> statement-breakpoint
CREATE TRIGGER phi_access_log_append_only BEFORE UPDATE OR DELETE ON phi_access_log FOR EACH ROW EXECUTE FUNCTION reject_audit_mutation();--> statement-breakpoint
DROP TRIGGER IF EXISTS care_plan_drafts_log_append_only ON care_plan_drafts_log;--> statement-breakpoint
CREATE TRIGGER care_plan_drafts_log_append_only BEFORE UPDATE OR DELETE ON care_plan_drafts_log FOR EACH ROW EXECUTE FUNCTION reject_audit_mutation();--> statement-breakpoint
DROP TRIGGER IF EXISTS outcome_narratives_log_append_only ON outcome_narratives_log;--> statement-breakpoint
CREATE TRIGGER outcome_narratives_log_append_only BEFORE UPDATE OR DELETE ON outcome_narratives_log FOR EACH ROW EXECUTE FUNCTION reject_audit_mutation();--> statement-breakpoint
INSERT INTO gdpr_privileged_target (table_name, column_name, operation, settable) VALUES
  ('care_plan_drafts_log',   'profile_id', 'delete', NULL),
  ('outcome_narratives_log', 'profile_id', 'delete', NULL),
  ('phi_access_log',         'profile_id', 'update', '["ip","user_agent"]'::jsonb),
  ('phi_access_log',         'actor_id',   'update', '["ip","user_agent"]'::jsonb)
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
GRANT SELECT, DELETE ON care_plan_drafts_log, outcome_narratives_log TO longeny_gdpr_eraser;--> statement-breakpoint
GRANT SELECT, UPDATE ON phi_access_log TO longeny_gdpr_eraser;--> statement-breakpoint
ALTER FUNCTION gdpr_privileged_apply(text, text, text, text[], jsonb) OWNER TO longeny_gdpr_eraser;--> statement-breakpoint
REVOKE ALL ON FUNCTION gdpr_privileged_apply(text, text, text, text[], jsonb) FROM PUBLIC;--> statement-breakpoint
DO $$
BEGIN
  EXECUTE format('GRANT EXECUTE ON FUNCTION gdpr_privileged_apply(text, text, text, text[], jsonb) TO %I', current_user);
END $$;
